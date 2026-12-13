package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"net/textproto"
	"strings"
	"testing"
)

type fakeAI struct {
	audio             []byte
	history           []DialogueMessage
	transcript, reply string
	calls             []string
	err, replyErr     error
}

func (f *fakeAI) Transcribe(_ context.Context, audio []byte) (string, error) {
	f.calls = append(f.calls, "transcribe")
	f.audio = append([]byte(nil), audio...)
	return f.transcript, f.err
}
func (f *fakeAI) Reply(_ context.Context, history []DialogueMessage, transcript string, _ SpeechLevel, _ Partner) (string, error) {
	f.calls = append(f.calls, "reply")
	f.history = append([]DialogueMessage(nil), history...)
	if f.replyErr != nil {
		return "", f.replyErr
	}
	if f.err != nil {
		return "", f.err
	}
	if transcript != strings.TrimSpace(f.transcript) {
		return "", errors.New("wrong transcript")
	}
	return f.reply, nil
}

func turnRequest(t *testing.T, audio []byte, history string, contentType string) *http.Request {
	t.Helper()
	var body bytes.Buffer
	mw := multipart.NewWriter(&body)
	part, err := mw.CreatePart(textHeader("audio", "turn.webm", "audio/webm"))
	if err != nil {
		t.Fatal(err)
	}
	part.Write(audio)
	mw.WriteField("history", history)
	mw.Close()
	req := httptest.NewRequest(http.MethodPost, "/v1/turns", &body)
	req.Header.Set("Content-Type", contentType+"; boundary="+mw.Boundary())
	return req
}

func TestTurnSuccessIsolationAndOrder(t *testing.T) {
	fake := &fakeAI{transcript: " hello ", reply: "Hi there"}
	req := turnRequest(t, []byte("current-audio"), `[{"role":"user","text":"Earlier"},{"role":"buddy","text":"Tell me more"}]`, "multipart/form-data")
	rr := httptest.NewRecorder()
	newTurnHandler(fake).ServeHTTP(rr, req)
	if rr.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
	}
	var got map[string]string
	if err := json.Unmarshal(rr.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if got["transcript"] != "hello" || got["reply"] != "Hi there" {
		t.Fatalf("response=%v", got)
	}
	if string(fake.audio) != "current-audio" || len(fake.history) != 2 || fake.calls[0] != "transcribe" || fake.calls[1] != "reply" {
		t.Fatalf("fake=%+v", fake)
	}
}

func TestTurnRejectsBeforeAI(t *testing.T) {
	for _, tc := range []struct {
		name, history, code string
		audio               []byte
		status              int
	}{
		{"missing audio", `[]`, "invalid_request", nil, 400},
		{"bad history", `[{"role":"buddy","text":"out of order"}]`, "invalid_request", []byte("x"), 400},
		{"audio limit", `[]`, "audio_too_large", bytes.Repeat([]byte("x"), maxTurnAudio+1), 413},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fake := &fakeAI{transcript: "x", reply: "y"}
			req := turnRequest(t, tc.audio, tc.history, "multipart/form-data")
			rr := httptest.NewRecorder()
			newTurnHandler(fake).ServeHTTP(rr, req)
			if rr.Code != tc.status {
				t.Fatalf("status=%d", rr.Code)
			}
			var got map[string]string
			json.Unmarshal(rr.Body.Bytes(), &got)
			if got["code"] != tc.code || len(fake.calls) != 0 {
				t.Fatalf("code=%v calls=%v", got, fake.calls)
			}
		})
	}
}

func TestTurnUnsupportedAndEmptyTranscript(t *testing.T) {
	fake := &fakeAI{transcript: "   ", reply: "never"}
	req := turnRequest(t, []byte("x"), `[]`, "multipart/form-data")
	req.Body = httptest.NewRequest(http.MethodPost, "/v1/turns", bytes.NewReader([]byte("not multipart"))).Body
	rr := httptest.NewRecorder()
	newTurnHandler(fake).ServeHTTP(rr, req)
	if rr.Code != 400 || len(fake.calls) != 0 {
		t.Fatalf("malformed status=%d calls=%v", rr.Code, fake.calls)
	}

	var b bytes.Buffer
	mw := multipart.NewWriter(&b)
	p, _ := mw.CreatePart(textHeader("audio", "turn.webm", "audio/webm"))
	p.Write([]byte("x"))
	mw.WriteField("history", `[]`)
	mw.Close()
	req = httptest.NewRequest(http.MethodPost, "/v1/turns", &b)
	req.Header.Set("Content-Type", "multipart/form-data; boundary="+mw.Boundary())
	rr = httptest.NewRecorder()
	newTurnHandler(fake).ServeHTTP(rr, req)
	if rr.Code != 422 || len(fake.calls) != 1 || fake.calls[0] != "transcribe" {
		t.Fatalf("empty status=%d calls=%v", rr.Code, fake.calls)
	}
}

func TestTurnReplyErrorReturnsTranscript(t *testing.T) {
	fake := &fakeAI{transcript: " hello ", replyErr: context.DeadlineExceeded}
	req := turnRequest(t, []byte("current-audio"), `[]`, "multipart/form-data")
	rr := httptest.NewRecorder()
	newTurnHandler(fake).ServeHTTP(rr, req)
	if rr.Code != http.StatusGatewayTimeout {
		t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
	}
	var got map[string]string
	if err := json.Unmarshal(rr.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if got["code"] != "timeout" || got["transcript"] != "hello" || fake.calls[0] != "transcribe" || fake.calls[1] != "reply" {
		t.Fatalf("response=%v calls=%v", got, fake.calls)
	}
}

func TestDraftReplacesPartialTranscriptWithoutReply(t *testing.T) {
	fake := &fakeAI{transcript: " I like too "}
	req := turnRequest(t, []byte("partial"), `[]`, "multipart/form-data")
	req.URL.Path = "/v1/drafts"
	rr := httptest.NewRecorder()
	newDraftHandler(fake).ServeHTTP(rr, req)
	if rr.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
	}
	var got map[string]string
	if err := json.Unmarshal(rr.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if got["transcript"] != "I like too" || len(fake.calls) != 1 || fake.calls[0] != "transcribe" {
		t.Fatalf("response=%v calls=%v", got, fake.calls)
	}

	silent := &fakeAI{transcript: "   "}
	req = turnRequest(t, []byte("quiet"), `[]`, "multipart/form-data")
	rr = httptest.NewRecorder()
	newDraftHandler(silent).ServeHTTP(rr, req)
	if rr.Code != http.StatusOK || !strings.Contains(rr.Body.String(), `"transcript":""`) || len(silent.calls) != 1 {
		t.Fatalf("silence status=%d body=%s calls=%v", rr.Code, rr.Body.String(), silent.calls)
	}
}

func TestTurnRejectsUnknownPartner(t *testing.T) {
	fake := &fakeAI{transcript: "hello", reply: "Hi"}
	var body bytes.Buffer
	mw := multipart.NewWriter(&body)
	part, err := mw.CreatePart(textHeader("audio", "turn.webm", "audio/webm"))
	if err != nil {
		t.Fatal(err)
	}
	part.Write([]byte("x"))
	mw.WriteField("history", `[]`)
	mw.WriteField("partner", "coach")
	mw.Close()
	req := httptest.NewRequest(http.MethodPost, "/v1/turns", &body)
	req.Header.Set("Content-Type", "multipart/form-data; boundary="+mw.Boundary())
	rr := httptest.NewRecorder()
	newTurnHandler(fake).ServeHTTP(rr, req)
	if rr.Code != http.StatusBadRequest || len(fake.calls) != 0 {
		t.Fatalf("status=%d body=%s calls=%v", rr.Code, rr.Body.String(), fake.calls)
	}
}

func textHeader(name, filename, contentType string) textproto.MIMEHeader {
	h := make(textproto.MIMEHeader)
	h.Set("Content-Disposition", "form-data; name=\""+name+"\"; filename=\""+filename+"\"")
	h.Set("Content-Type", contentType)
	return h
}
