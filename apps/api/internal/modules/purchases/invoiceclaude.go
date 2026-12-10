package purchases

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"retail-platform/api/internal/modules/aikeys"

	"github.com/anthropics/anthropic-sdk-go/v2"
	"github.com/anthropics/anthropic-sdk-go/v2/option"
)

// invoiceSchema is the JSON the model must return: what is printed on the invoice, nothing inferred.
var invoiceSchema = map[string]any{
	"type": "object", "additionalProperties": false,
	"required": []string{"supplier", "supplierTaxId", "invoiceNumber", "date", "lines"},
	"properties": map[string]any{
		"supplier":      map[string]any{"type": "string", "description": "Razón social o nombre del proveedor que emite la factura; vacío si no figura."},
		"supplierTaxId": map[string]any{"type": "string", "description": "CUIT u otro identificador fiscal del proveedor; vacío si no figura."},
		"invoiceNumber": map[string]any{"type": "string", "description": "Número de factura o remito tal como figura (ej. 0001-00004521); vacío si no figura."},
		"date":          map[string]any{"type": "string", "description": "Fecha de emisión en formato AAAA-MM-DD; vacío si no figura."},
		"lines": map[string]any{
			"type": "array",
			"items": map[string]any{
				"type": "object", "additionalProperties": false,
				"required": []string{"description", "product", "code", "size", "color", "quantity", "unitCost"},
				"properties": map[string]any{
					"description": map[string]any{"type": "string", "description": "Descripción del artículo tal como figura."},
					"product":     map[string]any{"type": "string", "description": "Nombre del artículo sin talle ni color, igual en todos los renglones del mismo artículo (ej. «Remera lisa algodón»)."},
					"code":        map[string]any{"type": "string", "description": "Código de barras, SKU o código de artículo impreso en la línea; vacío si no hay."},
					"size":        map[string]any{"type": "string", "description": "Talle si figura; vacío si no."},
					"color":       map[string]any{"type": "string", "description": "Color si figura; vacío si no."},
					"quantity":    map[string]any{"type": "integer", "description": "Unidades facturadas; 0 si no se lee."},
					"unitCost":    map[string]any{"type": "string", "description": "Precio unitario neto tal como figura (ej. 12.500,00); vacío si no se lee."},
				},
			},
		},
	},
}

const invoicePrompt = `Este archivo (foto o PDF) es una factura o remito de un proveedor de un comercio de ropa en Argentina.
Transcribí los datos impresos para cargar un pedido de compra. Una entrada en "lines" por cada renglón de artículos; no incluyas renglones de subtotales, impuestos, descuentos globales ni envíos.
Copiá los textos tal como figuran. Si un dato no se ve o no está, dejalo vacío (o 0 en cantidad): no lo inventes ni lo calcules.
En "product" poné el nombre del artículo sin talle ni color, para agrupar las variantes del mismo artículo, escrito con mayúscula inicial y el resto en minúsculas (ej. «Remera lisa algodón»), aunque en la factura figure todo en mayúsculas.
Si el archivo no es una factura o remito, devolvé "lines" vacío.`

// ClaudeInvoiceReader reads invoices with Claude through the official SDK.
type ClaudeInvoiceReader struct {
	client anthropic.Client
}

func NewClaudeInvoiceReader(apiKey string) *ClaudeInvoiceReader {
	return &ClaudeInvoiceReader{client: anthropic.NewClient(option.WithAPIKey(apiKey), option.WithRequestTimeout(90*time.Second))}
}

func (r *ClaudeInvoiceReader) Read(ctx context.Context, mediaType string, file []byte) (InvoiceExtraction, error) {
	data := base64.StdEncoding.EncodeToString(file)
	source := anthropic.NewBetaImageBlock(anthropic.BetaBase64ImageSourceParam{Data: data, MediaType: anthropic.BetaBase64ImageSourceMediaType(mediaType)})
	if mediaType == "application/pdf" {
		source = anthropic.NewBetaDocumentBlock(anthropic.BetaBase64PDFSourceParam{Data: data})
	}
	response, err := r.client.Beta.Messages.New(ctx, anthropic.BetaMessageNewParams{
		Model:     "claude-opus-5-5",
		MaxTokens: 16000,
		// A refusal is served again by the model the API picks for it, inside the same call.
		Betas:     []anthropic.AnthropicBeta{anthropic.AnthropicBetaServerSideFallback2026_07_01},
		Fallbacks: anthropic.BetaFallbacksParamOfDefault(),
		OutputConfig: anthropic.BetaOutputConfigParam{
			Effort: anthropic.BetaOutputConfigEffortMedium,
			Format: anthropic.BetaJSONOutputFormatParam{Schema: invoiceSchema},
		},
		Messages: []anthropic.BetaMessageParam{anthropic.NewBetaUserMessage(source, anthropic.NewBetaTextBlock(invoicePrompt))},
	})
	if err != nil {
		var apiErr *anthropic.Error
		if errors.As(err, &apiErr) {
			switch apiErr.StatusCode {
			case 400:
				return InvoiceExtraction{}, ErrInvoiceUnreadable
			case 401, 403:
				return InvoiceExtraction{}, aikeys.ErrKeyRejected
			case 402, 429:
				return InvoiceExtraction{}, ErrReaderQuota
			case 500, 502, 503, 529:
				return InvoiceExtraction{}, ErrReaderBusy
			}
		}
		return InvoiceExtraction{}, fmt.Errorf("lectura de factura: %w", err)
	}
	if response.StopReason != anthropic.BetaStopReasonEndTurn {
		return InvoiceExtraction{}, ErrInvoiceUnreadable
	}
	for _, block := range response.Content {
		if text, ok := block.AsAny().(anthropic.BetaTextBlock); ok {
			var result InvoiceExtraction
			if err := json.Unmarshal([]byte(text.Text), &result); err != nil {
				return InvoiceExtraction{}, ErrInvoiceUnreadable
			}
			return result, nil
		}
	}
	return InvoiceExtraction{}, ErrInvoiceUnreadable
}

// CheckClaudeKey lists models with the key: it costs nothing and fails fast on a wrong key.
func CheckClaudeKey(ctx context.Context, key string) error {
	client := anthropic.NewClient(option.WithAPIKey(key), option.WithRequestTimeout(15*time.Second), option.WithMaxRetries(1))
	_, err := client.Models.List(ctx, anthropic.ModelListParams{Limit: anthropic.Int(1)})
	var apiErr *anthropic.Error
	switch {
	case err == nil:
		return nil
	case errors.As(err, &apiErr) && (apiErr.StatusCode == 401 || apiErr.StatusCode == 403):
		return aikeys.ErrKeyRejected
	default:
		return fmt.Errorf("%w: %v", aikeys.ErrKeyUnchecked, err)
	}
}
