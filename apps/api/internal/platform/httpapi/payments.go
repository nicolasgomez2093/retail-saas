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
