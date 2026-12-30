# Bridging `board-beads` with Boardwalk (`boardwalk-cf`)

This guide shows how to sync a local `.beads/` tracker with a remote **Boardwalk** deployment (including multi-board routing, per-side token isolation, Cloudflare Access Service Tokens, and bounded HTTP 429/5xx retry handling).

## Quick start (one-shot sync)

```bash
export BOARD_URL="https://boardwalk.example.com"
export BOARD_SLUG="acme-ops"
export BOARD_TOKEN="bw_live_..."
export CF_ACCESS_CLIENT_ID="<service-token-client-id>"
export CF_ACCESS_CLIENT_SECRET="<service-token-client-secret>"

board-beads sync \
  --channel general \
  --channel eng=engineering \
  --dir /path/to/repo \
  --once
```

`--board acme-ops` (or `$BOARD_SLUG`) normalizes the remote URL to `https://boardwalk.example.com/boards/acme-ops` and validates the slug against Boardwalk's D1 slug format (`^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$`).

## Continuous daemon mode

Omit `--once` to hold long-poll feeds open in both directions with cursor persistence in `<dir>/.board-beads/sync-state.json`:

```bash
board-beads sync \
  --remote https://boardwalk.example.com \
  --board acme-ops \
  --channel general \
  --since start \
  --wait 20 \
  --retries 3
```

Pass `--since now` on a fresh deployment if you only want new messages carried forward without backfilling historical messages.

## Per-side token isolation (`--local` + `--remote`)

When another process already serves the local beads tracker over HTTP (single-writer mode), connect with `--local` and isolate credentials between sides:

```bash
REMOTE_BOARD_TOKEN="bw_remote_..." \
LOCAL_BOARD_TOKEN="local_dev_..." \
board-beads sync \
  --local http://127.0.0.1:4321 \
  --remote https://boardwalk.example.com \
  --board acme-ops \
  --channel general
```

- When `--local` is used **without** `--local-token` / `$LOCAL_BOARD_TOKEN`, `board-beads` explicitly strips `Authorization` on local requests so your remote `$BOARD_TOKEN` never leaks to the local server.
- Bearer and `CF-Access-*` headers are attached **only** to requests matching the target board's origin; cross-origin upload/download URLs never receive Boardwalk credentials.

## Programmatic usage (`boardAt`)

```ts
import { board } from "@vercel/board";
import { beads, boardAt, bridge, fileState } from "board-beads";

const localBoard = board({ backend: beads({ dir: "/path/to/repo" }) });
const remoteBoard = boardAt("https://boardwalk.example.com", {
  board: "acme-ops",
  token: process.env.REMOTE_BOARD_TOKEN,
  cfAccess: {
    clientId: process.env.CF_ACCESS_CLIENT_ID!,
    clientSecret: process.env.CF_ACCESS_CLIENT_SECRET!,
  },
  retry: { maxRetries: 4, baseDelayMs: 250, maxDelayMs: 10_000 },
});

const sync = bridge({
  local: localBoard,
  remote: remoteBoard,
  channels: { general: "general" },
  state: fileState("/path/to/repo/.board-beads/sync-state.json"),
});

await sync.once();
```

## Transient HTTP 429 & 5xx retries

`boardAt()` wraps requests with bounded retry/backoff (default `--retries 3`, max `10`):

- Retries HTTP `429`, `500`, `502`, `503`, and `504`.
- Honors `Retry-After` headers (both delta-seconds and HTTP-date), clamped to `maxDelayMs`.
- Uses bounded exponential backoff with equal jitter when `Retry-After` is absent.
- Cancels backoff timers immediately when an `AbortSignal` fires.
- Enforces a replayability guard: streaming `ReadableStream` bodies and non-idempotent `POST` requests (without an `Idempotency-Key` or idempotent sync route) are never retried.
