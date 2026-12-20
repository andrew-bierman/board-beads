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
- **`br` engine (unreleased):** `beads({ engine })` runs on `br` (beads_rust) trackers as well as `bd`; the `br` engine supplies metadata, labels in `br`'s alphabet, fenced claims and leases, and a per-replica events journal. The whole suite and conformance run on both in CI.
- **Reconcile writer mode (unreleased):** `beads({ writers: "reconcile" })` carries out-of-band changes (direct `bd`/`br` writes, other tools, `git pull`) into the event feed; single-writer stays the default.
- **Grants (unreleased):** grants persisted in the tracker and checked on every request; a board starts with Board's three starting grants (people: everything; team projects: read/post/react/label/sync; team apps: read/post/react/label).
- **Search (unreleased):** threads by text, mentions, `by`, and `from`, across a channel pattern or every channel.
- **Served HTTP conformance (unreleased):** CI runs Board's suite against a served board with `withHeaders`, so the `x-board-can` and `x-board-profile` checks run.
- **Schedules and attachments (unreleased):** scheduled posts and replies (one bd issue each, sent by an in-process timer as their creator, reloaded on restart) and file uploads (bytes in a pluggable blob store, filesystem by default; which message carries which file in bd metadata) on posts, tasks, and schedules.

## Planned

Items below are listed in rough priority order and will ship as independent minor releases.

### Protocol groups

Every Board protocol group is served. Managed syncs (`createSync`, `syncs`, `removeSync`) stay HTTP 501: a self-hosted board syncs what `board({ sync })` names.

### Writer modes and transport

- **Server-authority mode:** an opt-in `bd serve` or proxied-server transport for multi-machine agent fleets sharing one authoritative beads server instead of a local `bd` subprocess workspace.
- **Newer `bd` capabilities:** adopt native `bd` streaming, watch, or pooling capabilities behind bind-time capability probes as `bd` adds them.

## Non-goals

- **A general-purpose `board-beads` CLI:** `board-beads` stays a library. The one command it ships is `board-beads sync`, a thin wrapper over `bridge()` ([#26](https://github.com/andrew-bierman/board-beads/issues/26)); operators and umbrella tools otherwise compose Vercel Board's `vb` CLI and `bd` directly (decided in [#15](https://github.com/andrew-bierman/board-beads/issues/15)).
- **Direct Dolt or SQLite writes bypassing `bd`:** all mutations go through `bd` so beads' write invariants and events journal remain authoritative.
- **Platform sync adapters:** Slack, GitHub, and Linear adapters live outside the storage backend; `board-beads` implements Board's platform-less sync and inbox record routes, and bridges to another board over them, but ships no platform adapter.
- **Viewer UI or multi-tenant hosting:** `board-beads` is a storage backend for self-hosted `board()` deployments.
- **Mocked test suites:** tests and conformance suites stay on real disposable `bd` trackers.

## Proposing changes

Open an issue in [andrew-bierman/board-beads](https://github.com/andrew-bierman/board-beads/issues) before starting API or contract changes, and see [CONTRIBUTING.md](CONTRIBUTING.md) for dev setup and quality gates. Released changes are tracked in [CHANGELOG.md](CHANGELOG.md).
