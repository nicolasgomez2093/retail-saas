package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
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

	"github.com/jackc/pgx/v5/pgxpool"
)

func TestSupplierAccountPayments(t *testing.T) {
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
	schema := "test_supplier_account_" + strconv.FormatInt(time.Now().UnixNano(), 10)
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

	north := readID(request("POST", "/api/v1/stores", `{"code":"norte","name":"Norte"}`, owner, 201))
	if _, err := db.Exec(ctx, `INSERT INTO user_stores(tenant_id,user_id,store_id)
		SELECT tenant_id,id,$1 FROM users WHERE email='uno@example.test' ON CONFLICT DO NOTHING`, north); err != nil {
		t.Fatal(err)
	}
	supplier := readID(request("POST", "/api/v1/suppliers", `{"name":"Textil Sur"}`, owner, 201))
	product, _ := json.Marshal(map[string]any{"product": map[string]string{"name": "Remera"}, "storeId": one.StoreID,
		"locationId": readID(request("POST", "/api/v1/locations", `{"storeId":"`+one.StoreID+`","code":"SALON","name":"Salón","type":"sales_floor","isSellable":true}`, owner, 201)),
		"attributes": []map[string]string{{"name": "Talle", "role": "size"}},
		"variants":   []map[string]any{{"values": []string{"M"}, "sku": "", "barcode": map[string]string{"mode": "internal", "code": ""}, "quantity": 1}}})
	var created struct {
		Variants []struct{ Variant struct{ ID string } }
	}
	if err := json.Unmarshal(request("POST", "/api/v1/quick-products", string(product), owner, 201, map[string]string{"Idempotency-Key": "remera"}).Body.Bytes(), &created); err != nil {
		t.Fatal(err)
	}
	variant := created.Variants[0].Variant.ID
	order := func(key, store, cost string) string {
		t.Helper()
		return readID(request("POST", "/api/v1/purchase-orders", fmt.Sprintf(`{"storeId":"%s","supplierId":"%s","items":[{"variantId":"%s","quantity":1,"unitCost":%s}]}`,
			store, supplier, variant, cost), owner, 201, map[string]string{"Idempotency-Key": key}))
	}
	first := order("oc-1", one.StoreID, `"400"`)
	second := order("oc-2", north, `"350"`)
	third := order("oc-3", one.StoreID, `"250"`)
	unknown := order("oc-4", one.StoreID, `null`)

	path := "/api/v1/supplier-accounts/" + supplier
	today := time.Now().Add(-24 * time.Hour).UTC().Format(time.DateOnly)
	parse := func(res *httptest.ResponseRecorder) purchases.SupplierAccount {
		t.Helper()
		var account purchases.SupplierAccount
		if err := json.Unmarshal(res.Body.Bytes(), &account); err != nil {
			t.Fatal(err)
		}
		return account
	}
	account := func(cookie *http.Cookie) purchases.SupplierAccount {
		t.Helper()
		return parse(request("GET", path+"?store_id="+one.StoreID, "", cookie, 200))
	}
	// owed renders "id:balance" pairs, oldest first; unknown totals show "?".
	owed := func(value purchases.SupplierAccount) string {
		names := map[string]string{first: "1", second: "2", third: "3", unknown: "4"}
		var parts []string
		for _, item := range value.Orders {
			balance := "?"
			if item.Balance != nil {
				balance = *item.Balance
			}
			name, ok := names[item.ID]
			if !ok {
				name = "x"
			}
			parts = append(parts, name+":"+balance)
		}
		return strings.Join(parts, " ")
	}
	check := func(value purchases.SupplierAccount, orders, credit string) {
		t.Helper()
		if got := owed(value); got != orders || value.Credit != credit {
			t.Fatalf("cuenta esperada %q a favor %s, recibida %q a favor %s", orders, credit, got, value.Credit)
		}
	}
	pay := func(key, body string, cookie *http.Cookie, want int, code string) *httptest.ResponseRecorder {
		t.Helper()
		res := request("POST", path+"/payments", `{"storeId":"`+one.StoreID+`","paidOn":"`+today+`",`+body+`}`, cookie, want, map[string]string{"Idempotency-Key": key})
		if code != "" && !strings.Contains(res.Body.String(), code) {
			t.Fatalf("se esperaba %s: %s", code, res.Body)
		}
		return res
	}
	void := func(payment, tender, reason string, cookie *http.Cookie, want int) *httptest.ResponseRecorder {
		t.Helper()
		body, _ := json.Marshal(map[string]string{"storeId": one.StoreID, "tenderId": tender, "reason": reason})
		return request("POST", path+"/payments/"+payment+"/void", string(body), cookie, want)
	}
	chosen := func(pairs ...string) string {
		var parts []string
		for i := 0; i < len(pairs); i += 2 {
			parts = append(parts, `{"orderId":"`+pairs[i]+`","balance":"`+pairs[i+1]+`"}`)
		}
		return `"orders":[` + strings.Join(parts, ",") + `]`
	}
	orderState := func(id, store string) string {
		t.Helper()
		var value purchases.Order
		if err := json.Unmarshal(request("GET", "/api/v1/purchase-orders/"+id+"?store_id="+store, "", owner, 200).Body.Bytes(), &value); err != nil {
			t.Fatal(err)
		}
		return value.Paid + "/" + value.Discount + "/" + *value.Balance + "/" + value.PaymentStatus
	}

	check(account(owner), "1:400.00 2:350.00 3:250.00 4:?", "0.00")
	// The manager only sees their branch.
	check(account(manager), "1:400.00 3:250.00 4:?", "0.00")
	request("GET", path+"?store_id="+one.StoreID, "", cashier, 403)
	request("GET", path+"?store_id="+one.StoreID, "", otherOwner, 404)

	all := chosen(third, "250", first, "400.00", second, "350.00")
	pay("sin-medios", all+`,"tenders":[]`, owner, 400, "")
	pay("cajera", all+`,"tenders":[{"method":"cash","amount":"10"}]`, cashier, 403, "")
	pay("otra-sucursal", all+`,"tenders":[{"method":"cash","amount":"10"}]`, manager, 409, "supplier_account_changed")
	pay("sin-total", chosen(unknown, "0")+`,"tenders":[{"method":"cash","amount":"10"}]`, owner, 409, "supplier_account_changed")
	pay("saldo-viejo", chosen(first, "399")+`,"tenders":[{"method":"cash","amount":"10"}]`, owner, 409, "supplier_account_changed")
	pay("de-mas", chosen(first, "400")+`,"tenders":[{"method":"cash","amount":"401"}]`, owner, 409, "supplier_payment_leftover")
	pay("sin-credito", chosen(first, "400")+`,"creditUsed":"1","tenders":[]`, owner, 409, "supplier_credit_exceeds")
	pay("descuento-de-mas", chosen(first, "400")+`,"discount":"401","tenders":[]`, owner, 409, "supplier_settlement_exceeds")

	// Three checks and a discount across two branches settle everything and leave 50 in favor.
	threeChecks := all + `,"discount":"50","discountReason":"Pronto pago","keepCredit":true,"tenders":[
		{"method":"check","amount":"400","checkDueOn":"2099-01-30","reference":"Cheque 1"},
		{"method":"check","amount":"300","checkDueOn":"2099-02-28","reference":"Cheque 2"},
		{"method":"check","amount":"300","checkDueOn":"2099-03-30","reference":"Cheque 3"}]`
	paid := parse(pay("tres-cheques", threeChecks, owner, 201, ""))
	check(paid, "4:?", "50.00")
	check(parse(pay("tres-cheques", threeChecks, owner, 201, "")), "4:?", "50.00")
	pay("tres-cheques", strings.Replace(threeChecks, `"50"`, `"49"`, 1), owner, 409, "idempotency_conflict")
	if len(paid.Payments) != 1 || len(paid.Payments[0].Tenders) != 3 || len(paid.Payments[0].Orders) != 3 || !paid.Payments[0].CanVoid {
		t.Fatalf("el historial debe mostrar un solo pago con sus tres cheques: %+v", paid.Payments)
	}
	if got := orderState(first, one.StoreID); got != "350.00/50.00/0.00/paid" {
		t.Fatalf("el descuento salda pero no es plata pagada: %s", got)
	}
	list := request("GET", "/api/v1/purchase-orders?store_id="+one.StoreID, "", owner, 200).Body.String()
	if !strings.Contains(list, `"checksToClear":"600.00","checksToClearCount":2`) {
		t.Fatalf("cada cheque que toca la sucursal se cuenta una sola vez: %s", list)
	}
	payment := paid.Payments[0]
	seen := account(manager)
	if len(seen.Payments) != 1 || len(seen.Payments[0].Orders) != 2 || seen.Payments[0].CanVoid {
		t.Fatalf("quien no ve todas las sucursales no puede anular el pago: %+v", seen.Payments)
	}
	void(payment.ID, "", "Prueba", manager, 403)
	void(payment.ID, "", " ", owner, 400)

	// A part of the payment cannot be voided from the order.
	var part purchases.Order
	if err := json.Unmarshal(request("GET", "/api/v1/purchase-orders/"+third+"?store_id="+one.StoreID, "", owner, 200).Body.Bytes(), &part); err != nil {
		t.Fatal(err)
	}
	if part.Payments[0].SupplierPaymentID == nil || *part.Payments[0].SupplierPaymentID != payment.ID || *part.Payments[0].SupplierPaymentAmount != "1000.00" {
		t.Fatalf("la compra debe decir de qué pago es parte: %+v", part.Payments)
	}
	request("POST", "/api/v1/purchase-orders/"+third+"/payments/"+part.Payments[0].ID+"/void", `{"storeId":"`+one.StoreID+`","reason":"x"}`, owner, 409)

	// The credit pays a new order; until that is undone, the check that left it cannot be voided.
	fifth := order("oc-5", one.StoreID, `"80"`)
	pay("mucho-credito", chosen(fifth, "80")+`,"creditUsed":"50.01","tenders":[]`, owner, 409, "supplier_credit_exceeds")
	withCredit := parse(pay("con-credito", chosen(fifth, "80")+`,"creditUsed":"50","tenders":[{"method":"cash","amount":"20"}]`, owner, 201, ""))
	check(withCredit, "4:? x:10.00", "0.00")
	if res := void(payment.ID, payment.Tenders[2].ID, "Rechazado", owner, 409); !strings.Contains(res.Body.String(), "supplier_credit_used") {
		t.Fatalf("no se puede anular lo que dejó un saldo ya usado: %s", res.Body)
	}
	check(parse(void(withCredit.Payments[0].ID, "", "Error de carga", owner, 200)), "4:? x:80.00", "50.00")

	// One bounced check: the other two and the discount stand.
	bounced := parse(void(payment.ID, payment.Tenders[1].ID, "Rechazado", owner, 200))
	check(bounced, "2:300.00 4:? x:80.00", "50.00")
	check(parse(void(payment.ID, payment.Tenders[1].ID, "Rechazado", owner, 200)), "2:300.00 4:? x:80.00", "50.00")
	check(parse(void(payment.ID, "", "Se rehace", owner, 200)), "1:400.00 2:350.00 3:250.00 4:? x:80.00", "0.00")

	// An advance with no orders, and an order cancelled after being paid, are both credit.
	check(parse(pay("anticipo", `"orders":[],"keepCredit":true,"tenders":[{"method":"transfer","amount":"30"}]`, owner, 201, "")), "1:400.00 2:350.00 3:250.00 4:? x:80.00", "30.00")
	check(parse(pay("descuento-y-pago", chosen(fifth, "80")+`,"discount":"5","tenders":[{"method":"cash","amount":"75"}]`, owner, 201, "")), "1:400.00 2:350.00 3:250.00 4:?", "30.00")
	request("POST", "/api/v1/purchase-orders/"+fifth+"/cancel", `{"storeId":"`+one.StoreID+`","reason":"No llega"}`, owner, 200)
	check(account(owner), "1:400.00 2:350.00 3:250.00 4:?", "105.00")

	// A payment registered on a single order still works and shows in the same history.
	request("POST", "/api/v1/purchase-orders/"+first+"/payments", `{"storeId":"`+one.StoreID+`","method":"cash","amount":"100","paidOn":"`+today+`"}`,
		owner, 201, map[string]string{"Idempotency-Key": "directo"})
	last := account(owner)
	check(last, "1:300.00 2:350.00 3:250.00 4:?", "105.00")
	if last.Payments[0].Kind != "order" || !last.Payments[0].CanVoid || last.Payments[0].Orders[0].OrderID != first {
		t.Fatalf("el pago de un solo pedido debe figurar en el historial: %+v", last.Payments[0])
	}
	balances := request("GET", "/api/v1/supplier-accounts?store_id="+one.StoreID, "", owner, 200).Body.String()
	if !strings.Contains(balances, `"supplierId":"`+supplier+`","balance":"900.00","ordersWithBalance":3,"credit":"105.00"`) {
		t.Fatalf("el listado debe sumar lo que se debe en todas las sucursales: %s", balances)
	}
	if got := request("GET", "/api/v1/supplier-accounts?store_id="+one.StoreID, "", manager, 200).Body.String(); !strings.Contains(got, `"balance":"550.00"`) {
		t.Fatalf("el encargado ve solo la deuda de su sucursal: %s", got)
	}
}
