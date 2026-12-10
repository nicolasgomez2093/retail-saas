package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"strconv"
	"strings"
	"testing"
	"time"

	"retail-platform/api/internal/modules/aikeys"
	"retail-platform/api/internal/modules/auth"
	"retail-platform/api/internal/modules/purchases"
	"retail-platform/api/internal/modules/tenancy"
	"retail-platform/api/internal/platform/config"
	"retail-platform/api/migrations"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5/pgxpool"
)

func TestInvoiceScan(t *testing.T) {
	dsn := os.Getenv("TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("configurá TEST_DATABASE_URL para usar PostgreSQL")
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	admin, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer admin.Close()
	schema := "test_invoice_scan_" + strconv.FormatInt(time.Now().UnixNano(), 10)
	execSQL(t, ctx, admin, "CREATE SCHEMA "+schema)
	defer func() {
		cleanup, stop := context.WithTimeout(context.Background(), 5*time.Second)
		defer stop()
		execSQL(t, cleanup, admin, "DROP SCHEMA "+schema+" CASCADE")
	}()
	cfg, err := pgxpool.ParseConfig(dsn)
	if err != nil {
		t.Fatal(err)
	}
	cfg.ConnConfig.RuntimeParams["search_path"] = schema
	db, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if err := migrations.Apply(ctx, db); err != nil {
		t.Fatal(err)
	}
	const password = "contraseña de prueba"
	const staffPassword = "contraseña equipo de prueba"
	one, err := tenancy.Provision(ctx, db, tenancy.Input{Slug: "tienda-uno", Name: "Tienda Uno", Timezone: "America/Argentina/Buenos_Aires",
		Currency: "ARS", StoreCode: "centro", StoreName: "Centro", OwnerEmail: "uno@example.test", OwnerName: "Uno", Password: password})
	if err != nil {
		t.Fatal(err)
	}
	two, err := tenancy.Provision(ctx, db, tenancy.Input{Slug: "tienda-dos", Name: "Tienda Dos", Timezone: "America/Argentina/Buenos_Aires",
		Currency: "ARS", StoreCode: "centro", StoreName: "Centro", OwnerEmail: "dos@example.test", OwnerName: "Dos", Password: password})
	if err != nil {
		t.Fatal(err)
	}
	service, err := auth.New(db)
	if err != nil {
		t.Fatal(err)
	}
	const origin = "https://retail.example"
	router := New(config.Config{WebOrigin: origin, Secure: true}, db, service)
	raw := func(method, path, body string, cookie *http.Cookie, headers map[string]string) *httptest.ResponseRecorder {
		t.Helper()
		req := httptest.NewRequest(method, path, bytes.NewBufferString(body))
		if body != "" {
			req.Header.Set("Content-Type", "application/json")
		}
		if method != "GET" {
			req.Header.Set("Origin", origin)
		}
		for key, value := range headers {
			req.Header.Set(key, value)
		}
		if cookie != nil {
			req.AddCookie(cookie)
		}
		res := httptest.NewRecorder()
		router.ServeHTTP(res, req)
		return res
	}
	request := func(method, path, body string, cookie *http.Cookie, want int, headers ...map[string]string) *httptest.ResponseRecorder {
		t.Helper()
		extra := map[string]string{}
		if len(headers) > 0 {
			extra = headers[0]
		}
		res := raw(method, path, body, cookie, extra)
		if res.Code != want {
			t.Fatalf("%s %s: esperado %d, recibido %d %s", method, path, want, res.Code, res.Body)
		}
		return res
	}
	loginAs := func(commerce, email, password string) *http.Cookie {
		t.Helper()
		body, _ := json.Marshal(map[string]string{"commerce": commerce, "email": email, "password": password})
		return request("POST", "/api/v1/auth/login", string(body), nil, 204).Result().Cookies()[0]
	}
	owner := loginAs("tienda-uno", "uno@example.test", password)
	otherOwner := loginAs("tienda-dos", "dos@example.test", password)
	for _, role := range []string{"STORE_MANAGER", "CASHIER"} {
		body, _ := json.Marshal(map[string]any{"name": role, "email": strings.ToLower(role) + "@example.test", "role": role,
			"password": staffPassword, "storeIds": []string{one.StoreID}})
		request("POST", "/api/v1/users", string(body), owner, 201)
	}
	manager := loginAs("tienda-uno", "store_manager@example.test", staffPassword)
	cashier := loginAs("tienda-uno", "cashier@example.test", staffPassword)
	readID := func(res *httptest.ResponseRecorder) string {
		t.Helper()
		var body struct{ ID string }
		if err := json.Unmarshal(res.Body.Bytes(), &body); err != nil || body.ID == "" {
			t.Fatalf("respuesta sin id: %s", res.Body)
		}
		return body.ID
	}

	_ = otherOwner
	_ = manager
	// Without a key the feature says it is off.
	if body := request("GET", "/api/v1/purchase-orders/invoice-scan", "", owner, 200).Body.String(); !strings.Contains(body, `"enabled":false`) {
		t.Fatalf("lectura de facturas sin clave: %s", body)
	}
	request("POST", "/api/v1/purchase-orders/invoice-scan?store_id="+one.StoreID, "x", owner, 503, map[string]string{"Content-Type": "image/jpeg"})

	location := readID(request("POST", "/api/v1/locations", `{"storeId":"`+one.StoreID+`","code":"SALON","name":"Salón","type":"sales_floor","isSellable":true}`, owner, 201))
	priceList := readID(request("POST", "/api/v1/price-lists", `{"name":"General"}`, owner, 201))
	request("PUT", "/api/v1/stores/"+one.StoreID+"/price-list", `{"listId":"`+priceList+`"}`, owner, 204)
	product, _ := json.Marshal(map[string]any{"product": map[string]string{"name": "Remera Lino"}, "storeId": one.StoreID, "locationId": location,
		"attributes": []map[string]string{{"name": "Talle", "role": "size"}},
		"variants":   []map[string]any{{"values": []string{"M"}, "sku": "LIN-M", "barcode": map[string]string{"mode": "existing", "code": "7790001112223"}, "price": "100", "quantity": 0}}})
	request("POST", "/api/v1/quick-products", string(product), owner, 201, map[string]string{"Idempotency-Key": "remera"})
	supplier := readID(request("POST", "/api/v1/suppliers", `{"name":"Textil del Sur","taxId":"30-71234567-8"}`, owner, 201))

	// A scanner with a fake reader: what the photo "says".
	engine := gin.New()
	group := engine.Group("/api/v1")
	registerInvoiceScan(group, service, purchases.NewInvoiceScanner(purchases.New(db), purchases.StaticReader(fakeInvoiceReader{})))
	scan := func(cookie *http.Cookie, body []byte, mediaType string, want int) string {
		t.Helper()
		req := httptest.NewRequest("POST", "/api/v1/purchase-orders/invoice-scan?store_id="+one.StoreID, bytes.NewReader(body))
		req.Header.Set("Content-Type", mediaType)
		req.Header.Set("Origin", origin)
		req.AddCookie(cookie)
		res := httptest.NewRecorder()
		engine.ServeHTTP(res, req)
		if res.Code != want {
			t.Fatalf("lectura: esperado %d, recibido %d %s", want, res.Code, res.Body)
		}
		return res.Body.String()
	}
	scan(owner, []byte("texto"), "text/plain", 415)
	if body := scan(owner, []byte("%PDF-1.7"), "application/pdf", 200); !strings.Contains(body, "0001-00004521") {
		t.Fatalf("factura en PDF: %s", body)
	}
	scan(owner, nil, "image/jpeg", 415)
	scan(cashier, []byte("foto"), "image/jpeg", 403)
	result := scan(owner, []byte("foto"), "image/jpeg", 200)
	var read purchases.InvoiceScan
	if err := json.Unmarshal([]byte(result), &read); err != nil {
		t.Fatal(err)
	}
	if read.SupplierID != supplier || read.InvoiceNumber != "0001-00004521" || read.Currency != "ARS" || len(read.Lines) != 5 {
		t.Fatalf("factura leída: %+v", read)
	}
	if read.Lines[0].Match == nil || read.Lines[0].Match.By != "barcode" || read.Lines[0].UnitCost != "12500.50" {
		t.Fatalf("línea por código de barras: %+v", read.Lines[0])
	}
	if read.Lines[1].Match == nil || read.Lines[1].Match.By != "sku" || read.Lines[1].UnitCost != "1250.00" {
		t.Fatalf("línea por SKU: %+v", read.Lines[1])
	}
	if read.Lines[2].Match != nil || read.Lines[2].UnitCost != "" || read.Lines[2].Quantity != 0 {
		t.Fatalf("línea sin coincidencia: %+v", read.Lines[2])
	}
	// Without a printed code, an article already in the catalog matches by name, size and color.
	if read.Lines[3].Match == nil || read.Lines[3].Match.By != "name" || read.Lines[3].Match.SKU != "LIN-M" {
		t.Fatalf("línea por nombre: %+v", read.Lines[3])
	}
	if read.Lines[4].Match != nil {
		t.Fatalf("un talle que el producto no tiene no coincide: %+v", read.Lines[4])
	}
	// A photo that is not an invoice.
	empty := gin.New()
	registerInvoiceScan(empty.Group("/api/v1"), service, purchases.NewInvoiceScanner(purchases.New(db), purchases.StaticReader(emptyInvoiceReader{})))
	req := httptest.NewRequest("POST", "/api/v1/purchase-orders/invoice-scan?store_id="+one.StoreID, bytes.NewReader([]byte("foto")))
	req.Header.Set("Content-Type", "image/png")
	req.AddCookie(owner)
	res := httptest.NewRecorder()
	empty.ServeHTTP(res, req)
	if res.Code != 422 {
		t.Fatalf("foto que no es factura: %d %s", res.Code, res.Body)
	}

	// The server of this router has no SECRETS_KEY: keys cannot be stored, and says so.
	if body := request("GET", "/api/v1/settings/ai-key", "", owner, 200).Body.String(); !strings.Contains(body, `"canStore":false`) || !strings.Contains(body, `"configured":false`) {
		t.Fatalf("ajuste de IA sin cifrado: %s", body)
	}
	request("PUT", "/api/v1/settings/ai-key", `{"provider":"gemini","key":"AIzaSyFAKEFAKEFAKEFAKEFAKE1234"}`, owner, 503)

	// With SECRETS_KEY: each commerce loads its own key, checked with the provider before saving.
	secret := bytes.Repeat([]byte{7}, 32)
	checked := []string{}
	keys, err := aikeys.New(db, secret, false, func(_ context.Context, provider, key string) error {
		checked = append(checked, provider+":"+key)
		if strings.Contains(key, "WRONG") {
			return aikeys.ErrKeyRejected
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	settings := gin.New()
	registerAIKey(settings.Group("/api/v1"), service, keys)
	setKey := func(cookie *http.Cookie, method, body string, want int) string {
		t.Helper()
		req := httptest.NewRequest(method, "/api/v1/settings/ai-key", bytes.NewBufferString(body))
		if body != "" {
			req.Header.Set("Content-Type", "application/json")
		}
		if method != "GET" {
			req.Header.Set("Origin", origin)
		}
		req.AddCookie(cookie)
		res := httptest.NewRecorder()
		settings.ServeHTTP(res, req)
		if res.Code != want {
			t.Fatalf("%s ai-key: esperado %d, recibido %d %s", method, want, res.Code, res.Body)
		}
		return res.Body.String()
	}
	const geminiKey = "AIzaSyFAKEFAKEFAKEFAKEFAKE9876"
	setKey(owner, "PUT", `{"provider":"openai","key":"`+geminiKey+`"}`, 400)
	setKey(owner, "PUT", `{"provider":"gemini","key":"corta"}`, 400)
	setKey(owner, "PUT", `{"provider":"gemini","key":"AIzaSy WRONG con espacios"}`, 400)
	setKey(owner, "PUT", `{"provider":"gemini","key":"AIzaSyWRONGWRONGWRONGWRONG0000"}`, 422)
	setKey(manager, "PUT", `{"provider":"gemini","key":"`+geminiKey+`"}`, 403)
	setKey(manager, "GET", "", 403)
	if len(checked) != 1 {
		t.Fatalf("solo la clave bien formada del dueño se comprueba con el proveedor: %v", checked)
	}
	saved := setKey(owner, "PUT", `{"provider":"gemini","key":"`+geminiKey+`"}`, 200)
	if !strings.Contains(saved, `"provider":"gemini"`) || !strings.Contains(saved, `"hint":"9876"`) || !strings.Contains(saved, `"configured":true`) || strings.Contains(saved, "AIzaSy") {
		t.Fatalf("clave guardada: %s", saved)
	}
	var stored []byte
	if err := db.QueryRow(ctx, `SELECT key_ciphertext FROM tenant_ai_keys WHERE tenant_id=$1`, one.TenantID).Scan(&stored); err != nil || bytes.Contains(stored, []byte(geminiKey)) {
		t.Fatalf("la clave debe quedar cifrada: %v", err)
	}
	if body := setKey(otherOwner, "GET", "", 200); !strings.Contains(body, `"configured":false`) {
		t.Fatalf("la clave de un comercio no se ve en otro: %s", body)
	}
	readers := invoiceReaders(keys, "")
	if reader, err := readers(ctx, one.TenantID); err != nil {
		t.Fatal(err)
	} else if _, ok := reader.(*purchases.GeminiInvoiceReader); !ok {
		t.Fatalf("el comercio con clave de Gemini lee con Gemini: %T", reader)
	}
	if reader, err := readers(ctx, two.TenantID); err != nil || reader != nil {
		t.Fatalf("sin clave propia ni del servidor, no hay lectura: %T %v", reader, err)
	}
	if reader, _ := invoiceReaders(keys, "sk-ant-servidor")(ctx, two.TenantID); reader == nil {
		t.Fatal("sin clave propia se usa la del servidor")
	}
	// A row moved to another commerce does not decrypt.
	execSQL(t, ctx, db, `INSERT INTO tenant_ai_keys(tenant_id,provider,key_nonce,key_ciphertext,key_hint,updated_by)
		SELECT '`+two.TenantID+`',provider,key_nonce,key_ciphertext,key_hint,'`+two.OwnerID+`' FROM tenant_ai_keys WHERE tenant_id='`+one.TenantID+`'`)
	if _, err := readers(ctx, two.TenantID); !errors.Is(err, aikeys.ErrKeyLost) {
		t.Fatalf("clave copiada a otro comercio: %v", err)
	}
	// Another SECRETS_KEY cannot read the stored key either.
	if _, _, _, err := mustKeys(t, db, bytes.Repeat([]byte{8}, 32)).Resolve(ctx, one.TenantID); !errors.Is(err, aikeys.ErrKeyLost) {
		t.Fatalf("clave con otro SECRETS_KEY: %v", err)
	}
	if body := setKey(owner, "DELETE", "", 200); !strings.Contains(body, `"configured":false`) {
		t.Fatalf("clave quitada: %s", body)
	}
	if reader, err := readers(ctx, one.TenantID); err != nil || reader != nil {
		t.Fatalf("sin clave, la lectura queda apagada: %T %v", reader, err)
	}
}

func mustKeys(t *testing.T, db *pgxpool.Pool, secret []byte) aikeys.Service {
	t.Helper()
	keys, err := aikeys.New(db, secret, false, nil)
	if err != nil {
		t.Fatal(err)
	}
	return keys
}

type fakeInvoiceReader struct{}

func (fakeInvoiceReader) Read(context.Context, string, []byte) (purchases.InvoiceExtraction, error) {
	return purchases.InvoiceExtraction{Supplier: "TEXTIL DEL SUR", SupplierTaxID: "30712345678", InvoiceNumber: "0001-00004521", Date: "2026-11-30",
		Lines: []purchases.ExtractedLine{
			{Description: "Remera lino M", Code: "7790001112223", Quantity: 6, UnitCost: "$ 12.500,50"},
			{Description: "Remera lino M (otra)", Code: "lin-m", Quantity: 2, UnitCost: "1.250"},
			{Description: "Pantalón cargo", Code: "", Quantity: -3, UnitCost: "sin precio"},
			{Description: "REMERA LINO T.M", Product: "remera lino", Size: "m", Quantity: 1},
			{Description: "REMERA LINO T.XL", Product: "Remera Lino", Size: "XL", Quantity: 1},
			{Description: "", Code: ""},
		}}, nil
}

type emptyInvoiceReader struct{}

func (emptyInvoiceReader) Read(context.Context, string, []byte) (purchases.InvoiceExtraction, error) {
	return purchases.InvoiceExtraction{}, nil
}
