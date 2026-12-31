package media

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/livekit/protocol/auth"
	"github.com/livekit/protocol/livekit"
	"github.com/livekit/protocol/webhook"
	lksdk "github.com/livekit/server-sdk-go/v2"
	"github.com/yeck/celery-web-speak/internal/store"
)

const (
	DeafenedAttribute        = "deafened"
	VoiceGenerationAttribute = "voice_generation"
	voiceTokenTTL            = 15 * time.Minute
	revocationGraceTTL       = 2 * time.Minute
	callRingTimeout          = 30 * time.Second
)

var ErrParticipantNotInVoiceChannel = errors.New("participant is not connected to voice channel")

type roomService interface {
	ListRooms(context.Context, *livekit.ListRoomsRequest) (*livekit.ListRoomsResponse, error)
	DeleteRoom(context.Context, *livekit.DeleteRoomRequest) (*livekit.DeleteRoomResponse, error)
	ListParticipants(context.Context, *livekit.ListParticipantsRequest) (*livekit.ListParticipantsResponse, error)
	RemoveParticipant(context.Context, *livekit.RoomParticipantIdentity) (*livekit.RemoveParticipantResponse, error)
	UpdateParticipant(context.Context, *livekit.UpdateParticipantRequest) (*livekit.ParticipantInfo, error)
}

type voiceTarget struct {
	ChannelID  int64
	GuildID    int64
	RoomName   string
	Generation uint64
	ExpiresAt  time.Time
}

type Service struct {
	apiKey         string
	apiSecret      string
	publicURL      string
	room           roomService
	keyProvider    auth.KeyProvider
	mu             sync.RWMutex
	rooms          map[int64]map[int64]VoiceParticipant
	channelGuilds  map[int64]int64
	targets        map[int64]voiceTarget
	callTargets    map[int64]callTarget
	calls          map[int64]*call
	revision       uint64
	generation     uint64
	callGeneration int64
	now            func() time.Time
	schedule       func(time.Duration, func())
	callSignaler   CallSignaler
	logger         *slog.Logger
	voiceTime      VoiceTimeAccumulator
	voiceTimeMu    sync.Mutex
	lastVoiceFlush time.Time
}

type JoinCredentials struct {
	URL        string `json:"url"`
	Token      string `json:"token"`
	RoomName   string `json:"roomName"`
	ChannelID  int64  `json:"channelId"`
	Generation string `json:"generation,omitempty"`
}

type VoiceParticipant struct {
	UserID     int64  `json:"userId"`
	Identity   string `json:"identity"`
	Name       string `json:"name"`
	JoinedAt   int64  `json:"joinedAt"`
	Generation uint64 `json:"-"`
}

type VoiceRoom struct {
	GuildID      int64              `json:"guildId,omitempty"`
	ChannelID    int64              `json:"channelId"`
	Participants []VoiceParticipant `json:"participants"`
}

func New(url, publicURL, apiKey, apiSecret string) *Service {
	return &Service{
		apiKey:        apiKey,
		apiSecret:     apiSecret,
		publicURL:     publicURL,
		room:          lksdk.NewRoomServiceClient(url, apiKey, apiSecret),
		keyProvider:   auth.NewSimpleKeyProvider(apiKey, apiSecret),
		rooms:         make(map[int64]map[int64]VoiceParticipant),
		channelGuilds: make(map[int64]int64),
		targets:       make(map[int64]voiceTarget),
		callTargets:   make(map[int64]callTarget),
		calls:         make(map[int64]*call),
		now:           time.Now,
		schedule: func(delay time.Duration, fn func()) {
			time.AfterFunc(delay, fn)
		},
	}
}

func (s *Service) SetLogger(logger *slog.Logger) {
	s.logger = logger
}

type participantRemoval struct {
	reason                string
	room                  string
	identity              string
	userID                int64
	targetChannel         int64
	targetGeneration      uint64
	participantGeneration uint64
}

func (s *Service) removeParticipant(ctx context.Context, req participantRemoval) error {
	_, err := s.room.RemoveParticipant(ctx, &livekit.RoomParticipantIdentity{
		Room:     req.room,
		Identity: req.identity,
	})
	if s.logger != nil {
		attrs := []any{
			"reason", req.reason,
			"room", req.room,
			"identity", req.identity,
			"target_channel", req.targetChannel,
			"target_generation", req.targetGeneration,
			"participant_generation", req.participantGeneration,
		}
		if err != nil {
			s.logger.Warn("remove livekit participant failed", append(attrs, "error", err)...)
		} else {
			s.logger.Info("removed livekit participant", attrs...)
		}
	}
	return err
}

func Identity(userID int64) string { return "user-" + strconv.FormatInt(userID, 10) }

func GuildRoomName(guildID, channelID int64) string {
	return "guild-" + strconv.FormatInt(guildID, 10) + "-channel-" + strconv.FormatInt(channelID, 10)
}

func parseLegacyRoomName(name string) (int64, bool) {
	id, err := strconv.ParseInt(strings.TrimPrefix(name, "channel-"), 10, 64)
	return id, strings.HasPrefix(name, "channel-") && err == nil && id > 0
}

func ParseGuildRoomName(name string) (int64, int64, bool) {
	parts := strings.Split(name, "-")
	if len(parts) != 4 || parts[0] != "guild" || parts[2] != "channel" {
		return 0, 0, false
	}
	guildID, guildErr := strconv.ParseInt(parts[1], 10, 64)
	channelID, channelErr := strconv.ParseInt(parts[3], 10, 64)
	return guildID, channelID, guildErr == nil && channelErr == nil && guildID > 0 && channelID > 0
}

func (s *Service) JoinGuildCredentials(ctx context.Context, user store.User, member store.GuildMember, channelID int64, deafened bool) (JoinCredentials, error) {
	return s.joinCredentials(ctx, user, member.GuildID, channelID, string(member.Role), member.VoiceMuted, deafened)
}

func (s *Service) joinCredentials(ctx context.Context, user store.User, guildID, channelID int64, role string, voiceMuted, deafened bool) (JoinCredentials, error) {
	now := s.now()
	roomName := GuildRoomName(guildID, channelID)
	s.mu.Lock()
	previous := s.targets[user.ID]
	generation := s.nextGenerationLocked(now)
	s.targets[user.ID] = voiceTarget{ChannelID: channelID, GuildID: guildID, RoomName: roomName, Generation: generation, ExpiresAt: now.Add(voiceTokenTTL)}
	s.revision++
	s.mu.Unlock()
	if previous.ChannelID > 0 && previous.roomName() != roomName {
		_ = s.removeParticipant(ctx, participantRemoval{
			reason:                "join_switch_room",
			room:                  previous.roomName(),
			identity:              Identity(user.ID),
			userID:                user.ID,
			targetChannel:         channelID,
			targetGeneration:      generation,
			participantGeneration: previous.Generation,
		})
	}

	canPublish := !voiceMuted
	canSubscribe := true
	canPublishData := false
	canSubscribeMetrics := true
	grant := &auth.VideoGrant{
		RoomJoin:            true,
		Room:                roomName,
		CanPublish:          &canPublish,
		CanSubscribe:        &canSubscribe,
		CanPublishData:      &canPublishData,
		CanSubscribeMetrics: &canSubscribeMetrics,
	}
	if canPublish {
		grant.SetCanPublishSources(voicePublishSources())
	}
	attributes := map[string]string{
		"user_id":                strconv.FormatInt(user.ID, 10),
		"username":               user.Username,
		"role":                   role,
		"guild_id":               strconv.FormatInt(guildID, 10),
		"channel_id":             strconv.FormatInt(channelID, 10),
		VoiceGenerationAttribute: strconv.FormatUint(generation, 10),
	}
	if deafened {
		attributes[DeafenedAttribute] = "true"
	}
	token, err := auth.NewAccessToken(s.apiKey, s.apiSecret).
		SetIdentity(Identity(user.ID)).
		SetName(user.DisplayName).
		SetAttributes(attributes).
		SetVideoGrant(grant).
		SetValidFor(voiceTokenTTL).
		ToJWT()
	if err != nil {
		s.mu.Lock()
		if current := s.targets[user.ID]; current.Generation == generation {
			if previous.ChannelID > 0 {
				s.targets[user.ID] = previous
			} else {
				delete(s.targets, user.ID)
			}
			s.revision++
		}
		s.mu.Unlock()
		return JoinCredentials{}, fmt.Errorf("create livekit token: %w", err)
	}
	return JoinCredentials{
		URL:        s.publicURL,
		Token:      token,
		RoomName:   roomName,
		ChannelID:  channelID,
		Generation: strconv.FormatUint(generation, 10),
	}, nil
}

func (s *Service) SetGuildCanPublish(ctx context.Context, userID, guildID int64, canPublish bool) error {
	target := s.currentTarget(userID)
	if target.ChannelID == 0 || target.GuildID != guildID {
		return nil
	}
	_, err := s.room.UpdateParticipant(ctx, &livekit.UpdateParticipantRequest{
		Room:       target.roomName(),
		Identity:   Identity(userID),
		Permission: voiceParticipantPermission(canPublish),
	})
	return err
}

func voicePublishSources() []livekit.TrackSource {
	return []livekit.TrackSource{
		livekit.TrackSource_MICROPHONE,
		livekit.TrackSource_SCREEN_SHARE_AUDIO,
	}
}

func voiceParticipantPermission(canPublish bool) *livekit.ParticipantPermission {
	sources := []livekit.TrackSource(nil)
	if canPublish {
		sources = voicePublishSources()
	}
	return &livekit.ParticipantPermission{
		CanSubscribe:        true,
		CanPublish:          canPublish,
		CanPublishData:      false,
		CanPublishSources:   sources,
		CanSubscribeMetrics: true,
	}
}

func (s *Service) UpdateName(ctx context.Context, userID int64, displayName string) error {
	target := s.currentTarget(userID)
	if target.ChannelID == 0 {
		return nil
	}
	_, err := s.room.UpdateParticipant(ctx, &livekit.UpdateParticipantRequest{
		Room: target.roomName(), Identity: Identity(userID), Name: displayName,
	})
	return err
}

func (s *Service) SetChannelDeafened(ctx context.Context, userID, channelID int64, deafened bool) error {
	target := s.currentTarget(userID)
	if target.ChannelID != channelID {
		return fmt.Errorf("user is not connected to voice channel %d", channelID)
	}
	value := ""
	if deafened {
		value = "true"
	}
	_, err := s.room.UpdateParticipant(ctx, &livekit.UpdateParticipantRequest{
		Room: target.roomName(), Identity: Identity(userID), Attributes: map[string]string{DeafenedAttribute: value},
	})
	return err
}

func revokedVoiceTarget(target voiceTarget, guildID int64, roomName string, generation uint64, now time.Time) voiceTarget {
	if target.GuildID > 0 {
		guildID = target.GuildID
	}
	if target.RoomName != "" {
		roomName = target.RoomName
	}
	if target.Generation > 0 {
		generation = target.Generation
	}
	expiresAt := now.Add(revocationGraceTTL)
	if target.ExpiresAt.After(expiresAt) {
		expiresAt = target.ExpiresAt
	}
	return voiceTarget{
		ChannelID:  0,
		GuildID:    guildID,
		RoomName:   roomName,
		Generation: generation,
		ExpiresAt:  expiresAt,
	}
}

func (s *Service) targetGuildLocked(target voiceTarget) int64 {
	if target.GuildID > 0 {
		return target.GuildID
	}
	if guildID, _, ok := ParseGuildRoomName(target.RoomName); ok {
		return guildID
	}
	if target.ChannelID > 0 {
		return s.channelGuilds[target.ChannelID]
	}
	return 0
}

// removeParticipantLocked revokes a user's local voice presence and returns
// every LiveKit room that must be asked to drop the identity. A revocation
// tombstone outlives the original token so stale participants cannot return
// through a later Refresh or participant_joined webhook.
func (s *Service) removeParticipantLocked(userID, guildID int64, allGuilds bool, expectedGeneration uint64, now time.Time) (map[string]struct{}, bool) {
	target, hasTarget := s.targets[userID]
	roomNames := make(map[string]struct{})
	targetGuildID := int64(0)
	targetRoomName := ""
	if hasTarget {
		targetGuildID = s.targetGuildLocked(target)
		targetRoomName = target.roomName()
	}
	sameRoomNewerTarget := expectedGeneration > 0 && hasTarget && target.valid(now) && target.ChannelID > 0 && target.Generation != expectedGeneration && targetRoomName != ""

	changed := false
	removedRoom := false
	fallbackGuildID := int64(0)
	fallbackRoomName := ""
	fallbackGeneration := uint64(0)
	for channelID, participants := range s.rooms {
		participant, ok := participants[userID]
		if !ok {
			continue
		}
		roomGuildID := s.guildForChannelLocked(channelID)
		if !allGuilds && roomGuildID != guildID {
			continue
		}
		if expectedGeneration > 0 && participant.Generation != expectedGeneration {
			continue
		}
		roomName := ""
		if roomGuildID > 0 {
			roomName = GuildRoomName(roomGuildID, channelID)
		} else if hasTarget && target.ChannelID == channelID {
			roomName = targetRoomName
		}
		if sameRoomNewerTarget && roomName == targetRoomName {
			continue
		}
		if roomName != "" {
			roomNames[roomName] = struct{}{}
			if fallbackRoomName == "" {
				fallbackRoomName = roomName
			}
		}
		if fallbackGuildID == 0 {
			fallbackGuildID = roomGuildID
		}
		if participant.Generation > fallbackGeneration {
			fallbackGeneration = participant.Generation
		}
		delete(participants, userID)
		removedRoom = true
		changed = true
	}

	if hasTarget {
		belongs := allGuilds || (targetGuildID > 0 && targetGuildID == guildID)
		generationMatches := expectedGeneration == 0 || target.Generation == expectedGeneration
		if belongs && generationMatches && (target.ChannelID > 0 || (target.ChannelID == 0 && removedRoom)) {
			if targetRoomName != "" {
				roomNames[targetRoomName] = struct{}{}
			}
			generation := target.Generation
			if generation == 0 {
				generation = fallbackGeneration
			}
			revoked := revokedVoiceTarget(target, targetGuildID, targetRoomName, generation, now)
			if revoked.GuildID == 0 {
				revoked.GuildID = fallbackGuildID
			}
			if revoked.RoomName == "" {
				revoked.RoomName = fallbackRoomName
			}
			s.targets[userID] = revoked
			changed = true
		}
	} else if removedRoom {
		s.targets[userID] = voiceTarget{
			ChannelID:  0,
			GuildID:    fallbackGuildID,
			RoomName:   fallbackRoomName,
			Generation: fallbackGeneration,
			ExpiresAt:  now.Add(revocationGraceTTL),
		}
		changed = true
	}
	if changed {
		s.revision++
	}
	return roomNames, changed
}

func (s *Service) removeParticipantFromRooms(ctx context.Context, reason string, userID int64, roomNames map[string]struct{}, targetChannel int64, targetGeneration, participantGeneration uint64) error {
	var result error
	for roomName := range roomNames {
		err := s.removeParticipant(ctx, participantRemoval{
			reason:                reason,
			room:                  roomName,
			identity:              Identity(userID),
			userID:                userID,
			targetChannel:         targetChannel,
			targetGeneration:      targetGeneration,
			participantGeneration: participantGeneration,
		})
		result = errors.Join(result, err)
	}
	return result
}

func (s *Service) RemoveParticipant(ctx context.Context, userID int64) error {
	s.mu.Lock()
	previous := s.targets[userID]
	roomNames, _ := s.removeParticipantLocked(userID, 0, true, 0, s.now())
	revoked := s.targets[userID]
	s.mu.Unlock()
	return s.removeParticipantFromRooms(ctx, "admin_remove", userID, roomNames, previous.ChannelID, revoked.Generation, previous.Generation)
}

// RemoveParticipantFromGuild revokes a user's current voice connection only
// when that connection belongs to the specified guild. A connection in a
// different guild must remain active.
func (s *Service) RemoveParticipantFromGuild(ctx context.Context, userID, guildID int64) error {
	_, err := s.removeParticipantFromGuildWithGeneration(ctx, "guild_remove", userID, guildID, 0)
	return err
}

// RemoveParticipantFromGuildWithGeneration revokes a user's voice connection
// in the specified guild. When generation > 0, it only acts if the active
// target or room participant matches that generation, so a stale leave or
// pagehide beacon from another client cannot kick a newer session.
func (s *Service) RemoveParticipantFromGuildWithGeneration(ctx context.Context, userID, guildID int64, generation uint64) (bool, error) {
	return s.removeParticipantFromGuildWithGeneration(ctx, "leave", userID, guildID, generation)
}

func (s *Service) removeParticipantFromGuildWithGeneration(ctx context.Context, reason string, userID, guildID int64, generation uint64) (bool, error) {
	s.mu.Lock()
	previous := s.targets[userID]
	roomNames, changed := s.removeParticipantLocked(userID, guildID, false, generation, s.now())
	revoked := s.targets[userID]
	s.mu.Unlock()
	if len(roomNames) == 0 && !changed {
		if s.logger != nil && generation > 0 {
			s.logger.Info("ignored stale guild voice leave",
				"guild_id", guildID,
				"user_id", userID,
				"leave_generation", generation,
				"target_channel", previous.ChannelID,
				"target_generation", previous.Generation,
			)
		}
		return false, nil
	}
	return true, s.removeParticipantFromRooms(ctx, reason, userID, roomNames, previous.ChannelID, revoked.Generation, previous.Generation)
}

// RemoveParticipantFromChannel removes only the connection represented by
// the supplied guild and channel. A stale action must not follow the account
// into a later voice connection.
func (s *Service) RemoveParticipantFromChannel(ctx context.Context, userID, guildID, channelID int64) error {
	s.mu.RLock()
	target := s.targets[userID]
	participant, connected := s.rooms[channelID][userID]
	if !connected || target.GuildID != guildID || target.ChannelID != channelID || target.roomName() != GuildRoomName(guildID, channelID) {
		s.mu.RUnlock()
		return ErrParticipantNotInVoiceChannel
	}
	roomName := target.roomName()
	generation := target.Generation
	s.mu.RUnlock()

	if err := s.removeParticipant(ctx, participantRemoval{
		reason:                "moderator_disconnect",
		room:                  roomName,
		identity:              Identity(userID),
		userID:                userID,
		targetChannel:         channelID,
		targetGeneration:      generation,
		participantGeneration: participant.Generation,
	}); err != nil {
		return err
	}

	s.mu.Lock()
	changed := false
	now := s.now()
	current := s.targets[userID]
	if current.GuildID == guildID && current.ChannelID == channelID && current.Generation == generation {
		s.targets[userID] = revokedVoiceTarget(current, guildID, roomName, generation, now)
		changed = true
	}
	if stored, exists := s.rooms[channelID][userID]; exists && stored.Generation == participant.Generation {
		delete(s.rooms[channelID], userID)
		changed = true
	}
	if changed {
		s.revision++
	}
	s.mu.Unlock()
	return nil
}

// RemoveGuildParticipants revokes all current voice targets in a guild.
func (s *Service) RemoveGuildParticipants(ctx context.Context, guildID int64) error {
	s.mu.RLock()
	userIDs := make([]int64, 0)
	for userID, target := range s.targets {
		if target.GuildID == guildID && target.ChannelID > 0 {
			userIDs = append(userIDs, userID)
		}
	}
	s.mu.RUnlock()
	var result error
	for _, userID := range userIDs {
		result = errors.Join(result, s.RemoveParticipantFromGuild(ctx, userID, guildID))
	}
	return result
}

func (s *Service) DeleteGuildRoom(ctx context.Context, guildID, channelID int64) error {
	s.mu.Lock()
	delete(s.rooms, channelID)
	delete(s.channelGuilds, channelID)
	for userID, target := range s.targets {
		if target.GuildID == guildID && target.ChannelID == channelID {
			target.ChannelID = 0
			s.targets[userID] = target
		}
	}
	s.revision++
	s.mu.Unlock()
	_, err := s.room.DeleteRoom(ctx, &livekit.DeleteRoomRequest{Room: GuildRoomName(guildID, channelID)})
	return err
}

func (s *Service) Refresh(ctx context.Context) (bool, error) {
	revision, issuedTargets, issuedCallTargets, issuedCalls := s.snapshotState()
	now := s.now()
	response, err := s.room.ListRooms(ctx, &livekit.ListRoomsRequest{})
	if err != nil {
		return false, err
	}
	rooms := make(map[int64]map[int64]VoiceParticipant)
	channelGuilds := make(map[int64]int64)
	targets := make(map[int64]voiceTarget)
	for userID, target := range issuedTargets {
		if target.valid(now) {
			targets[userID] = target
		}
	}
	// Call coordination is preserved across a refresh: a call room may not
	// exist in LiveKit yet (nobody has joined), so its participants are only
	// reconciled from live rooms below. Expiry is handled by room_finished and
	// RemoveCallParticipant rather than here.
	callTargets := make(map[int64]callTarget)
	for userID, target := range issuedCallTargets {
		if target.valid(now) {
			callTargets[userID] = target
		}
	}
	calls := make(map[int64]*call, len(issuedCalls))
	for callID, c := range issuedCalls {
		// Safety net: a terminal call whose ExpiresAt has passed can no longer
		// be referenced (its room is finished or never built), so drop it. The
		// primary reclamation is the immediate eviction on terminal transition;
		// this only sweeps ended calls that slipped through (e.g. a crash
		// between signalling and eviction). active/ringing are never dropped
		// here — a call may outlive its creation-time TTL.
		if c.State == CallEnded && !c.ExpiresAt.After(now) {
			continue
		}
		// Keep the previous participants: the transition table below diffs
		// them against the observed room members instead of only repopulating.
		calls[callID] = cloneCall(c)
	}
	removals := make([]participantRemoval, 0)
	callEffects := make([]callObservationEffect, 0)
	seenCallRooms := make(map[int64]struct{})
	for _, roomInfo := range response.Rooms {
		if callID, isCall := ParseCallRoomName(roomInfo.Name); isCall {
			seenCallRooms[callID] = struct{}{}
			participants, listErr := s.room.ListParticipants(ctx, &livekit.ListParticipantsRequest{Room: roomInfo.Name})
			if listErr != nil {
				return false, listErr
			}
			observed := make(map[int64]VoiceParticipant, len(participants.Participants))
			for _, info := range participants.Participants {
				participant, ok := voiceParticipant(info)
				if !ok {
					continue
				}
				observed[participant.UserID] = participant
			}
			if current, ok := calls[callID]; ok {
				next, effects := transitionCallParticipants(current, observed, 0, now, issuedCallTargets)
				if next == nil {
					delete(calls, callID)
				} else {
					calls[callID] = next
				}
				callEffects = append(callEffects, effects...)
			} else {
				// No coordination record for an orphaned call room: run the
				// admission half of the table so illegal participants still
				// get removed; the produced call state is discarded.
				_, effects := transitionCallParticipants(&call{CallID: callID}, observed, 0, now, issuedCallTargets)
				callEffects = append(callEffects, effects...)
			}
			continue
		}
		guildID, channelID, ok := ParseGuildRoomName(roomInfo.Name)
		if !ok {
			if _, legacy := parseLegacyRoomName(roomInfo.Name); legacy {
				participants, listErr := s.room.ListParticipants(ctx, &livekit.ListParticipantsRequest{Room: roomInfo.Name})
				if listErr != nil {
					return false, listErr
				}
				for _, info := range participants.Participants {
					removals = append(removals, participantRemoval{
						reason:   "refresh_legacy_room",
						room:     roomInfo.Name,
						identity: info.Identity,
					})
				}
			}
			continue
		}
		participants, err := s.room.ListParticipants(ctx, &livekit.ListParticipantsRequest{Room: roomInfo.Name})
		if err != nil {
			return false, err
		}
		for _, info := range participants.Participants {
			participant, ok := voiceParticipant(info)
			if !ok {
				continue
			}
			if participant.Generation == 0 {
				removals = append(removals, participantRemoval{
					reason:        "refresh_missing_generation",
					room:          roomInfo.Name,
					identity:      participant.Identity,
					userID:        participant.UserID,
					targetChannel: channelID,
				})
				continue
			}
			if target, exists := issuedTargets[participant.UserID]; exists && target.valid(now) && !target.accepts(roomInfo.Name, channelID, participant.Generation) {
				if target.ChannelID == channelID && target.roomName() == roomInfo.Name {
					// Same-room token renewal/retry: LiveKit handles eviction via
					// DUPLICATE_IDENTITY if the newer token actually connects. Avoid
					// kicking an active session when the newer token never connected.
					if s.logger != nil {
						s.logger.Info("kept active same-room participant despite newer target",
							"room", roomInfo.Name,
							"identity", participant.Identity,
							"target_channel", target.ChannelID,
							"target_generation", target.Generation,
							"participant_generation", participant.Generation,
						)
					}
				} else {
					removals = append(removals, participantRemoval{
						reason:                "refresh_target_mismatch",
						room:                  roomInfo.Name,
						identity:              participant.Identity,
						userID:                participant.UserID,
						targetChannel:         target.ChannelID,
						targetGeneration:      target.Generation,
						participantGeneration: participant.Generation,
					})
					continue
				}
			}
			previousChannel := participantChannel(rooms, participant.UserID)
			if previousChannel > 0 {
				previous := rooms[previousChannel][participant.UserID]
				if !newerParticipant(participant, previous) {
					removals = append(removals, participantRemoval{
						reason:                "refresh_duplicate_room",
						room:                  roomInfo.Name,
						identity:              participant.Identity,
						userID:                participant.UserID,
						targetChannel:         previousChannel,
						targetGeneration:      previous.Generation,
						participantGeneration: participant.Generation,
					})
					continue
				}
				previousTarget := targets[participant.UserID]
				removals = append(removals, participantRemoval{
					reason:                "refresh_duplicate_room",
					room:                  previousTarget.roomName(),
					identity:              previous.Identity,
					userID:                participant.UserID,
					targetChannel:         channelID,
					targetGeneration:      participant.Generation,
					participantGeneration: previous.Generation,
				})
				delete(rooms[previousChannel], participant.UserID)
			}
			if rooms[channelID] == nil {
				rooms[channelID] = make(map[int64]VoiceParticipant)
				channelGuilds[channelID] = guildID
			}
			rooms[channelID][participant.UserID] = participant
			if participant.Generation > targets[participant.UserID].Generation {
				target := targetFromParticipant(channelID, participant, now)
				target.GuildID = guildID
				target.RoomName = roomInfo.Name
				targets[participant.UserID] = target
			}
		}
	}
	// Calls whose room no longer appears in ListRooms get an empty full-set
	// observation. For an active call this is where a missed participant_left
	// webhook finally turns into ended(disconnected); for a call that has not
	// built its room yet (accept/join window) the empty observation leaves it
	// untouched because no party was previously recorded.
	for callID, current := range calls {
		if _, seen := seenCallRooms[callID]; seen {
			continue
		}
		next, effects := transitionCallParticipants(current, nil, 0, now, issuedCallTargets)
		if next == nil {
			delete(calls, callID)
		} else {
			calls[callID] = next
		}
		callEffects = append(callEffects, effects...)
	}
	changed, applied := s.replaceSnapshot(revision, rooms, channelGuilds, targets, callTargets, calls)
	if !applied {
		return false, nil
	}
	for _, removal := range removals {
		if removal.userID > 0 {
			s.mu.RLock()
			current := s.targets[removal.userID]
			checkNow := s.now()
			s.mu.RUnlock()
			if current.valid(checkNow) && current.ChannelID > 0 && current.roomName() == removal.room && current.Generation > removal.participantGeneration {
				if s.logger != nil {
					s.logger.Info("skipped stale refresh removal",
						"reason", removal.reason,
						"room", removal.room,
						"identity", removal.identity,
						"target_channel", current.ChannelID,
						"target_generation", current.Generation,
						"participant_generation", removal.participantGeneration,
					)
				}
				continue
			}
		}
		_ = s.removeParticipant(ctx, removal)
	}
	s.executeCallObservationEffects(ctx, callEffects)
	return changed, nil
}

func (s *Service) ReceiveWebhook(r *http.Request) (*livekit.WebhookEvent, error) {
	return webhook.ReceiveWebhookEvent(r, s.keyProvider)
}

func (s *Service) ApplyWebhook(ctx context.Context, event *livekit.WebhookEvent) bool {
	roomInfo := event.GetRoom()
	roomName := roomInfo.GetName()
	if callID, isCall := ParseCallRoomName(roomName); isCall {
		return s.applyCallWebhook(ctx, event, callID, roomName)
	}
	guildID, channelID, ok := ParseGuildRoomName(roomName)
	if !ok {
		if _, legacy := parseLegacyRoomName(roomName); legacy && event.GetEvent() == webhook.EventParticipantJoined {
			if participant := event.GetParticipant(); participant != nil {
				_ = s.removeParticipant(ctx, participantRemoval{
					reason:   "webhook_legacy_room",
					room:     roomName,
					identity: participant.Identity,
				})
			}
		}
		return false
	}
	switch event.GetEvent() {
	case webhook.EventParticipantJoined:
		participant, ok := voiceParticipant(event.GetParticipant())
		if !ok {
			return false
		}
		s.mu.Lock()
		now := s.now()
		previous := s.targets[participant.UserID]
		stored, inSameRoom := s.rooms[channelID][participant.UserID]
		sameRoomTargetActive := previous.valid(now) && previous.ChannelID > 0 && previous.roomName() == roomName
		if participant.Generation == 0 {
			if sameRoomTargetActive || (inSameRoom && stored.Generation > 0) {
				s.mu.Unlock()
				if s.logger != nil {
					s.logger.Warn("ignored zero-generation participant_joined for active room",
						"room", roomName,
						"identity", participant.Identity,
						"target_channel", previous.ChannelID,
						"target_generation", previous.Generation,
						"stored_generation", stored.Generation,
					)
				}
				return false
			}
			s.mu.Unlock()
			_ = s.removeParticipant(ctx, participantRemoval{
				reason:        "webhook_missing_generation",
				room:          roomName,
				identity:      participant.Identity,
				userID:        participant.UserID,
				targetChannel: channelID,
			})
			return false
		}
		if previous.valid(now) && !previous.accepts(roomName, channelID, participant.Generation) {
			if sameRoomTargetActive {
				s.mu.Unlock()
				if s.logger != nil {
					s.logger.Info("ignored stale same-room participant_joined webhook",
						"room", roomName,
						"identity", participant.Identity,
						"target_channel", previous.ChannelID,
						"target_generation", previous.Generation,
						"participant_generation", participant.Generation,
					)
				}
				return false
			}
			s.mu.Unlock()
			_ = s.removeParticipant(ctx, participantRemoval{
				reason:                "webhook_stale_join",
				room:                  roomName,
				identity:              participant.Identity,
				userID:                participant.UserID,
				targetChannel:         previous.ChannelID,
				targetGeneration:      previous.Generation,
				participantGeneration: participant.Generation,
			})
			return false
		}
		if s.rooms[channelID] == nil {
			s.rooms[channelID] = make(map[int64]VoiceParticipant)
		}
		s.channelGuilds[channelID] = guildID
		if previous.ChannelID > 0 && previous.ChannelID != channelID {
			delete(s.rooms[previous.ChannelID], participant.UserID)
		}
		s.rooms[channelID][participant.UserID] = participant
		if participant.Generation >= previous.Generation {
			target := targetFromParticipant(channelID, participant, s.now())
			target.GuildID = guildID
			target.RoomName = roomName
			s.targets[participant.UserID] = target
		}
		if participant.Generation > s.generation {
			s.generation = participant.Generation
		}
		s.revision++
		s.mu.Unlock()
		if previous.ChannelID > 0 && previous.roomName() != roomName {
			_ = s.removeParticipant(ctx, participantRemoval{
				reason:                "webhook_switch_room",
				room:                  previous.roomName(),
				identity:              participant.Identity,
				userID:                participant.UserID,
				targetChannel:         channelID,
				targetGeneration:      participant.Generation,
				participantGeneration: previous.Generation,
			})
		}
		return true
	case webhook.EventParticipantLeft:
		participant, ok := voiceParticipant(event.GetParticipant())
		if !ok {
			return false
		}
		s.mu.Lock()
		stored, exists := s.rooms[channelID][participant.UserID]
		if !exists || (stored.Generation > 0 && participant.Generation > 0 && stored.Generation != participant.Generation) {
			s.mu.Unlock()
			return false
		}
		delete(s.rooms[channelID], participant.UserID)
		s.revision++
		s.mu.Unlock()
		return true
	case webhook.EventRoomFinished:
		s.mu.Lock()
		delete(s.rooms, channelID)
		delete(s.channelGuilds, channelID)
		s.revision++
		s.mu.Unlock()
		return true
	default:
		return false
	}
}

func (s *Service) VoiceRooms() []VoiceRoom {
	s.mu.RLock()
	defer s.mu.RUnlock()
	rooms := make([]VoiceRoom, 0, len(s.rooms))
	for channelID, values := range s.rooms {
		participants := make([]VoiceParticipant, 0, len(values))
		for _, participant := range values {
			participants = append(participants, participant)
		}
		sort.Slice(participants, func(i, j int) bool {
			return participants[i].JoinedAt < participants[j].JoinedAt ||
				(participants[i].JoinedAt == participants[j].JoinedAt && participants[i].UserID < participants[j].UserID)
		})
		rooms = append(rooms, VoiceRoom{GuildID: s.guildForChannelLocked(channelID), ChannelID: channelID, Participants: participants})
	}
	sort.Slice(rooms, func(i, j int) bool { return rooms[i].ChannelID < rooms[j].ChannelID })
	return rooms
}

func (s *Service) guildForChannelLocked(channelID int64) int64 {
	if guildID := s.channelGuilds[channelID]; guildID > 0 {
		return guildID
	}
	for _, target := range s.targets {
		if target.ChannelID == channelID {
			if target.GuildID > 0 {
				return target.GuildID
			}
			if guildID, _, ok := ParseGuildRoomName(target.RoomName); ok {
				return guildID
			}
		}
	}
	return 0
}

func (s *Service) currentTarget(userID int64) voiceTarget {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if target := s.targets[userID]; target.ChannelID > 0 {
		return target
	}
	for channelID, participants := range s.rooms {
		if _, ok := participants[userID]; ok {
			guildID := s.guildForChannelLocked(channelID)
			if guildID > 0 {
				return voiceTarget{ChannelID: channelID, GuildID: guildID, RoomName: GuildRoomName(guildID, channelID)}
			}
		}
	}
	return voiceTarget{}
}

// generationAcceptsTarget is the shared token-generation guard used by both
// channel and call targets: a participant may remain when its generation is at
// least the issued one, and an equal generation must point at the issued room.
func generationAcceptsTarget(issuedGeneration, participantGeneration uint64, sameRoom bool) bool {
	return participantGeneration >= issuedGeneration && (participantGeneration != issuedGeneration || sameRoom)
}

func voiceParticipant(info *livekit.ParticipantInfo) (VoiceParticipant, bool) {
	if info == nil {
		return VoiceParticipant{}, false
	}
	userID, err := strconv.ParseInt(info.Attributes["user_id"], 10, 64)
	if err != nil || userID < 1 {
		userID, err = strconv.ParseInt(strings.TrimPrefix(info.Identity, "user-"), 10, 64)
	}
	if err != nil || userID < 1 {
		return VoiceParticipant{}, false
	}
	joinedAt := info.JoinedAtMs
	if joinedAt == 0 {
		joinedAt = info.JoinedAt * 1000
	}
	generation, _ := strconv.ParseUint(info.Attributes[VoiceGenerationAttribute], 10, 64)
	return VoiceParticipant{UserID: userID, Identity: info.Identity, Name: info.Name, JoinedAt: joinedAt, Generation: generation}, true
}

func (s *Service) snapshotState() (uint64, map[int64]voiceTarget, map[int64]callTarget, map[int64]*call) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	targets := make(map[int64]voiceTarget, len(s.targets))
	for userID, target := range s.targets {
		targets[userID] = target
	}
	callTargets := make(map[int64]callTarget, len(s.callTargets))
	for userID, target := range s.callTargets {
		callTargets[userID] = target
	}
	calls := make(map[int64]*call, len(s.calls))
	for callID, c := range s.calls {
		calls[callID] = cloneCall(c)
	}
	return s.revision, targets, callTargets, calls
}

func (s *Service) replaceSnapshot(revision uint64, rooms map[int64]map[int64]VoiceParticipant, channelGuilds map[int64]int64, targets map[int64]voiceTarget, callTargets map[int64]callTarget, calls map[int64]*call) (bool, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.revision != revision {
		return false, false
	}
	roomsChanged := !voiceRoomMapsEqual(s.rooms, rooms)
	channelGuildsChanged := !int64MapsEqual(s.channelGuilds, channelGuilds)
	changed := roomsChanged || channelGuildsChanged
	if changed || !targetMapsEqual(s.targets, targets) || !callTargetMapsEqual(s.callTargets, callTargets) || !callMapsEqual(s.calls, calls) {
		s.rooms = rooms
		s.channelGuilds = channelGuilds
		s.targets = targets
		s.callTargets = callTargets
		s.calls = calls
		for _, target := range targets {
			if target.Generation > s.generation {
				s.generation = target.Generation
			}
		}
		for _, target := range callTargets {
			if target.Generation > s.generation {
				s.generation = target.Generation
			}
		}
		s.revision++
	}
	return changed, true
}

func int64MapsEqual(a, b map[int64]int64) bool {
	if len(a) != len(b) {
		return false
	}
	for key, value := range a {
		if other, ok := b[key]; !ok || other != value {
			return false
		}
	}
	return true
}

func voiceRoomMapsEqual(a, b map[int64]map[int64]VoiceParticipant) bool {
	if len(a) != len(b) {
		return false
	}
	for channelID, aParticipants := range a {
		bParticipants, ok := b[channelID]
		if !ok || len(aParticipants) != len(bParticipants) {
			return false
		}
		for userID, participant := range aParticipants {
			if other, ok := bParticipants[userID]; !ok || participant != other {
				return false
			}
		}
	}
	return true
}

func targetMapsEqual(a, b map[int64]voiceTarget) bool {
	if len(a) != len(b) {
		return false
	}
	for userID, target := range a {
		if other, ok := b[userID]; !ok || target != other {
			return false
		}
	}
	return true
}

func (s *Service) nextGenerationLocked(now time.Time) uint64 {
	generation := uint64(now.UnixNano())
	if generation <= s.generation {
		generation = s.generation + 1
	}
	s.generation = generation
	return generation
}

func (target voiceTarget) valid(now time.Time) bool {
	return target.ExpiresAt.After(now)
}

func (target voiceTarget) roomName() string {
	if target.RoomName != "" {
		return target.RoomName
	}
	if target.GuildID > 0 {
		return GuildRoomName(target.GuildID, target.ChannelID)
	}
	return ""
}

func (target voiceTarget) accepts(roomName string, channelID int64, generation uint64) bool {
	return target.ChannelID > 0 && generationAcceptsTarget(
		target.Generation,
		generation,
		channelID == target.ChannelID && roomName == target.roomName(),
	)
}

func targetFromParticipant(channelID int64, participant VoiceParticipant, now time.Time) voiceTarget {
	expiresAt := now.Add(voiceTokenTTL)
	if participant.Generation > 0 {
		expiresAt = time.Unix(0, int64(participant.Generation)).Add(voiceTokenTTL)
	}
	return voiceTarget{ChannelID: channelID, Generation: participant.Generation, ExpiresAt: expiresAt}
}

func participantChannel(rooms map[int64]map[int64]VoiceParticipant, userID int64) int64 {
	for channelID, participants := range rooms {
		if _, exists := participants[userID]; exists {
			return channelID
		}
	}
	return 0
}

func newerParticipant(candidate, current VoiceParticipant) bool {
	if candidate.Generation != current.Generation {
		return candidate.Generation > current.Generation
	}
	return candidate.JoinedAt > current.JoinedAt || (candidate.JoinedAt == current.JoinedAt && candidate.Identity > current.Identity)
}

func (s *Service) DeleteRoomsExcept(ctx context.Context, valid map[int64]struct{}) (bool, error) {
	s.mu.RLock()
	invalid := make(map[int64]int64)
	for channelID := range s.rooms {
		if _, exists := valid[channelID]; exists {
			continue
		}
		guildID := s.channelGuilds[channelID]
		if guildID == 0 {
			for _, target := range s.targets {
				if target.ChannelID == channelID {
					guildID = s.targetGuildLocked(target)
					if guildID > 0 {
						break
					}
				}
			}
		}
		if guildID > 0 {
			invalid[channelID] = guildID
		}
	}
	s.mu.RUnlock()
	var result error
	for channelID, guildID := range invalid {
		result = errors.Join(result, s.DeleteGuildRoom(ctx, guildID, channelID))
	}
	return len(invalid) > 0, result
}
