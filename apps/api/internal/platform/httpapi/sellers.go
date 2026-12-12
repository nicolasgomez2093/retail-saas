package httpapi

import (
	"errors"
	"io"
	"net/http"

	"retail-platform/api/internal/modules/auth"
	"retail-platform/api/internal/modules/sellers"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5/pgxpool"
)

func registerSellers(router *gin.RouterGroup, db *pgxpool.Pool, authService *auth.Service) {
	svc := sellers.New(db)
	router.GET("/sellers", authenticated(authService, func(c *gin.Context, actor auth.Identity) {
		result, err := svc.List(c.Request.Context(), actor)
		respondSeller(c, http.StatusOK, result, err)
	}))
	router.POST("/sellers", authenticated(authService, func(c *gin.Context, actor auth.Identity) {
		var input struct {
			Name string `json:"name"`
		}
		if !readAdminJSON(c, &input) {
			return
		}
		result, err := svc.Create(c.Request.Context(), actor, input.Name)
		respondSeller(c, http.StatusCreated, result, err)
	}))
	router.PATCH("/sellers/:id", authenticated(authService, func(c *gin.Context, actor auth.Identity) {
		var input sellers.Changes
		if !readAdminJSON(c, &input) {
			return
		}
		result, err := svc.Update(c.Request.Context(), actor, c.Param("id"), input)
		respondSeller(c, http.StatusOK, result, err)
	}))
	router.PUT("/settings/seller-commission", authenticated(authService, func(c *gin.Context, actor auth.Identity) {
		var input struct {
			Percent string `json:"percent"`
		}
		if !readAdminJSON(c, &input) {
			return
		}
		percent, err := svc.SetDefaultPercent(c.Request.Context(), actor, input.Percent)
		respondSeller(c, http.StatusOK, gin.H{"percent": percent}, err)
	}))
	router.GET("/seller-commissions", authenticated(authService, func(c *gin.Context, actor auth.Identity) {
		result, err := svc.Commissions(c.Request.Context(), actor, c.Query("from_date"), c.Query("to_date"))
		respondSeller(c, http.StatusOK, result, err)
	}))
	router.GET("/sellers/:id/commissions", authenticated(authService, func(c *gin.Context, actor auth.Identity) {
		result, err := svc.SellerCommissions(c.Request.Context(), actor, c.Param("id"), c.Query("from_date"), c.Query("to_date"))
		respondSeller(c, http.StatusOK, result, err)
	}))
	router.GET("/sellers/:id/commissions/csv", authenticated(authService, func(c *gin.Context, actor auth.Identity) {
		downloadCSV(c, "comisiones-"+c.Query("from_date")+"-"+c.Query("to_date")+".csv", func(output io.Writer) error {
			return svc.ExportSellerCSV(c.Request.Context(), actor, c.Param("id"), c.Query("from_date"), c.Query("to_date"), output)
		}, func(err error) { respondSeller(c, 0, nil, err) })
	}))
	router.GET("/sellers/:id/settlements", authenticated(authService, func(c *gin.Context, actor auth.Identity) {
		result, err := svc.Settlements(c.Request.Context(), actor, c.Param("id"))
		respondSeller(c, http.StatusOK, gin.H{"items": result}, err)
	}))
	router.POST("/sellers/:id/settlements", authenticated(authService, func(c *gin.Context, actor auth.Identity) {
		var input struct {
			FromDate string `json:"fromDate"`
			ToDate   string `json:"toDate"`
			Note     string `json:"note"`
		}
		if !readAdminJSON(c, &input) {
			return
		}
		result, err := svc.Settle(c.Request.Context(), actor, c.Param("id"), input.FromDate, input.ToDate, input.Note)
		respondSeller(c, http.StatusCreated, result, err)
	}))
	router.DELETE("/sellers/:id/settlements/:settlementId", authenticated(authService, func(c *gin.Context, actor auth.Identity) {
		err := svc.Unsettle(c.Request.Context(), actor, c.Param("id"), c.Param("settlementId"))
		if err == nil {
			c.Status(http.StatusNoContent)
			return
		}
		respondSeller(c, 0, nil, err)
	}))
}

func respondSeller(c *gin.Context, status int, result any, err error) {
	switch {
	case err == nil:
		c.JSON(status, result)
	case errors.Is(err, sellers.ErrName), errors.Is(err, sellers.ErrInvalid), errors.Is(err, sellers.ErrPercent),
		errors.Is(err, sellers.ErrPeriod), errors.Is(err, sellers.ErrNote):
		fail(c, 400, "invalid_request", err.Error())
	case errors.Is(err, sellers.ErrNotFound):
		fail(c, 404, "not_found", err.Error())
	case errors.Is(err, sellers.ErrDuplicate):
		fail(c, 409, "seller_duplicate", err.Error())
	case errors.Is(err, sellers.ErrSettled):
		fail(c, 409, "seller_period_settled", err.Error())
	case errors.Is(err, sellers.ErrLimit):
		fail(c, 409, "seller_limit", err.Error())
	default:
		respondError(c, err)
	}
}
