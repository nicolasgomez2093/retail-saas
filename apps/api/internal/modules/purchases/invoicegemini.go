package purchases

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"retail-platform/api/internal/modules/aikeys"
)

// GeminiModel reads photos and PDF and has a free tier on the Gemini API. When it is overloaded (503,
// frequent on the free tier), the retry goes to GeminiFallbackModel, also free, instead of the same busy model.
const (
	GeminiModel         = "gemini-3.5-flash-lite"
	GeminiFallbackModel = "gemini-3.1-flash-lite"
)

const geminiBase = "https://generativelanguage.googleapis.com/v1beta"

// GeminiInvoiceReader reads invoices with Gemini over its REST API (generateContent with a JSON schema).
type GeminiInvoiceReader struct {
	key       string
	base      string
	client    *http.Client
	retryWait time.Duration
}

func NewGeminiInvoiceReader(key string) *GeminiInvoiceReader {
	return &GeminiInvoiceReader{key: key, base: geminiBase, client: &http.Client{Timeout: 90 * time.Second}, retryWait: 2 * time.Second}
}

// withoutAdditional copies a JSON schema leaving out additionalProperties, which Gemini may not accept.
func withoutAdditional(schema any) any {
	switch value := schema.(type) {
	case map[string]any:
		copied := map[string]any{}
		for key, item := range value {
			if key != "additionalProperties" {
				copied[key] = withoutAdditional(item)
			}
		}
		return copied
	case []any:
		copied := make([]any, len(value))
		for index, item := range value {
			copied[index] = withoutAdditional(item)
		}
		return copied
	default:
		return value
	}
}

type geminiError struct {
	Error struct {
		Code    int    `json:"code"`
		Message string `json:"message"`
		Status  string `json:"status"`
	} `json:"error"`
}

// geminiFailure turns an HTTP error from Gemini into what the person can do about it.
func geminiFailure(status int, body []byte) error {
	var parsed geminiError
	_ = json.Unmarshal(body, &parsed)
	// Google's error text never carries the key; it is what tells a wrong model from a quota problem.
	slog.Warn("gemini rechazó la solicitud", "status", status, "google_status", parsed.Error.Status, "detalle", parsed.Error.Message)
	switch {
	case status == 400 && (strings.Contains(parsed.Error.Message, "API key") || strings.Contains(string(body), "API_KEY_INVALID")),
		status == 401, status == 403:
		return aikeys.ErrKeyRejected
	case status == 429:
		return ErrReaderQuota
	case status == 400:
		return ErrInvoiceUnreadable
	case status >= 500:
		return ErrReaderBusy
	default:
		return fmt.Errorf("gemini respondió %d: %s", status, parsed.Error.Status)
	}
}

func (r *GeminiInvoiceReader) Read(ctx context.Context, mediaType string, file []byte) (InvoiceExtraction, error) {
	payload, err := json.Marshal(map[string]any{
		"contents": []any{map[string]any{"role": "user", "parts": []any{
			map[string]any{"inline_data": map[string]any{"mime_type": mediaType, "data": base64.StdEncoding.EncodeToString(file)}},
			map[string]any{"text": invoicePrompt},
		}}},
		"generationConfig": map[string]any{
			"responseMimeType":   "application/json",
			"responseJsonSchema": withoutAdditional(invoiceSchema),
		},
	})
	if err != nil {
		return InvoiceExtraction{}, err
	}
	// The free tier answers "overloaded" (503) now and then: one more try after a short wait.
	var body []byte
	for attempt := 0; ; attempt++ {
		model := GeminiModel
		if attempt == 1 {
			model = GeminiFallbackModel
		}
		status, answer, err := r.post(ctx, model, payload)
		if err != nil {
			return InvoiceExtraction{}, err
		}
		if status == http.StatusOK {
			body = answer
			break
		}
		failure := geminiFailure(status, answer)
		if attempt == 1 {
			// The fallback model failing for its own reasons (e.g. not offered to this key) still means "busy".
			if errors.Is(failure, aikeys.ErrKeyRejected) || errors.Is(failure, ErrReaderQuota) {
				return InvoiceExtraction{}, failure
			}
			return InvoiceExtraction{}, ErrReaderBusy
		}
		if !errors.Is(failure, ErrReaderBusy) {
			return InvoiceExtraction{}, failure
		}
		select {
		case <-ctx.Done():
			return InvoiceExtraction{}, ctx.Err()
		case <-time.After(r.retryWait):
		}
	}
	var parsed struct {
		Candidates []struct {
			FinishReason string `json:"finishReason"`
			Content      struct {
				Parts []struct {
					Text    string `json:"text"`
					Thought bool   `json:"thought"`
				} `json:"parts"`
			} `json:"content"`
		} `json:"candidates"`
	}
	if err := json.Unmarshal(body, &parsed); err != nil || len(parsed.Candidates) == 0 || parsed.Candidates[0].FinishReason != "STOP" {
		return InvoiceExtraction{}, ErrInvoiceUnreadable
	}
	var text strings.Builder
	for _, part := range parsed.Candidates[0].Content.Parts {
		if !part.Thought {
			text.WriteString(part.Text)
		}
	}
	var result InvoiceExtraction
	if err := json.Unmarshal([]byte(text.String()), &result); err != nil {
		return InvoiceExtraction{}, ErrInvoiceUnreadable
	}
	return result, nil
}

func (r *GeminiInvoiceReader) post(ctx context.Context, model string, payload []byte) (int, []byte, error) {
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, r.base+"/models/"+model+":generateContent", bytes.NewReader(payload))
	if err != nil {
		return 0, nil, err
	}
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("x-goog-api-key", r.key)
	response, err := r.client.Do(request)
	if err != nil {
		return 0, nil, fmt.Errorf("%w: %v", ErrReaderBusy, err)
	}
	defer response.Body.Close()
	body, err := io.ReadAll(io.LimitReader(response.Body, 4<<20))
	return response.StatusCode, body, err
}

// CheckGeminiKey lists models with the key: free, and it fails fast on a wrong key.
func CheckGeminiKey(ctx context.Context, key string) error {
	return checkGemini(ctx, geminiBase, key)
}

func checkGemini(ctx context.Context, base, key string) error {
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, base+"/models?pageSize=1", nil)
	if err != nil {
		return err
	}
	request.Header.Set("x-goog-api-key", key)
	response, err := (&http.Client{Timeout: 15 * time.Second}).Do(request)
	if err != nil {
		return fmt.Errorf("%w: %v", aikeys.ErrKeyUnchecked, err)
	}
	defer response.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(response.Body, 64<<10))
	if response.StatusCode == http.StatusOK {
		return nil
	}
	if failure := geminiFailure(response.StatusCode, body); errors.Is(failure, aikeys.ErrKeyRejected) {
		return failure
	}
	return fmt.Errorf("%w: gemini respondió %d", aikeys.ErrKeyUnchecked, response.StatusCode)
}

// CheckKey checks a key with its provider.
func CheckKey(ctx context.Context, provider, key string) error {
	switch provider {
	case aikeys.Anthropic:
		return CheckClaudeKey(ctx, key)
	case aikeys.Gemini:
		return CheckGeminiKey(ctx, key)
	default:
		return aikeys.ErrProvider
	}
}

// ReaderFor builds the reader for a provider and key.
func ReaderFor(provider, key string) InvoiceReader {
	if provider == aikeys.Gemini {
		return NewGeminiInvoiceReader(key)
	}
	return NewClaudeInvoiceReader(key)
}
