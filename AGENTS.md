# AGENTS.md

Instructions for coding agents working in this repository.

## What this is

`board-beads` — an npm package exporting `beads()`: a [Vercel Board](https://github.com/vercel/board) `Backend` whose storage is a [beads](https://github.com/gastownhall/beads) tracker (`bd` CLI, Dolt-backed). Board is the protocol skin; beads is the source of truth. The implementation plan lives in `docs/plans/`.

## Commands

```bash
bun install          # deps
bun run fmt          # format (native Bun formatter)
bun fmt --check      # format gate
bun run check        # typecheck (native Bun checker; strict + noUncheckedIndexedAccess via tsconfig)
bun test             # all tests — run against REAL disposable bd trackers, no mocks
bun test src/bd      # focused: transport layer
bun run verify:platform
bun run conformance  # Board conformance suite (wired in the release unit)
```

## Hard rules

- **No mocks.** Tests exercise real `bd` through `test/helpers/bd-fixture.ts` (temp tracker, isolated `HOME`, version gate `>=1.3.4 <2`). Never mock bd, Board, or the transport. Never touch the operator's real tracker.
- **Strict types.** No `any`. `noUncheckedIndexedAccess` is on. Explicit `.ts` import extensions.
- **One transport.** Only `src/bd/` spawns processes. Routes never call bd directly.
- **Namespaces.** Backend-owned metadata uses `bb.*` (parametrized); Board's `board.*` label prefix is reserved — reject it from callers, never emit it yourself.
- **Single writer.** While a board runs, this backend is the only writer of the tracker (see README's contract section). Keep reads safe; never assume out-of-band writes are visible.
- **Plan IDs stay out of written files.** No `U4`/`R23`/`KTD13` markers in code, comments, or docs — write what the rule says instead. The plan is in `docs/plans/` if you need the full context.
- **Commits are gitmoji** (`✨ feat:`, `🐛 fix:`, `✅ test:`, `📝 docs:`, `🔧 chore:`, `♻️ refactor:`, `🔖 chore(release): vX.Y.Z`), one unit per commit, path-limited staging.

## bd gotchas (learned the hard way)

- The Go module declares its path as `github.com/steveyegge/beads` even though the repo lives at `gastownhall/beads` — `go install github.com/gastownhall/beads/...` fails; install by the declared path.
- Exit codes: 13 = guarded-write precondition lost (the guarded arm of claim races), 14 = migration freeze (retry later), 1 + "already claimed by" = plain claim race. Heartbeat loss is a plain exit 1, message-only.
- The events journal is opt-in **per bd process** (`BD_EVENTS_JOURNAL=1`) and per-replica — writes from processes without it (and git-pulled changes) are never journaled.
- `bd events tail` emits bare records (`{seq, ts, op, issue_id, actor, issue}`), no envelope; `bd update --metadata` merges keys; `dep add --type replies-to` works on 1.3.4 despite not being in its help text.

## CI bleed

`main` is trunk and multiple sessions may push to it concurrently. Before pushing: `git pull --rebase origin main`. Before editing `.github/workflows/*`: check `gh run list` — the release pipeline iterates independently and rewriting it blind causes collisions. Feature work ships as PRs (`feat/*` branches) that merge to main when CI is green.

## Publishing

Tag `vX.Y.Z` → the release workflow publishes to npm with provenance. Versions are semver 0.x — patch/minor bumps only, no 1.0 until the surface is proven.
