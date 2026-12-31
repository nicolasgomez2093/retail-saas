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
	"retail-platform/api/internal/modules/tenancy"
	"retail-platform/api/internal/platform/config"
	"retail-platform/api/migrations"

	"github.com/jackc/pgx/v5/pgxpool"
)

func TestSecondExchange(t *testing.T) {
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
	schema := "test_second_exchange_" + strconv.FormatInt(time.Now().UnixNano(), 10)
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
	for _, role := range []string{"CASHIER"} {
		body, _ := json.Marshal(map[string]any{"name": role, "email": strings.ToLower(role) + "@example.test", "role": role,
			"password": staffPassword, "storeIds": []string{one.StoreID}})
		request("POST", "/api/v1/users", string(body), owner, 201)
	}
	cashier := loginAs("tienda-uno", "cashier@example.test", staffPassword)
	readID := func(res *httptest.ResponseRecorder) string {
		t.Helper()
		var body struct{ ID string }
		if err := json.Unmarshal(res.Body.Bytes(), &body); err != nil || body.ID == "" {
			t.Fatalf("respuesta sin id: %s", res.Body)
		}
		return body.ID
	}

	location := readID(request("POST", "/api/v1/locations", `{"storeId":"`+one.StoreID+`","code":"SALON","name":"Salón","type":"sales_floor","isSellable":true}`, owner, 201))
	priceList := readID(request("POST", "/api/v1/price-lists", `{"name":"General"}`, owner, 201))
	request("PUT", "/api/v1/stores/"+one.StoreID+"/price-list", `{"listId":"`+priceList+`"}`, owner, 204)
	product, _ := json.Marshal(map[string]any{"product": map[string]string{"name": "Remera"}, "storeId": one.StoreID, "locationId": location,
		"attributes": []map[string]string{{"name": "Talle", "role": "size"}},
		"variants": []map[string]any{
			{"values": []string{"M"}, "sku": "", "barcode": map[string]string{"mode": "internal", "code": ""}, "price": "10000.55", "quantity": 40},
			{"values": []string{"L"}, "sku": "", "barcode": map[string]string{"mode": "internal", "code": ""}, "price": "15000.00", "quantity": 40}}})
	var created struct {
		Variants []struct{ Variant struct{ ID, Size string } }
	}
	if err := json.Unmarshal(request("POST", "/api/v1/quick-products", string(product), owner, 201, map[string]string{"Idempotency-Key": "remera"}).Body.Bytes(), &created); err != nil {
		t.Fatal(err)
	}
	medium, large := created.Variants[0].Variant.ID, created.Variants[1].Variant.ID
	if created.Variants[0].Variant.Size != "M" {
		medium, large = large, medium
	}
	register := readID(request("POST", "/api/v1/cash-registers", `{"storeId":"`+one.StoreID+`","code":"CAJA-1","name":"Caja 1"}`, owner, 201))
	session := readID(request("POST", "/api/v1/cash-sessions", `{"storeId":"`+one.StoreID+`","registerId":"`+register+`","openingCash":"0"}`, cashier, 201,
		map[string]string{"Idempotency-Key": "abrir"}))
	customer, _ := json.Marshal(map[string]string{"storeId": one.StoreID, "name": "Ana Pérez", "phone": "11", "document": "30.123.456"})
	customerID := readID(request("POST", "/api/v1/customers", string(customer), cashier, 201))

	seller := readID(request("POST", "/api/v1/sellers", `{"name":"Juan"}`, owner, 201))
	store := `"storeId":"` + one.StoreID + `"`
	key := func(value string) map[string]string { return map[string]string{"Idempotency-Key": value} }
	sell := func(name string) string {
		t.Helper()
		return readID(request("POST", "/api/v1/sales", `{`+store+`,"cashSessionId":"`+session+`","locationId":"`+location+`","customerId":"`+customerID+`","sellerId":"`+seller+
			`","items":[{"variantId":"`+medium+`","quantity":1,"expectedUnitPrice":"10000.55"}],"payments":[{"method":"credit","amount":"10000.55"}]}`, cashier, 201, key(name)))
	}
	// operation returns one unit of variant, delivered in the exchange source (or sold, when empty).
	operation := func(source, variant, rest string) string {
		if source != "" {
			source = `,"sourceExchangeId":"` + source + `"`
		}
		return `{` + store + source + `,"reason":"No le gustó","items":[{"variantId":"` + variant + `","quantity":1,"locationId":"` + location + `","disposition":"sellable"}]` + rest + `}`
	}
	takes := func(variant, price string) string {
		return `,"exchange":{"locationId":"` + location + `","items":[{"variantId":"` + variant + `","quantity":1,"expectedUnitPrice":"` + price + `"}]}`
	}
	refund := func(payments string) string {
		return `,"refund":{"cashSessionId":"` + session + `","payments":[` + payments + `]}`
	}
	type operationResult struct {
		ID               string
		SourceExchangeID *string
		Exchange         *struct{ ID string }
	}
	operate := func(sale, name, body string) operationResult {
		t.Helper()
		var result operationResult
		if err := json.Unmarshal(request("POST", "/api/v1/sales/"+sale+"/return-operations", body, cashier, 201, key(name)).Body.Bytes(), &result); err != nil {
			t.Fatal(err)
		}
		return result
	}
	firstExchange := func(sale, name string) string {
		t.Helper()
		return operate(sale, name, operation("", medium, takes(large, "15000.00")+
			`,"charge":{"cashSessionId":"`+session+`","method":"cash","amount":"4999.45","cashReceived":"5000"}`)).Exchange.ID
	}
	type quote struct {
		ReturnAmount, Charge, Refund string
		RefundOptions                []struct{ Method, Amount string }
	}
	preview := func(sale, body string) string {
		t.Helper()
		var result quote
		if err := json.Unmarshal(request("POST", "/api/v1/sales/"+sale+"/return-operations/preview", body, cashier, 200).Body.Bytes(), &result); err != nil {
			t.Fatal(err)
		}
		out := result.ReturnAmount + "|" + result.Charge + "|" + result.Refund
		for _, option := range result.RefundOptions {
			out += "|" + option.Method + " " + option.Amount
		}
		return out
	}

	sale := sell("uno")
	untouched := sell("dos")
	first := firstExchange(sale, "cambio-uno")

	// The history finds the sale by what was delivered in its exchange.
	var sku, barcode string
	if err := db.QueryRow(ctx, "SELECT v.sku,b.code FROM product_variants v JOIN barcodes b ON b.variant_id=v.id WHERE v.id=$1", large).Scan(&sku, &barcode); err != nil {
		t.Fatal(err)
	}
	search := func(text string, actor *http.Cookie) []string {
		t.Helper()
		var page struct {
			Items []struct{ ID, Exchanged string }
		}
		if err := json.Unmarshal(request("GET", "/api/v1/sales?store_id="+one.StoreID+"&limit=25&q="+text, "", actor, 200).Body.Bytes(), &page); err != nil {
			t.Fatal(err)
		}
		found := []string{}
		for _, item := range page.Items {
			if (item.ID == sale) != (item.Exchanged == "Remera") {
				t.Fatalf("prendas del cambio en el historial: %+v", item)
			}
			found = append(found, item.ID)
		}
		return found
	}
	for _, text := range []string{sku, barcode} {
		if found := search(text, cashier); len(found) != 1 || found[0] != sale {
			t.Fatalf("buscar %s: %v, esperado %s", text, found, sale)
		}
	}
	if found := search("remera", cashier); len(found) != 2 {
		t.Fatalf("una venta con cambio debe aparecer una sola vez: %v", found)
	}

	// What was delivered in an exchange only comes back naming that exchange of that sale.
	second := operation(first, large, takes(medium, "10000.55"))
	for _, suffix := range []string{"", "/preview"} {
		path := "/api/v1/sales/" + sale + "/return-operations" + suffix
		request("POST", path, operation("", large, takes(medium, "10000.55")), cashier, 409, key("sin-origen"))
		request("POST", path, operation("", medium, takes(large, "15000.00")), cashier, 409, key("ya-devuelta"))
		request("POST", path, operation("otro", large, takes(medium, "10000.55")), cashier, 400, key("origen-invalido"))
		request("POST", "/api/v1/sales/"+untouched+"/return-operations"+suffix, second, cashier, 404, key("otra-venta"))
		request("POST", path, second, otherOwner, 404, key("otro-comercio"))
	}

	// Second exchange, for something cheaper: the difference can go back by any method of the chain.
	if got, want := preview(sale, second), "15000.00|0.00|4999.45|cash 4999.45|credit 10000.55"; got != want {
		t.Fatalf("vista previa: %s, esperado %s", got, want)
	}
	body := operation(first, large, takes(medium, "10000.55")+refund(`{"method":"cash","amount":"4999.45"}`))
	done := operate(sale, "cambio-dos", body)
	if done.SourceExchangeID == nil || *done.SourceExchangeID != first || done.Exchange == nil {
		t.Fatalf("segundo cambio: %+v", done)
	}
	if again := operate(sale, "cambio-dos", body); again.ID != done.ID {
		t.Fatal("el reintento registró otra operación")
	}
	request("POST", "/api/v1/sales/"+sale+"/return-operations", operation("", large, takes(medium, "10000.55")+refund(`{"method":"cash","amount":"4999.45"}`)), cashier, 409, key("cambio-dos"))
	request("POST", "/api/v1/sales/"+sale+"/return-operations", body, cashier, 409, key("dos-veces"))

	// And what was delivered in the second one can be returned for the money.
	last := operation(done.Exchange.ID, medium, "")
	if got, want := preview(sale, last), "10000.55|0.00|10000.55|credit 10000.55"; got != want {
		t.Fatalf("vista previa de la devolución: %s, esperado %s", got, want)
	}
	operate(sale, "devolucion", operation(done.Exchange.ID, medium, refund(`{"method":"credit","amount":"10000.55"}`)))

	// A return of the first replacement takes back the sale and the difference.
	exchanged := firstExchange(untouched, "cambio-tres")
	operate(untouched, "devolucion-dos", operation(exchanged, large, refund(`{"method":"credit","amount":"10000.55"},{"method":"cash","amount":"4999.45"}`)))

	// Everything came back: stock, cash and commissions end where they started.
	var stock, cash string
	if err := db.QueryRow(ctx, "SELECT string_agg(quantity_on_hand::text,',') FROM stock_balances WHERE variant_id IN ($1,$2)", medium, large).Scan(&stock); err != nil || stock != "40,40" {
		t.Fatalf("stock final %s %v", stock, err)
	}
	if err := db.QueryRow(ctx, "SELECT COALESCE(sum(amount),0)::text FROM cash_movements WHERE cash_session_id=$1", session).Scan(&cash); err != nil || cash != "0.00" {
		t.Fatalf("efectivo final %s %v", cash, err)
	}
	day := time.Now().In(time.FixedZone("ART", -3*60*60)).Format(time.DateOnly)
	var commissions struct {
		Items     []struct{ Base string }
		Movements []struct{ Kind, Products string }
	}
	if err := json.Unmarshal(request("GET", "/api/v1/sellers/"+seller+"/commissions?from_date="+day+"&to_date="+day, "", owner, 200).Body.Bytes(), &commissions); err != nil {
		t.Fatal(err)
	}
	if len(commissions.Items) != 1 || commissions.Items[0].Base != "0.00" || len(commissions.Movements) != 10 {
		t.Fatalf("comisiones: %+v", commissions)
	}
	for _, movement := range commissions.Movements {
		if movement.Products != "Remera" {
			t.Fatalf("movimiento de comisión sin prenda: %+v", movement)
		}
	}
}
