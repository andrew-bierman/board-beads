# Server-Authority Mode & Bind-Time Capability Probing

`board-beads` supports three writer and transport topologies depending on how many processes and machines share a tracker:

| Mode                          | Configuration                          | Tracker Location                       | Best For                                                                                 |
| ----------------------------- | -------------------------------------- | -------------------------------------- | ---------------------------------------------------------------------------------------- |
| **Single-writer** _(default)_ | `beads({ dir })`                       | Local `.beads/` directory              | One `board()` server process owning a local `bd` or `br` workspace                       |
| **Reconcile**                 | `beads({ dir, writers: "reconcile" })` | Local `.beads/` directory              | Local workspace where humans, CLI hooks, or `git pull` also mutate `.beads/` out-of-band |
| **Server-authority**          | `beads({ server: { url, token } })`    | Shared remote `bd serve` or HTTP proxy | Multi-machine agent fleets and stateless workers sharing one authoritative Beads server  |

---

## Why Server-Authority Mode?

Subprocess mode (`BdTransport`) spawns `bd` (or `br`) against a local `.beads/` directory. That works well on a single host, where Dolt's filesystem lock serializes writes and the local events journal sees every journaled mutation.

Across multiple machines or stateless containers, sharing a `.beads/` directory over a network filesystem introduces lock contention and per-replica journal split-brain. **Server-authority mode** (`ServerTransport`) instead routes all `board-beads` reads, writes, transactional batches, and event-journal tails over HTTP/JSON (and NDJSON/SSE streams) to a single authoritative `bd serve` or proxied Beads service:

```ts
import { board } from "@vercel/board";
import { beads } from "board-beads";

const backend = beads({
  server: {
    url: "https://beads.internal.example:8443",
    token: process.env.BEADS_SERVER_TOKEN,
    headers: {
      "CF-Access-Client-Id": process.env.CF_ACCESS_CLIENT_ID ?? "",
      "CF-Access-Client-Secret": process.env.CF_ACCESS_CLIENT_SECRET ?? "",
    },
    timeoutMs: 30_000,
    maxRetries: 3,
  },
  // Provide a shared BlobStore (S3/R2/NFS) when workers do not share local disk;
  // defaults to in-memory attachments when `dir` is omitted, or `<dir>/.board-beads/attachments` when `dir` is set.
});

export const app = board({ backend });
```

When `server` is configured, `dir` is optional: stateless workers need neither a local `.beads/` checkout nor a local `bd` binary installed on `PATH`.

---

## Wire Protocol Contract

`ServerTransport` normalizes `url` (requiring `http:` or `https:`, rejecting embedded credentials/queries/fragments, and stripping trailing slashes) and communicates over three endpoints relative to `<baseUrl>`:

### 1. `POST <baseUrl>/v1/run`

Executes one `bd` argv command against the authoritative tracker.

**Request headers:**

- `Content-Type: application/json`
- `Accept: application/json`
- `X-Beads-Actor: <actor>` — effective writing actor (`BEADS_ACTOR` override or transport default)
- `X-Beads-Journal: 1` — sent when journaling is active for the invocation
- `Authorization: Bearer <token>` — sent when `token` is configured, alongside any custom `headers`

**Request JSON body:**

```json
{
  "args": ["update", "bd-42", "--claim", "--json"],
  "actor": "agent-worker-1",
  "journal": true,
  "env": { "BEADS_ACTOR": "agent-worker-1" },
  "stdin": "optional batch lines when args is [\"batch\", \"-f\", \"-\", \"--json\"]"
}
```

**Response shapes:**

- **Structured RPC envelope** (`200 OK` or `4xx`/`5xx`):
  ```json
  {
    "exitCode": 0,
    "stdout": "{\"data\":{...}}\n",
    "stderr": "",
    "data": { "id": "bd-42", "status": "in_progress" }
  }
  ```
  Non-zero `exitCode` values classify through the exact same `classifyBdExit` rules as local `bd` (`13` → `BdLostGuardError`, `14` → `BdFrozenError`, `1` + claim/heartbeat/truncation → `BdClaimRaceError` / `BdNotHolderError` / `BdJournalTruncatedError`).
- **Direct JSON envelope or raw stdout** (`200 OK`): `{ "data": ... }` or raw command stdout.
- **HTTP status error mapping:**
  - `400`, `413`, `422` (or `code: "invalid_argument"`) → `BdArgumentError`
  - `409 Conflict` → `BdClaimRaceError` (`--claim` / `claim_race`), `BdLostGuardError` (`--if-assignee` / `unclaim` / `lost_guard`), or `BdNotHolderError` (`heartbeat` / `not_holder`)
  - `410 Gone` (with `{ "code": "events_journal_truncated", "floor": 42, "head": 99 }`) → `BdJournalTruncatedError`
  - `423 Locked` (or `code: "frozen"` / `exitCode: 14`) → `BdFrozenError` (never spin-retried)
  - `429`, `502`, `503`, `504` → retried with bounded exponential backoff honoring `Retry-After` (delta-seconds or HTTP-date); surfaces `BdTransportError` once retries are exhausted

### 2. `GET <baseUrl>/v1/events?since=<seq>`

Tails the authoritative events journal strictly after `<seq>` (`0` from the start).

- **NDJSON (`application/x-ndjson`)**: one bare `{ seq, ts, op, issue_id, actor, issue }` JSON object per line.
- **Server-Sent Events (`text/event-stream`)**: standard SSE `data:` frames (including multi-line `data:` payloads, `: keepalive` comments, `event: truncated`, and `event: disabled`).
- **Disabled journal**: `204 No Content` or `200 OK` with `X-Beads-Journal: disabled` (or `{ "kind": "disabled" }`).
- **Truncated journal**: `410 Gone` (or SSE `event: truncated`) with `{ "code": "events_journal_truncated", "floor": <n>, "head": <n|null> }`.
- **Automatic RPC fallback**: if `/v1/events` responds `404 Not Found`, `ServerTransport` remembers that `/v1/events` is unmounted and transparently falls back to `POST /v1/run` with `["events", "tail", "--since", "<seq>", "--json"]`.

### 3. `GET <baseUrl>/v1/capabilities` _(optional)_

Returns non-mutating server capability metadata at bind time:

```json
{
  "engine": "bd",
  "version": "1.4.0",
  "supportsEventsJournal": true,
  "supportsServe": true,
  "supportsWatch": false,
  "supportsRepliesToDep": true,
  "supportsMetadataMerge": true,
  "supportsGuardedClaim": true
}
```

If `/v1/capabilities` returns `404`, `405`, or `501`, `probeCapabilities()` falls back to non-mutating `--version` and `--help` probes.

---

## Bind-Time Capability Negotiation (`probeCapabilities`)

`probeCapabilities(transport, version?)` in `src/bd/capabilities.ts` inspects what the bound `bd` / `br` engine or remote server supports **without mutating tracker state**:

1. Queries `transport.serverCapabilities()` when available (`ServerTransport`).
2. Resolves `version` (reusing a caller-supplied `BdVersion` or calling `transport.version()`).
3. On `bd`, inspects read-only `--help` outputs (`bd --help`, `bd update --help`, `bd dep add --help`, `bd events --help`) when server metadata did not already supply every capability flag, applying version-floor fallbacks where `bd 1.3.4` omits supported flags (`--type replies-to`) from its help banner.
4. On `br`, applies deterministic `BrEngine` capabilities (`>= 0.7.6`) without spawning redundant `--help` subprocesses.
5. Caches the frozen `BdCapabilities` descriptor in a per-transport `WeakMap` so concurrent and repeated bind checks perform zero duplicate probes.

---

## Security & Operational Hardening

- **TLS & Authentication**: Always terminate TLS (`https://`) in front of a multi-machine authority server and require bearer authentication (`token`) or mutual service tokens (`headers`). Never embed credentials in the URL; `ServerTransport` rejects URLs containing `user:pass@`.
- **`Host`-header & SSRF hardening**: Bind `bd serve` to `127.0.0.1` or a private overlay network (Tailscale / WireGuard / VPC) behind a reverse proxy that validates `Host` headers and enforces request body limits.
- **Response size caps & timeouts**: `ServerTransport` enforces `maxResponseBytes` (default `16 MiB`) on both `Content-Length` headers and chunked stream reads, and enforces `timeoutMs` (default `30s`) plus caller `AbortSignal` cancellation across requests and `Retry-After` backoff waits.
- **Idempotency safety**: Transient network/socket drops (`ECONNRESET`) are retried only on idempotent read verbs (`list`, `show`, `events tail`, `config get`, `--version`, `--help`, `/v1/events`, `/v1/capabilities`). Mutating writes never auto-retry mid-flight socket drops, preventing duplicate issue creation.
