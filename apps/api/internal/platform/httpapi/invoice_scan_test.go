package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strconv"
	"strings"
	"testing"
	"time"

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
	_, err = tenancy.Provision(ctx, db, tenancy.Input{Slug: "tienda-dos", Name: "Tienda Dos", Timezone: "America/Argentina/Buenos_Aires",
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
	registerInvoiceScan(group, service, purchases.NewInvoiceScanner(purchases.New(db), fakeInvoiceReader{}))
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
	scan(owner, []byte("foto"), "application/pdf", 415)
	scan(owner, nil, "image/jpeg", 415)
	scan(cashier, []byte("foto"), "image/jpeg", 403)
	result := scan(owner, []byte("foto"), "image/jpeg", 200)
	var read purchases.InvoiceScan
	if err := json.Unmarshal([]byte(result), &read); err != nil {
		t.Fatal(err)
	}
	if read.SupplierID != supplier || read.InvoiceNumber != "0001-00004521" || read.Currency != "ARS" || len(read.Lines) != 3 {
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
	// A photo that is not an invoice.
	empty := gin.New()
	registerInvoiceScan(empty.Group("/api/v1"), service, purchases.NewInvoiceScanner(purchases.New(db), emptyInvoiceReader{}))
	req := httptest.NewRequest("POST", "/api/v1/purchase-orders/invoice-scan?store_id="+one.StoreID, bytes.NewReader([]byte("foto")))
	req.Header.Set("Content-Type", "image/png")
	req.AddCookie(owner)
	res := httptest.NewRecorder()
	empty.ServeHTTP(res, req)
	if res.Code != 422 {
		t.Fatalf("foto que no es factura: %d %s", res.Code, res.Body)
	}
}

type fakeInvoiceReader struct{}

func (fakeInvoiceReader) Read(context.Context, string, []byte) (purchases.InvoiceExtraction, error) {
	return purchases.InvoiceExtraction{Supplier: "TEXTIL DEL SUR", SupplierTaxID: "30712345678", InvoiceNumber: "0001-00004521", Date: "2026-11-30",
		Lines: []purchases.ExtractedLine{
			{Description: "Remera lino M", Code: "7790001112223", Quantity: 6, UnitCost: "$ 12.500,50"},
			{Description: "Remera lino M (otra)", Code: "lin-m", Quantity: 2, UnitCost: "1.250"},
			{Description: "Pantalón cargo", Code: "", Quantity: -3, UnitCost: "sin precio"},
			{Description: "", Code: ""},
		}}, nil
}

type emptyInvoiceReader struct{}

func (emptyInvoiceReader) Read(context.Context, string, []byte) (purchases.InvoiceExtraction, error) {
	return purchases.InvoiceExtraction{}, nil
}
