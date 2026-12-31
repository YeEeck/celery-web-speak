package httpapi

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"github.com/livekit/protocol/auth"
	"github.com/livekit/protocol/livekit"
	"github.com/livekit/protocol/webhook"
	"google.golang.org/protobuf/encoding/protojson"
	"google.golang.org/protobuf/proto"

	"github.com/yeck/celery-web-speak/internal/media"
	"github.com/yeck/celery-web-speak/internal/store"
)

type fakeLiveKitServer struct {
	mu            sync.Mutex
	rooms         []*livekit.Room
	participants  map[string][]*livekit.ParticipantInfo
	removals      []*livekit.RoomParticipantIdentity
	removeEntered chan struct{}
	releaseRemove chan struct{}
}

func newFakeLiveKitServer(t *testing.T) (*fakeLiveKitServer, *httptest.Server) {
	t.Helper()
	fake := &fakeLiveKitServer{participants: make(map[string][]*livekit.ParticipantInfo)}
	server := httptest.NewServer(fake)
	t.Cleanup(server.Close)
	return fake, server
}

func writeLiveKitProto(w http.ResponseWriter, message proto.Message) {
	body, err := proto.Marshal(message)
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "application/protobuf")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(body)
}

func (f *fakeLiveKitServer) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	switch r.URL.Path {
	case "/twirp/livekit.RoomService/ListRooms":
		f.mu.Lock()
		rooms := append([]*livekit.Room(nil), f.rooms...)
		f.mu.Unlock()
		writeLiveKitProto(w, &livekit.ListRoomsResponse{Rooms: rooms})
	case "/twirp/livekit.RoomService/ListParticipants":
		body, err := io.ReadAll(r.Body)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		var request livekit.ListParticipantsRequest
		if err := proto.Unmarshal(body, &request); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		f.mu.Lock()
		participants := append([]*livekit.ParticipantInfo(nil), f.participants[request.GetRoom()]...)
		f.mu.Unlock()
		writeLiveKitProto(w, &livekit.ListParticipantsResponse{Participants: participants})
	case "/twirp/livekit.RoomService/RemoveParticipant":
		body, err := io.ReadAll(r.Body)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		var request livekit.RoomParticipantIdentity
		if err := proto.Unmarshal(body, &request); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		f.mu.Lock()
		f.removals = append(f.removals, &request)
		entered := f.removeEntered
		release := f.releaseRemove
		f.mu.Unlock()
		if entered != nil {
			select {
			case entered <- struct{}{}:
			default:
			}
		}
		if release != nil {
			<-release
		}
		writeLiveKitProto(w, &livekit.RemoveParticipantResponse{})
	case "/twirp/livekit.RoomService/DeleteRoom":
		writeLiveKitProto(w, &livekit.DeleteRoomResponse{})
	default:
		http.NotFound(w, r)
	}
}

func newVoiceHTTPTestServer(t *testing.T, liveKitURL string) (*store.Store, store.User, *Server) {
	t.Helper()
	db, admin, server := newGuildHTTPTestServer(t)
	server.media = media.New(liveKitURL, "ws://127.0.0.1:7880", "key", "secret")
	return db, admin, server
}

func registerGuildTestClient(server *Server, user store.User, guildID int64) *client {
	connection := newClient(user)
	connection.guilds[guildID] = struct{}{}
	server.hub.register(connection)
	return connection
}

func waitForGuildEvent(t *testing.T, connection *client, guildID int64, eventType string) event {
	t.Helper()
	deadline := time.After(time.Second)
	for {
		select {
		case payload := <-connection.send:
			var item event
			if err := json.Unmarshal(payload, &item); err != nil {
				t.Fatalf("decode client event: %v", err)
			}
			if item.GuildID == guildID && item.Type == eventType {
				return item
			}
		case <-deadline:
			t.Fatalf("did not receive %s for guild %d", eventType, guildID)
		}
	}
}

func seedJoinedVoiceParticipant(t *testing.T, server *Server, guildID, channelID int64, user store.User) string {
	t.Helper()
	roomName := media.GuildRoomName(guildID, channelID)
	generation := uint64(time.Now().UnixNano())
	joined := &livekit.WebhookEvent{
		Event: webhook.EventParticipantJoined,
		Room:  &livekit.Room{Name: roomName},
		Participant: &livekit.ParticipantInfo{
			Identity: media.Identity(user.ID),
			Name:     user.DisplayName,
			Attributes: map[string]string{
				"user_id":                      fmt.Sprint(user.ID),
				media.VoiceGenerationAttribute: fmt.Sprint(generation),
			},
		},
	}
	if !server.media.ApplyWebhook(context.Background(), joined) {
		t.Fatal("voice participant seed was rejected")
	}
	return roomName
}

func signedWebhookRequest(t *testing.T, event *livekit.WebhookEvent) *http.Request {
	t.Helper()
	payload, err := protojson.Marshal(event)
	if err != nil {
		t.Fatal(err)
	}
	hash := sha256.Sum256(payload)
	hashValue := base64.StdEncoding.EncodeToString(hash[:])
	token, err := auth.NewAccessToken("key", "secret").SetSha256(hashValue).ToJWT()
	if err != nil {
		t.Fatal(err)
	}
	request := httptest.NewRequest(http.MethodPost, "/api/livekit/webhook", bytes.NewReader(payload))
	request.Header.Set("Authorization", token)
	request.Header.Set("Content-Type", "application/json")
	return request
}

func assertEmptyVoiceRoomsEvent(t *testing.T, item event) {
	t.Helper()
	rooms, ok := item.Data.([]any)
	if !ok || rooms == nil || len(rooms) != 0 {
		t.Fatalf("voice_rooms data = %#v, want empty non-null array", item.Data)
	}
}

func TestReconcileBroadcastsEmptyVoiceRoomsAfterLastParticipantLeaves(t *testing.T) {
	_, liveKit := newFakeLiveKitServer(t)
	db, admin, server := newVoiceHTTPTestServer(t, liveKit.URL)
	ctx := context.Background()
	guildID, err := db.DefaultGuildID(ctx)
	if err != nil {
		t.Fatal(err)
	}
	connection := registerGuildTestClient(server, admin, guildID)
	seedJoinedVoiceParticipant(t, server, guildID, 7, admin)

	server.reconcileVoiceRooms(ctx, "test_refresh")
	item := waitForGuildEvent(t, connection, guildID, "voice_rooms")
	assertEmptyVoiceRoomsEvent(t, item)
}

func TestRoomFinishedWebhookBroadcastsEmptyVoiceRooms(t *testing.T) {
	_, liveKit := newFakeLiveKitServer(t)
	db, admin, server := newVoiceHTTPTestServer(t, liveKit.URL)
	ctx := context.Background()
	guildID, err := db.DefaultGuildID(ctx)
	if err != nil {
		t.Fatal(err)
	}
	connection := registerGuildTestClient(server, admin, guildID)
	roomName := seedJoinedVoiceParticipant(t, server, guildID, 7, admin)

	request := signedWebhookRequest(t, &livekit.WebhookEvent{
		Event: webhook.EventRoomFinished,
		Room:  &livekit.Room{Name: roomName},
	})
	recorder := httptest.NewRecorder()
	server.handleLiveKitWebhook(recorder, request)
	if recorder.Code != http.StatusNoContent {
		t.Fatalf("webhook status = %d %s", recorder.Code, recorder.Body.String())
	}
	item := waitForGuildEvent(t, connection, guildID, "voice_rooms")
	assertEmptyVoiceRoomsEvent(t, item)
}

func TestGuildVoiceLeaveContinuesAfterRequestContextCancellation(t *testing.T) {
	fake, liveKit := newFakeLiveKitServer(t)
	fake.removeEntered = make(chan struct{}, 1)
	fake.releaseRemove = make(chan struct{})
	db, admin, server := newVoiceHTTPTestServer(t, liveKit.URL)
	ctx := context.Background()
	guildID, err := db.DefaultGuildID(ctx)
	if err != nil {
		t.Fatal(err)
	}
	connection := registerGuildTestClient(server, admin, guildID)
	roomName := seedJoinedVoiceParticipant(t, server, guildID, 7, admin)
	sessionToken, _, err := db.CreateSession(ctx, admin.ID, time.Hour)
	if err != nil {
		t.Fatal(err)
	}

	requestCtx, cancel := context.WithCancel(context.Background())
	request := httptest.NewRequest(http.MethodPost, "/api/guilds/"+formatID(guildID)+"/voice/leave", nil).WithContext(requestCtx)
	request.AddCookie(&http.Cookie{Name: "test_session", Value: sessionToken})
	recorder := httptest.NewRecorder()
	done := make(chan struct{})
	go func() {
		server.Handler().ServeHTTP(recorder, request)
		close(done)
	}()

	select {
	case <-fake.removeEntered:
	case <-time.After(time.Second):
		t.Fatal("leave did not call LiveKit RemoveParticipant")
	}
	cancel()
	close(fake.releaseRemove)
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("leave handler did not finish after request cancellation")
	}
	if recorder.Code != http.StatusNoContent {
		t.Fatalf("leave status = %d %s", recorder.Code, recorder.Body.String())
	}
	fake.mu.Lock()
	removals := append([]*livekit.RoomParticipantIdentity(nil), fake.removals...)
	fake.mu.Unlock()
	if len(removals) != 1 || removals[0].Room != roomName || removals[0].Identity != media.Identity(admin.ID) {
		t.Fatalf("LiveKit removals = %+v, want %s/%s", removals, roomName, media.Identity(admin.ID))
	}
	item := waitForGuildEvent(t, connection, guildID, "voice_rooms")
	if _, ok := item.Data.([]any); !ok {
		t.Fatalf("voice_rooms data = %#v, want array", item.Data)
	}
}

func TestHTTPRequestLogsIncludeStatusAndUserID(t *testing.T) {
	_, liveKit := newFakeLiveKitServer(t)
	db, admin, server := newVoiceHTTPTestServer(t, liveKit.URL)
	var buf bytes.Buffer
	server.logger = slog.New(slog.NewJSONHandler(&buf, nil))
	ctx := context.Background()
	guildID, err := db.DefaultGuildID(ctx)
	if err != nil {
		t.Fatal(err)
	}
	sessionToken, _, err := db.CreateSession(ctx, admin.ID, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	request := httptest.NewRequest(http.MethodPost, "/api/guilds/"+formatID(guildID)+"/voice/leave", nil)
	request.AddCookie(&http.Cookie{Name: "test_session", Value: sessionToken})
	recorder := httptest.NewRecorder()
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusNoContent {
		t.Fatalf("leave status = %d %s", recorder.Code, recorder.Body.String())
	}
	var found bool
	for _, line := range bytes.Split(bytes.TrimSpace(buf.Bytes()), []byte("\n")) {
		var entry map[string]any
		if err := json.Unmarshal(line, &entry); err != nil {
			t.Fatalf("decode log line %q: %v", string(line), err)
		}
		if entry["msg"] == "http request" {
			found = true
			if entry["status"] != float64(http.StatusNoContent) || entry["user_id"] != float64(admin.ID) {
				t.Fatalf("http request log = %+v, want status=204 user_id=%d", entry, admin.ID)
			}
		}
	}
	if !found {
		t.Fatalf("missing http request log in %s", buf.String())
	}
}

func TestGuildVoiceLeaveGenerationGuard(t *testing.T) {
	fake, liveKit := newFakeLiveKitServer(t)
	db, admin, server := newVoiceHTTPTestServer(t, liveKit.URL)
	ctx := context.Background()
	guildID, err := db.DefaultGuildID(ctx)
	if err != nil {
		t.Fatal(err)
	}
	seedJoinedVoiceParticipant(t, server, guildID, 7, admin)
	sessionToken, _, err := db.CreateSession(ctx, admin.ID, time.Hour)
	if err != nil {
		t.Fatal(err)
	}

	// Query param with stale generation must be ignored with 204.
	request := httptest.NewRequest(http.MethodPost, "/api/guilds/"+formatID(guildID)+"/voice/leave?generation=1", nil)
	request.AddCookie(&http.Cookie{Name: "test_session", Value: sessionToken})
	recorder := httptest.NewRecorder()
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusNoContent {
		t.Fatalf("stale query leave status = %d %s", recorder.Code, recorder.Body.String())
	}

	// Query param with unknown ContentLength (-1, e.g. chunked empty body) must succeed.
	request = httptest.NewRequest(http.MethodPost, "/api/guilds/"+formatID(guildID)+"/voice/leave?generation=1", nil)
	request.ContentLength = -1
	request.AddCookie(&http.Cookie{Name: "test_session", Value: sessionToken})
	recorder = httptest.NewRecorder()
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusNoContent {
		t.Fatalf("chunked empty body query leave status = %d %s", recorder.Code, recorder.Body.String())
	}

	// JSON body with stale generation must be ignored with 204.
	request = httptest.NewRequest(http.MethodPost, "/api/guilds/"+formatID(guildID)+"/voice/leave", bytes.NewBufferString(`{"generation":"1"}`))
	request.Header.Set("Content-Type", "application/json")
	request.AddCookie(&http.Cookie{Name: "test_session", Value: sessionToken})
	recorder = httptest.NewRecorder()
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusNoContent {
		t.Fatalf("stale json leave status = %d %s", recorder.Code, recorder.Body.String())
	}

	fake.mu.Lock()
	removals := len(fake.removals)
	fake.mu.Unlock()
	if removals != 0 {
		t.Fatalf("stale leave triggered %d LiveKit removals", removals)
	}
	if rooms := server.media.VoiceRooms(); len(rooms) != 1 || len(rooms[0].Participants) != 1 {
		t.Fatalf("active participant lost after stale leave: %+v", rooms)
	}

	// Invalid generation is rejected with 400.
	request = httptest.NewRequest(http.MethodPost, "/api/guilds/"+formatID(guildID)+"/voice/leave?generation=abc", nil)
	request.AddCookie(&http.Cookie{Name: "test_session", Value: sessionToken})
	recorder = httptest.NewRecorder()
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusBadRequest {
		t.Fatalf("invalid generation status = %d %s, want 400", recorder.Code, recorder.Body.String())
	}
}
