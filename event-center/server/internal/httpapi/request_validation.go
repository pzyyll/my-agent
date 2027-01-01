package httpapi

import (
	"net/http"

	"github.com/getkin/kin-openapi/openapi3filter"
	"github.com/gin-gonic/gin"
	ginmiddleware "github.com/oapi-codegen/gin-middleware"

	"github.com/czllo/event-center/server/internal/config"
	gen "github.com/czllo/event-center/server/internal/httpapi/generated"
)

// newRequestValidationMiddleware enforces the OpenAPI contract at runtime with kin-openapi. It runs after
// authentication and per-key rate limiting, so unauthenticated API requests still receive 401 before schema details
// are disclosed. The raw body is preserved for webhook HMAC verification and for idempotency hashing. Existing API
// endpoints honor RequestValidationEnabled; the independent receiver surface is always validated because it issues
// credentials and grants limited self-management, so an empty or unknown-field body must never skip required fields.
func newRequestValidationMiddleware(cfg config.Config) gin.HandlerFunc {
	swagger, err := gen.GetSwagger()
	if err != nil {
		panic("event-center: embedded OpenAPI contract is unreadable: " + err.Error())
	}
	validate := ginmiddleware.OapiRequestValidatorWithOptions(swagger, &ginmiddleware.Options{
		SilenceServersWarning: true,
		DiscardValidatedValue: true,
		Options: openapi3filter.Options{
			// Bearer authentication and scopes are enforced by authMiddleware before this validator runs.
			AuthenticationFunc: openapi3filter.NoopAuthenticationFunc,
		},
		ErrorHandler: func(c *gin.Context, message string, status int) {
			if status < 400 || status > 599 {
				status = http.StatusBadRequest
			}
			title := "Invalid Request"
			if status == http.StatusNotFound {
				title = "Not Found"
			}
			// Receiver validation errors must never echo submitted codes or tokens.
			if isReceiverPath(c.Request.URL.Path) && status == http.StatusBadRequest {
				message = "invalid request"
			}
			writeProblem(c, status, "invalid_request", title, message)
		},
	})
	return func(c *gin.Context) {
		// Global middleware also runs for NoRoute. Leave unknown paths to Gin's normal 404 handling.
		// /mcp is an MCP JSON-RPC endpoint with its own schema validation, not a REST route.
		if c.FullPath() == "" || isMCPPath(c.Request.URL.Path) {
			c.Next()
			return
		}
		if !cfg.RequestValidationEnabled && !isReceiverPath(c.Request.URL.Path) {
			c.Next()
			return
		}
		validate(c)
	}
}
