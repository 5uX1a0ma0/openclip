package storage

import (
	"context"
	"encoding/json"
	"errors"
	"io"
)

var ErrNotFound = errors.New("not found")

type Group struct {
	Version      int             `json:"version"`
	GroupID      string          `json:"groupId"`
	Name         string          `json:"name"`
	KeyHash      string          `json:"keyHash"`
	PublicKeyJWK json.RawMessage `json:"publicKeyJwk"`
	CreatedAt    int64           `json:"createdAt"`
	UpdatedAt    int64           `json:"updatedAt"`
}

type PushSubscription struct {
	ClientID  string `json:"clientId"`
	Endpoint  string `json:"endpoint"`
	P256DH    string `json:"p256dh"`
	Auth      string `json:"auth"`
	CreatedAt int64  `json:"createdAt"`
	UpdatedAt int64  `json:"updatedAt"`
}

type TransferChunk struct {
	BlobID   string `json:"blobId"`
	Size     int64  `json:"size"`
	Hash     string `json:"hash,omitempty"`
	Complete bool   `json:"complete"`
}

type Transfer struct {
	ID             string          `json:"id"`
	GroupID        string          `json:"groupId"`
	State          string          `json:"state"`
	Chunks         []TransferChunk `json:"chunks"`
	CreatedAt      int64           `json:"createdAt"`
	UpdatedAt      int64           `json:"updatedAt"`
	BaseHash       string          `json:"baseHash,omitempty"`
	TargetHash     string          `json:"targetHash,omitempty"`
	IndexBlob      string          `json:"indexBlob,omitempty"`
	ClientID       string          `json:"clientId,omitempty"`
	CleanupPending bool            `json:"cleanupPending,omitempty"`
}

type Store interface {
	ReadTransfer(ctx context.Context, groupID, id string) (Transfer, error)
	WriteTransfer(ctx context.Context, transfer Transfer) error
	ListTransfers(ctx context.Context) ([]Transfer, error)
	DeleteTransfer(ctx context.Context, groupID, id string) error
	Ensure(ctx context.Context) error
	ReadGroup(ctx context.Context, groupID string) (Group, error)
	WriteGroup(ctx context.Context, group Group) error
	ReadPushSubscriptions(ctx context.Context, groupID string) ([]PushSubscription, error)
	WritePushSubscriptions(ctx context.Context, groupID string, subscriptions []PushSubscription) error
	ReadIndex(ctx context.Context, groupID string) ([]byte, error)
	WriteIndex(ctx context.Context, groupID string, data []byte) error
	WriteBlob(ctx context.Context, groupID string, clipID string, data io.ReadSeeker, size int64) error
	ReadBlob(ctx context.Context, groupID string, clipID string) (io.ReadCloser, int64, error)
	DeleteBlob(ctx context.Context, groupID string, clipID string) error
}
