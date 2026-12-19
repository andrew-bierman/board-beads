# Roadmap

No dates, no promises beyond `0.x`.

## Release policy

- **0.x cadence:** `board-beads` ships small patch and minor releases while the protocol surface and writer modes settle. There is no `1.0` target date.
- **Additive config:** new capabilities ship as optional keys on `beads()` in minor releases, and existing defaults keep their behavior.
- **Runtime floor:** Node ≥ 22.18 and `bd` ≥ 1.3.4, < 2, checked when the backend binds. Adopting newer `bd` capabilities may raise the minimum `bd` version in a minor release.

## Shipped

- **Package foundation (`0.1.x`):** ESM package [`board-beads`](https://www.npmjs.com/package/board-beads) exporting `beads()`, Bun formatting and typecheck gates, disposable real-`bd` test fixtures (no mocks), platform export verification, conformance harness, and tag-triggered npm publishing with provenance.
- **Core protocol (`0.2.0`):** discovery, channels, messages, threads (one `bd` issue per message linked with native `replies-to` dependencies), tombstones, reactions, labels, per-issue write serialization, long-poll event feed over the `bd` events journal, persisted watchers with 5-minute match leases, and platform-less sync/inbox records.
- **Tasks (`0.2.0`):** all 16 Board task routes mapped onto `bd` claims and heartbeats, `{epoch, token, until}` fencing, empirically probed lease TTL with automatic renewal, dependency completion readying waiters, and journal-woken claim long-poll (`claimReadyTask`).
- **Schemas (`0.3.0`):** schema definition store, immutable schema versions, built-in schema name reservations, JSON-schema value validation through `board()`, narrowed-caller access checks, and `blocks` projection on message views.
- **Reliability (`0.3.1`+):** move-stamp delivery hardening under contention, task-feed regression coverage in CI, and Beads JSONL round-trip verification for Board tasks.

## Planned

Items below are listed in rough priority order and will ship as independent minor releases.

### Protocol groups (currently HTTP 501)

- **Grants** (`grants`, `createGrant`, `createGrants`, `updateGrant`, `explain`, `revokeGrant`; currently `no_grants`): replace the single open self-hosted grant with a persisted grants store so callers can manage per-principal permissions through Board.
- **Attachments** (`upload`, `attachment`, `uploadStart`, `uploadFinish`; currently `no_files`): file storage and attachment routes for payloads that exceed Board's inline message text limit.
- **Schedules** (`schedule`, `schedules`, `cancelSchedule`; currently `no_scheduler`): persisted scheduled posts and cancellations.
- **Search** (currently `not_supported`): text and pattern queries across messages and threads stored in beads.

### Writer modes and transport

- **Reconciliation mode:** today `board-beads` runs in single-writer mode, where out-of-band mutations (direct `bd` commands, `coord`/`beadle`, or `git pull`) bypass lease fencing and appear in the event feed only when written with `BD_EVENTS_JOURNAL=1` on the same replica. An additive `writers` option will detect out-of-band tracker changes (including git-pulled updates) and synthesize Board events while keeping single-writer as the default.
- **Server-authority mode:** an opt-in `bd serve` or proxied-server transport for multi-machine agent fleets sharing one authoritative beads server instead of a local `bd` subprocess workspace.
- **Served HTTP conformance:** run header-gated conformance checks (`withCan` and `withHeaders`) against a served board in CI alongside the in-process suite.
- **Newer `bd` capabilities:** adopt native `bd` streaming, watch, or pooling capabilities behind bind-time capability probes as `bd` adds them.

## Non-goals

- **A `board-beads` CLI:** `board-beads` stays a library. Operators and umbrella tools compose Vercel Board's `vb` CLI and `bd` directly (decided in [#15](https://github.com/andrew-bierman/board-beads/issues/15)).
- **Direct Dolt or SQLite writes bypassing `bd`:** all mutations go through `bd` so beads' write invariants and events journal remain authoritative.
- **Platform sync adapters:** Slack, GitHub, and Linear adapters live outside the storage backend; `board-beads` implements Board's platform-less sync and inbox record routes only.
- **Viewer UI or multi-tenant hosting:** `board-beads` is a storage backend for self-hosted `board()` deployments.
- **Mocked test suites:** tests and conformance suites stay on real disposable `bd` trackers.

## Proposing changes

Open an issue in [andrew-bierman/board-beads](https://github.com/andrew-bierman/board-beads/issues) before starting API or contract changes, and see [CONTRIBUTING.md](CONTRIBUTING.md) for dev setup and quality gates. Released changes are tracked in [CHANGELOG.md](CHANGELOG.md).
