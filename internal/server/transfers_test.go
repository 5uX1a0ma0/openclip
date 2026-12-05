package server

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"openlist-clipboard/internal/storage"
)

func transferRequest(t *testing.T, h http.Handler, g testGroup, method, path string, payload any, status int) storage.Transfer {
	t.Helper()
	var raw []byte
	if b, ok := payload.([]byte); ok {
		raw = b
	} else if payload != nil {
		raw, _ = json.Marshal(payload)
	}
	req := signedRequest(t, method, "/api/v1/groups/"+g.id+path, raw, g, "")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != status {
		t.Fatalf("%s %s: status=%d expected=%d body=%s", method, path, rec.Code, status, rec.Body.String())
	}
	var session storage.Transfer
	_ = json.Unmarshal(rec.Body.Bytes(), &session)
	return session
}
func uploadedSession(t *testing.T, h http.Handler, g testGroup, id string) storage.Transfer {
	t.Helper()
	session := transferRequest(t, h, g, "POST", "/transfers", map[string]any{"id": id, "sizes": []int{64, 64}}, 201)
	for i := 0; i < 2; i++ {
		transferRequest(t, h, g, "PUT", fmt.Sprintf("/transfers/%s/chunks/%d", id, i), bytes.Repeat([]byte{byte(i + 1)}, 64), 200)
	}
	return session
}
func TestTransferIdempotenceCommitAndCancellation(t *testing.T) {
	h, store := testServer()
	g := newTestGroup(t, 1)
	createGroup(t, h, g, 201)
	id := strings.Repeat("s", 22)
	session := uploadedSession(t, h, g, id)
	duplicate := transferRequest(t, h, g, "POST", "/transfers", map[string]any{"id": id, "sizes": []int{64, 64}}, 200)
	if duplicate.Chunks[0].BlobID != session.Chunks[0].BlobID {
		t.Fatal("ids changed on retry")
	}
	transferRequest(t, h, g, "PUT", "/transfers/"+id+"/chunks/0", bytes.Repeat([]byte{1}, 64), 200)
	transferRequest(t, h, g, "PUT", "/transfers/"+id+"/chunks/0", bytes.Repeat([]byte{3}, 64), 409)
	transferRequest(t, h, g, "POST", "/transfers/"+id+"/commit", map[string]string{"baseHash": "wrong", "blob": base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{9}, 64))}, 409)
	data := bytes.Repeat([]byte{9}, 64)
	commit := transferRequest(t, h, g, "POST", "/transfers/"+id+"/commit", map[string]string{"baseHash": "", "blob": base64.StdEncoding.EncodeToString(data)}, 200)
	if commit.State != "committed" || commit.TargetHash != hash(data) {
		t.Fatalf("invalid commit: %+v", commit)
	}
	again := transferRequest(t, h, g, "POST", "/transfers/"+id+"/commit", map[string]string{"baseHash": "", "blob": base64.StdEncoding.EncodeToString(data)}, 200)
	if again.TargetHash != commit.TargetHash {
		t.Fatal("commit retry changed hash")
	}
	cancelled := transferRequest(t, h, g, "DELETE", "/transfers/"+id, nil, 200)
	if cancelled.State != "committed" {
		t.Fatal("cancellation beat a completed commit")
	}
	if _, _, err := store.ReadBlob(context.Background(), g.id, session.Chunks[0].BlobID); err != nil {
		t.Fatal("deleted committed blob")
	}
	id = strings.Repeat("t", 22)
	session = uploadedSession(t, h, g, id)
	cancelled = transferRequest(t, h, g, "DELETE", "/transfers/"+id, nil, 200)
	if cancelled.State != "cancelled" || cancelled.CleanupPending {
		t.Fatalf("not cleaned: %+v", cancelled)
	}
	for _, chunk := range session.Chunks {
		if _, _, err := store.ReadBlob(context.Background(), g.id, chunk.BlobID); !errors.Is(err, storage.ErrNotFound) {
			t.Fatal("orphan blob")
		}
	}
	transferRequest(t, h, g, "POST", "/transfers/"+id+"/commit", map[string]string{"blob": base64.StdEncoding.EncodeToString(data)}, 409)
}
func recoveryAPI(store storage.Store) *API {
	return &API{cfg: Config{MaxBlobBytes: 1024}, store: store, events: NewIndexEventHub(), transfers: transferRuntime{active: make(map[string]map[int]*activeChunk)}}
}
func TestTransferRestartRecoversCommitIntentAndPreservesConflicts(t *testing.T) {
	for _, scenario := range []string{"base", "target", "conflict"} {
		t.Run(scenario, func(t *testing.T) {
			store := newMemoryStore()
			now := time.Now()
			base := bytes.Repeat([]byte{1}, 64)
			target := bytes.Repeat([]byte{2}, 64)
			current := base
			if scenario == "target" {
				current = target
			}
			if scenario == "conflict" {
				current = bytes.Repeat([]byte{3}, 64)
			}
			_ = store.WriteIndex(context.Background(), "group", current)
			session := storage.Transfer{ID: "session", GroupID: "group", State: "committing", BaseHash: hash(base), TargetHash: hash(target), IndexBlob: base64.StdEncoding.EncodeToString(target), CreatedAt: now.UnixMilli(), UpdatedAt: now.UnixMilli()}
			_ = store.WriteTransfer(context.Background(), session)
			err := recoveryAPI(store).reconcileTransfers(context.Background(), now)
			recovered, _ := store.ReadTransfer(context.Background(), "group", "session")
			if scenario == "conflict" {
				if !errors.Is(err, errCommitConflict) || recovered.State != "committing" {
					t.Fatalf("lost unresolved intent: %v %+v", err, recovered)
				}
				return
			}
			if err != nil || recovered.State != "committed" {
				t.Fatalf("not recovered: %v %+v", err, recovered)
			}
			actual, _ := store.ReadIndex(context.Background(), "group")
			if !bytes.Equal(actual, target) {
				t.Fatal("target index not restored")
			}
		})
	}
}

type faultStore struct {
	*memoryStore
	faultMu          sync.Mutex
	failConfirmation bool
	failCancellation bool
	failDelete       bool
	entered          chan struct{}
	release          chan struct{}
	active           int
	peak             int
}

func (s *faultStore) WriteTransfer(ctx context.Context, t storage.Transfer) error {
	s.faultMu.Lock()
	if s.failCancellation && t.State == "cancelling" {
		s.faultMu.Unlock()
		return errors.New("cancellation intent unavailable")
	}
	fail := s.failConfirmation && t.State == "committed"
	if fail {
		s.failConfirmation = false
	}
	s.faultMu.Unlock()
	if fail {
		return errors.New("lost confirmation")
	}
	return s.memoryStore.WriteTransfer(ctx, t)
}
func (s *faultStore) DeleteBlob(ctx context.Context, g, id string) error {
	s.faultMu.Lock()
	fail := s.failDelete
	s.faultMu.Unlock()
	if fail {
		return errors.New("storage unavailable")
	}
	return s.memoryStore.DeleteBlob(ctx, g, id)
}
func (s *faultStore) WriteBlob(ctx context.Context, g, id string, data io.ReadSeeker, size int64) error {
	s.faultMu.Lock()
	s.active++
	if s.active > s.peak {
		s.peak = s.active
	}
	s.faultMu.Unlock()
	if s.entered != nil {
		s.entered <- struct{}{}
	}
	if s.release != nil {
		<-s.release
	}
	err := s.memoryStore.WriteBlob(ctx, g, id, data, size)
	s.faultMu.Lock()
	s.active--
	s.faultMu.Unlock()
	return err
}
func TestTransferConfirmationLossIsRecoveredByStatusQuery(t *testing.T) {
	store := &faultStore{memoryStore: newMemoryStore(), failConfirmation: true}
	h := New(Config{MaxBlobBytes: 1024, CreatePassword: "create-secret"}, store)
	g := newTestGroup(t, 1)
	createGroup(t, h, g, 201)
	id := strings.Repeat("u", 22)
	uploadedSession(t, h, g, id)
	data := bytes.Repeat([]byte{4}, 64)
	transferRequest(t, h, g, "POST", "/transfers/"+id+"/commit", map[string]string{"blob": base64.StdEncoding.EncodeToString(data)}, 502)
	status := transferRequest(t, h, g, "GET", "/transfers/"+id, nil, 200)
	if status.State != "committed" || status.TargetHash != hash(data) {
		t.Fatal("lost commit was not confirmed")
	}
}
func TestTransferConcurrentWritesAndCancellationWaitForLateStorage(t *testing.T) {
	store := &faultStore{memoryStore: newMemoryStore(), entered: make(chan struct{}, 3), release: make(chan struct{})}
	h := New(Config{MaxBlobBytes: 1024, CreatePassword: "create-secret"}, store)
	g := newTestGroup(t, 1)
	createGroup(t, h, g, 201)
	id := strings.Repeat("v", 22)
	session := transferRequest(t, h, g, "POST", "/transfers", map[string]any{"id": id, "sizes": []int{64, 64, 64}}, 201)
	done := make(chan int, 3)
	for i := 0; i < 3; i++ {
		req := signedRequest(t, "PUT", fmt.Sprintf("/api/v1/groups/%s/transfers/%s/chunks/%d", g.id, id, i), bytes.Repeat([]byte{byte(i)}, 64), g, "")
		go func() { rec := httptest.NewRecorder(); h.ServeHTTP(rec, req); done <- rec.Code }()
	}
	for i := 0; i < 3; i++ {
		select {
		case <-store.entered:
		case <-time.After(time.Second):
			t.Fatal("chunks did not run concurrently")
		}
	}
	req := signedRequest(t, "DELETE", "/api/v1/groups/"+g.id+"/transfers/"+id, nil, g, "")
	cancelDone := make(chan *httptest.ResponseRecorder, 1)
	go func() { rec := httptest.NewRecorder(); h.ServeHTTP(rec, req); cancelDone <- rec }()
	deadline := time.Now().Add(time.Second)
	for {
		state, _ := store.ReadTransfer(context.Background(), g.id, id)
		if state.State == "cancelling" {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("cancellation did not change state")
		}
		time.Sleep(time.Millisecond)
	}
	select {
	case <-cancelDone:
		t.Fatal("cancel returned before late write ended")
	default:
	}
	close(store.release)
	for i := 0; i < 3; i++ {
		if code := <-done; code != 409 {
			t.Fatalf("late upload status %d", code)
		}
	}
	rec := <-cancelDone
	if rec.Code != 200 {
		t.Fatalf("cancel failed: %s", rec.Body.String())
	}
	for _, chunk := range session.Chunks {
		if _, _, err := store.ReadBlob(context.Background(), g.id, chunk.BlobID); !errors.Is(err, storage.ErrNotFound) {
			t.Fatal("late blob leaked")
		}
	}
	if store.peak != 3 {
		t.Fatalf("network peak %d", store.peak)
	}
}
func TestTransferCleanupRetriesFailuresAndLateWritesAndExpires(t *testing.T) {
	store := &faultStore{memoryStore: newMemoryStore(), failDelete: true}
	h := New(Config{MaxBlobBytes: 1024, CreatePassword: "create-secret"}, store)
	g := newTestGroup(t, 1)
	createGroup(t, h, g, 201)
	id := strings.Repeat("w", 22)
	session := uploadedSession(t, h, g, id)
	pending := transferRequest(t, h, g, "DELETE", "/transfers/"+id, nil, 202)
	if !pending.CleanupPending {
		t.Fatal("cleanup falsely succeeded")
	}
	store.faultMu.Lock()
	store.failDelete = false
	store.faultMu.Unlock()
	api := recoveryAPI(store)
	now := time.Now()
	if err := api.reconcileTransfers(context.Background(), now); err != nil {
		t.Fatal(err)
	}
	_ = store.memoryStore.WriteBlob(context.Background(), g.id, session.Chunks[0].BlobID, bytes.NewReader([]byte("late")), 4)
	if err := api.reconcileTransfers(context.Background(), now.Add(5*time.Minute)); err != nil {
		t.Fatal(err)
	}
	if _, _, err := store.ReadBlob(context.Background(), g.id, session.Chunks[0].BlobID); !errors.Is(err, storage.ErrNotFound) {
		t.Fatal("late blob was not cleaned")
	}
	if err := api.reconcileTransfers(context.Background(), now.Add(25*time.Hour)); err != nil {
		t.Fatal(err)
	}
	if _, err := store.ReadTransfer(context.Background(), g.id, id); !errors.Is(err, storage.ErrNotFound) {
		t.Fatal("expired record remains")
	}
}
func TestChunkRateLimitIsIndependentAndIncludesRetryAfter(t *testing.T) {
	h, _ := testServer()
	for i := 0; i < 600; i++ {
		r := httptest.NewRecorder()
		h.ServeHTTP(r, httptest.NewRequest("PUT", "/api/v1/groups/invalid/transfers/id/chunks/0", nil))
		if r.Code == 429 {
			t.Fatalf("chunk limit at %d", i)
		}
	}
	r := httptest.NewRecorder()
	h.ServeHTTP(r, httptest.NewRequest("PUT", "/api/v1/groups/invalid/transfers/id/chunks/0", nil))
	if r.Code != 429 || r.Header().Get("Retry-After") == "" {
		t.Fatal("missing chunk limit or retry delay")
	}
	r = httptest.NewRecorder()
	h.ServeHTTP(r, httptest.NewRequest("GET", "/api/health", nil))
	if r.Code != 200 {
		t.Fatal("chunk traffic consumed control budget")
	}
}

func TestCommitAndCancelCompeteUnderGroupLock(t *testing.T) {
	h, store := testServer()
	g := newTestGroup(t, 1)
	createGroup(t, h, g, 201)
	for attempt := 0; attempt < 20; attempt++ {
		id := fmt.Sprintf("competition-session-%04d", attempt)
		session := uploadedSession(t, h, g, id)
		base := ""
		if raw, err := store.ReadIndex(context.Background(), g.id); err == nil {
			base = hash(raw)
		}
		target := bytes.Repeat([]byte{byte(attempt)}, 64)
		body, _ := json.Marshal(map[string]string{"baseHash": base, "blob": base64.StdEncoding.EncodeToString(target)})
		commitReq := signedRequest(t, "POST", "/api/v1/groups/"+g.id+"/transfers/"+id+"/commit", body, g, "")
		cancelReq := signedRequest(t, "DELETE", "/api/v1/groups/"+g.id+"/transfers/"+id, nil, g, "")
		start := make(chan struct{})
		committed := make(chan int, 1)
		cancelled := make(chan storage.Transfer, 1)
		go func() { <-start; rec := httptest.NewRecorder(); h.ServeHTTP(rec, commitReq); committed <- rec.Code }()
		go func() {
			<-start
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, cancelReq)
			var result storage.Transfer
			_ = json.Unmarshal(rec.Body.Bytes(), &result)
			cancelled <- result
		}()
		close(start)
		status := <-committed
		result := <-cancelled
		switch result.State {
		case "committed":
			if status != 200 {
				t.Fatalf("commit won but status=%d", status)
			}
			if _, _, err := store.ReadBlob(context.Background(), g.id, session.Chunks[0].BlobID); err != nil {
				t.Fatal("committed content deleted")
			}
		case "cancelled":
			if status != 409 {
				t.Fatalf("cancel won but commit status=%d", status)
			}
			if _, _, err := store.ReadBlob(context.Background(), g.id, session.Chunks[0].BlobID); !errors.Is(err, storage.ErrNotFound) {
				t.Fatal("cancelled content remains")
			}
		default:
			t.Fatalf("uncertain result: %+v", result)
		}
	}
}

func TestIdleTransferEntersCleanupAndKeepsRecordForLateWrites(t *testing.T) {
	store := newMemoryStore()
	old := time.Now().Add(-25 * time.Hour)
	session := storage.Transfer{ID: "idle", GroupID: "group", State: "uploading", CreatedAt: old.UnixMilli(), UpdatedAt: old.UnixMilli(), Chunks: []storage.TransferChunk{{BlobID: "blob", Size: 64}}}
	_ = store.WriteTransfer(context.Background(), session)
	api := recoveryAPI(store)
	now := time.Now()
	if err := api.reconcileTransfers(context.Background(), now); err != nil {
		t.Fatal(err)
	}
	state, err := store.ReadTransfer(context.Background(), "group", "idle")
	if err != nil || state.State != "cancelled" || state.UpdatedAt != now.UnixMilli() {
		t.Fatal("idle session was not retained for cleanup")
	}
	_ = store.WriteBlob(context.Background(), "group", "blob", bytes.NewReader([]byte("late")), 4)
	if err := api.reconcileTransfers(context.Background(), now.Add(5*time.Minute)); err != nil {
		t.Fatal(err)
	}
	if _, _, err := store.ReadBlob(context.Background(), "group", "blob"); !errors.Is(err, storage.ErrNotFound) {
		t.Fatal("idle session leaked a late write")
	}
}

func TestExpiredCleanupWaitsForPersistedCancellation(t *testing.T) {
	store := &faultStore{memoryStore: newMemoryStore(), failCancellation: true}
	old := time.Now().Add(-25 * time.Hour)
	session := storage.Transfer{ID: "uploading", GroupID: "group", State: "uploading", UpdatedAt: old.UnixMilli(), Chunks: []storage.TransferChunk{{BlobID: "blob", Size: 4}}}
	if err := store.WriteTransfer(context.Background(), session); err != nil {
		t.Fatal(err)
	}
	if err := store.WriteBlob(context.Background(), "group", "blob", bytes.NewReader([]byte("data")), 4); err != nil {
		t.Fatal(err)
	}
	api := recoveryAPI(store)
	if err := api.reconcileTransfers(context.Background(), time.Now()); err == nil {
		t.Fatal("cleanup ignored a failed cancellation intent")
	}
	if _, _, err := store.ReadBlob(context.Background(), "group", "blob"); err != nil {
		t.Fatal("cleanup deleted an active upload")
	}
	state, err := store.ReadTransfer(context.Background(), "group", "uploading")
	if err != nil || state.State != "uploading" {
		t.Fatal("failed intent changed the session state")
	}
	store.faultMu.Lock()
	store.failCancellation = false
	store.faultMu.Unlock()
	if err := api.reconcileTransfers(context.Background(), time.Now()); err != nil {
		t.Fatal(err)
	}
	if _, _, err := store.ReadBlob(context.Background(), "group", "blob"); !errors.Is(err, storage.ErrNotFound) {
		t.Fatal("cleanup did not retry after cancellation intent recovered")
	}
}
