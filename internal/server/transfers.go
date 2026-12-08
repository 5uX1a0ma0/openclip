package server

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"log"
	"net/http"
	"strconv"
	"sync"
	"time"

	"openlist-clipboard/internal/storage"
)

var errCommitConflict = errors.New("commit conflicts with current index")

type activeChunk struct {
	cancel context.CancelFunc
	done   chan struct{}
}
type transferRuntime struct {
	mu     sync.Mutex
	active map[string]map[int]*activeChunk
}

func transferKey(group, id string) string { return group + "/" + id }
func (a *API) readTransfer(w http.ResponseWriter, r *http.Request, group string) (storage.Transfer, bool) {
	id := r.PathValue("transferID")
	if !noncePattern.MatchString(id) {
		writeError(w, 400, "invalid transfer id")
		return storage.Transfer{}, false
	}
	t, err := a.readStoredTransfer(r.Context(), group, id)
	if err != nil {
		if errors.Is(err, storage.ErrNotFound) {
			writeError(w, 404, "transfer not found")
		} else {
			writeError(w, 502, "transfer read failed")
		}
		return t, false
	}
	return t, true
}
func (a *API) readStoredTransfer(ctx context.Context, group, id string) (storage.Transfer, error) {
	endStorage := measureTransferStorage(ctx)
	defer endStorage()
	return a.store.ReadTransfer(ctx, group, id)
}
func (a *API) writeStoredTransfer(ctx context.Context, t storage.Transfer) error {
	endStorage := measureTransferStorage(ctx)
	defer endStorage()
	return a.store.WriteTransfer(ctx, t)
}
func transferResult(w http.ResponseWriter, status int, t storage.Transfer) {
	// The encrypted commit journal stays in storage; clients only need status and its hash.
	t.IndexBlob = ""
	t.ClientID = ""
	writeJSON(w, status, t)
}
func (a *API) postTransfer(w http.ResponseWriter, r *http.Request, group string) {
	var req struct {
		ID    string  `json:"id"`
		Sizes []int64 `json:"sizes"`
	}
	if decodeJSON(r, &req, 1<<20) != nil || !noncePattern.MatchString(req.ID) || len(req.Sizes) == 0 || len(req.Sizes) > 4096 {
		writeError(w, 400, "invalid transfer")
		return
	}
	for _, size := range req.Sizes {
		if size < 32 || size > a.cfg.MaxBlobBytes {
			writeError(w, 400, "invalid chunk size")
			return
		}
	}
	lock := a.indexLock(group)
	lock.Lock()
	defer lock.Unlock()
	existing, err := a.readStoredTransfer(r.Context(), group, req.ID)
	if err == nil {
		if len(existing.Chunks) != len(req.Sizes) {
			writeError(w, 409, "transfer conflict")
			return
		}
		for i, size := range req.Sizes {
			if size != existing.Chunks[i].Size {
				writeError(w, 409, "transfer conflict")
				return
			}
		}
		transferResult(w, 200, existing)
		return
	}
	if !errors.Is(err, storage.ErrNotFound) {
		writeError(w, 502, "transfer read failed")
		return
	}
	now := time.Now()
	t := storage.Transfer{ID: req.ID, GroupID: group, State: "uploading", CreatedAt: now.UnixMilli(), UpdatedAt: now.UnixMilli(), Chunks: make([]storage.TransferChunk, len(req.Sizes))}
	for i, size := range req.Sizes {
		id, err := newClipID(now)
		if err != nil {
			writeError(w, 500, "id generation failed")
			return
		}
		t.Chunks[i] = storage.TransferChunk{BlobID: id, Size: size}
	}
	if a.writeStoredTransfer(r.Context(), t) != nil {
		writeError(w, 502, "transfer write failed")
		return
	}
	transferResult(w, 201, t)
}
func (a *API) getTransfer(w http.ResponseWriter, r *http.Request, group string) {
	lock := a.indexLock(group)
	lock.Lock()
	defer lock.Unlock()
	t, ok := a.readTransfer(w, r, group)
	if !ok {
		return
	}
	if t.State == "committing" {
		if err := a.recoverCommit(r.Context(), &t); err != nil && !errors.Is(err, errCommitConflict) {
			writeError(w, 502, "commit recovery failed")
			return
		}
	}
	transferResult(w, 200, t)
}
func (a *API) putTransferChunk(w http.ResponseWriter, r *http.Request, group string) {
	index, err := strconv.Atoi(r.PathValue("chunkIndex"))
	if err != nil || index < 0 {
		writeError(w, 400, "invalid chunk index")
		return
	}
	body := signedRequestBody(r)
	if body == nil {
		writeError(w, 400, "missing chunk")
		return
	}
	lock := a.indexLock(group)
	lock.Lock()
	t, ok := a.readTransfer(w, r, group)
	if !ok {
		lock.Unlock()
		return
	}
	if t.State != "uploading" || index >= len(t.Chunks) {
		lock.Unlock()
		writeError(w, 409, "transfer is not uploading")
		return
	}
	chunk := t.Chunks[index]
	if body.size != chunk.Size || (chunk.Hash != "" && chunk.Hash != body.hashHex) {
		lock.Unlock()
		writeError(w, 409, "chunk content conflict")
		return
	}
	if chunk.Complete {
		lock.Unlock()
		writeJSON(w, 200, map[string]any{"clipId": chunk.BlobID, "size": chunk.Size, "hash": chunk.Hash})
		return
	}
	key := transferKey(group, t.ID)
	a.transfers.mu.Lock()
	if a.transfers.active[key] == nil {
		a.transfers.active[key] = make(map[int]*activeChunk)
	}
	if existing := a.transfers.active[key][index]; existing != nil {
		a.transfers.mu.Unlock()
		lock.Unlock()
		select {
		case <-existing.done:
			a.putTransferChunk(w, r, group)
		case <-r.Context().Done():
		}
		return
	}
	ctx, cancel := context.WithCancel(r.Context())
	active := &activeChunk{cancel: cancel, done: make(chan struct{})}
	a.transfers.active[key][index] = active
	a.transfers.mu.Unlock()
	defer func() {
		cancel()
		a.transfers.mu.Lock()
		delete(a.transfers.active[key], index)
		if len(a.transfers.active[key]) == 0 {
			delete(a.transfers.active, key)
		}
		close(active.done)
		a.transfers.mu.Unlock()
	}()
	t.Chunks[index].Hash = body.hashHex
	t.UpdatedAt = time.Now().UnixMilli()
	if err = a.writeStoredTransfer(ctx, t); err != nil {
		lock.Unlock()
		writeError(w, 502, "chunk intent write failed")
		return
	}
	lock.Unlock()
	endStorage := measureTransferStorage(ctx)
	err = a.store.WriteBlob(ctx, group, chunk.BlobID, body.reader, body.size)
	endStorage()
	lock.Lock()
	defer lock.Unlock()
	t, ok = a.readTransfer(w, r, group)
	if !ok {
		return
	}
	if t.State != "uploading" {
		writeError(w, 409, "transfer cancelled")
		return
	}
	if err != nil {
		writeError(w, 502, "chunk upload failed")
		return
	}
	t.Chunks[index].Complete = true
	t.UpdatedAt = time.Now().UnixMilli()
	if a.writeStoredTransfer(ctx, t) != nil {
		writeError(w, 502, "chunk confirmation failed")
		return
	}
	writeJSON(w, 200, map[string]any{"clipId": chunk.BlobID, "size": chunk.Size, "hash": body.hashHex})
}
func (a *API) commitTransfer(w http.ResponseWriter, r *http.Request, group string) {
	var req struct {
		BaseHash string `json:"baseHash"`
		Blob     string `json:"blob"`
		ClientID string `json:"clientId"`
	}
	if decodeJSON(r, &req, a.cfg.MaxBlobBytes*2+4096) != nil {
		writeError(w, 400, "invalid commit")
		return
	}
	data, err := base64.StdEncoding.DecodeString(req.Blob)
	if err != nil || len(data) < 32 || int64(len(data)) > a.cfg.MaxBlobBytes {
		writeError(w, 400, "invalid encrypted index")
		return
	}
	lock := a.indexLock(group)
	lock.Lock()
	defer lock.Unlock()
	t, ok := a.readTransfer(w, r, group)
	if !ok {
		return
	}
	if t.State == "committed" {
		transferResult(w, 200, t)
		return
	}
	if t.State == "cancelling" || t.State == "cancelled" {
		writeError(w, 409, "transfer cancelled")
		return
	}
	if t.State == "committing" {
		if err := a.recoverCommit(r.Context(), &t); err != nil && !errors.Is(err, errCommitConflict) {
			writeError(w, 502, "commit recovery failed")
			return
		}
		if t.State == "committed" {
			transferResult(w, 200, t)
			return
		}
	}
	for _, chunk := range t.Chunks {
		if !chunk.Complete {
			writeError(w, 409, "chunks incomplete")
			return
		}
	}
	current, err := a.currentIndexHash(r.Context(), group)
	if err != nil {
		writeError(w, 502, "index read failed")
		return
	}
	if current != req.BaseHash {
		writeJSON(w, 409, map[string]string{"error": "index conflict", "hash": current})
		return
	}
	t.State = "committing"
	t.BaseHash = req.BaseHash
	t.TargetHash = hash(data)
	t.IndexBlob = req.Blob
	t.ClientID = req.ClientID
	t.UpdatedAt = time.Now().UnixMilli()
	if a.writeStoredTransfer(r.Context(), t) != nil {
		writeError(w, 502, "commit intent write failed")
		return
	}
	if err = a.recoverCommit(r.Context(), &t); err != nil {
		writeError(w, 502, "commit pending")
		return
	}
	transferResult(w, 200, t)
}
func (a *API) currentIndexHash(ctx context.Context, group string) (string, error) {
	endStorage := measureTransferStorage(ctx)
	data, err := a.store.ReadIndex(ctx, group)
	endStorage()
	if errors.Is(err, storage.ErrNotFound) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	return hash(data), nil
}

// Caller holds the same group lock used by legacy index updates and cancellation.
func (a *API) recoverCommit(ctx context.Context, t *storage.Transfer) error {
	current, err := a.currentIndexHash(ctx, t.GroupID)
	if err != nil {
		return err
	}
	if current != t.TargetHash {
		if current != t.BaseHash {
			return errCommitConflict
		}
		raw, err := base64.StdEncoding.DecodeString(t.IndexBlob)
		if err != nil || hash(raw) != t.TargetHash {
			return fmt.Errorf("invalid commit journal")
		}
		endStorage := measureTransferStorage(ctx)
		err = a.store.WriteIndex(ctx, t.GroupID, raw)
		endStorage()
		if err != nil {
			return err
		}
	}
	t.State = "committed"
	t.UpdatedAt = time.Now().UnixMilli()
	if err = a.writeStoredTransfer(ctx, *t); err != nil {
		return err
	}
	a.events.Broadcast(t.GroupID, t.TargetHash)
	a.notifyPushSubscribers(t.GroupID, t.ClientID, t.TargetHash)
	return nil
}
func (a *API) deleteTransfer(w http.ResponseWriter, r *http.Request, group string) {
	lock := a.indexLock(group)
	lock.Lock()
	t, ok := a.readTransfer(w, r, group)
	if !ok {
		lock.Unlock()
		return
	}
	if t.State == "committing" {
		if a.recoverCommit(r.Context(), &t) != nil {
			lock.Unlock()
			writeError(w, 502, "commit pending")
			return
		}
	}
	if t.State == "committed" {
		lock.Unlock()
		transferResult(w, 200, t)
		return
	}
	t.State = "cancelling"
	t.CleanupPending = true
	t.UpdatedAt = time.Now().UnixMilli()
	if a.store.WriteTransfer(r.Context(), t) != nil {
		lock.Unlock()
		writeError(w, 502, "cancellation pending")
		return
	}
	lock.Unlock()
	if err := a.cleanTransfer(r.Context(), &t); err != nil {
		transferResult(w, 202, t)
		return
	}
	transferResult(w, 200, t)
}
func (a *API) cleanTransfer(ctx context.Context, t *storage.Transfer) error {
	key := transferKey(t.GroupID, t.ID)
	a.transfers.mu.Lock()
	active := []*activeChunk{}
	for _, chunk := range a.transfers.active[key] {
		chunk.cancel()
		active = append(active, chunk)
	}
	a.transfers.mu.Unlock()
	for _, chunk := range active {
		select {
		case <-chunk.done:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	lock := a.indexLock(t.GroupID)
	lock.Lock()
	defer lock.Unlock()
	fresh, err := a.store.ReadTransfer(ctx, t.GroupID, t.ID)
	if err != nil {
		return err
	}
	*t = fresh
	if t.State != "cancelling" && t.State != "cancelled" {
		return fmt.Errorf("transfer cannot be cleaned")
	}
	var cleanupErr error
	for _, chunk := range t.Chunks {
		if err := a.store.DeleteBlob(ctx, t.GroupID, chunk.BlobID); err != nil && !errors.Is(err, storage.ErrNotFound) {
			cleanupErr = err
		}
	}
	t.CleanupPending = cleanupErr != nil
	if cleanupErr == nil {
		t.State = "cancelled"
	}
	if err := a.store.WriteTransfer(ctx, *t); err != nil {
		return err
	}
	return cleanupErr
}
func (a *API) maintainTransfers(ctx context.Context) {
	run := func() {
		if err := a.reconcileTransfers(ctx, time.Now()); err != nil && ctx.Err() == nil {
			log.Printf("transfer recovery: %v", err)
		}
	}
	run()
	ticker := time.NewTicker(5 * time.Minute)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			run()
		}
	}
}
func (a *API) reconcileTransfers(ctx context.Context, now time.Time) error {
	sessions, err := a.store.ListTransfers(ctx)
	if err != nil {
		return err
	}
	var lastErr error
	for _, t := range sessions {
		if err = ctx.Err(); err != nil {
			return err
		}
		lock := a.indexLock(t.GroupID)
		lock.Lock()
		fresh, readErr := a.store.ReadTransfer(ctx, t.GroupID, t.ID)
		if readErr != nil {
			lock.Unlock()
			lastErr = readErr
			continue
		}
		t = fresh
		if t.State == "committing" {
			err = a.recoverCommit(ctx, &t)
			lock.Unlock()
			if err != nil {
				lastErr = err
			}
			continue
		}
		expired := now.Sub(time.UnixMilli(t.UpdatedAt)) >= 24*time.Hour
		if t.State == "committed" {
			if expired {
				err = a.store.DeleteTransfer(ctx, t.GroupID, t.ID)
			}
			lock.Unlock()
			if err != nil {
				lastErr = err
			}
			continue
		}
		if t.State == "uploading" && expired {
			t.State = "cancelling"
			t.CleanupPending = true
			t.UpdatedAt = now.UnixMilli()
			expired = false
			err = a.store.WriteTransfer(ctx, t)
			if err != nil {
				lock.Unlock()
				lastErr = err
				continue
			}
		}
		lock.Unlock()
		if t.State == "cancelling" || t.State == "cancelled" {
			// Repeat deletion through retention to catch writes that outlive an aborted storage request.
			err = a.cleanTransfer(ctx, &t)
			if err == nil && expired {
				err = a.store.DeleteTransfer(ctx, t.GroupID, t.ID)
			}
		}
		if err != nil {
			lastErr = err
		}
	}
	return lastErr
}
