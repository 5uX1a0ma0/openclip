package server

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/binary"
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"

	"openlist-clipboard/internal/storage"
)

const storageDelay = 12 * time.Millisecond

type slowTransferStore struct {
	*memoryStore
	unknownSize bool
}

func (s *slowTransferStore) ReadGroup(ctx context.Context, groupID string) (storage.Group, error) {
	time.Sleep(storageDelay)
	return s.memoryStore.ReadGroup(ctx, groupID)
}

func (s *slowTransferStore) WriteTransfer(ctx context.Context, transfer storage.Transfer) error {
	time.Sleep(storageDelay)
	return s.memoryStore.WriteTransfer(ctx, transfer)
}

func (s *slowTransferStore) WriteBlob(ctx context.Context, groupID, clipID string, data io.ReadSeeker, size int64) error {
	time.Sleep(storageDelay)
	return s.memoryStore.WriteBlob(ctx, groupID, clipID, data, size)
}

func (s *slowTransferStore) ReadBlob(ctx context.Context, groupID, clipID string) (io.ReadCloser, int64, error) {
	body, size, err := s.memoryStore.ReadBlob(ctx, groupID, clipID)
	if err != nil {
		return nil, size, err
	}
	if s.unknownSize {
		size = -1
	}
	return &delayedReadCloser{ReadCloser: body}, size, nil
}

type delayedReadCloser struct {
	io.ReadCloser
	read bool
}

func (r *delayedReadCloser) Read(p []byte) (int, error) {
	if !r.read {
		time.Sleep(storageDelay)
		r.read = true
	}
	return r.ReadCloser.Read(p)
}

func TestTransferTimingKeepsStorageAndIngressSeparate(t *testing.T) {
	store := &slowTransferStore{memoryStore: newMemoryStore()}
	h := New(Config{MaxBlobBytes: 1024, CreatePassword: "create-secret"}, store)
	g := newTestGroup(t, 1)
	createGroup(t, h, g, http.StatusCreated)
	base := "/api/v1/groups/" + g.id
	ciphertext := bytes.Repeat([]byte{42}, 64)
	check := func(req *http.Request, status int, storageCalls int) *httptest.ResponseRecorder {
		t.Helper()
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != status {
			t.Fatalf("%s %s returned %d: %s", req.Method, req.URL, rec.Code, rec.Body.String())
		}
		if got := readTimingMetric(t, rec.Header(), "oc-openlist"); got < float64(storageCalls)*float64(storageDelay.Milliseconds()) {
			t.Fatalf("%s %s recorded %.3f ms for %d delayed storage calls", req.Method, req.URL, got, storageCalls)
		}
		return rec
	}

	sessionID := "transfer-with-timing"
	check(signedRequest(t, "POST", base+"/transfers?timing=1", []byte(`{"id":"transfer-with-timing","sizes":[64]}`), g, ""), 201, 2)
	chunk := signedRequest(t, "PUT", base+"/transfers/"+sessionID+"/chunks/0?timing=1", ciphertext, g, "")
	chunk.Body = &delayedReadCloser{ReadCloser: chunk.Body}
	result := check(chunk, 200, 4)
	if got := readTimingMetric(t, result.Header(), "oc-receive"); got < float64(storageDelay.Milliseconds()) {
		t.Fatalf("receiving the request body recorded only %.3f ms", got)
	}
	index := base64.StdEncoding.EncodeToString(ciphertext)
	check(signedRequest(t, "POST", base+"/transfers/"+sessionID+"/commit?timing=1", []byte(`{"baseHash":"","blob":"`+index+`"}`), g, ""), 200, 3)
	check(signedRequest(t, "GET", base+"/transfers/"+sessionID+"?timing=1", nil, g, ""), 200, 1)

	session, err := store.ReadTransfer(context.Background(), g.id, sessionID)
	if err != nil {
		t.Fatal(err)
	}
	path := base + "/blobs/" + session.Chunks[0].BlobID
	raw := httptest.NewRecorder()
	h.ServeHTTP(raw, signedRequest(t, "GET", path, nil, g, ""))
	if raw.Code != 200 || raw.Header().Get("Server-Timing") != "" || raw.Header().Get("Content-Type") != "application/octet-stream" || !bytes.Equal(raw.Body.Bytes(), ciphertext) {
		t.Fatalf("unexpected raw response: %d %v %q", raw.Code, raw.Header(), raw.Body.Bytes())
	}

	for _, unknown := range []bool{false, true} {
		store.unknownSize = unknown
		rec := check(signedRequest(t, "GET", path+"?timing=1", nil, g, ""), 200, 1)
		body := rec.Body.Bytes()
		if rec.Header().Get("Content-Type") != timedBlobType || len(body) != len(ciphertext)+timingSize || !bytes.Equal(body[:len(ciphertext)], ciphertext) {
			t.Fatalf("invalid timed response: %v %q", rec.Header(), body)
		}
		wantLength := strconv.Itoa(len(body))
		if unknown {
			wantLength = ""
		}
		if rec.Header().Get("Content-Length") != wantLength {
			t.Fatalf("unexpected Content-Length: %v", rec.Header())
		}
		footer := body[len(ciphertext):]
		if string(footer[:4]) != timingFooter || binary.BigEndian.Uint32(footer[4:8]) < uint32(storageDelay.Microseconds()) {
			t.Fatalf("missing upstream body read time: %x", footer)
		}
		readTimingMetric(t, rec.Header(), "oc-gateway")
	}

	unsignedQuery := signedRequest(t, "GET", path, nil, g, "")
	unsignedQuery.URL.RawQuery = "timing=1"
	rejected := httptest.NewRecorder()
	h.ServeHTTP(rejected, unsignedQuery)
	if rejected.Code != 401 || rejected.Header().Get("Server-Timing") != "" {
		t.Fatalf("timed response must require a signature covering the query: %d %v", rejected.Code, rejected.Header())
	}
}

func readTimingMetric(t *testing.T, headers http.Header, metric string) float64 {
	t.Helper()
	for _, item := range strings.Split(headers.Get("Server-Timing"), ",") {
		if value, ok := strings.CutPrefix(strings.TrimSpace(item), metric+";dur="); ok {
			if ms, err := strconv.ParseFloat(value, 64); err == nil && ms >= 0 {
				return ms
			}
		}
	}
	t.Fatalf("missing %s timing in %v", metric, headers)
	return 0
}
