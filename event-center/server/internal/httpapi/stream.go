package httpapi

import (
	"context"
	"errors"
	"io"
	"net/http"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"

	gen "github.com/czllo/event-center/server/internal/httpapi/generated"
)

const (
	sseWriteTimeout   = 10 * time.Second
	sseOpeningFrame   = ": connected\n\n"
	sseHeartbeatFrame = ": ping\n\n"
	sseHintFrame      = "event: delivery.available\ndata: {}\n\n"
)

// StreamDeliveries implements GET /api/v1/deliveries/stream.
func (s *Server) StreamDeliveries(ctx context.Context, req gen.StreamDeliveriesRequestObject) (gen.StreamDeliveriesResponseObject, error) {
	consumerID := uuid.UUID(req.Params.ConsumerId)
	if errProb := s.checkConsumer(ctx, consumerID); errProb != nil {
		if errProb.Status == 400 {
			return gen.StreamDeliveries400ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: gen.ProblemApplicationProblemPlusJSONResponse(*errProb)}, nil
		}
		return gen.StreamDeliveries403ApplicationProblemPlusJSONResponse(*errProb), nil
	}
	principal, _ := principalFromCtx(ctx)
	if s.hub == nil {
		p := newProblem(503, "service_unavailable", "Service Unavailable", ErrStreamUnavailable.Error())
		return gen.StreamDeliveries503ApplicationProblemPlusJSONResponse(p), nil
	}
	sub, err := s.hub.Subscribe(consumerID)
	if err != nil {
		if errors.Is(err, ErrStreamLimit) {
			p := newProblem(429, "too_many_streams", "Too Many Requests", err.Error())
			return gen.StreamDeliveries429ApplicationProblemPlusJSONResponse(p), nil
		}
		p := newProblem(503, "service_unavailable", "Service Unavailable", ErrStreamUnavailable.Error())
		return gen.StreamDeliveries503ApplicationProblemPlusJSONResponse(p), nil
	}
	return sseStreamResponse{
		ctx:        requestContextFrom(ctx),
		keyID:      principal.KeyID,
		consumerID: consumerID,
		sub:        sub,
		touch:      s.touchConsumer,
	}, nil
}

func requestContextFrom(ctx context.Context) context.Context {
	if gc, ok := ctx.(*gin.Context); ok && gc.Request != nil {
		return gc.Request.Context()
	}
	return ctx
}

type sseStreamResponse struct {
	ctx        context.Context
	keyID      uuid.UUID
	consumerID uuid.UUID
	sub        *StreamSub
	touch      func(context.Context, uuid.UUID)
}

func (r sseStreamResponse) VisitStreamDeliveriesResponse(w http.ResponseWriter) error {
	defer r.sub.Unsubscribe()
	flusher, ok := w.(http.Flusher)
	if !ok {
		return io.ErrUnexpectedEOF
	}
	h := w.Header()
	h.Set("Content-Type", "text/event-stream")
	h.Set("Cache-Control", "no-store, no-transform")
	h.Set("X-Accel-Buffering", "no")
	w.WriteHeader(http.StatusOK)

	writeTimeout := r.sub.hub.writeTimeout
	if err := writeSSEFrame(w, flusher, sseOpeningFrame, writeTimeout); err != nil {
		return nil
	}
	r.sub.touchWith(r.ctx, r.touch)
	hb := time.NewTicker(r.sub.HeartbeatInterval())
	defer hb.Stop()
	for {
		select {
		case <-r.ctx.Done():
			return nil
		case <-r.sub.Closed():
			return nil
		case <-r.sub.Hints():
			vctx, cancel := context.WithTimeout(r.ctx, 3*time.Second)
			allowed, err := r.sub.hub.allowKey(vctx, r.keyID, r.consumerID)
			cancel()
			if err != nil || !allowed {
				return nil
			}
			if err := writeSSEFrame(w, flusher, sseHintFrame, writeTimeout); err != nil {
				return nil
			}
			r.sub.hub.RecordHintSent()
		case <-hb.C:
			if err := writeSSEFrame(w, flusher, sseHeartbeatFrame, writeTimeout); err != nil {
				return nil
			}
			r.sub.touchWith(r.ctx, r.touch)
		}
	}
}

// receiverSSEStreamResponse streams delivery.available hints to a paired receiver connection. It re-checks the
// connection before every hint and before every heartbeat, so a revoked or disabled binding closes the stream at the
// next hint or at the latest within one heartbeat.
type receiverSSEStreamResponse struct {
	ctx          context.Context
	connectionID uuid.UUID
	sub          *StreamSub
	check        func(context.Context, uuid.UUID) error
	touch        func(context.Context, uuid.UUID)
}

func (r receiverSSEStreamResponse) VisitStreamReceiverResponse(w http.ResponseWriter) error {
	defer r.sub.Unsubscribe()
	flusher, ok := w.(http.Flusher)
	if !ok {
		return io.ErrUnexpectedEOF
	}
	h := w.Header()
	h.Set("Content-Type", "text/event-stream")
	h.Set("Cache-Control", "no-store, no-transform")
	h.Set("X-Accel-Buffering", "no")
	w.WriteHeader(http.StatusOK)

	writeTimeout := r.sub.hub.writeTimeout
	if err := writeSSEFrame(w, flusher, sseOpeningFrame, writeTimeout); err != nil {
		return nil
	}
	r.sub.touchWith(r.ctx, r.touch)
	active := func() bool {
		vctx, cancel := context.WithTimeout(r.ctx, 3*time.Second)
		defer cancel()
		return r.check(vctx, r.connectionID) == nil
	}
	hb := time.NewTicker(r.sub.HeartbeatInterval())
	defer hb.Stop()
	for {
		select {
		case <-r.ctx.Done():
			return nil
		case <-r.sub.Closed():
			return nil
		case <-r.sub.Hints():
			if !active() {
				return nil
			}
			if err := writeSSEFrame(w, flusher, sseHintFrame, writeTimeout); err != nil {
				return nil
			}
			r.sub.hub.RecordHintSent()
		case <-hb.C:
			if !active() {
				return nil
			}
			if err := writeSSEFrame(w, flusher, sseHeartbeatFrame, writeTimeout); err != nil {
				return nil
			}
			r.sub.touchWith(r.ctx, r.touch)
		}
	}
}

// touchWith records the stream's consumer as seen after a frame reached the client.
func (sub *StreamSub) touchWith(ctx context.Context, touch func(context.Context, uuid.UUID)) {
	if touch != nil {
		touch(ctx, sub.consumerID)
	}
}

func writeSSEFrame(w http.ResponseWriter, flusher http.Flusher, frame string, timeout time.Duration) error {
	rc := http.NewResponseController(w)
	if timeout > 0 {
		_ = rc.SetWriteDeadline(time.Now().Add(timeout))
		defer func() { _ = rc.SetWriteDeadline(time.Time{}) }()
	}
	if _, err := io.WriteString(w, frame); err != nil {
		return err
	}
	flusher.Flush()
	return nil
}
