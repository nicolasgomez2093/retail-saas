package httpapi

import (
	"errors"
	"net/http"

	"retail-platform/api/internal/modules/auth"
	"retail-platform/api/internal/modules/payments"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5/pgxpool"
)

func registerPaymentAdjustments(router *gin.RouterGroup, db *pgxpool.Pool, authService *auth.Service) {
	svc := payments.New(db)
	router.GET("/settings/payment-adjustments", authenticated(authService, func(c *gin.Context, actor auth.Identity) {
		result, err := svc.Get(c.Request.Context(), actor)
		respondPaymentAdjustments(c, result, err)
	}))
	router.PUT("/settings/payment-adjustments", authenticated(authService, func(c *gin.Context, actor auth.Identity) {
		var input payments.Adjustments
		if !readAdminJSON(c, &input) {
			return
		}
		result, err := svc.Save(c.Request.Context(), actor, input)
		respondPaymentAdjustments(c, result, err)
	}))
	// Wholesale: cash discount and minimum units. Readable by whoever sells; saved by who manages prices.
	router.GET("/settings/wholesale", authenticated(authService, func(c *gin.Context, actor auth.Identity) {
		result, err := svc.GetWholesale(c.Request.Context(), actor)
		respondWholesale(c, result, err)
	}))
	router.PUT("/settings/wholesale", authenticated(authService, func(c *gin.Context, actor auth.Identity) {
		var input payments.WholesaleSettings
		if !readAdminJSON(c, &input) {
			return
		}
		result, err := svc.SaveWholesale(c.Request.Context(), actor, input)
		respondWholesale(c, result, err)
	}))
}

func respondPaymentAdjustments(c *gin.Context, result payments.Adjustments, err error) {
	if errors.Is(err, payments.ErrInvalid) {
		fail(c, 400, "invalid_request", err.Error())
		return
	}
	if err != nil {
		respondError(c, err)
		return
	}
	c.JSON(http.StatusOK, result)
}

func respondWholesale(c *gin.Context, result payments.WholesaleSettings, err error) {
	if errors.Is(err, payments.ErrWholesaleInvalid) {
		fail(c, 400, "invalid_request", err.Error())
		return
	}
	if err != nil {
		respondError(c, err)
		return
	}
	c.JSON(http.StatusOK, result)
}
