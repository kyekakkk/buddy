//go:build e2e

package main

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"os"
	"slices"
	"sync"
	"time"
)

type e2eFakeAI struct {
	lastHistory     []DialogueMessage
	mu              sync.Mutex
	retryTest       bool
	attempt         int
	failedAudio     [sha256.Size]byte
	failedHistory   []DialogueMessage
	empty           bool
	markdownReply   bool
	draftAt         time.Time
	fixedTranscript string
}

func (ai *e2eFakeAI) Draft(_ context.Context, _ []byte) (string, error) {
	ai.mu.Lock()
	defer ai.mu.Unlock()
	if ai.empty {
		return "", nil
	}
	if ai.draftAt.IsZero() {
		ai.draftAt = time.Now()
	}
	if time.Since(ai.draftAt) < 1200*time.Millisecond {
		return "I like too", nil
	}
	return "I like to practice", nil
}

func (ai *e2eFakeAI) Transcribe(_ context.Context, audio []byte) (string, error) {
	ai.mu.Lock()
	defer ai.mu.Unlock()
	if ai.retryTest {
		ai.attempt++
		if len(audio) == 0 {
			return "", errors.New("missing recording")
		}
		switch ai.attempt {
		case 2:
			ai.failedAudio = sha256.Sum256(audio)
		case 3:
			if sha256.Sum256(audio) != ai.failedAudio {
				return "", errors.New("recording changed on retry")
			}
		}
	}
	if ai.empty {
		return "", nil
	}
	if ai.fixedTranscript != "" {
		return ai.fixedTranscript, nil
	}
	return "I like to practice English", nil
}

func (ai *e2eFakeAI) Reply(_ context.Context, history []DialogueMessage, _ string, level SpeechLevel, partner Partner) (string, error) {
	ai.mu.Lock()
	defer ai.mu.Unlock()
	if ai.retryTest {
		switch ai.attempt {
		case 2:
			ai.failedHistory = slices.Clone(history)
			return "", context.DeadlineExceeded
		case 3:
			if !slices.Equal(ai.failedHistory, history) {
				return "", errors.New("history changed on retry")
			}
		}
	}
	ai.lastHistory = append([]DialogueMessage(nil), history...)
	switch partner {
	case partnerBarista:
		return "What size coffee would you like?", nil
	case partnerTeacher:
		return "Let's practise that phrase: I'd like a coffee, please.", nil
	}
	if level == speechRich {
		return "Practising English invites a wider palette of expression: nuanced anecdotes, precise idioms, and carefully layered observations.", nil
	}
	if ai.markdownReply {
		return "Use *bold*, _emphasis_ and # heading", nil
	}
	if len(history) == 2 &&
		history[0].Role == "user" && history[0].Text == "I like to practice English" &&
		history[1].Role == "buddy" && history[1].Text == "That sounds great!" {
		return "I remember your English practice.", nil
	}
	return "That sounds great!", nil
}

func (ai *e2eFakeAI) turnHistory() string {
	ai.mu.Lock()
	defer ai.mu.Unlock()
	data, _ := json.Marshal(ai.lastHistory)
	return string(data)
}

func e2eAI() TurnAI {
	return &e2eFakeAI{retryTest: os.Getenv("BUDDY_E2E_RETRY_SECOND") == "1", empty: os.Getenv("BUDDY_E2E_EMPTY_TRANSCRIPT") == "1", markdownReply: os.Getenv("BUDDY_E2E_MARKDOWN_REPLY") == "1", fixedTranscript: os.Getenv("BUDDY_E2E_TRANSCRIPT")}
}
