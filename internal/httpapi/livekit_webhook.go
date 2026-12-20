package httpapi

import (
	"context"
	"net/http"
	"time"

	"github.com/yeck/celery-web-speak/internal/media"
)

func (s *Server) handleLiveKitWebhook(w http.ResponseWriter, r *http.Request) {
	event, err := s.media.ReceiveWebhook(r)
	if err != nil {
		s.logger.Warn("reject livekit webhook", "error", err)
		writeError(w, http.StatusUnauthorized, "invalid_webhook", "Webhook 签名无效")
		return
	}
	ctx, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), 3*time.Second)
	changed := s.media.ApplyWebhook(ctx, event)
	cancel()
	if changed {
		if guildID, _, ok := media.ParseGuildRoomName(event.GetRoom().GetName()); ok {
			broadcastCtx, broadcastCancel := context.WithTimeout(context.WithoutCancel(r.Context()), 3*time.Second)
			s.broadcastVoiceRooms(broadcastCtx, guildID)
			broadcastCancel()
		}
	}
	w.WriteHeader(http.StatusNoContent)
}
