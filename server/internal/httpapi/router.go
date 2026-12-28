// Package httpapi wires the Event Center HTTP surface.
package httpapi

import (
	"context"
	"net/http"
	"time"

	"github.com/gin-gonic/gin"
	"go.uber.org/zap"
)

// Dependencies are the collaborators the HTTP layer needs. Nil services are allowed for health-only use in tests.
type Dependencies struct {
	Logger *zap.Logger
	// Ready checks dependencies (PostgreSQL) for GET /readyz; nil means no dependency check is configured (ready).
	Ready func(context.Context) error
}

// NewRouter builds the Gin engine with health endpoints and (once wired) the generated strict server routes.
func NewRouter(deps Dependencies) *gin.Engine {
	gin.SetMode(gin.ReleaseMode)
	r := gin.New()
	r.Use(gin.Recovery())
	if deps.Logger != nil {
		r.Use(requestLogger(deps.Logger))
	}
	r.GET("/healthz", func(c *gin.Context) {
		c.JSON(http.StatusOK, gin.H{"status": "ok"})
	})
	r.GET("/readyz", func(c *gin.Context) {
		if deps.Ready != nil {
			ctx, cancel := context.WithTimeout(c.Request.Context(), 2*time.Second)
			defer cancel()
			if err := deps.Ready(ctx); err != nil {
				writeProblem(c, http.StatusServiceUnavailable, "service_unavailable", "dependency not ready", err.Error())
				return
			}
		}
		c.JSON(http.StatusOK, gin.H{"status": "ok"})
	})
	registerRoutes(r, deps)
	return r
}

func requestLogger(logger *zap.Logger) gin.HandlerFunc {
	return func(c *gin.Context) {
		c.Next()
		logger.Info("http_request",
			zap.String("method", c.Request.Method),
			zap.String("path", c.FullPath()),
			zap.Int("status", c.Writer.Status()),
			zap.String("request_id", c.GetString("request_id")),
		)
	}
}
