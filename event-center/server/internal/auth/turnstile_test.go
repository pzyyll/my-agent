package auth

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
)

func TestVerifyTurnstile(t *testing.T) {
	t.Run("rejects blank token without calling verify endpoint", func(t *testing.T) {
		var calls atomic.Int32
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			calls.Add(1)
			w.WriteHeader(http.StatusOK)
		}))
		defer srv.Close()

		err := VerifyTurnstile(context.Background(), srv.Client(), srv.URL, "secret-key", "   ", "203.0.113.10")
		if !errors.Is(err, ErrTurnstileRequired) {
			t.Fatalf("got %v, want ErrTurnstileRequired", err)
		}
		if calls.Load() != 0 {
			t.Fatalf("expected 0 HTTP calls for blank token, got %d", calls.Load())
		}
	})

	t.Run("posts JSON secret, response, and remoteip and accepts success", func(t *testing.T) {
		var got map[string]any
		var gotContentType string
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Method != http.MethodPost {
				t.Errorf("method = %s, want POST", r.Method)
			}
			gotContentType = r.Header.Get("Content-Type")
			if err := json.NewDecoder(r.Body).Decode(&got); err != nil {
				t.Errorf("decode body: %v", err)
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"success":true}`))
		}))
		defer srv.Close()

		if err := VerifyTurnstile(context.Background(), srv.Client(), srv.URL, "sec-123", "tok-abc", "203.0.113.42"); err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if gotContentType != "application/json" {
			t.Fatalf("Content-Type = %q, want application/json", gotContentType)
		}
		if got["secret"] != "sec-123" || got["response"] != "tok-abc" || got["remoteip"] != "203.0.113.42" {
			t.Fatalf("unexpected payload: %#v", got)
		}
	})

	t.Run("rejects unsuccessful verification", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"success":false,"error-codes":["invalid-input-response"]}`))
		}))
		defer srv.Close()

		err := VerifyTurnstile(context.Background(), srv.Client(), srv.URL, "sec-123", "bad-tok", "")
		if !errors.Is(err, ErrTurnstileInvalid) {
			t.Fatalf("got %v, want ErrTurnstileInvalid", err)
		}
	})

	t.Run("fails closed with unavailable error on upstream failure", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(http.StatusInternalServerError)
		}))
		defer srv.Close()

		err := VerifyTurnstile(context.Background(), srv.Client(), srv.URL, "sec-123", "tok-abc", "")
		if !errors.Is(err, ErrTurnstileUnavailable) {
			t.Fatalf("got %v, want ErrTurnstileUnavailable", err)
		}
	})
}
