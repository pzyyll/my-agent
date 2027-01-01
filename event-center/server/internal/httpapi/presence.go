package httpapi

import (
	"context"
	"time"

	"github.com/google/uuid"
	"go.uber.org/zap"
)

// presenceInterval is how often a waiting long poll refreshes its consumer's last-seen time. It matches the SSE
// heartbeat, so both transports stay well inside the store's online window.
const presenceInterval = defaultHeartbeatInterval

// touchConsumer records client activity for a consumer. Presence is informational: a failed write is logged and never
// interrupts delivery.
func (s *Server) touchConsumer(ctx context.Context, consumerID uuid.UUID) {
	tctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	if err := s.store.TouchConsumer(tctx, consumerID); err != nil && ctx.Err() == nil && s.log != nil {
		s.log.Warn("consumer_presence_update_failed", zap.Error(err))
	}
}
