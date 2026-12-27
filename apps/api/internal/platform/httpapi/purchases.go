package httpapi

import (
	"errors"
	"io"
	"net/http"
	"strconv"
	"strings"

	"retail-platform/api/internal/modules/aikeys"
	"retail-platform/api/internal/modules/auth"
	"retail-platform/api/internal/modules/inventory"
	"retail-platform/api/internal/modules/purchases"
	"retail-platform/api/internal/platform/config"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5/pgxpool"
)

func registerPurchases(router *gin.RouterGroup, db *pgxpool.Pool, authService *auth.Service, cfg config.Config) {
	service := purchases.New(db)
	keys, err := aikeys.New(db, cfg.SecretsKey, cfg.AnthropicAPIKey != "", purchases.CheckKey)
	if err != nil {
		panic(err) // SECRETS_KEY was already validated as 32 bytes.
	}
	registerAIKey(router, authService, keys)
	registerInvoiceScan(router, authService, purchases.NewInvoiceScanner(service, invoiceReaders(keys, cfg.AnthropicAPIKey)))
	router.GET("/purchase-orders", authenticated(authService, func(c *gin.Context, actor auth.Identity) {
		limit, limitErr := strconv.Atoi(c.DefaultQuery("limit", "25"))
		offset, offsetErr := strconv.Atoi(c.DefaultQuery("offset", "0"))
		if limitErr != nil || offsetErr != nil {
			respondPurchase(c, 0, nil, purchases.ErrInvalid)
			return
		}
		filter := purchaseOrderFilter(c)
		filter.Limit, filter.Offset = limit, offset
		result, err := service.List(c.Request.Context(), actor, c.Query("store_id"), filter)
		respondPurchase(c, http.StatusOK, result, err)
	}))
	router.GET("/reports/purchases", authenticated(authService, func(c *gin.Context, actor auth.Identity) {
		limit, limitErr := strconv.Atoi(c.DefaultQuery("limit", "20"))
		offset, offsetErr := strconv.Atoi(c.DefaultQuery("offset", "0"))
		if limitErr != nil || offsetErr != nil {
			respondPurchase(c, 0, nil, purchases.ErrInvalid)
			return
		}
		result, err := service.Report(c.Request.Context(), actor, c.Query("store_id"), purchases.ReportFilter{
			FromDate: c.Query("from_date"), ToDate: c.Query("to_date"), Limit: limit, Offset: offset,
		})
		respondPurchase(c, http.StatusOK, result, err)
	}))
	router.POST("/purchase-orders", authenticated(authService, func(c *gin.Context, actor auth.Identity) {
		var input purchases.OrderInput
		if readAdminJSON(c, &input) {
			result, err := service.Create(c.Request.Context(), actor, c.GetHeader("Idempotency-Key"), input)
			respondPurchase(c, http.StatusCreated, result, err)
		}
	}))
	router.GET("/purchase-orders/csv", authenticated(authService, func(c *gin.Context, actor auth.Identity) {
		downloadCSV(c, "ordenes-de-compra.csv", func(output io.Writer) error {
			return service.ExportOrdersCSV(c.Request.Context(), actor, c.Query("store_id"), purchaseOrderFilter(c), output)
		}, func(err error) { respondPurchase(c, 0, nil, err) })
	}))
	router.GET("/purchase-orders/:id", authenticated(authService, func(c *gin.Context, actor auth.Identity) {
		result, err := service.Get(c.Request.Context(), actor, c.Query("store_id"), c.Param("id"))
		respondPurchase(c, http.StatusOK, result, err)
	}))
	router.POST("/purchase-orders/:id/cancel", authenticated(authService, func(c *gin.Context, actor auth.Identity) {
		var input purchases.CancelInput
		if readAdminJSON(c, &input) {
			result, err := service.Cancel(c.Request.Context(), actor, c.Param("id"), input)
			respondPurchase(c, http.StatusOK, result, err)
		}
	}))
	router.POST("/purchase-orders/:id/receipts", authenticated(authService, func(c *gin.Context, actor auth.Identity) {
		var input purchases.ReceiptInput
		if readAdminJSON(c, &input) {
			result, err := service.Receive(c.Request.Context(), actor, c.Param("id"), c.GetHeader("Idempotency-Key"), input)
			respondPurchase(c, http.StatusCreated, result, err)
		}
	}))
	router.POST("/purchase-orders/:id/payments", authenticated(authService, func(c *gin.Context, actor auth.Identity) {
		var input purchases.PaymentInput
		if readAdminJSON(c, &input) {
			result, err := service.RegisterPayment(c.Request.Context(), actor, c.Param("id"), c.GetHeader("Idempotency-Key"), input)
			respondPurchase(c, http.StatusCreated, result, err)
		}
	}))
	router.POST("/purchase-orders/:id/payments/:paymentId/void", authenticated(authService, func(c *gin.Context, actor auth.Identity) {
		var input purchases.VoidPaymentInput
		if readAdminJSON(c, &input) {
			result, err := service.VoidPayment(c.Request.Context(), actor, c.Param("id"), c.Param("paymentId"), input)
			respondPurchase(c, http.StatusOK, result, err)
		}
	}))
	router.GET("/supplier-accounts", authenticated(authService, func(c *gin.Context, actor auth.Identity) {
		result, err := service.SupplierBalances(c.Request.Context(), actor, c.Query("store_id"))
		respondPurchase(c, http.StatusOK, gin.H{"items": result}, err)
	}))
	router.GET("/supplier-accounts/:id", authenticated(authService, func(c *gin.Context, actor auth.Identity) {
		result, err := service.SupplierAccount(c.Request.Context(), actor, c.Query("store_id"), c.Param("id"))
		respondPurchase(c, http.StatusOK, result, err)
	}))
	router.POST("/supplier-accounts/:id/payments", authenticated(authService, func(c *gin.Context, actor auth.Identity) {
		var input purchases.AccountPaymentInput
		if readAdminJSON(c, &input) {
			result, err := service.PaySupplier(c.Request.Context(), actor, c.Param("id"), c.GetHeader("Idempotency-Key"), input)
			respondPurchase(c, http.StatusCreated, result, err)
		}
	}))
	router.POST("/supplier-accounts/:id/payments/:paymentId/void", authenticated(authService, func(c *gin.Context, actor auth.Identity) {
		var input purchases.VoidAccountPaymentInput
		if readAdminJSON(c, &input) {
			result, err := service.VoidSupplierPayment(c.Request.Context(), actor, c.Param("id"), c.Param("paymentId"), input)
			respondPurchase(c, http.StatusOK, result, err)
		}
	}))
	router.GET("/purchase-orders/:id/receipts", authenticated(authService, func(c *gin.Context, actor auth.Identity) {
		limit, limitErr := strconv.Atoi(c.DefaultQuery("limit", "25"))
		offset, offsetErr := strconv.Atoi(c.DefaultQuery("offset", "0"))
		if limitErr != nil || offsetErr != nil {
			respondPurchase(c, 0, nil, purchases.ErrReceiptInvalid)
			return
		}
		result, err := service.Receipts(c.Request.Context(), actor, c.Query("store_id"), c.Param("id"), limit, offset)
		respondPurchase(c, http.StatusOK, result, err)
	}))
	router.GET("/purchase-orders/:id/receipts/csv", authenticated(authService, func(c *gin.Context, actor auth.Identity) {
		downloadCSV(c, "recepciones-de-compra.csv", func(output io.Writer) error {
			return service.ExportReceiptsCSV(c.Request.Context(), actor, c.Query("store_id"), c.Param("id"), output)
		}, func(err error) { respondPurchase(c, 0, nil, err) })
	}))
}

func purchaseOrderFilter(c *gin.Context) purchases.ListFilter {
	return purchases.ListFilter{SupplierID: c.Query("supplier_id"), Status: c.Query("status"), Payment: c.Query("payment"), Query: c.Query("q"),
		FromDate: c.Query("from_date"), ToDate: c.Query("to_date")}
}

func registerInvoiceScan(router *gin.RouterGroup, authService *auth.Service, scanner purchases.InvoiceScanner) {
	router.GET("/purchase-orders/invoice-scan", authenticated(authService, func(c *gin.Context, actor auth.Identity) {
		enabled, err := scanner.Enabled(c.Request.Context(), actor)
		respondPurchase(c, http.StatusOK, gin.H{"enabled": enabled}, err)
	}))
	// The photo is the raw request body; nothing is stored, the result is a proposal to review.
	router.POST("/purchase-orders/invoice-scan", authenticated(authService, func(c *gin.Context, actor auth.Identity) {
		mediaType := strings.TrimSpace(strings.Split(c.GetHeader("Content-Type"), ";")[0])
		body, err := io.ReadAll(io.LimitReader(c.Request.Body, purchases.MaxInvoiceImage+1))
		if err != nil {
			respondPurchase(c, 0, nil, purchases.ErrInvoiceImage)
			return
		}
		result, err := scanner.Scan(c.Request.Context(), actor, c.Query("store_id"), mediaType, body)
		respondPurchase(c, http.StatusOK, result, err)
	}))
}

func respondPurchase(c *gin.Context, status int, result any, err error) {
	switch {
	case err == nil:
		c.JSON(status, result)
	case errors.Is(err, purchases.ErrInvoiceReadingOff):
		fail(c, 503, "invoice_reading_off", err.Error())
	case errors.Is(err, purchases.ErrInvoiceImage):
		fail(c, 415, "invoice_image", err.Error())
	case errors.Is(err, purchases.ErrInvoiceUnreadable):
		fail(c, 422, "invoice_unreadable", err.Error())
	case errors.Is(err, purchases.ErrReaderBusy):
		fail(c, 503, "ai_busy", purchases.ErrReaderBusy.Error())
	case errors.Is(err, purchases.ErrReaderQuota):
		fail(c, 429, "ai_quota", err.Error())
	case errors.Is(err, aikeys.ErrKeyRejected), errors.Is(err, aikeys.ErrKeyLost):
		fail(c, 503, "ai_key_rejected", err.Error())
	case errors.Is(err, purchases.ErrInvalid), errors.Is(err, purchases.ErrReceiptInvalid):
		fail(c, 400, "invalid_request", err.Error())
	case errors.Is(err, purchases.ErrNotFound):
		fail(c, 404, "not_found", err.Error())
	case errors.Is(err, purchases.ErrSupplier):
		fail(c, 409, "purchase_supplier_unavailable", err.Error())
	case errors.Is(err, purchases.ErrVariant):
		fail(c, 409, "purchase_variant_unavailable", err.Error())
	case errors.Is(err, purchases.ErrReceiptLocation):
		fail(c, 409, "purchase_receipt_location", err.Error())
	case errors.Is(err, purchases.ErrReceiptQuantity):
		fail(c, 409, "purchase_receipt_quantity", err.Error())
	case errors.Is(err, inventory.ErrBalance):
		fail(c, 409, "inventory_balance_conflict", err.Error())
	case errors.Is(err, purchases.ErrClosed):
		fail(c, 409, "purchase_order_closed", err.Error())
	case errors.Is(err, purchases.ErrPaymentExceeds):
		fail(c, 409, "purchase_payment_exceeds", err.Error())
	case errors.Is(err, purchases.ErrPaymentPart):
		fail(c, 409, "purchase_payment_part", err.Error())
	case errors.Is(err, purchases.ErrAccountChanged):
		fail(c, 409, "supplier_account_changed", err.Error())
	case errors.Is(err, purchases.ErrLeftover):
		fail(c, 409, "supplier_payment_leftover", err.Error())
	case errors.Is(err, purchases.ErrSettlement):
		fail(c, 409, "supplier_settlement_exceeds", err.Error())
	case errors.Is(err, purchases.ErrCreditExceeds):
		fail(c, 409, "supplier_credit_exceeds", err.Error())
	case errors.Is(err, purchases.ErrCreditUsed):
		fail(c, 409, "supplier_credit_used", err.Error())
	case errors.Is(err, purchases.ErrKey):
		fail(c, 409, "idempotency_conflict", err.Error())
	default:
		respondError(c, err)
	}
}
