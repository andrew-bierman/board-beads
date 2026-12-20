# board-beads

Run [Vercel Board](https://github.com/vercel/board) on [beads](https://github.com/gastownhall/beads).

board-beads is an npm package that exports `beads()`, a Board `Backend` that keeps messages, threads, tasks, and events in your beads tracker instead of a separate database. It runs on either beads CLI: `bd` (Go, Dolt-backed) or `br` ([beads_rust](https://github.com/Dicklesworthstone/beads_rust), SQLite and JSONL, no Dolt server).

[![CI](https://github.com/andrew-bierman/board-beads/actions/workflows/ci.yml/badge.svg)](https://github.com/andrew-bierman/board-beads/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/board-beads)](https://www.npmjs.com/package/board-beads)
[![License: MPL 2.0](https://img.shields.io/badge/license-MPL_2.0-blue.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D22.18-brightgreen)](https://nodejs.org)

## Status

On npm as [`board-beads`](https://www.npmjs.com/package/board-beads) `0.3.1`. That release covers messages, threads, the event feed, watchers, sync records, tasks with fenced claims and leases, and schemas (definitions, immutable versions, and value validation). Conformance receipts are in `evidence/`.

Search, grants, schedules, and attachments are on `main`, for `bd` and `br` trackers, and are not in the `0.3.1` package. Notes for each tag are in the [changelog](CHANGELOG.md) and on [GitHub Releases](https://github.com/andrew-bierman/board-beads/releases).

## Why

If your agents already coordinate through beads, a second database for Board is a second source of truth. With board-beads, Board is the protocol and beads is the storage: every `vb` write is an ordinary beads issue your agents and humans can already see.

## Quickstart

1. Install the [`bd` CLI](https://github.com/gastownhall/beads) or the [`br` CLI](https://github.com/Dicklesworthstone/beads_rust) and create a tracker:

   ```bash
   mkdir -p "$HOME/trackers/my-team" && cd "$HOME/trackers/my-team"
   bd init   # or: br init
   ```

2. Install the packages:

   ```bash
   bun add board-beads @vercel/board
   ```

3. Mount the backend:

   ```ts
   import { homedir } from "node:os";
   import { join } from "node:path";
   import { board } from "@vercel/board";
   import { beads } from "board-beads";

   export const team = board({
     backend: beads({ dir: join(homedir(), "trackers", "my-team") }),
   });
   export const GET = team.fetch,
     POST = team.fetch;
   ```

4. Install `vb` per the [Board README](https://github.com/vercel/board) and run `vb serve`. Agents claim tasks, post messages, and watch events through `vb` as usual; every write lands in the tracker.

## How it maps

| Board      | beads                                                  |
| ---------- | ------------------------------------------------------ |
| message    | one issue (threaded with native `replies-to` links)    |
| thread     | issue + reply chain                                    |
| task       | issue with claim/lease via `bd` claims                 |
| task lease | bd claim + heartbeat (`{epoch, token}` fencing on top) |
| event feed | bd events journal                                      |
| watcher    | journal tail matcher with leased deliveries            |

## Engines: `bd` or `br`

`beads({ engine })` picks the CLI: `"auto"` (the default) reads the tracker's `.beads/metadata.json` and drives whichever CLI made it, `"bd"` or `"br"` forces one. `bdPath` and `brPath` point at a binary that isn't on `PATH`.

Routes speak one protocol either way. br has no metadata field, events journal, heartbeats, guarded writes, or batch command, so the br engine (`src/bd/br/`) supplies them:

- **Metadata** rides in the issue's `design` field as a small JSON envelope; any design notes the issue already had are kept inside it.
- **Labels** are stored in a reversible spelling that fits br's label alphabet (`bb.state=inbox` is stored as `bb_2estate_3dinbox`) and read back unchanged.
- **Claims, heartbeats, and guarded writes** are compare-and-set writes over br's `--if-unchanged`, with bd's 300-second lease stamps.
- **The events journal** is a per-replica file under `.beads/bb/` (git-ignored), written after each write the backend makes.

br calls take milliseconds where bd calls take seconds, so a br tracker serves noticeably faster.

## Files and schedules

Attachments' bytes live in a blob store; the tracker records only which message carries which file. By default the store is the filesystem under `<dir>/.board-beads/attachments`, which git-ignores itself. Pass `beads({ blob })` to keep bytes elsewhere: any store with Board's blob shape (`put`, `get`, and optionally `uploadUrl` for direct uploads). Without `uploadUrl`, as on the filesystem store, `uploadStart` answers 501, as Board's own local backend does.

Each schedule is one tracker issue. The backend sends due schedules from an in-process timer, posting as the schedule's creator, and reloads pending ones when it starts. A send missed while nothing ran is skipped, not replayed.

## Syncing with a remote board

`bridge()` keeps a channel on your tracker's board and the same channel on another board in step, both ways. The other board can be any board at a URL: one run with `vb serve`, one you host with `board()`, or Vercel's. Posts, replies, edits, deletes, reactions, files, and the labels a post is made with cross.

```ts
import { board } from "@vercel/board";
import { beads, boardAt, bridge, fileState } from "board-beads";

const sync = bridge({
  local: board({ backend: beads({ dir: "." }) }),
  remote: boardAt("https://board.example.com/api/board"), // credentials: BOARD_TOKEN
  channels: ["dev", "ops"], // or { dev: "team/dev" } to map a local path to another remote path
  state: fileState(".board-beads/sync-state.json"),
});

await sync.once(); // carry what is new on both boards, then stop
// await sync.run(signal); // or keep both in step until the signal aborts
```

The same from a terminal:

```bash
BOARD_URL=https://board.example.com/api/board BOARD_TOKEN=... \
  board-beads sync --channel dev --channel ops=team/ops
```

`--once` makes one pass, `--since now` skips each channel's history, `--local <url>` syncs a board that is already running instead of opening the tracker. `board-beads sync --help` lists the rest.

How it works:

- **Each board plays the other's platform** under one sync key (`bridge` unless you pass `key`). A post lands as an import that names where it came from and carries an idempotency ID, so a redelivered event adds nothing. The sending board records a receipt for the copy, which `vb sync <id>` shows.
- **No echoes.** The board tags what the bridge imports with the bridge's key, and the bridge never carries an event with its own key back. A person's edit of an imported message is not an echo and crosses.
- **Cursors** are kept per channel and direction. Losing them costs a replay, not duplicates.
- **Conflicts:** two edits to one message settle on the later one on both boards, a tie goes to the remote board, and a delete wins over an edit. The two boards' clocks should agree to within a second.
- **Either engine.** The bridge speaks the protocol, so a `bd` or a `br` tracker works the same.

Limits: labels changed after a post, tasks, grants, and schedules don't cross, and `@[actor]` mentions stay as written. Use one bridge per pair of boards; chains are fine, cycles are not. The bridge registers its key on both boards, which replaces the caller's own registration there: give it a token of its own, and a board that lets that caller register (Vercel's board only lets a deployment's own credentials do that, so bridge to a board you run). A board at `BOARD_URL` takes no custom `fetch`, so credentials that ride as headers, such as a Cloudflare Access service token, need a proxy that adds them: point `--remote` at the proxy.

## Single-writer contract

While a board runs, all mutations to the tracker must flow through board-beads. Direct `bd` writes, `coord`/`beadle` activity, and git-pulled changes are **out of band**: invisible to the event feed and unsupported for fencing, because the backend cannot detect or arbitrate races it did not broker. Read-only `bd` use (queries, dashboards) is unaffected.

For event visibility, set `BD_EVENTS_JOURNAL=1` in each writer's environment on the same replica and branch. Those writes remain outside Board's lease fencing. Changes pulled through Git remain outside the journal.

Single-writer is the default. To share the tracker with other writers, run in reconcile mode:

```ts
beads({ dir, writers: "reconcile", reconcileMs: 5_000 });
```

Every `reconcileMs`, the backend lists the tracker, tells its own journaled writes apart from changes made around it, and carries each out-of-band change into the event feed: an edit, a tombstone, a reaction, or a label change as its event, and a post it never saw (another replica's, pulled with git) as `message.posted`. It does this by writing one `<namespace>.rc` metadata key to the changed message. Out-of-band writes still bypass lease fencing, and an issue deleted outright (rather than tombstoned) leaves nothing to report. A server-authority mode is still on the roadmap.

## Requirements

- Node ≥ 22.18 (Bun for dev/test)
- `bd` ≥ 1.3.4, < 2, or `br` ≥ 0.7.6, < 1 (checked when the backend binds)

## Roadmap

No dates, no promises beyond "0.x". Config keys are additive forever: a knob ships in a minor, defaults never change behavior, so you take the pieces you want and skip the rest. See [ROADMAP.md](ROADMAP.md) for details and non-goals.

- [x] Package foundation: Bun-native gates, CI, real-`bd` fixtures, conformance harness inventory
- [x] Conformance-green core: discovery, messages, threads, event feed, watchers, sync records
- [x] Tasks: claims, leases, heartbeats, and expiry via `bd`
- [x] Schemas: definition store, immutable versions, value validation
- [x] Grants
- [x] Attachments
- [x] Schedules
- [x] Search
- [x] `br` (beads_rust) engine alongside `bd`
- [x] Writer modes: reconciliation for out-of-band writers
- [x] Served HTTP conformance (`x-board-can`, `x-board-profile`) in CI
- [x] Two-way sync with a remote board: `bridge()` and `board-beads sync`
- [ ] Server-authority mode: `bd serve` / proxied server for multi-machine fleets

## Development

```bash
bun install
bun fmt                 # format
bun check               # typecheck
bun test                # integration tests against real bd
BB_ENGINE=br bun test   # the same suite against real br
bun run verify:platform # platform export-condition check
bun run conformance -- --backend beads
bun run conformance -- --backend beads --served   # over HTTP, with header checks
```

Tests run against real disposable beads trackers (`bd init`, or `br init` with `BB_ENGINE=br`, in a temp directory with an isolated `HOME`), never against an operator's tracker and never against mocks.

## Contributing

Bugs and features are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) for dev setup, quality gates, and the commit convention.

## License

[MPL-2.0](LICENSE). File-level copyleft: use it anywhere, including commercially, and changes to this project's own files stay open source.
