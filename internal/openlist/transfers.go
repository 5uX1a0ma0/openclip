package openlist

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"path"
	"regexp"
	"strings"

	"openlist-clipboard/internal/storage"
)

var transferIDPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{16,128}$`)

func (c *Client) transferPath(groupID, id string) (string, error) {
	dir, err := c.groupMetadataPath(groupID)
	if err != nil {
		return "", err
	}
	if !transferIDPattern.MatchString(id) {
		return "", fmt.Errorf("invalid transfer id")
	}
	return joinPath(path.Dir(dir), "transfers", id+".json"), nil
}
func (c *Client) ReadTransfer(ctx context.Context, groupID, id string) (storage.Transfer, error) {
	var t storage.Transfer
	name, err := c.transferPath(groupID, id)
	if err != nil {
		return t, err
	}
	raw, err := c.readFile(ctx, name, c.cfg.MaxBytes*2+1<<20)
	if err != nil {
		return t, err
	}
	err = json.Unmarshal(raw, &t)
	return t, err
}
func (c *Client) WriteTransfer(ctx context.Context, t storage.Transfer) error {
	name, err := c.transferPath(t.GroupID, t.ID)
	if err != nil {
		return err
	}
	if err = c.mkdir(ctx, path.Dir(name)); err != nil {
		return err
	}
	raw, err := json.Marshal(t)
	if err != nil {
		return err
	}
	return c.putFile(ctx, name, bytes.NewReader(raw), int64(len(raw)))
}
func (c *Client) DeleteTransfer(ctx context.Context, groupID, id string) error {
	name, err := c.transferPath(groupID, id)
	if err != nil {
		return err
	}
	err = c.doJSON(ctx, "POST", "/api/fs/remove", map[string]any{"dir": path.Dir(name), "names": []string{path.Base(name)}}, nil)
	if err != nil && strings.Contains(strings.ToLower(err.Error()), "not found") {
		return nil
	}
	return err
}
func (c *Client) listDirectory(ctx context.Context, dir string) ([]fileInfo, error) {
	result := []fileInfo{}
	for page := 1; ; page++ {
		var data struct {
			Content []fileInfo `json:"content"`
			Total   int        `json:"total"`
		}
		err := c.doJSON(ctx, "POST", "/api/fs/list", map[string]any{"path": dir, "password": "", "page": page, "per_page": 100, "refresh": true}, &data)
		if err != nil {
			if strings.Contains(strings.ToLower(err.Error()), "not found") {
				return result, nil
			}
			return nil, err
		}
		result = append(result, data.Content...)
		if len(data.Content) < 100 || len(result) >= data.Total {
			return result, nil
		}
	}
}
func (c *Client) ListTransfers(ctx context.Context) ([]storage.Transfer, error) {
	root := joinPath(c.cfg.Root, "v1", "groups")
	groups, err := c.listDirectory(ctx, root)
	if err != nil {
		return nil, err
	}
	result := []storage.Transfer{}
	for _, group := range groups {
		if !group.IsDir || !groupIDPattern.MatchString(group.Name) {
			continue
		}
		files, err := c.listDirectory(ctx, joinPath(root, group.Name, "transfers"))
		if err != nil {
			return nil, err
		}
		for _, file := range files {
			if file.IsDir || !strings.HasSuffix(file.Name, ".json") {
				continue
			}
			id := strings.TrimSuffix(file.Name, ".json")
			if !transferIDPattern.MatchString(id) {
				continue
			}
			t, err := c.ReadTransfer(ctx, group.Name, id)
			if err != nil {
				return nil, err
			}
			result = append(result, t)
		}
	}
	return result, nil
}
