package openlist

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"openlist-clipboard/internal/storage"
)

func TestListTransfersUsesPaginationAndGroupDirectories(t *testing.T) {
	group := strings.Repeat("A", 43)
	pages := []int{}
	var host string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/auth/login":
			_ = json.NewEncoder(w).Encode(map[string]any{"code": 200, "data": map[string]string{"token": "test"}})
		case "/api/fs/list":
			var request struct {
				Path    string `json:"path"`
				Page    int    `json:"page"`
				PerPage int    `json:"per_page"`
				Refresh bool   `json:"refresh"`
			}
			_ = json.NewDecoder(r.Body).Decode(&request)
			var files []fileInfo
			total := 1
			if strings.HasSuffix(request.Path, "/groups") {
				files = []fileInfo{{Name: group, IsDir: true}}
			} else {
				pages = append(pages, request.Page)
				if request.PerPage != 100 || !request.Refresh {
					t.Errorf("incorrect pagination: %+v", request)
				}
				total = 101
				count := 100
				if request.Page == 2 {
					count = 1
				}
				for i := 0; i < count; i++ {
					files = append(files, fileInfo{Name: strings.Repeat("s", 16) + strings.Repeat("x", request.Page) + ".json"})
				}
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"code": 200, "data": map[string]any{"content": files, "total": total}})
		case "/api/fs/get":
			_ = json.NewEncoder(w).Encode(map[string]any{"code": 200, "data": fileInfo{Size: 100, RawURL: host + "/record"}})
		case "/record":
			_ = json.NewEncoder(w).Encode(storage.Transfer{ID: "sample", GroupID: group, State: "uploading"})
		default:
			t.Errorf("unexpected endpoint %s", r.URL.Path)
			w.WriteHeader(404)
		}
	}))
	defer srv.Close()
	host = srv.URL
	client := NewClient(Config{BaseURL: host, Root: "/clipboard"})
	records, err := client.ListTransfers(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if len(records) != 101 || len(pages) != 2 || pages[0] != 1 || pages[1] != 2 {
		t.Fatalf("pagination skipped data: count=%d pages=%v", len(records), pages)
	}
}
