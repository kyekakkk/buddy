package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"mime/multipart"
	"net/http"
	"strings"
)

const (
	maxTurnBody    = 8 << 20
	maxTurnAudio   = 5 << 20
	maxTurnHistory = 256 << 10
	maxHistoryText = 16 << 10
	maxHistoryMsgs = 100
	maxTranscript  = 16 << 10
)

type SpeechLevel string

const (
	speechSimple SpeechLevel = "simple"
	speechRich   SpeechLevel = "rich"
)

type Partner string

const (
	partnerBuddy   Partner = "buddy"
	partnerBarista Partner = "barista"
	partnerTeacher Partner = "teacher"
)

func validPartner(partner Partner) bool {
	return partner == partnerBuddy || partner == partnerBarista || partner == partnerTeacher
}

type TurnAI interface {
	Transcribe(context.Context, []byte) (string, error)
	Reply(context.Context, []DialogueMessage, string, SpeechLevel, Partner) (string, error)
}

type turnHistoryObserver interface {
	turnHistory() string
}

type turnError struct {
	code   string
	status int
}

func (e turnError) Error() string { return e.code }

func newTurnHandler(ai TurnAI) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		audio, history, level, partner, err := parseTurn(r)
		if err != nil {
			writeTurnError(w, err)
			return
		}
		if ai == nil {
			writeTurnError(w, turnError{"upstream_error", http.StatusBadGateway})
			return
		}
		transcript, err := ai.Transcribe(r.Context(), audio)
		if err != nil {
			writeTurnError(w, mapAIError(err))
			return
		}
		transcript = strings.TrimSpace(transcript)
		if transcript == "" {
			writeTurnError(w, turnError{"empty_transcript", http.StatusUnprocessableEntity})
			return
		}
		if len(transcript) > maxTranscript {
			writeTurnError(w, turnError{"invalid_transcript", http.StatusUnprocessableEntity})
			return
		}
		reply, err := ai.Reply(r.Context(), history, transcript, level, partner)
		if err != nil {
			writeTurnError(w, mapAIError(err), transcript)
			return
		}
		if observer, ok := ai.(turnHistoryObserver); ok {
			w.Header().Set("X-E2E-History", observer.turnHistory())
		}
		reply = strings.TrimSpace(reply)
		if reply == "" {
			writeTurnError(w, turnError{"upstream_error", http.StatusBadGateway})
			return
		}
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(struct {
			Transcript string `json:"transcript"`
			Reply      string `json:"reply"`
		}{transcript, reply})
	})
}

func parseTurn(r *http.Request) ([]byte, []DialogueMessage, SpeechLevel, Partner, error) {
	mediaType, params, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || mediaType != "multipart/form-data" || params["boundary"] == "" {
		return nil, nil, "", "", turnError{"invalid_request", http.StatusBadRequest}
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, maxTurnBody+1))
	if err != nil {
		return nil, nil, "", "", turnError{"invalid_request", http.StatusBadRequest}
	}
	if len(body) > maxTurnBody {
		return nil, nil, "", "", turnError{"request_too_large", http.StatusRequestEntityTooLarge}
	}
	reader := multipart.NewReader(bytes.NewReader(body), params["boundary"])
	var audio []byte
	var history []DialogueMessage
	level := speechSimple
	partner := partnerBuddy
	seenAudio, seenHistory, seenLevel, seenPartner := false, false, false, false
	for {
		part, err := reader.NextPart()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return nil, nil, "", "", turnError{"invalid_request", http.StatusBadRequest}
		}
		switch part.FormName() {
		case "audio":
			if seenAudio {
				return nil, nil, "", "", turnError{"invalid_request", http.StatusBadRequest}
			}
			seenAudio = true
			if !supportedAudio(part) {
				return nil, nil, "", "", turnError{"unsupported_audio", http.StatusUnsupportedMediaType}
			}
			audio, err = io.ReadAll(io.LimitReader(part, maxTurnAudio+1))
			if err != nil {
				return nil, nil, "", "", turnError{"invalid_request", http.StatusBadRequest}
			}
			if len(audio) > maxTurnAudio {
				return nil, nil, "", "", turnError{"audio_too_large", http.StatusRequestEntityTooLarge}
			}
		case "history":
			if seenHistory {
				return nil, nil, "", "", turnError{"invalid_request", http.StatusBadRequest}
			}
			seenHistory = true
			data, readErr := io.ReadAll(io.LimitReader(part, maxTurnHistory+1))
			if readErr != nil || len(data) > maxTurnHistory || json.Unmarshal(data, &history) != nil {
				return nil, nil, "", "", turnError{"invalid_history", http.StatusBadRequest}
			}
		case "level":
			if seenLevel {
				return nil, nil, "", "", turnError{"invalid_request", http.StatusBadRequest}
			}
			seenLevel = true
			data, readErr := io.ReadAll(io.LimitReader(part, 32))
			text := strings.TrimSpace(string(data))
			if readErr != nil || (SpeechLevel(text) != speechSimple && SpeechLevel(text) != speechRich) {
				return nil, nil, "", "", turnError{"invalid_request", http.StatusBadRequest}
			}
			level = SpeechLevel(text)
		case "partner":
			if seenPartner {
				return nil, nil, "", "", turnError{"invalid_request", http.StatusBadRequest}
			}
			seenPartner = true
			data, readErr := io.ReadAll(io.LimitReader(part, 32))
			text := strings.TrimSpace(string(data))
			if readErr != nil || !validPartner(Partner(text)) {
				return nil, nil, "", "", turnError{"invalid_request", http.StatusBadRequest}
			}
			partner = Partner(text)
		}
	}
	if !seenAudio || len(audio) == 0 || !seenHistory || !validHistory(history) {
		return nil, nil, "", "", turnError{"invalid_request", http.StatusBadRequest}
	}
	return audio, history, level, partner, nil
}

func supportedAudio(part *multipart.Part) bool {
	mediaType, _, err := mime.ParseMediaType(part.Header.Get("Content-Type"))
	filename := strings.ToLower(part.FileName())
	return err == nil && (mediaType == "audio/webm" || mediaType == "audio/webm;codecs=opus") && strings.HasSuffix(filename, ".webm")
}

func validHistory(history []DialogueMessage) bool {
	if len(history) > maxHistoryMsgs {
		return false
	}
	for i, message := range history {
		if message.Role != "user" && message.Role != "buddy" || strings.TrimSpace(message.Text) == "" || len(message.Text) > maxHistoryText {
			return false
		}
		if message.Role != []string{"user", "buddy"}[i%2] {
			return false
		}
	}
	return true
}

func mapAIError(err error) turnError {
	switch {
	case errors.Is(err, errInvalidAudio):
		return turnError{"unsupported_audio", http.StatusUnsupportedMediaType}
	case errors.Is(err, ErrGroqRateLimit):
		return turnError{"rate_limited", http.StatusTooManyRequests}
	case errors.Is(err, context.DeadlineExceeded):
		return turnError{"timeout", http.StatusGatewayTimeout}
	default:
		return turnError{"upstream_error", http.StatusBadGateway}
	}
}

type liveTranscriber interface {
	Draft(context.Context, []byte) (string, error)
}

func newDraftHandler(ai TurnAI) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		audio, _, _, _, err := parseTurn(r)
		if err != nil {
			writeTurnError(w, err)
			return
		}
		if ai == nil {
			writeTurnError(w, turnError{"upstream_error", http.StatusBadGateway})
			return
		}
		var transcript string
		if live, ok := ai.(liveTranscriber); ok {
			transcript, err = live.Draft(r.Context(), audio)
		} else {
			transcript, err = ai.Transcribe(r.Context(), audio)
		}
		if err != nil {
			writeTurnError(w, mapAIError(err))
			return
		}
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(struct {
			Transcript string `json:"transcript"`
		}{strings.TrimSpace(transcript)})
	})
}

func writeTurnError(w http.ResponseWriter, cause error, transcript ...string) {
	err, ok := cause.(turnError)
	if !ok {
		err = turnError{"invalid_request", http.StatusBadRequest}
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(err.status)
	shown := ""
	if len(transcript) > 0 {
		shown = transcript[0]
	}
	json.NewEncoder(w).Encode(struct {
		Code       string `json:"code"`
		Transcript string `json:"transcript,omitempty"`
	}{err.code, shown})
}
