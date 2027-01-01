package httpapi

import (
	"errors"
	"net/http"

	gen "github.com/czllo/event-center/server/internal/httpapi/generated"
	"github.com/czllo/event-center/server/internal/store"
)

// newProblem builds an RFC 9457 Problem body.
func newProblem(status int, typ, title, detail string) gen.Problem {
	p := gen.Problem{Type: statusType(status, typ), Title: title, Status: status, Detail: &detail}
	return p
}

func statusType(status int, typ string) string {
	if typ == "" {
		switch status {
		case 400:
			typ = "bad_request"
		case 401:
			typ = "unauthorized"
		case 403:
			typ = "forbidden"
		case 404:
			typ = "not_found"
		case 409:
			typ = "conflict"
		case 413:
			typ = "payload_too_large"
		case 502:
			typ = "bad_gateway"
		default:
			typ = "internal_error"
		}
	}
	return "about:blank#" + typ
}

func (s *Server) problemFor(err error) (int, gen.Problem) {
	switch {
	case errors.Is(err, store.ErrNotFound):
		return http.StatusNotFound, newProblem(404, "", "Not Found", err.Error())
	case errors.Is(err, store.ErrLeaseConflict):
		return http.StatusConflict, newProblem(409, "lease_conflict", "Lease conflict", err.Error())
	case errors.Is(err, store.ErrInstructionsConflict):
		return http.StatusConflict, newProblem(409, "instructions_conflict", "Instructions conflict", "instructions revision is not current")
	case errors.Is(err, store.ErrConflict):
		return http.StatusConflict, newProblem(409, "", "Conflict", err.Error())
	case errors.Is(err, store.ErrInvalid):
		return http.StatusBadRequest, newProblem(400, "", "Invalid request", err.Error())
	default:
		return http.StatusInternalServerError, newProblem(500, "", "Internal Server Error", "internal error")
	}
}
