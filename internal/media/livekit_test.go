package media

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"testing"
	"time"

	"github.com/livekit/protocol/auth"
	"github.com/livekit/protocol/livekit"
	"github.com/livekit/protocol/webhook"
	"github.com/yeck/celery-web-speak/internal/store"
)

func TestLegacyRoomNameDetectionForCleanup(t *testing.T) {
	channelID, ok := parseLegacyRoomName("channel-42")
	if !ok || channelID != 42 {
		t.Fatalf("legacy room parse = %d, %t", channelID, ok)
	}
	for _, invalid := range []string{"main", "channel-0", "channel-nope", "other-42"} {
		if _, ok := parseLegacyRoomName(invalid); ok {
			t.Fatalf("invalid room name %q was accepted", invalid)
		}
	}
}

func TestGuildRoomNameRoundTrip(t *testing.T) {
	name := GuildRoomName(12, 45)
	if name != "guild-12-channel-45" {
		t.Fatalf("room name = %q", name)
	}
	guildID, channelID, ok := ParseGuildRoomName(name)
	if !ok || guildID != 12 || channelID != 45 {
		t.Fatalf("parsed room = %d, %d, %t", guildID, channelID, ok)
	}
}

func TestVoiceTokenAllowsMicrophoneAndBackgroundAudio(t *testing.T) {
	service := New("http://127.0.0.1:1", "ws://127.0.0.1:7880", "key", "secret")
	credentials, err := service.JoinGuildCredentials(context.Background(), store.User{
		ID: 12, Username: "member", DisplayName: "成员",
	}, store.GuildMember{GuildID: 3, UserID: 12, Role: store.GuildRoleMember}, 7, true)
	if err != nil {
		t.Fatalf("join credentials: %v", err)
	}
	verifier, err := auth.ParseAPIToken(credentials.Token)
	if err != nil {
		t.Fatalf("parse token: %v", err)
	}
	_, claims, err := verifier.Verify("secret")
	if err != nil {
		t.Fatalf("verify token: %v", err)
	}
	want := voicePublishSources()
	got := claims.Video.GetCanPublishSources()
	if !slices.Equal(got, want) {
		t.Fatalf("publish sources = %v, want %v", got, want)
	}
	if claims.Attributes[DeafenedAttribute] != "true" {
		t.Fatalf("deafened attribute = %q", claims.Attributes[DeafenedAttribute])
	}
	if credentials.Generation == "" || credentials.Generation != claims.Attributes[VoiceGenerationAttribute] {
		t.Fatalf("credentials.Generation = %q, token claim = %q", credentials.Generation, claims.Attributes[VoiceGenerationAttribute])
	}
}

func TestVoiceParticipantPermissionTracksServerMute(t *testing.T) {
	allowed := voiceParticipantPermission(true)
	if !allowed.CanPublish || !slices.Equal(allowed.CanPublishSources, voicePublishSources()) {
		t.Fatalf("allowed permission = %+v", allowed)
	}
	muted := voiceParticipantPermission(false)
	if muted.CanPublish || len(muted.CanPublishSources) != 0 {
		t.Fatalf("muted permission = %+v", muted)
	}
}

func TestWebhookUpdatesVoiceRoomSnapshot(t *testing.T) {
	service := New("http://127.0.0.1:1", "ws://127.0.0.1:7880", "key", "secret")
	generation := uint64(time.Now().UnixNano())
	joined := &livekit.WebhookEvent{
		Event: webhook.EventParticipantJoined,
		Room:  &livekit.Room{Name: GuildRoomName(3, 7)},
		Participant: &livekit.ParticipantInfo{
			Identity:   Identity(12),
			Name:       "测试成员",
			JoinedAtMs: 1234,
			Attributes: map[string]string{"user_id": "12", VoiceGenerationAttribute: fmt.Sprint(generation)},
		},
	}
	if !service.ApplyWebhook(context.Background(), joined) {
		t.Fatal("participant join did not change snapshot")
	}
	rooms := service.VoiceRooms()
	if len(rooms) != 1 || rooms[0].ChannelID != 7 || len(rooms[0].Participants) != 1 || rooms[0].Participants[0].UserID != 12 {
		t.Fatalf("voice rooms after join = %+v", rooms)
	}
	left := &livekit.WebhookEvent{
		Event:       webhook.EventParticipantLeft,
		Room:        joined.Room,
		Participant: joined.Participant,
	}
	if !service.ApplyWebhook(context.Background(), left) {
		t.Fatal("participant leave did not change snapshot")
	}
	rooms = service.VoiceRooms()
	if len(rooms) != 1 || len(rooms[0].Participants) != 0 {
		t.Fatalf("voice rooms after leave = %+v", rooms)
	}
}

func TestReplaceSnapshotDetectsChangesAndRejectsStaleRefresh(t *testing.T) {
	service := New("http://127.0.0.1:1", "ws://127.0.0.1:7880", "key", "secret")
	participant := VoiceParticipant{UserID: 12, Identity: Identity(12), Name: "测试成员", JoinedAt: 1234}
	rooms := map[int64]map[int64]VoiceParticipant{7: {12: participant}}
	targets := map[int64]voiceTarget{12: {GuildID: 3, ChannelID: 7, RoomName: GuildRoomName(3, 7), ExpiresAt: time.Now().Add(time.Minute)}}

	revision, _, _, _ := service.snapshotState()
	changed, applied := service.replaceSnapshot(revision, rooms, map[int64]int64{7: 3}, targets, map[int64]callTarget{}, map[int64]*call{})
	if !changed || !applied {
		t.Fatalf("initial replace = changed %t, applied %t", changed, applied)
	}
	revision, _, _, _ = service.snapshotState()
	changed, applied = service.replaceSnapshot(revision, rooms, map[int64]int64{7: 3}, targets, map[int64]callTarget{}, map[int64]*call{})
	if changed || !applied {
		t.Fatalf("identical replace = changed %t, applied %t", changed, applied)
	}

	staleRevision, _, _, _ := service.snapshotState()
	service.ApplyWebhook(context.Background(), &livekit.WebhookEvent{
		Event: webhook.EventParticipantLeft,
		Room:  &livekit.Room{Name: GuildRoomName(3, 7)},
		Participant: &livekit.ParticipantInfo{
			Identity: Identity(12), Attributes: map[string]string{"user_id": "12"},
		},
	})
	changed, applied = service.replaceSnapshot(staleRevision, rooms, map[int64]int64{7: 3}, targets, map[int64]callTarget{}, map[int64]*call{})
	if changed || applied {
		t.Fatalf("stale replace = changed %t, applied %t", changed, applied)
	}
	if got := service.VoiceRooms(); len(got) != 1 || len(got[0].Participants) != 0 {
		t.Fatalf("stale replace overwrote webhook state: %+v", got)
	}
}

func TestLatestIssuedVoiceTokenRejectsDelayedOlderJoin(t *testing.T) {
	service := New("http://127.0.0.1:1", "ws://127.0.0.1:7880", "key", "secret")
	now := time.Date(2026, time.July, 21, 3, 0, 0, 0, time.UTC)
	service.now = func() time.Time { return now }
	newGeneration := uint64(now.UnixNano())
	oldGeneration := newGeneration - 1
	service.targets[12] = voiceTarget{GuildID: 3, ChannelID: 8, RoomName: GuildRoomName(3, 8), Generation: newGeneration, ExpiresAt: now.Add(voiceTokenTTL)}

	oldJoin := participantEvent(webhook.EventParticipantJoined, 7, 12, oldGeneration)
	if service.ApplyWebhook(context.Background(), oldJoin) {
		t.Fatal("delayed old token changed the room snapshot")
	}
	if rooms := service.VoiceRooms(); len(rooms) != 0 {
		t.Fatalf("old token participant remained in snapshot: %+v", rooms)
	}

	newJoin := participantEvent(webhook.EventParticipantJoined, 8, 12, newGeneration)
	if !service.ApplyWebhook(context.Background(), newJoin) {
		t.Fatal("latest token did not join its target room")
	}
	if service.ApplyWebhook(context.Background(), oldJoin) {
		t.Fatal("old token replaced the latest connected participant")
	}
	rooms := service.VoiceRooms()
	if len(rooms) != 1 || rooms[0].ChannelID != 8 || len(rooms[0].Participants) != 1 {
		t.Fatalf("rooms after delayed old join = %+v", rooms)
	}
	if !service.ApplyWebhook(context.Background(), participantEvent(webhook.EventParticipantLeft, 8, 12, newGeneration)) {
		t.Fatal("latest participant leave did not update snapshot")
	}
	if service.ApplyWebhook(context.Background(), oldJoin) {
		t.Fatal("old token was accepted after the latest participant left")
	}
}

func TestDeleteRoomsExceptRemovesOrphanSnapshotAfterAPIFailure(t *testing.T) {
	service := New("http://127.0.0.1:1", "ws://127.0.0.1:7880", "key", "secret")
	if !service.ApplyWebhook(context.Background(), participantEvent(webhook.EventParticipantJoined, 99, 12, uint64(time.Now().UnixNano()))) {
		t.Fatal("orphan participant did not enter snapshot")
	}
	changed, err := service.DeleteRoomsExcept(context.Background(), map[int64]struct{}{7: {}})
	if !changed || err == nil {
		t.Fatalf("prune result = changed %t, error %v; want changed with API error", changed, err)
	}
	if rooms := service.VoiceRooms(); len(rooms) != 0 {
		t.Fatalf("orphan room remained in snapshot: %+v", rooms)
	}
}

func participantEvent(event string, channelID, userID int64, generation uint64) *livekit.WebhookEvent {
	return &livekit.WebhookEvent{
		Event: event,
		Room:  &livekit.Room{Name: GuildRoomName(3, channelID)},
		Participant: &livekit.ParticipantInfo{
			Identity: Identity(userID),
			Name:     "测试成员",
			Attributes: map[string]string{
				"user_id":                fmt.Sprint(userID),
				VoiceGenerationAttribute: fmt.Sprint(generation),
			},
		},
	}
}

func TestCurrentTargetPreservesServerAndRoomFromSnapshot(t *testing.T) {
	service := New("http://127.0.0.1:1", "ws://127.0.0.1:7880", "key", "secret")
	generation := uint64(time.Now().UnixNano())
	if !service.ApplyWebhook(context.Background(), participantEvent(webhook.EventParticipantJoined, 7, 12, generation)) {
		t.Fatal("participant join did not update snapshot")
	}

	target := service.currentTarget(12)
	if target.GuildID != 3 || target.ChannelID != 7 || target.RoomName != GuildRoomName(3, 7) {
		t.Fatalf("current target = %+v", target)
	}
}

func TestLegacyRoomWebhookIsRejected(t *testing.T) {
	service := New("http://127.0.0.1:1", "ws://127.0.0.1:7880", "key", "secret")
	event := participantEvent(webhook.EventParticipantJoined, 7, 12, uint64(time.Now().UnixNano()))
	event.Room.Name = "channel-7"

	if service.ApplyWebhook(context.Background(), event) {
		t.Fatal("legacy room participant changed snapshot")
	}
	if rooms := service.VoiceRooms(); len(rooms) != 0 {
		t.Fatalf("legacy room remained in snapshot: %+v", rooms)
	}
}

func TestRemoveParticipantFromGuildLeavesConnectionInAnotherServer(t *testing.T) {
	service := New("http://127.0.0.1:1", "ws://127.0.0.1:7880", "key", "secret")
	service.targets[12] = voiceTarget{
		GuildID: 3, ChannelID: 7, RoomName: GuildRoomName(3, 7),
		Generation: uint64(time.Now().UnixNano()), ExpiresAt: time.Now().Add(time.Minute),
	}

	if err := service.RemoveParticipantFromGuild(context.Background(), 12, 4); err != nil {
		t.Fatalf("leave another server: %v", err)
	}
	target := service.currentTarget(12)
	if target.GuildID != 3 || target.ChannelID != 7 {
		t.Fatalf("connection in another server was removed: %+v", target)
	}
}

func TestRemoveParticipantFromChannelRejectsStaleChannel(t *testing.T) {
	service := New("http://127.0.0.1:1", "ws://127.0.0.1:7880", "key", "secret")
	room := &recordingRoomService{}
	service.room = room
	generation := uint64(time.Now().UnixNano())
	service.targets[12] = voiceTarget{
		GuildID: 3, ChannelID: 8, RoomName: GuildRoomName(3, 8),
		Generation: generation, ExpiresAt: time.Now().Add(time.Minute),
	}
	service.rooms[8] = map[int64]VoiceParticipant{12: {UserID: 12, Generation: generation}}

	err := service.RemoveParticipantFromChannel(context.Background(), 12, 3, 7)
	if !errors.Is(err, ErrParticipantNotInVoiceChannel) {
		t.Fatalf("stale channel error = %v, want ErrParticipantNotInVoiceChannel", err)
	}
	if room.removed != nil {
		t.Fatalf("stale action removed participant: %+v", room.removed)
	}
	if target := service.currentTarget(12); target.ChannelID != 8 {
		t.Fatalf("stale action changed current target: %+v", target)
	}
}

func TestRemoveParticipantFromChannelRemovesMatchingConnection(t *testing.T) {
	service := New("http://127.0.0.1:1", "ws://127.0.0.1:7880", "key", "secret")
	room := &recordingRoomService{}
	service.room = room
	generation := uint64(time.Now().UnixNano())
	service.targets[12] = voiceTarget{
		GuildID: 3, ChannelID: 7, RoomName: GuildRoomName(3, 7),
		Generation: generation, ExpiresAt: time.Now().Add(time.Minute),
	}
	service.rooms[7] = map[int64]VoiceParticipant{12: {UserID: 12, Generation: generation}}

	if err := service.RemoveParticipantFromChannel(context.Background(), 12, 3, 7); err != nil {
		t.Fatalf("remove matching participant: %v", err)
	}
	if room.removed == nil || room.removed.Room != GuildRoomName(3, 7) || room.removed.Identity != Identity(12) {
		t.Fatalf("remove request = %+v", room.removed)
	}
	if target := service.currentTarget(12); target.ChannelID != 0 {
		t.Fatalf("removed participant target = %+v", target)
	}
	if participants := service.rooms[7]; len(participants) != 0 {
		t.Fatalf("removed participant remained in snapshot: %+v", participants)
	}
}

type recordingRoomService struct {
	removed *livekit.RoomParticipantIdentity
}

func (r *recordingRoomService) ListRooms(context.Context, *livekit.ListRoomsRequest) (*livekit.ListRoomsResponse, error) {
	return &livekit.ListRoomsResponse{}, nil
}

func (r *recordingRoomService) DeleteRoom(context.Context, *livekit.DeleteRoomRequest) (*livekit.DeleteRoomResponse, error) {
	return &livekit.DeleteRoomResponse{}, nil
}

func (r *recordingRoomService) ListParticipants(context.Context, *livekit.ListParticipantsRequest) (*livekit.ListParticipantsResponse, error) {
	return &livekit.ListParticipantsResponse{}, nil
}

func (r *recordingRoomService) RemoveParticipant(_ context.Context, participant *livekit.RoomParticipantIdentity) (*livekit.RemoveParticipantResponse, error) {
	r.removed = participant
	return &livekit.RemoveParticipantResponse{}, nil
}

func (r *recordingRoomService) UpdateParticipant(context.Context, *livekit.UpdateParticipantRequest) (*livekit.ParticipantInfo, error) {
	return &livekit.ParticipantInfo{}, nil
}

type scriptedRoomService struct {
	rooms        []*livekit.Room
	participants map[string][]*livekit.ParticipantInfo
	removals     []*livekit.RoomParticipantIdentity
	removeErr    error
}

func (r *scriptedRoomService) ListRooms(context.Context, *livekit.ListRoomsRequest) (*livekit.ListRoomsResponse, error) {
	return &livekit.ListRoomsResponse{Rooms: r.rooms}, nil
}

func (r *scriptedRoomService) DeleteRoom(context.Context, *livekit.DeleteRoomRequest) (*livekit.DeleteRoomResponse, error) {
	return &livekit.DeleteRoomResponse{}, nil
}

func (r *scriptedRoomService) ListParticipants(_ context.Context, request *livekit.ListParticipantsRequest) (*livekit.ListParticipantsResponse, error) {
	return &livekit.ListParticipantsResponse{Participants: r.participants[request.GetRoom()]}, nil
}

func (r *scriptedRoomService) RemoveParticipant(_ context.Context, participant *livekit.RoomParticipantIdentity) (*livekit.RemoveParticipantResponse, error) {
	r.removals = append(r.removals, participant)
	if r.removeErr != nil {
		return nil, r.removeErr
	}
	return &livekit.RemoveParticipantResponse{}, nil
}

func (r *scriptedRoomService) UpdateParticipant(context.Context, *livekit.UpdateParticipantRequest) (*livekit.ParticipantInfo, error) {
	return &livekit.ParticipantInfo{}, nil
}

func liveKitParticipant(userID int64, generation uint64) *livekit.ParticipantInfo {
	return &livekit.ParticipantInfo{
		Identity: Identity(userID),
		Name:     "测试成员",
		Attributes: map[string]string{
			"user_id":                fmt.Sprint(userID),
			VoiceGenerationAttribute: fmt.Sprint(generation),
		},
	}
}

func TestExpiredParticipantRemovalKeepsTombstoneAndRefreshRetries(t *testing.T) {
	service := New("http://127.0.0.1:1", "ws://127.0.0.1:7880", "key", "secret")
	clock := time.Date(2026, time.July, 21, 3, 0, 0, 0, time.UTC)
	service.now = func() time.Time { return clock }
	roomName := GuildRoomName(3, 7)
	generation := uint64(clock.UnixNano())
	service.channelGuilds = map[int64]int64{7: 3}
	service.targets[12] = voiceTarget{
		GuildID: 3, ChannelID: 7, RoomName: roomName,
		Generation: generation, ExpiresAt: clock.Add(voiceTokenTTL),
	}
	service.rooms[7] = map[int64]VoiceParticipant{
		12: {UserID: 12, Identity: Identity(12), Generation: generation},
	}
	fake := &scriptedRoomService{removeErr: errors.New("livekit temporarily unavailable")}
	service.room = fake

	clock = clock.Add(20 * time.Minute)
	if err := service.RemoveParticipant(context.Background(), 12); err == nil {
		t.Fatal("first removal error was swallowed")
	}
	tombstone, ok := service.targets[12]
	if !ok || tombstone.ChannelID != 0 {
		t.Fatalf("revocation tombstone missing: %+v", tombstone)
	}
	if !tombstone.valid(clock) || tombstone.ExpiresAt.Before(clock.Add(revocationGraceTTL)) {
		t.Fatalf("tombstone expired too early at %v: %+v", clock, tombstone)
	}

	fake.removeErr = nil
	fake.rooms = []*livekit.Room{{Name: roomName}}
	fake.participants = map[string][]*livekit.ParticipantInfo{
		roomName: {liveKitParticipant(12, generation)},
	}
	if _, err := service.Refresh(context.Background()); err != nil {
		t.Fatalf("refresh after failed removal: %v", err)
	}
	if rooms := service.VoiceRooms(); len(rooms) != 0 {
		t.Fatalf("revoked participant returned after refresh: %+v", rooms)
	}
	if len(fake.removals) != 2 {
		t.Fatalf("removal calls = %+v, want initial attempt and refresh retry", fake.removals)
	}
	last := fake.removals[len(fake.removals)-1]
	if last.Room != roomName || last.Identity != Identity(12) {
		t.Fatalf("refresh retry = %+v", last)
	}
}

func TestRemoveParticipantFromChannelKeepsTombstoneAfterTokenExpiry(t *testing.T) {
	service := New("http://127.0.0.1:1", "ws://127.0.0.1:7880", "key", "secret")
	clock := time.Date(2026, time.July, 21, 3, 0, 0, 0, time.UTC)
	service.now = func() time.Time { return clock }
	fake := &scriptedRoomService{}
	service.room = fake
	generation := uint64(clock.UnixNano())
	roomName := GuildRoomName(3, 7)
	service.channelGuilds = map[int64]int64{7: 3}
	service.targets[12] = voiceTarget{
		GuildID: 3, ChannelID: 7, RoomName: roomName,
		Generation: generation, ExpiresAt: clock.Add(voiceTokenTTL),
	}
	service.rooms[7] = map[int64]VoiceParticipant{
		12: {UserID: 12, Identity: Identity(12), Generation: generation},
	}

	clock = clock.Add(20 * time.Minute)
	if err := service.RemoveParticipantFromChannel(context.Background(), 12, 3, 7); err != nil {
		t.Fatalf("remove expired target: %v", err)
	}
	tombstone, ok := service.targets[12]
	if !ok || tombstone.ChannelID != 0 || !tombstone.valid(clock) {
		t.Fatalf("tombstone after channel removal = %+v, present %t", tombstone, ok)
	}

	fake.removals = nil
	if service.ApplyWebhook(context.Background(), participantEvent(webhook.EventParticipantJoined, 7, 12, generation)) {
		t.Fatal("old generation rejoined after expired-token removal")
	}
	if len(fake.removals) != 1 || fake.removals[0].Room != roomName {
		t.Fatalf("old generation kick = %+v", fake.removals)
	}
}

func TestRemoveParticipantFromGuildUsesRoomGuildWhenTargetChannelIsZero(t *testing.T) {
	service := New("http://127.0.0.1:1", "ws://127.0.0.1:7880", "key", "secret")
	now := time.Date(2026, time.July, 21, 3, 0, 0, 0, time.UTC)
	service.now = func() time.Time { return now }
	fake := &scriptedRoomService{}
	service.room = fake
	generation := uint64(now.UnixNano())
	service.channelGuilds = map[int64]int64{7: 3, 8: 4}
	service.targets[12] = voiceTarget{
		GuildID: 3, RoomName: GuildRoomName(3, 7),
		Generation: generation, ExpiresAt: now.Add(revocationGraceTTL),
	}
	service.rooms[7] = map[int64]VoiceParticipant{
		12: {UserID: 12, Identity: Identity(12), Generation: generation},
	}
	service.rooms[8] = map[int64]VoiceParticipant{
		12: {UserID: 12, Identity: Identity(12), Generation: generation},
	}

	if err := service.RemoveParticipantFromGuild(context.Background(), 12, 3); err != nil {
		t.Fatalf("remove guild participant: %v", err)
	}
	if len(fake.removals) != 1 || fake.removals[0].Room != GuildRoomName(3, 7) {
		t.Fatalf("guild removal calls = %+v", fake.removals)
	}
	if _, exists := service.rooms[7][12]; exists {
		t.Fatal("target guild participant remained in snapshot")
	}
	if _, exists := service.rooms[8][12]; !exists {
		t.Fatal("other guild participant was removed from snapshot")
	}
}

func TestRemoveParticipantFromGuildDoesNotTouchAnotherGuildTarget(t *testing.T) {
	service := New("http://127.0.0.1:1", "ws://127.0.0.1:7880", "key", "secret")
	now := time.Date(2026, time.July, 21, 3, 0, 0, 0, time.UTC)
	service.now = func() time.Time { return now }
	fake := &scriptedRoomService{}
	service.room = fake
	generation := uint64(now.UnixNano())
	service.channelGuilds = map[int64]int64{7: 3, 8: 4}
	service.targets[12] = voiceTarget{
		GuildID: 4, ChannelID: 8, RoomName: GuildRoomName(4, 8),
		Generation: generation, ExpiresAt: now.Add(voiceTokenTTL),
	}
	service.rooms[7] = map[int64]VoiceParticipant{
		12: {UserID: 12, Identity: Identity(12), Generation: generation},
	}
	service.rooms[8] = map[int64]VoiceParticipant{
		12: {UserID: 12, Identity: Identity(12), Generation: generation},
	}

	if err := service.RemoveParticipantFromGuild(context.Background(), 12, 3); err != nil {
		t.Fatalf("remove stale guild room: %v", err)
	}
	if len(fake.removals) != 1 || fake.removals[0].Room != GuildRoomName(3, 7) {
		t.Fatalf("stale guild removal calls = %+v", fake.removals)
	}
	target := service.targets[12]
	if target.ChannelID != 8 || target.GuildID != 4 {
		t.Fatalf("other guild target changed: %+v", target)
	}
	if _, exists := service.rooms[8][12]; !exists {
		t.Fatal("other guild room participant was removed")
	}
}

func TestRemoveParticipantLogsStructuredDetails(t *testing.T) {
	var buf bytes.Buffer
	service := New("http://127.0.0.1:1", "ws://127.0.0.1:7880", "key", "secret")
	service.SetLogger(slog.New(slog.NewJSONHandler(&buf, nil)))
	fake := &scriptedRoomService{}
	service.room = fake
	generation := uint64(time.Now().UnixNano())
	roomName := GuildRoomName(3, 7)
	service.channelGuilds = map[int64]int64{7: 3}
	service.targets[12] = voiceTarget{
		GuildID: 3, ChannelID: 7, RoomName: roomName,
		Generation: generation, ExpiresAt: time.Now().Add(voiceTokenTTL),
	}
	service.rooms[7] = map[int64]VoiceParticipant{
		12: {UserID: 12, Identity: Identity(12), Generation: generation},
	}

	if err := service.RemoveParticipantFromChannel(context.Background(), 12, 3, 7); err != nil {
		t.Fatalf("remove participant: %v", err)
	}
	var entry map[string]any
	if err := json.Unmarshal(buf.Bytes(), &entry); err != nil {
		t.Fatalf("decode log entry %q: %v", buf.String(), err)
	}
	if entry["reason"] != "moderator_disconnect" || entry["room"] != roomName || entry["identity"] != Identity(12) {
		t.Fatalf("unexpected log entry: %+v", entry)
	}
	if entry["target_channel"] != float64(7) || entry["target_generation"] != float64(generation) || entry["participant_generation"] != float64(generation) {
		t.Fatalf("unexpected generation/channel fields: %+v", entry)
	}

	buf.Reset()
	fake.removeErr = errors.New("boom")
	service.targets[12] = voiceTarget{
		GuildID: 3, ChannelID: 7, RoomName: roomName,
		Generation: generation, ExpiresAt: time.Now().Add(voiceTokenTTL),
	}
	service.rooms[7] = map[int64]VoiceParticipant{
		12: {UserID: 12, Identity: Identity(12), Generation: generation},
	}
	if err := service.RemoveParticipant(context.Background(), 12); err == nil {
		t.Fatal("expected removal error")
	}
	entry = nil
	if err := json.Unmarshal(buf.Bytes(), &entry); err != nil {
		t.Fatalf("decode warn log entry %q: %v", buf.String(), err)
	}
	if entry["level"] != "WARN" || entry["reason"] != "admin_remove" || entry["error"] != "boom" {
		t.Fatalf("unexpected warn log entry: %+v", entry)
	}

	buf.Reset()
	fake.removeErr = nil
	service.targets[12] = voiceTarget{
		GuildID: 3, ChannelID: 7, RoomName: roomName,
		Generation: generation, ExpiresAt: time.Now().Add(voiceTokenTTL),
	}
	service.rooms[7] = map[int64]VoiceParticipant{
		12: {UserID: 12, Identity: Identity(12), Generation: generation},
	}
	if err := service.RemoveParticipantFromGuild(context.Background(), 12, 3); err != nil {
		t.Fatalf("remove guild participant: %v", err)
	}
	entry = nil
	if err := json.Unmarshal(buf.Bytes(), &entry); err != nil {
		t.Fatalf("decode guild_remove log entry %q: %v", buf.String(), err)
	}
	if entry["reason"] != "guild_remove" {
		t.Fatalf("guild removal log reason = %v, want guild_remove", entry["reason"])
	}
}

func TestApplyWebhookIgnoresStaleSameRoomJoinWithoutKicking(t *testing.T) {
	service := New("http://127.0.0.1:1", "ws://127.0.0.1:7880", "key", "secret")
	now := time.Date(2026, time.July, 21, 3, 0, 0, 0, time.UTC)
	service.now = func() time.Time { return now }
	fake := &scriptedRoomService{}
	service.room = fake
	roomName := GuildRoomName(3, 7)
	newGen := uint64(now.UnixNano())
	oldGen := newGen - 1
	service.channelGuilds = map[int64]int64{7: 3}
	service.targets[12] = voiceTarget{
		GuildID: 3, ChannelID: 7, RoomName: roomName,
		Generation: newGen, ExpiresAt: now.Add(voiceTokenTTL),
	}
	service.rooms[7] = map[int64]VoiceParticipant{
		12: {UserID: 12, Identity: Identity(12), Generation: newGen},
	}

	if service.ApplyWebhook(context.Background(), participantEvent(webhook.EventParticipantJoined, 7, 12, oldGen)) {
		t.Fatal("stale same-room join changed snapshot")
	}
	if len(fake.removals) != 0 {
		t.Fatalf("stale same-room join kicked active room: %+v", fake.removals)
	}
	if service.rooms[7][12].Generation != newGen {
		t.Fatalf("active participant generation changed: %+v", service.rooms[7][12])
	}

	if service.ApplyWebhook(context.Background(), participantEvent(webhook.EventParticipantJoined, 7, 12, 0)) {
		t.Fatal("zero-generation same-room join changed snapshot")
	}
	if len(fake.removals) != 0 {
		t.Fatalf("zero-generation same-room join kicked active room: %+v", fake.removals)
	}

	// Cross-room stale join must still be kicked.
	if service.ApplyWebhook(context.Background(), participantEvent(webhook.EventParticipantJoined, 8, 12, oldGen)) {
		t.Fatal("stale cross-room join changed snapshot")
	}
	if len(fake.removals) != 1 || fake.removals[0].Room != GuildRoomName(3, 8) {
		t.Fatalf("stale cross-room join removals = %+v, want room %s", fake.removals, GuildRoomName(3, 8))
	}

	// Zero-generation join in another room must still be kicked.
	fake.removals = nil
	if service.ApplyWebhook(context.Background(), participantEvent(webhook.EventParticipantJoined, 8, 12, 0)) {
		t.Fatal("zero-generation cross-room join changed snapshot")
	}
	if len(fake.removals) != 1 || fake.removals[0].Room != GuildRoomName(3, 8) {
		t.Fatalf("zero-generation cross-room join removals = %+v, want room %s", fake.removals, GuildRoomName(3, 8))
	}

	// Zero-generation join when target is a revocation tombstone must still be kicked.
	fake.removals = nil
	delete(service.rooms[7], 12)
	service.targets[12] = voiceTarget{
		GuildID: 3, ChannelID: 0, RoomName: roomName,
		Generation: newGen, ExpiresAt: now.Add(revocationGraceTTL),
	}
	if service.ApplyWebhook(context.Background(), participantEvent(webhook.EventParticipantJoined, 7, 12, 0)) {
		t.Fatal("zero-generation revoked join changed snapshot")
	}
	if len(fake.removals) != 1 || fake.removals[0].Room != roomName {
		t.Fatalf("zero-generation revoked join removals = %+v, want room %s", fake.removals, roomName)
	}
}

func TestRemoveParticipantFromGuildWithGenerationProtectsNewerSession(t *testing.T) {
	service := New("http://127.0.0.1:1", "ws://127.0.0.1:7880", "key", "secret")
	now := time.Date(2026, time.July, 21, 3, 0, 0, 0, time.UTC)
	service.now = func() time.Time { return now }
	fake := &scriptedRoomService{}
	service.room = fake
	roomName := GuildRoomName(3, 7)
	oldGen := uint64(now.UnixNano())
	newGen := oldGen + 10
	service.channelGuilds = map[int64]int64{7: 3}
	service.targets[12] = voiceTarget{
		GuildID: 3, ChannelID: 7, RoomName: roomName,
		Generation: newGen, ExpiresAt: now.Add(voiceTokenTTL),
	}
	service.rooms[7] = map[int64]VoiceParticipant{
		12: {UserID: 12, Identity: Identity(12), Generation: newGen},
	}

	removed, err := service.RemoveParticipantFromGuildWithGeneration(context.Background(), 12, 3, oldGen)
	if err != nil || removed {
		t.Fatalf("stale leave = removed %t, err %v; want false, nil", removed, err)
	}
	if len(fake.removals) != 0 {
		t.Fatalf("stale leave kicked newer session: %+v", fake.removals)
	}
	if target := service.targets[12]; target.Generation != newGen || target.ChannelID != 7 {
		t.Fatalf("stale leave mutated target: %+v", target)
	}

	// Even when s.rooms still holds oldGen (newGen webhook not arrived yet), do not kick the same room.
	service.rooms[7][12] = VoiceParticipant{UserID: 12, Identity: Identity(12), Generation: oldGen}
	removed, err = service.RemoveParticipantFromGuildWithGeneration(context.Background(), 12, 3, oldGen)
	if err != nil || removed {
		t.Fatalf("stale leave with lagged snapshot = removed %t, err %v; want false, nil", removed, err)
	}
	if len(fake.removals) != 0 {
		t.Fatalf("stale leave with lagged snapshot kicked same room: %+v", fake.removals)
	}

	// Matching generation removes and writes tombstone.
	service.rooms[7][12] = VoiceParticipant{UserID: 12, Identity: Identity(12), Generation: newGen}
	removed, err = service.RemoveParticipantFromGuildWithGeneration(context.Background(), 12, 3, newGen)
	if err != nil || !removed {
		t.Fatalf("matching leave = removed %t, err %v; want true, nil", removed, err)
	}
	if len(fake.removals) != 1 || fake.removals[0].Room != roomName {
		t.Fatalf("matching leave removals = %+v, want room %s", fake.removals, roomName)
	}
	if target := service.targets[12]; target.ChannelID != 0 || target.Generation != newGen {
		t.Fatalf("matching leave tombstone = %+v", target)
	}
}

func TestRefreshKeepsActiveSameRoomParticipantWhenNewerTokenNeverConnected(t *testing.T) {
	service := New("http://127.0.0.1:1", "ws://127.0.0.1:7880", "key", "secret")
	now := time.Date(2026, time.July, 21, 3, 0, 0, 0, time.UTC)
	service.now = func() time.Time { return now }
	roomName := GuildRoomName(3, 7)
	activeGen := uint64(now.UnixNano())
	unconnectedGen := activeGen + 10
	fake := &scriptedRoomService{
		rooms: []*livekit.Room{{Name: roomName}},
		participants: map[string][]*livekit.ParticipantInfo{
			roomName: {liveKitParticipant(12, activeGen)},
		},
	}
	service.room = fake
	service.targets[12] = voiceTarget{
		GuildID: 3, ChannelID: 7, RoomName: roomName,
		Generation: unconnectedGen, ExpiresAt: now.Add(voiceTokenTTL),
	}

	if _, err := service.Refresh(context.Background()); err != nil {
		t.Fatalf("refresh: %v", err)
	}
	if len(fake.removals) != 0 {
		t.Fatalf("refresh kicked active same-room session: %+v", fake.removals)
	}
	rooms := service.VoiceRooms()
	if len(rooms) != 1 || len(rooms[0].Participants) != 1 || rooms[0].Participants[0].Generation != activeGen {
		t.Fatalf("active participant missing after refresh: %+v", rooms)
	}
	if target := service.targets[12]; target.Generation != unconnectedGen {
		t.Fatalf("newer same-room target was overwritten: %+v", target)
	}

	// Cross-room mismatch must still be kicked.
	otherRoom := GuildRoomName(3, 8)
	service.targets[12] = voiceTarget{
		GuildID: 3, ChannelID: 8, RoomName: otherRoom,
		Generation: unconnectedGen, ExpiresAt: now.Add(voiceTokenTTL),
	}
	if _, err := service.Refresh(context.Background()); err != nil {
		t.Fatalf("cross-room refresh: %v", err)
	}
	if len(fake.removals) != 1 || fake.removals[0].Room != roomName {
		t.Fatalf("cross-room mismatch removals = %+v, want room %s", fake.removals, roomName)
	}
}

type hookableRoomService struct {
	scriptedRoomService
	onRemove func(participant *livekit.RoomParticipantIdentity)
}

func (r *hookableRoomService) RemoveParticipant(ctx context.Context, participant *livekit.RoomParticipantIdentity) (*livekit.RemoveParticipantResponse, error) {
	if r.onRemove != nil {
		r.onRemove(participant)
	}
	return r.scriptedRoomService.RemoveParticipant(ctx, participant)
}

func TestRefreshSkipsRemovalWhenUserRejoinedSameRoomBeforeUnlock(t *testing.T) {
	service := New("http://127.0.0.1:1", "ws://127.0.0.1:7880", "key", "secret")
	now := time.Date(2026, time.July, 21, 3, 0, 0, 0, time.UTC)
	service.now = func() time.Time { return now }
	roomA := GuildRoomName(3, 7)
	roomB := GuildRoomName(3, 8)
	gen1 := uint64(now.UnixNano())
	gen2 := gen1 + 10
	gen3 := gen2 + 10
	service.targets[12] = voiceTarget{
		GuildID: 3, ChannelID: 8, RoomName: roomB,
		Generation: gen2, ExpiresAt: now.Add(voiceTokenTTL),
	}
	service.targets[99] = voiceTarget{
		GuildID: 3, ChannelID: 7, RoomName: roomA,
		Generation: gen2, ExpiresAt: now.Add(voiceTokenTTL),
	}
	fake := &hookableRoomService{
		scriptedRoomService: scriptedRoomService{
			rooms: []*livekit.Room{{Name: roomA}, {Name: roomB}},
			participants: map[string][]*livekit.ParticipantInfo{
				roomA: {liveKitParticipant(12, gen1), liveKitParticipant(99, gen1)},
				roomB: {liveKitParticipant(12, gen2), liveKitParticipant(99, gen2)},
			},
		},
	}
	// When the first removal fires (for user 12 in roomA), simulate user 99
	// rejoining roomB with a newer generation before its queued removal runs.
	fake.onRemove = func(p *livekit.RoomParticipantIdentity) {
		if p.Identity == Identity(12) {
			service.mu.Lock()
			service.targets[99] = voiceTarget{
				GuildID: 3, ChannelID: 8, RoomName: roomB,
				Generation: gen3, ExpiresAt: now.Add(voiceTokenTTL),
			}
			service.mu.Unlock()
		}
	}
	service.room = fake

	if _, err := service.Refresh(context.Background()); err != nil {
		t.Fatalf("refresh: %v", err)
	}
	for _, removal := range fake.removals {
		if removal.Identity == Identity(99) && removal.Room == roomB {
			t.Fatalf("refresh removed user 99 from %s after newer rejoin: %+v", roomB, fake.removals)
		}
	}
	if len(fake.removals) != 1 || fake.removals[0].Identity != Identity(12) || fake.removals[0].Room != roomA {
		t.Fatalf("unexpected removals: %+v", fake.removals)
	}
}
