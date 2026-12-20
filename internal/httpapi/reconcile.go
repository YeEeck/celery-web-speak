package httpapi

import (
	"context"
	"time"

	"github.com/yeck/celery-web-speak/internal/media"
	"github.com/yeck/celery-web-speak/internal/store"
)

const voiceReconcileTimeout = 5 * time.Second
const voiceEventRefreshDelay = 400 * time.Millisecond

func (s *Server) RunVoiceReconciler(ctx context.Context) {
	interval := s.cfg.VoiceReconcileInterval
	if interval <= 0 {
		return
	}
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			s.reconcileVoiceRooms(ctx, "periodic")
		}
	}
}

func (s *Server) reconcileVoiceRooms(parent context.Context, source string) bool {
	if !s.voiceReconcileMu.TryLock() {
		return false
	}
	defer s.voiceReconcileMu.Unlock()

	ctx, cancel := context.WithTimeout(parent, voiceReconcileTimeout)
	defer cancel()
	channels, err := s.store.ListChannels(ctx)
	if err != nil {
		s.logger.Warn("list voice channels for reconciliation", "source", source, "error", err)
		return true
	}
	validChannels := make(map[int64]struct{})
	for _, channel := range channels {
		if channel.Type == store.ChannelTypeVoice {
			validChannels[channel.ID] = struct{}{}
		}
	}
	affectedGuilds := s.voiceRoomGuildIDs(ctx)
	changed, err := s.media.Refresh(ctx)
	if err != nil {
		s.logger.Warn("reconcile livekit rooms", "source", source, "error", err)
		return true
	}
	pruned, pruneErr := s.media.DeleteRoomsExcept(ctx, validChannels)
	if pruneErr != nil {
		s.logger.Warn("delete orphan livekit rooms", "source", source, "error", pruneErr)
	}
	changed = changed || pruned
	s.addVoiceRoomGuildIDs(ctx, affectedGuilds)
	if !changed {
		return true
	}
	rooms := s.media.VoiceRooms()
	participants := 0
	for _, room := range rooms {
		participants += len(room.Participants)
	}
	s.logger.Info("reconciled livekit rooms", "source", source, "rooms", len(rooms), "participants", participants)
	guildIDs := make([]int64, 0, len(affectedGuilds))
	for guildID := range affectedGuilds {
		guildIDs = append(guildIDs, guildID)
	}
	s.broadcastVoiceRooms(ctx, guildIDs...)
	return true
}

func (s *Server) voiceRoomGuildIDs(ctx context.Context) map[int64]struct{} {
	guildIDs := make(map[int64]struct{})
	s.addVoiceRoomGuildIDs(ctx, guildIDs)
	return guildIDs
}

func (s *Server) addVoiceRoomGuildIDs(ctx context.Context, guildIDs map[int64]struct{}) {
	for _, room := range s.media.VoiceRooms() {
		guildID := room.GuildID
		if guildID == 0 {
			if channel, err := s.store.ChannelByID(ctx, room.ChannelID); err == nil {
				guildID = channel.GuildID
			}
		}
		if guildID > 0 {
			guildIDs[guildID] = struct{}{}
		}
	}
}

func (s *Server) broadcastVoiceRooms(ctx context.Context, affectedGuildIDs ...int64) {
	grouped := make(map[int64][]media.VoiceRoom)
	for _, guildID := range affectedGuildIDs {
		if guildID > 0 {
			grouped[guildID] = make([]media.VoiceRoom, 0)
		}
	}
	for _, room := range s.media.VoiceRooms() {
		guildID := room.GuildID
		if guildID == 0 {
			if channel, err := s.store.ChannelByID(ctx, room.ChannelID); err == nil {
				guildID = channel.GuildID
			}
		}
		if guildID > 0 {
			grouped[guildID] = append(grouped[guildID], room)
		}
	}
	for guildID, rooms := range grouped {
		s.hub.BroadcastGuild(guildID, "voice_rooms", rooms)
	}
}

func (s *Server) scheduleVoiceRoomRefresh(source string) {
	s.voiceRefreshMu.Lock()
	if s.voiceRefreshScheduled {
		s.voiceRefreshMu.Unlock()
		return
	}
	s.voiceRefreshScheduled = true
	s.voiceRefreshMu.Unlock()

	time.AfterFunc(voiceEventRefreshDelay, func() {
		s.voiceRefreshMu.Lock()
		s.voiceRefreshScheduled = false
		s.voiceRefreshMu.Unlock()
		if !s.reconcileVoiceRooms(context.Background(), source) {
			s.scheduleVoiceRoomRefresh(source)
		}
	})
}
