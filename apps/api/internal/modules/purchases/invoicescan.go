package purchases

import (
	"context"
	"errors"
	"strings"
	"unicode/utf8"

	"retail-platform/api/internal/modules/auth"
	"retail-platform/api/internal/platform/money"

	"github.com/jackc/pgx/v5"
)

// MaxInvoiceImage bounds one invoice photo or PDF sent to be read.
const MaxInvoiceImage = 8 << 20

// InvoiceMediaTypes are the files a reader accepts: photos and PDF.
var InvoiceMediaTypes = map[string]bool{"image/jpeg": true, "image/png": true, "image/webp": true, "application/pdf": true}

var (
	// ErrInvoiceReadingOff means the commerce has no invoice reader configured.
	ErrInvoiceReadingOff = errors.New("la lectura automática de facturas no está activada")
	// ErrInvoiceUnreadable means the photo could not be turned into an order (blurry, not an invoice, refused).
	ErrInvoiceUnreadable = errors.New("no pudimos leer la factura: probá con una foto más nítida y completa")
	// ErrReaderBusy means the AI provider is overloaded or down for a moment.
	ErrReaderBusy = errors.New("el servicio de IA está saturado en este momento: probá de nuevo en unos segundos")
	// ErrReaderQuota means the provider refused for usage limits or missing credit.
	ErrReaderQuota  = errors.New("la cuenta de IA del comercio llegó a su límite de uso o no tiene crédito: probá más tarde o revisá la cuenta")
	ErrInvoiceImage = errors.New("subí una foto (JPEG, PNG o WebP) o un PDF de hasta 8 MB")
)

// InvoiceExtraction is what a reader finds printed on a supplier invoice, as text.
type InvoiceExtraction struct {
	Supplier      string          `json:"supplier"`
	SupplierTaxID string          `json:"supplierTaxId"`
	InvoiceNumber string          `json:"invoiceNumber"`
	Date          string          `json:"date"`
	Lines         []ExtractedLine `json:"lines"`
}

type ExtractedLine struct {
	Description string `json:"description"`
	// Product is the article's name without size or color: lines with the same one are variants of one product.
	Product  string `json:"product"`
	Code     string `json:"code"`
	Size     string `json:"size"`
	Color    string `json:"color"`
	Quantity int32  `json:"quantity"`
	UnitCost string `json:"unitCost"`
}

// InvoiceReader turns an invoice photo or PDF into its printed data.
type InvoiceReader interface {
	Read(ctx context.Context, mediaType string, file []byte) (InvoiceExtraction, error)
}

// ReaderSource gives the reader a commerce uses: its own key, or the server's. nil means reading is off.
type ReaderSource func(ctx context.Context, tenantID string) (InvoiceReader, error)

// StaticReader is a ReaderSource that always answers with the same reader (or none).
func StaticReader(reader InvoiceReader) ReaderSource {
	return func(context.Context, string) (InvoiceReader, error) { return reader, nil }
}

// ScannedLine is a line of the invoice plus the catalog variant it matched, if any. Nothing is saved:
// the person reviews and edits every line before creating the order.
type ScannedLine struct {
	ExtractedLine
	Match *ScanMatch `json:"match"`
}

type ScanMatch struct {
	VariantID string `json:"variantId"`
	ProductID string `json:"productId"`
	Product   string `json:"product"`
	SKU       string `json:"sku"`
	Size      string `json:"size"`
	Color     string `json:"color"`
	By        string `json:"by"`
}

type InvoiceScan struct {
	Supplier      string        `json:"supplier"`
	SupplierTaxID string        `json:"supplierTaxId"`
	SupplierID    string        `json:"supplierId"`
	InvoiceNumber string        `json:"invoiceNumber"`
	Date          string        `json:"date"`
	Currency      string        `json:"currency"`
	Lines         []ScannedLine `json:"lines"`
}

// InvoiceScanner reads a supplier invoice and proposes an order. It never writes.
type InvoiceScanner struct {
	service Service
	readers ReaderSource
}

func NewInvoiceScanner(service Service, readers ReaderSource) InvoiceScanner {
	if readers == nil {
		readers = StaticReader(nil)
	}
	return InvoiceScanner{service: service, readers: readers}
}

// Enabled says whether the commerce has a reader (its own key or the server's).
func (s InvoiceScanner) Enabled(ctx context.Context, actor auth.Identity) (bool, error) {
	reader, err := s.readers(ctx, actor.TenantID)
	return reader != nil, err
}

func clip(value string, limit int) string {
	value = strings.Join(strings.Fields(strings.ToValidUTF8(value, "")), " ")
	for utf8.RuneCountInString(value) > limit {
		_, size := utf8.DecodeLastRuneInString(value)
		value = value[:len(value)-size]
	}
	return value
}

// normalizeCost turns a printed unit cost ("12.500,50", "$ 12500.5") into a canonical amount, or "" when unclear.
func normalizeCost(value string) string {
	clean := strings.Map(func(r rune) rune {
		if r >= '0' && r <= '9' || r == '.' || r == ',' {
			return r
		}
		return -1
	}, value)
	if comma := strings.LastIndex(clean, ","); comma >= 0 && comma > strings.LastIndex(clean, ".") {
		clean = strings.ReplaceAll(clean[:comma], ".", "") + "." + clean[comma+1:]
	} else if strings.Count(clean, ".") > 1 || (strings.Count(clean, ".") == 1 && len(clean)-strings.Index(clean, ".") == 4) {
		clean = strings.ReplaceAll(clean, ".", "")
	}
	clean = strings.ReplaceAll(clean, ",", "")
	cents, ok := money.Parse(clean)
	if !ok || cents <= 0 {
		return ""
	}
	return money.Format(cents)
}

// Scan reads the photo and matches what it can: the supplier by name or tax id, each line by
// barcode or SKU printed on it. Requires purchases:manage on the store.
func (s InvoiceScanner) Scan(ctx context.Context, actor auth.Identity, storeID, mediaType string, image []byte) (InvoiceScan, error) {
	reader, err := s.readers(ctx, actor.TenantID)
	if err != nil {
		return InvoiceScan{}, err
	}
	if reader == nil {
		return InvoiceScan{}, ErrInvoiceReadingOff
	}
	if !validID(storeID) {
		return InvoiceScan{}, ErrInvalid
	}
	if len(image) == 0 || len(image) > MaxInvoiceImage || !InvoiceMediaTypes[mediaType] {
		return InvoiceScan{}, ErrInvoiceImage
	}
	// Check access before paying for a reading.
	var currency string
	if err := s.service.withStore(ctx, actor, storeID, false, func(_ pgx.Tx, access orderAccess) error {
		if !access.manage {
			return auth.ErrForbidden
		}
		currency = access.currency
		return nil
	}); err != nil {
		return InvoiceScan{}, err
	}
	read, err := reader.Read(ctx, mediaType, image)
	if err != nil {
		return InvoiceScan{}, err
	}
	result := InvoiceScan{Supplier: clip(read.Supplier, 160), SupplierTaxID: clip(read.SupplierTaxID, 40),
		InvoiceNumber: clip(read.InvoiceNumber, 80), Date: clip(read.Date, 10), Currency: currency, Lines: []ScannedLine{}}
	for _, line := range read.Lines {
		if len(result.Lines) == 100 {
			break
		}
		line.Description, line.Code, line.Product = clip(line.Description, 200), clip(line.Code, 80), clip(line.Product, 160)
		line.Size, line.Color = clip(line.Size, 40), clip(line.Color, 40)
		line.UnitCost = normalizeCost(line.UnitCost)
		if line.Quantity < 0 || line.Quantity > 100000 {
			line.Quantity = 0
		}
		if line.Description == "" && line.Code == "" {
			continue
		}
		result.Lines = append(result.Lines, ScannedLine{ExtractedLine: line})
	}
	if len(result.Lines) == 0 {
		return InvoiceScan{}, ErrInvoiceUnreadable
	}
	err = s.service.withStore(ctx, actor, storeID, false, func(tx pgx.Tx, _ orderAccess) error {
		taxDigits := strings.Map(func(r rune) rune {
			if r >= '0' && r <= '9' {
				return r
			}
			return -1
		}, result.SupplierTaxID)
		err := tx.QueryRow(ctx, `SELECT id::text FROM suppliers WHERE tenant_id=$1 AND status='active'
			AND (lower(name)=lower($2) OR $3<>'' AND regexp_replace(coalesce(tax_id,''),'[^0-9]','','g')=$3)
			ORDER BY lower(name)=lower($2) DESC LIMIT 1`, actor.TenantID, result.Supplier, taxDigits).Scan(&result.SupplierID)
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return err
		}
		for index := range result.Lines {
			code := result.Lines[index].Code
			if code == "" {
				if err := matchByName(ctx, tx, actor.TenantID, &result.Lines[index]); err != nil {
					return err
				}
				continue
			}
			var match ScanMatch
			err := tx.QueryRow(ctx, `SELECT v.id::text,p.id::text,p.name,v.sku,coalesce(v.size,''),coalesce(v.color,''),
					CASE WHEN EXISTS (SELECT 1 FROM barcodes b WHERE (b.tenant_id,b.variant_id)=(v.tenant_id,v.id) AND b.code=$2) THEN 'barcode' ELSE 'sku' END
				FROM product_variants v JOIN products p ON (p.tenant_id,p.id)=(v.tenant_id,v.product_id)
				WHERE v.tenant_id=$1 AND v.status='active' AND p.status='active'
				AND (lower(v.sku)=lower($2) OR EXISTS (SELECT 1 FROM barcodes b WHERE (b.tenant_id,b.variant_id)=(v.tenant_id,v.id) AND b.code=$2))
				LIMIT 1`, actor.TenantID, code).Scan(&match.VariantID, &match.ProductID, &match.Product, &match.SKU, &match.Size, &match.Color, &match.By)
			if errors.Is(err, pgx.ErrNoRows) {
				if err := matchByName(ctx, tx, actor.TenantID, &result.Lines[index]); err != nil {
					return err
				}
				continue
			}
			if err != nil {
				return err
			}
			result.Lines[index].Match = &match
		}
		return nil
	})
	return result, err
}

// matchByName finds the variant of an article already in the catalog by its name, size and color, so the
// next invoice of a product created from an earlier one (without a printed code) is not created again.
// It only matches when exactly one active variant fits.
func matchByName(ctx context.Context, tx pgx.Tx, tenantID string, line *ScannedLine) error {
	name := line.Product
	if name == "" {
		return nil
	}
	rows, err := tx.Query(ctx, `SELECT v.id::text,p.id::text,p.name,v.sku,coalesce(v.size,''),coalesce(v.color,'')
		FROM product_variants v JOIN products p ON (p.tenant_id,p.id)=(v.tenant_id,v.product_id)
		WHERE v.tenant_id=$1 AND v.status='active' AND p.status='active' AND lower(p.name)=lower($2)
		AND ($3='' AND coalesce(v.size,'') IN ('','Único') OR lower(coalesce(v.size,''))=lower($3))
		AND ($4='' AND coalesce(v.color,'') IN ('','Sin color') OR lower(coalesce(v.color,''))=lower($4))
		LIMIT 2`, tenantID, name, line.Size, line.Color)
	if err != nil {
		return err
	}
	matches, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (ScanMatch, error) {
		match := ScanMatch{By: "name"}
		return match, row.Scan(&match.VariantID, &match.ProductID, &match.Product, &match.SKU, &match.Size, &match.Color)
	})
	if err != nil {
		return err
	}
	if len(matches) == 1 {
		line.Match = &matches[0]
	}
	return nil
}
