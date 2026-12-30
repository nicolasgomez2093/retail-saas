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
	"retail-platform/api/internal/modules/tenancy"
	"retail-platform/api/internal/platform/config"
	"retail-platform/api/internal/platform/money"
	"retail-platform/api/migrations"

	"github.com/jackc/pgx/v5/pgxpool"
)

func TestCashSessionEntries(t *testing.T) {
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
	schema := "test_entries_sale_adjust_" + strconv.FormatInt(time.Now().UnixNano(), 10)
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

	post := func(path, key, body string, actor *http.Cookie) *httptest.ResponseRecorder {
		t.Helper()
		return request("POST", path, body, actor, 201, map[string]string{"Idempotency-Key": key})
	}
	base := `"storeId":"` + one.StoreID + `","cashSessionId":"` + session + `"`
	sell := func(key, extra, payments string) string {
		t.Helper()
		return readID(post("/api/v1/sales", key, `{`+base+`,"locationId":"`+location+`",`+extra+
			`"items":[{"variantId":"`+medium+`","quantity":1,"expectedUnitPrice":"10000.55"}],"payments":`+payments+`}`, cashier))
	}
	back := `"items":[{"variantId":"` + medium + `","quantity":1,"locationId":"` + location + `","disposition":"sellable"}]`
	exchange := func(key, sale, payment string) {
		t.Helper()
		post("/api/v1/sales/"+sale+"/return-operations", key, `{"storeId":"`+one.StoreID+`","reason":"Cambio de talle",`+back+
			`,"exchange":{"locationId":"`+location+`","items":[{"variantId":"`+large+`","quantity":1,"expectedUnitPrice":"15000.00"}]},"charge":{"cashSessionId":"`+
			session+`","payments":[`+payment+`]}}`, cashier)
	}
	// Sales 1 to 4: paid by transfer, paid half and half, on credit, and one returned for cash.
	first := sell("uno", `"customerId":"`+customerID+`",`, `[{"method":"transfer","amount":"10000.55"}]`)
	second := sell("dos", "", `[{"method":"cash","amount":"4000.55","cashReceived":"5000"},{"method":"transfer","amount":"6000.00"}]`)
	third := sell("tres", `"onCredit":true,"customerId":"`+customerID+`",`, `[]`)
	exchange("cambio-transferencia", first, `{"method":"transfer","amount":"4999.45"}`)
	exchange("cambio-efectivo", second, `{"method":"cash","amount":"4999.45","cashReceived":"5000"}`)
	var receivable string
	if err := db.QueryRow(ctx, "SELECT id FROM receivables WHERE sale_id=$1", third).Scan(&receivable); err != nil {
		t.Fatal(err)
	}
	post("/api/v1/receivables/"+receivable+"/payments", "abono", `{`+base+`,"method":"cash","amount":"3000.00"}`, cashier)
	reservation := readID(post("/api/v1/reservations", "reserva", `{"storeId":"`+one.StoreID+`","locationId":"`+location+`","customerId":"`+customerID+
		`","items":[{"variantId":"`+large+`","quantity":2}]}`, cashier))
	post("/api/v1/reservations/"+reservation+"/deposit", "sena", `{`+base+`,"method":"cash","amount":"2000.00"}`, cashier)
	fourth := sell("cuatro", `"cashReceived":"10000.55",`, `null`)
	post("/api/v1/sales/"+fourth+"/return-operations", "devolucion", `{"storeId":"`+one.StoreID+`","reason":"No le quedó",`+back+
		`,"refund":{"cashSessionId":"`+session+`","payments":[{"method":"cash","amount":"10000.55"}]}}`, cashier)
	post("/api/v1/cash-sessions/"+session+"/movements", "retiro", `{"storeId":"`+one.StoreID+`","type":"manual_out","amount":"500.00","reason":"Bolsas"}`, cashier)

	type detail struct {
		SaleID, SaleNumber                       *string
		CanOpenSale                              bool
		Customer, Products, Returned, RecordedBy string
	}
	type line struct {
		Kind, Type, Amount, Reason string
		Detail                     *detail
	}
	path := "/api/v1/cash-sessions/" + session
	query := "?store_id=" + one.StoreID
	list := func(suffix string, actor *http.Cookie) []line {
		t.Helper()
		var page struct{ Items []line }
		if err := json.Unmarshal(request("GET", path+suffix, "", actor, 200).Body.Bytes(), &page); err != nil {
			t.Fatal(err)
		}
		return page.Items
	}
	show := func(items []line) string {
		var out strings.Builder
		for _, item := range items {
			number := "-"
			if item.Detail.SaleNumber != nil {
				number = *item.Detail.SaleNumber
			}
			if (item.Detail.SaleNumber != nil) != item.Detail.CanOpenSale || item.Detail.RecordedBy != "CASHIER" {
				t.Fatalf("detalle incompleto: %+v", item.Detail)
			}
			fmt.Fprintf(&out, "%s%s|%s|%s|%s|%s|%s\n", item.Kind, item.Type, item.Amount, number, item.Detail.Customer, item.Detail.Products, item.Detail.Returned)
		}
		return out.String()
	}
	for method, want := range map[string]string{
		"transfer": "exchange|4999.45|1|Ana Pérez|Remera L ×1|Remera M ×1\n" +
			"sale|6000.00|2||Remera M ×1|\n" +
			"sale|10000.55|1|Ana Pérez|Remera M ×1|\n",
		"on_credit": "on_credit|10000.55|3|Ana Pérez|Remera M ×1|\n",
		"cash": "refund|-10000.55|4|||Remera M ×1\n" +
			"sale|10000.55|4||Remera M ×1|\n" +
			"deposit|2000.00|-|Ana Pérez|Remera L ×2|\n" +
			"receivable|3000.00|3|Ana Pérez|Remera M ×1|\n" +
			"exchange|4999.45|2||Remera L ×1|Remera M ×1\n" +
			"sale|4000.55|2||Remera M ×1|\n",
		"debit": "",
	} {
		if got := show(list("/entries"+query+"&method="+method, cashier)); got != want {
			t.Fatalf("detalle de %s:\n%s\nesperado:\n%s", method, got, want)
		}
	}
	if got := show(list("/movements"+query, cashier)); got != "manual_out|-500.00|-|||\n"+
		"sale_refund_cash|-10000.55|4|||Remera M ×1\n"+
		"sale_cash|10000.55|4||Remera M ×1|\n"+
		"reservation_deposit_cash|2000.00|-|Ana Pérez|Remera L ×2|\n"+
		"receivable_cash|3000.00|3|Ana Pérez|Remera M ×1|\n"+
		"sale_exchange_cash|4999.45|2||Remera L ×1|Remera M ×1\n"+
		"sale_cash|4000.55|2||Remera M ×1|\n" {
		t.Fatalf("movimientos: %s", got)
	}
	// The lines of each method add up to the total the register shows.
	var summary struct {
		OnCredit string
		Methods  []struct{ Method, Amount string }
	}
	if err := json.Unmarshal(request("GET", path+"/summary"+query, "", cashier, 200).Body.Bytes(), &summary); err != nil || len(summary.Methods) != 2 || summary.OnCredit != "10000.55" {
		t.Fatalf("resumen: %+v %v", summary, err)
	}
	for _, method := range summary.Methods {
		var cents int64
		for _, item := range list("/entries"+query+"&method="+method.Method, cashier) {
			value, valid := money.Parse(strings.TrimPrefix(item.Amount, "-"))
			if !valid {
				t.Fatalf("importe %q", item.Amount)
			}
			if strings.HasPrefix(item.Amount, "-") {
				value = -value
			}
			cents += value
		}
		if money.Format(cents) != method.Amount {
			t.Fatalf("%s: el detalle suma %s y la caja muestra %s", method.Method, money.Format(cents), method.Amount)
		}
	}
	// A page holds 100 lines and says when there are more.
	var page struct {
		Items   []line
		HasMore bool
	}
	execSQL(t, ctx, db, `INSERT INTO cash_registers(tenant_id,store_id,code,name) SELECT tenant_id,store_id,'CAJA-2','Caja 2' FROM cash_registers WHERE id=$1`, register)
	execSQL(t, ctx, db, `INSERT INTO sales(tenant_id,store_id,cash_session_id,location_id,sale_number,currency,total,idempotency_key,request_hash,created_by,
			merchant_name_snapshot,store_code_snapshot,store_name_snapshot,store_address_snapshot,timezone_snapshot)
		SELECT tenant_id,store_id,cash_session_id,location_id,1000+n,currency,1,'lote-'||n,request_hash,created_by,
			merchant_name_snapshot,store_code_snapshot,store_name_snapshot,store_address_snapshot,timezone_snapshot
		FROM sales,generate_series(1,101) n WHERE id=$1`, first)
	execSQL(t, ctx, db, `INSERT INTO sale_payments(tenant_id,sale_id,method,amount) SELECT tenant_id,id,'qr',1 FROM sales WHERE cash_session_id=$1 AND sale_number>1000`, session)
	for offset, want := range map[string]int{"0": 100, "100": 1} {
		if err := json.Unmarshal(request("GET", path+"/entries"+query+"&method=qr&offset="+offset, "", cashier, 200).Body.Bytes(), &page); err != nil ||
			len(page.Items) != want || page.HasMore != (offset == "0") {
			t.Fatalf("página %s: %d %v %v", offset, len(page.Items), page.HasMore, err)
		}
	}
	request("GET", path+"/entries"+query+"&method=cheque", "", cashier, 400)
	request("GET", path+"/entries"+query, "", cashier, 400)
	request("GET", path+"/entries"+query+"&method=cash&offset=x", "", cashier, 400)
	request("GET", path+"/entries"+query+"&method=cash", "", nil, 401)
	request("GET", path+"/entries"+query+"&method=cash", "", manager, 200)
	request("GET", path+"/entries"+query+"&method=cash", "", otherOwner, 404)
	// A cashier does not see the detail of someone else's session.
	var registerTwo string
	if err := db.QueryRow(ctx, "SELECT id FROM cash_registers WHERE code='CAJA-2'").Scan(&registerTwo); err != nil {
		t.Fatal(err)
	}
	others := readID(post("/api/v1/cash-sessions", "abrir-dos", `{"storeId":"`+one.StoreID+`","registerId":"`+registerTwo+`","openingCash":"0"}`, manager))
	request("GET", "/api/v1/cash-sessions/"+others+"/entries"+query+"&method=cash", "", cashier, 404)
}
