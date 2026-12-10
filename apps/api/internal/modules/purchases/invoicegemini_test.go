package purchases

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"retail-platform/api/internal/modules/aikeys"
)

func TestGeminiInvoiceReader(t *testing.T) {
	var status, posts int
	var paths []string
	var answer string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("x-goog-api-key") != "clave-de-prueba" {
			t.Errorf("falta la clave en la cabecera")
		}
		if r.URL.Query().Get("key") != "" {
			t.Errorf("la clave no viaja en la URL")
		}
		if r.Method == http.MethodGet {
			w.WriteHeader(status)
			_, _ = io.WriteString(w, answer)
			return
		}
		paths = append(paths, r.URL.Path)
		posts++
		body, _ := io.ReadAll(r.Body)
		if strings.Contains(string(body), "additionalProperties") || !strings.Contains(string(body), `"mime_type":"application/pdf"`) ||
			!strings.Contains(string(body), `"responseJsonSchema"`) {
			t.Errorf("pedido: %s", body)
		}
		w.WriteHeader(status)
		_, _ = io.WriteString(w, answer)
	}))
	defer server.Close()
	reader := &GeminiInvoiceReader{key: "clave-de-prueba", base: server.URL, client: server.Client(), retryWait: time.Millisecond}
	read := func() (InvoiceExtraction, error) {
		return reader.Read(context.Background(), "application/pdf", []byte("%PDF"))
	}

	invoice, _ := json.Marshal(InvoiceExtraction{Supplier: "Textil", Lines: []ExtractedLine{{Description: "Remera M negra", Product: "Remera", Size: "M", Color: "Negro", Quantity: 3}}})
	reply, _ := json.Marshal(map[string]any{"candidates": []any{map[string]any{"finishReason": "STOP",
		"content": map[string]any{"parts": []any{map[string]any{"text": "pensando", "thought": true}, map[string]any{"text": string(invoice)}}}}}})
	status, answer = 200, string(reply)
	got, err := read()
	if err != nil || got.Supplier != "Textil" || len(got.Lines) != 1 || got.Lines[0].Product != "Remera" {
		t.Fatalf("lectura: %+v %v", got, err)
	}
	status, answer = 200, `{"candidates":[{"finishReason":"SAFETY","content":{"parts":[]}}]}`
	if _, err := read(); !errors.Is(err, ErrInvoiceUnreadable) {
		t.Fatalf("respuesta cortada: %v", err)
	}
	posts = 0
	status, answer = 503, `{"error":{"code":503,"message":"The model is overloaded. Please try again later.","status":"UNAVAILABLE"}}`
	if _, err := read(); !errors.Is(err, ErrReaderBusy) {
		t.Fatalf("modelo saturado: %v", err)
	}
	if posts != 2 || paths[len(paths)-2] != "/models/"+GeminiModel+":generateContent" || paths[len(paths)-1] != "/models/"+GeminiFallbackModel+":generateContent" {
		t.Fatalf("un modelo saturado se reintenta una vez con el modelo de respaldo: %d pedidos %v", posts, paths)
	}
	status, answer = 429, `{"error":{"code":429,"status":"RESOURCE_EXHAUSTED"}}`
	if _, err := read(); !errors.Is(err, ErrReaderQuota) {
		t.Fatalf("sin cuota: %v", err)
	}
	status, answer = 400, `{"error":{"code":400,"message":"API key not valid. Please pass a valid API key.","status":"INVALID_ARGUMENT"}}`
	if _, err := read(); !errors.Is(err, aikeys.ErrKeyRejected) {
		t.Fatalf("clave inválida al leer: %v", err)
	}
	if err := checkGemini(context.Background(), server.URL, "clave-de-prueba"); !errors.Is(err, aikeys.ErrKeyRejected) {
		t.Fatalf("clave inválida al comprobar: %v", err)
	}
	status, answer = 503, `{}`
	if err := checkGemini(context.Background(), server.URL, "clave-de-prueba"); !errors.Is(err, aikeys.ErrKeyUnchecked) {
		t.Fatalf("proveedor caído: %v", err)
	}
	status, answer = 200, `{"models":[]}`
	if err := checkGemini(context.Background(), server.URL, "clave-de-prueba"); err != nil {
		t.Fatalf("clave buena: %v", err)
	}
}
