package app

import (
	"context"
	"encoding/json"
	"log/slog"
	"time"

	httpcontroller "github.com/ishee11/poc/internal/controller/http"
	"github.com/jackc/pgx/v5"
)

func listenForTableUpdates(ctx context.Context, cfg *pgx.ConnConfig, updates *httpcontroller.TableUpdates) {
	for ctx.Err() == nil {
		if err := listenForTableChanges(ctx, cfg, updates); ctx.Err() == nil {
			slog.WarnContext(ctx, "poker_table_listener_disconnected", "error", err)
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(2 * time.Second):
		}
	}
}

func listenForTableChanges(ctx context.Context, cfg *pgx.ConnConfig, updates *httpcontroller.TableUpdates) error {
	connectCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	conn, err := pgx.ConnectConfig(connectCtx, cfg.Copy())
	if err != nil {
		return err
	}
	defer func() {
		closeCtx, cancel := context.WithTimeout(context.Background(), time.Second)
		defer cancel()
		_ = conn.Close(closeCtx)
	}()
	if _, err := conn.Exec(connectCtx, "LISTEN poker_table_changed"); err != nil {
		return err
	}
	updates.Publish("", httpcontroller.TableUpdate{Kind: "full"})
	for {
		notification, err := conn.WaitForNotification(ctx)
		if err != nil {
			return err
		}
		var payload struct {
			ID string `json:"id"`
			httpcontroller.TableUpdate
		}
		if json.Unmarshal([]byte(notification.Payload), &payload) == nil && payload.ID != "" {
			updates.Publish(payload.ID, payload.TableUpdate)
		}
	}
}
