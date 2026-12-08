package server

import (
	"context"
	"encoding/binary"
	"fmt"
	"io"
	"math"
	"net/http"
	"time"
)

const (
	timedBlobType = "application/vnd.openclip.timed-blob"
	timingFooter  = "OCT1"
	timingSize    = len(timingFooter) + 8
)

type transferTiming struct {
	started time.Time
	receive time.Duration
	storage time.Duration
}

type transferTimingKey struct{}

func (a *API) withTransferTiming(next func(http.ResponseWriter, *http.Request, string)) http.HandlerFunc {
	authenticated := a.withGroupAuth(next)
	return func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("timing") == "1" {
			r = r.WithContext(context.WithValue(r.Context(), transferTimingKey{}, &transferTiming{started: time.Now()}))
		}
		authenticated(w, r)
	}
}

func requestTransferTiming(ctx context.Context) *transferTiming {
	timing, _ := ctx.Value(transferTimingKey{}).(*transferTiming)
	return timing
}

func measureTransferStorage(ctx context.Context) func() {
	timing := requestTransferTiming(ctx)
	if timing == nil {
		return func() {}
	}
	started := time.Now()
	return func() { timing.storage += time.Since(started) }
}

type transferTimingWriter struct {
	http.ResponseWriter
	timing      *transferTiming
	wroteHeader bool
}

func (w *transferTimingWriter) WriteHeader(status int) {
	if w.wroteHeader {
		return
	}
	w.wroteHeader = true
	t := w.timing
	gateway := time.Since(t.started) - t.receive - t.storage
	millis := func(d time.Duration) float64 { return float64(d) / float64(time.Millisecond) }
	w.Header().Add("Server-Timing", fmt.Sprintf("oc-receive;dur=%.3f, oc-gateway;dur=%.3f, oc-openlist;dur=%.3f",
		millis(t.receive), millis(gateway), millis(t.storage)))
	w.ResponseWriter.WriteHeader(status)
}

func (w *transferTimingWriter) Write(p []byte) (int, error) {
	if !w.wroteHeader {
		w.WriteHeader(http.StatusOK)
	}
	return w.ResponseWriter.Write(p)
}

type timedReader struct {
	io.Reader
	elapsed *time.Duration
}

func (r timedReader) Read(p []byte) (int, error) {
	start := time.Now()
	n, err := r.Reader.Read(p)
	*r.elapsed += time.Since(start)
	return n, err
}

type timedWriter struct {
	io.Writer
	elapsed *time.Duration
}

func (w timedWriter) Write(p []byte) (int, error) {
	start := time.Now()
	n, err := w.Writer.Write(p)
	*w.elapsed += time.Since(start)
	return n, err
}

// The timed representation streams the original ciphertext followed by OCT1
// and two big-endian uint32 durations in microseconds. Browser Fetch cannot
// read HTTP trailers. Older callers continue to receive the raw ciphertext.
func streamTimedBlob(w http.ResponseWriter, body io.Reader, size int64) {
	var read, write time.Duration
	n, err := io.Copy(timedWriter{w, &write}, timedReader{body, &read})
	if err != nil || (size >= 0 && n != size) {
		return
	}
	var footer [timingSize]byte
	copy(footer[:], timingFooter)
	binary.BigEndian.PutUint32(footer[4:8], uint32(min(read.Microseconds(), math.MaxUint32)))
	binary.BigEndian.PutUint32(footer[8:12], uint32(min(write.Microseconds(), math.MaxUint32)))
	_, _ = w.Write(footer[:])
}
