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
	"retail-platform/api/internal/platform/money"
	"retail-platform/api/migrations"

	"github.com/jackc/pgx/v5/pgxpool"
)

func TestCustomerCredit(t *testing.T) {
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
	schema := "test_customer_credit_" + strconv.FormatInt(time.Now().UnixNano(), 10)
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

	other := readID(request("POST", "/api/v1/customers", `{"storeId":"`+one.StoreID+`","name":"Beto"}`, cashier, 201))
	store := `"storeId":"` + one.StoreID + `"`
	key := func(value string) map[string]string { return map[string]string{"Idempotency-Key": value} }
	prices := map[string]string{medium: "10000.55", large: "15000.00"}
	saleBody := func(variant, extra, payments string) string {
		return `{` + store + `,"cashSessionId":"` + session + `","locationId":"` + location + `",` + extra +
			`"items":[{"variantId":"` + variant + `","quantity":1,"expectedUnitPrice":"` + prices[variant] + `"}],"payments":[` + payments + `]}`
	}
	ana := `"customerId":"` + customerID + `",`
	pay := func(method, amount string) string {
		received := ""
		if method == "cash" {
			received = `,"cashReceived":"` + amount + `"`
		}
		return `{"method":"` + method + `","amount":"` + amount + `"` + received + `}`
	}
	sell := func(name, variant, extra, payments string) string {
		t.Helper()
		return readID(request("POST", "/api/v1/sales", saleBody(variant, extra, payments), cashier, 201, key(name)))
	}
	back := func(source, variant, rest string) string {
		if source != "" {
			source = `,"sourceExchangeId":"` + source + `"`
		}
		return `{` + store + source + `,"reason":"No le gustó","items":[{"variantId":"` + variant + `","quantity":1,"locationId":"` + location + `","disposition":"sellable"}]` + rest + `}`
	}
	gives := func(method, amount string) string { return `{"method":"` + method + `","amount":"` + amount + `"}` }
	refund := func(holder string, payments ...string) string {
		if holder != "" {
			holder = `,"customerId":"` + holder + `"`
		}
		return `,"refund":{"cashSessionId":"` + session + `","payments":[` + strings.Join(payments, ",") + `]` + holder + `}`
	}
	takes := func(variant string) string {
		return `,"exchange":{"locationId":"` + location + `","items":[{"variantId":"` + variant + `","quantity":1,"expectedUnitPrice":"` + prices[variant] + `"}]}`
	}
	operate := func(sale, name, body string, want int) string {
		t.Helper()
		return request("POST", "/api/v1/sales/"+sale+"/return-operations", body, cashier, want, key(name)).Body.String()
	}
	fails := func(body, code string) {
		t.Helper()
		if !strings.Contains(body, `"code":"`+code+`"`) {
			t.Fatalf("esperado %s, recibido %s", code, body)
		}
	}
	credit := func(customer, want string) string {
		t.Helper()
		body := request("GET", "/api/v1/customers/"+customer+"/credit?store_id="+one.StoreID, "", cashier, 200).Body.String()
		if !strings.Contains(body, `"balance":"`+want+`"`) {
			t.Fatalf("saldo a favor esperado %s: %s", want, body)
		}
		list := request("GET", "/api/v1/customers?store_id="+one.StoreID, "", cashier, 200).Body.String()
		if !strings.Contains(list, `"storeCredit":"`+want+`"`) {
			t.Fatalf("saldo a favor en la lista, esperado %s: %s", want, list)
		}
		return body
	}
	cashInDrawer := func() string {
		t.Helper()
		var total string
		if err := db.QueryRow(ctx, "SELECT COALESCE(sum(amount),0.00)::text FROM cash_movements WHERE cash_session_id=$1", session).Scan(&total); err != nil {
			t.Fatal(err)
		}
		return total
	}

	// A return of a sale without customer needs to know whose credit it is. It takes no cash out.
	first := sell("uno", medium, "", pay("cash", "10000.55"))
	fails(operate(first, "sin-cliente", back("", medium, refund("", gives("store_credit", "10000.55"))), 400), "store_credit_customer_required")
	fails(operate(first, "ajeno", back("", medium, refund(first, gives("store_credit", "10000.55"))), 404), "sale_customer_not_found")
	fails(operate(first, "cliente-de-mas", back("", medium, refund(customerID, gives("cash", "10000.55"))), 400), "invalid_request")
	credit(customerID, "0.00")
	body := back("", medium, refund(customerID, gives("store_credit", "10000.55")))
	if done := operate(first, "devolucion", body, 201); !strings.Contains(done, `"creditCustomer":"Ana Pérez"`) {
		t.Fatalf("la devolución debe decir a quién le quedó: %s", done)
	}
	operate(first, "devolucion", body, 201)
	credit(customerID, "10000.55")
	if got := cashInDrawer(); got != "10000.55" {
		t.Fatalf("dejar saldo no saca efectivo: %s", got)
	}

	// An exchange for something cheaper leaves the difference to the customer of the sale.
	second := sell("dos", large, ana, pay("credit", "15000.00"))
	operate(second, "cambio", back("", large, takes(medium)+refund("", gives("store_credit", "4999.45"))), 201)
	credit(customerID, "15000.00")

	// It pays a sale, whole or in part, never more than there is and never someone else's.
	charge := func(name, variant, extra, payments string, want int) string {
		t.Helper()
		return request("POST", "/api/v1/sales", saleBody(variant, extra, payments), cashier, want, key(name)).Body.String()
	}
	fails(charge("anonima", medium, "", pay("store_credit", "10000.55"), 400), "store_credit_customer_required")
	fails(charge("sin-saldo", medium, `"customerId":"`+other+`",`, pay("store_credit", "10000.55"), 409), "store_credit_insufficient")
	third := sell("tres", large, ana, pay("store_credit", "10000.00")+","+pay("cash", "5000.00"))
	if again := sell("tres", large, ana, pay("store_credit", "10000.00")+","+pay("cash", "5000.00")); again != third {
		t.Fatal("el reintento hizo otra venta")
	}
	credit(customerID, "5000.00")
	fails(charge("excedida", medium, ana, pay("store_credit", "5000.01")+","+pay("transfer", "5000.54"), 409), "store_credit_insufficient")
	fails(request("PUT", "/api/v1/sales/"+third+"/customer", `{`+store+`,"customerId":"`+other+`"}`, owner, 409).Body.String(), "store_credit_sale_customer")

	// Two charges at once cannot spend the same balance twice.
	results := make(chan int, 2)
	for _, name := range []string{"a-la-vez-1", "a-la-vez-2"} {
		go func() {
			results <- raw("POST", "/api/v1/sales", saleBody(medium, ana, pay("store_credit", "5000.00")+","+pay("transfer", "5000.55")), cashier, key(name)).Code
		}()
	}
	if a, b := <-results, <-results; a+b != 201+409 {
		t.Fatalf("dos cobros a la vez: %d y %d", a, b)
	}
	credit(customerID, "0.00")

	// What was paid with credit goes back as credit, not as cash.
	fails(operate(third, "a-efectivo", back("", large, refund("", gives("cash", "15000.00"))), 409), "return_refund_allocation")
	operate(third, "devolucion-mixta", back("", large, refund("", gives("cash", "5000.00"), gives("store_credit", "10000.00"))), 201)
	credit(customerID, "10000.00")

	// A fiado can be paid with it; the difference of an exchange cannot (it goes to fiado first).
	fourth := sell("cuatro", medium, ana+`"onCredit":true,`, "")
	var receivable string
	if err := db.QueryRow(ctx, "SELECT id FROM receivables WHERE sale_id=$1", fourth).Scan(&receivable); err != nil {
		t.Fatal(err)
	}
	payFiado := func(name, amount string, want int) string {
		t.Helper()
		return request("POST", "/api/v1/receivables/"+receivable+"/payments", `{`+store+`,"cashSessionId":"`+session+`","method":"store_credit","amount":"`+amount+`"}`, cashier, want, key(name)).Body.String()
	}
	fails(payFiado("fiado-de-mas", "10000.01", 409), "store_credit_insufficient")
	payFiado("fiado", "4000.00", 201)
	payFiado("fiado", "4000.00", 201)
	credit(customerID, "6000.00")
	// The difference of an exchange too, whole or with another method, of the customer chosen or the one of the sale.
	difference := func(sale, name, holder, payments string, want int) string {
		t.Helper()
		if holder != "" {
			holder = `,"customerId":"` + holder + `"`
		}
		return operate(sale, name, back("", medium, takes(large)+`,"charge":{"cashSessionId":"`+session+`"`+holder+`,"payments":[`+payments+`]}`), want)
	}
	fifth := sell("cinco", medium, "", pay("cash", "10000.55"))
	cashBefore := cashInDrawer()
	fails(difference(fifth, "diferencia-de-nadie", "", pay("store_credit", "4999.45"), 400), "store_credit_customer_required")
	fails(difference(fifth, "diferencia-ajena", other, pay("store_credit", "4999.45"), 409), "store_credit_insufficient")
	fails(difference(fifth, "diferencia-sin-usarlo", customerID, pay("transfer", "4999.45"), 400), "invalid_request")
	difference(fifth, "diferencia", customerID, pay("store_credit", "4999.45"), 201)
	difference(fifth, "diferencia", customerID, pay("store_credit", "4999.45"), 201)
	if view := credit(customerID, "1000.55"); !strings.Contains(view, `"kind":"exchange","amount":"-4999.45"`) {
		t.Fatalf("el uso en un cambio debe figurar: %s", view)
	}
	if got := cashInDrawer(); got != cashBefore {
		t.Fatalf("pagar la diferencia con saldo no mueve efectivo: %s y %s", cashBefore, got)
	}
	part := sell("cinco-parte", medium, ana, pay("cash", "10000.55"))
	fails(difference(part, "diferencia-de-mas", "", pay("store_credit", "1000.56")+","+pay("transfer", "3998.89"), 409), "store_credit_insufficient")
	difference(part, "diferencia-parte", "", pay("store_credit", "1000.55")+","+pay("transfer", "3998.90"), 201)
	credit(customerID, "0.00")
	// What the credit paid comes back as credit, not as money.
	var chain struct {
		Returns []struct{ Exchange *struct{ ID string } }
	}
	if err := json.Unmarshal(request("GET", "/api/v1/sales/"+fifth+"/returns?store_id="+one.StoreID, "", cashier, 200).Body.Bytes(), &chain); err != nil {
		t.Fatal(err)
	}
	fails(operate(fifth, "cadena-efectivo", back(chain.Returns[0].Exchange.ID, large, refund("", gives("cash", "15000.00"))), 409), "return_refund_allocation")
	operate(fifth, "cadena", back(chain.Returns[0].Exchange.ID, large, refund(customerID, gives("cash", "10000.55"), gives("store_credit", "4999.45"))), 201)
	credit(customerID, "4999.45")
	request("POST", "/api/v1/customers/"+customerID+"/credit", `{`+store+`,"amount":"1000.55","reason":"Atención"}`, owner, 201, key("atencion"))
	credit(customerID, "6000.00")

	// Left whole on fiado, the charge has an empty list of payments, never null: the screen lists them.
	owed := sell("cinco-fiado", medium, "", pay("cash", "10000.55"))
	if done := operate(owed, "diferencia-fiada", back("", medium, takes(large)+`,"charge":{"cashSessionId":"`+session+`","onCredit":true,"customerId":"`+other+`","payments":[]}`), 201); !strings.Contains(done, `"payments":[]`) {
		t.Fatalf("cobro de la diferencia fiada: %s", done)
	}

	// Voiding gives back what the sale used, and cannot take away what was already spent.
	void := func(sale string, want int) string {
		t.Helper()
		return request("POST", "/api/v1/sales/"+sale+"/void", `{`+store+`,"reason":"Era una prueba"}`, owner, want).Body.String()
	}
	fails(void(part, 409), "sale_void_blocked")
	sixth := sell("seis", medium, ana, pay("store_credit", "6000.00")+","+pay("cash", "4000.55"))
	credit(customerID, "0.00")
	fails(void(first, 409), "sale_void_credit")
	// Correcting that sale can use again the credit it had used, not more.
	replaces := `"replacesSaleId":"` + sixth + `",` + ana
	correct := func(name, used, rest string, want int) string {
		t.Helper()
		return request("POST", "/api/v1/sales", saleBody(medium, replaces, pay("store_credit", used)+","+pay("cash", rest)), owner, want, key(name)).Body.String()
	}
	fails(correct("corrige-de-mas", "6000.01", "4000.54", 409), "store_credit_insufficient")
	credit(customerID, "0.00")
	var corrected struct{ ID string }
	if err := json.Unmarshal([]byte(correct("corrige", "5500.00", "4500.55", 201)), &corrected); err != nil {
		t.Fatal(err)
	}
	credit(customerID, "500.00")
	sixth = corrected.ID
	void(sixth, 200)
	credit(customerID, "6000.00")

	// An unpaid fiado was never charged: returning it lowers the debt and leaves no credit, by any of the two ways.
	unpaid := sell("impago", medium, ana+`"onCredit":true,`, "")
	operate(unpaid, "impago-operacion", back("", medium, refund("", gives("store_credit", "10000.55"))), 409)
	received := readID(request("POST", "/api/v1/sales/"+unpaid+"/returns", back("", medium, ""), cashier, 201, key("impago-vuelve")))
	fails(request("POST", "/api/v1/sales/"+unpaid+"/returns/"+received+"/refund", `{`+store+`,"cashSessionId":"`+session+`","payments":[`+gives("store_credit", "10000.55")+`]}`,
		cashier, 409, key("impago-saldo")).Body.String(), "store_credit_debt")
	credit(customerID, "6000.00")

	// By hand: only the owner, with a reason, once per key and never below zero.
	adjust := func(name, amount, reason string, remove bool, actor *http.Cookie, want int) string {
		t.Helper()
		body, _ := json.Marshal(map[string]any{"storeId": one.StoreID, "amount": amount, "reason": reason, "remove": remove})
		return request("POST", "/api/v1/customers/"+other+"/credit", string(body), actor, want, key(name)).Body.String()
	}
	adjust("regalo-cajera", "5000", "Sorteo", false, cashier, 403)
	fails(adjust("regalo-sin-motivo", "5000", "  ", false, owner, 400), "store_credit_adjustment")
	fails(adjust("regalo-cero", "0", "Sorteo", false, owner, 400), "store_credit_adjustment")
	adjust("regalo", "5000", "Sorteo de fin de año", false, owner, 201)
	adjust("regalo", "5000", "Sorteo de fin de año", false, owner, 201)
	adjust("regalo", "6000", "Sorteo de fin de año", false, owner, 409)
	adjust("regalo-ajeno", "5000", "Sorteo", false, otherOwner, 404)
	fails(adjust("quitar-de-mas", "5000.01", "Error", true, owner, 409), "store_credit_insufficient")
	if done := adjust("quitar", "1000", "Era menos", true, owner, 201); !strings.Contains(done, `"balance":"4000.00"`) || !strings.Contains(done, `"canAdjust":true`) ||
		!strings.Contains(done, `"kind":"manual","amount":"-1000.00","saleId":null,"saleNumber":null,"reason":"Era menos","recordedBy":"Uno"`) {
		t.Fatalf("ajuste a mano: %s", done)
	}
	if view := credit(other, "4000.00"); !strings.Contains(view, `"canAdjust":false`) {
		t.Fatalf("quien vende no ajusta saldos: %s", view)
	}
	sell("con-regalo", medium, `"customerId":"`+other+`",`, pay("store_credit", "4000.00")+","+pay("transfer", "6000.55"))
	credit(other, "0.00")
	request("GET", "/api/v1/customers/"+customerID+"/credit?store_id="+one.StoreID, "", otherOwner, 404)

	// A replacement left as credit does not eat the refund of the rest of the sale.
	both := readID(request("POST", "/api/v1/sales", `{`+store+`,"cashSessionId":"`+session+`","locationId":"`+location+`",`+ana+
		`"items":[{"variantId":"`+medium+`","quantity":1,"expectedUnitPrice":"10000.55"},{"variantId":"`+large+`","quantity":1,"expectedUnitPrice":"15000.00"}],"payments":[`+
		pay("credit", "25000.55")+`]}`, cashier, 201, key("las-dos")))
	var exchanged struct{ Exchange struct{ ID string } }
	if err := json.Unmarshal([]byte(operate(both, "sube", back("", medium, takes(large)+`,"charge":{"cashSessionId":"`+session+`","method":"cash","amount":"4999.45","cashReceived":"5000"}`), 201)), &exchanged); err != nil {
		t.Fatal(err)
	}
	operate(both, "queda", back(exchanged.Exchange.ID, large, refund("", gives("store_credit", "15000.00"))), 201)
	operate(both, "resto", back("", large, refund("", gives("credit", "15000.00"))), 201)
	credit(customerID, "21000.00")

	// The register shows the net of the credit apart, line by line, and the money report leaves it out.
	var page struct {
		Items []struct {
			Kind, Amount string
			Detail       struct{ Customer string }
		}
	}
	path := "/api/v1/cash-sessions/" + session
	if err := json.Unmarshal(request("GET", path+"/entries?store_id="+one.StoreID+"&method=store_credit", "", cashier, 200).Body.Bytes(), &page); err != nil {
		t.Fatal(err)
	}
	var sum int64
	for _, item := range page.Items {
		cents, valid := money.Parse(strings.TrimPrefix(item.Amount, "-"))
		if !valid || item.Detail.Customer == "" || (item.Kind == "refund") != strings.HasPrefix(item.Amount, "-") {
			t.Fatalf("línea de saldo a favor: %+v", item)
		}
		if item.Kind == "refund" {
			cents = -cents
		}
		sum += cents
	}
	// Left 10000.55+4999.45+10000+4999.45+15000, used 10000+5000+4000+4999.45+1000.55+4000.
	if len(page.Items) != 11 || sum != -1599945 {
		t.Fatalf("detalle de saldo a favor: %d líneas, %d centavos", len(page.Items), sum)
	}
	if summary := request("GET", path+"/summary?store_id="+one.StoreID, "", cashier, 200).Body.String(); !strings.Contains(summary, `"method":"store_credit","amount":"-15999.45"`) {
		t.Fatalf("resumen de la caja: %s", summary)
	}
	if report := request("GET", "/api/v1/reports/collections?store_id="+one.StoreID, "", owner, 200).Body.String(); strings.Contains(report, "store_credit") || !strings.Contains(report, `"method":"transfer"`) {
		t.Fatalf("los cobros no incluyen saldo a favor: %s", report)
	}
}
