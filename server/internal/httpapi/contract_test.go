package httpapi

import (
	"context"
	"testing"

	"github.com/getkin/kin-openapi/openapi3"

	"github.com/czllo/event-center/server/internal/httpapi/generated"
)

func TestOpenAPIContractValid(t *testing.T) {
	swagger, err := generated.GetSwagger()
	if err != nil {
		t.Fatalf("embedded swagger: %v", err)
	}
	if err := swagger.Validate(context.Background()); err != nil {
		t.Fatalf("OpenAPI contract is invalid: %v", err)
	}
	paths := 0
	for _, item := range swagger.Paths.Map() {
		for range item.Operations() {
			paths++
		}
	}
	if paths < 20 {
		t.Fatalf("expected the full V0.1 contract, found %d operations", paths)
	}
	var _ *openapi3.T = swagger
}
