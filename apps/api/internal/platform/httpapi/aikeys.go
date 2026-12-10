package httpapi

import (
	"context"
	"errors"
	"net/http"

	"retail-platform/api/internal/modules/aikeys"
	"retail-platform/api/internal/modules/auth"
	"retail-platform/api/internal/modules/purchases"

	"github.com/gin-gonic/gin"
)

// invoiceReaders uses the commerce's own key when it has one, and the server's Claude key otherwise.
func invoiceReaders(keys aikeys.Service, serverKey string) purchases.ReaderSource {
	var server purchases.InvoiceReader
	if serverKey != "" {
		server = purchases.NewClaudeInvoiceReader(serverKey)
	}
	return func(ctx context.Context, tenantID string) (purchases.InvoiceReader, error) {
		provider, key, ok, err := keys.Resolve(ctx, tenantID)
		if err != nil {
			return nil, err
		}
		if ok {
			return purchases.ReaderFor(provider, key), nil
		}
		return server, nil
	}
}

func registerAIKey(router *gin.RouterGroup, authService *auth.Service, keys aikeys.Service) {
	router.GET("/settings/ai-key", authenticated(authService, func(c *gin.Context, actor auth.Identity) {
		result, err := keys.Get(c.Request.Context(), actor)
		respondAIKey(c, result, err)
	}))
	router.PUT("/settings/ai-key", authenticated(authService, func(c *gin.Context, actor auth.Identity) {
		var input struct {
			Provider string `json:"provider"`
			Key      string `json:"key"`
		}
		if !readAdminJSON(c, &input) {
			return
		}
		result, err := keys.Save(c.Request.Context(), actor, input.Provider, input.Key)
		respondAIKey(c, result, err)
	}))
	router.DELETE("/settings/ai-key", authenticated(authService, func(c *gin.Context, actor auth.Identity) {
		result, err := keys.Remove(c.Request.Context(), actor)
		respondAIKey(c, result, err)
	}))
}

func respondAIKey(c *gin.Context, result aikeys.Settings, err error) {
	switch {
	case err == nil:
		c.JSON(http.StatusOK, result)
	case errors.Is(err, aikeys.ErrProvider), errors.Is(err, aikeys.ErrKeyShape):
		fail(c, 400, "invalid_request", err.Error())
	case errors.Is(err, aikeys.ErrKeyRejected):
		fail(c, 422, "ai_key_rejected", err.Error())
	case errors.Is(err, aikeys.ErrKeyUnchecked):
		fail(c, 502, "ai_key_unchecked", aikeys.ErrKeyUnchecked.Error())
	case errors.Is(err, aikeys.ErrNoSecrets):
		fail(c, 503, "ai_key_storage_off", err.Error())
	default:
		respondError(c, err)
	}
}
