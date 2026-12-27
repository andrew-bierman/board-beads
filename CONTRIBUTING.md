# Contributing

## Dev setup

- Node ≥ 22.18 and [Bun](https://bun.sh)
- [`bd`](https://github.com/gastownhall/beads) ≥ 1.3.4, < 2 on PATH — tests drive the real CLI
- `bun install`

## Commit convention

[Gitmoji](https://gitmoji.dev/) prefixes:

| Emoji | Use                                 |
| ----- | ----------------------------------- |
| ✨    | `feat:` new capability              |
| 🐛    | `fix:` bug fix                      |
| ✅    | `test:` tests                       |
| 📝    | `docs:` documentation               |
| 🔧    | `chore:` tooling/config             |
| ♻️    | `refactor:` no behavior change      |
| ⚡️    | `perf:` performance                 |
| 🔖    | `vX.Y.Z` — version tags, made by CI |

## Quality gates

Every change passes:

```bash
bun fmt             # format (bun fmt)
bun check           # typecheck (bun check)
bun test                # real-bd integration tests (no mocks)
bun run verify:platform
bun run conformance     # required in CI (--backend beads)
```

Tests run against real disposable beads trackers — never against the operator's tracker, and always with an isolated `HOME`.

## Pull requests

- Run the gates locally; CI must come back green.
- Cover behavior changes with focused tests — no mocks.
- Keep diffs focused; one change per PR.
- Title starts with a gitmoji.
- API changes: open an issue first so we can settle the shape before code lands. Pre-1.0, APIs may change freely.

## Releases

Nobody edits a version number; `package.json` reads `0.0.0` on branches. When a
merge to `main` contains a fix or a feature and CI passes on that commit,
[version.yml](.github/workflows/version.yml) tags it with the next `vX.Y.Z`. A
feature or a breaking change raises the minor number, and any other change that
ships raises the patch. Merges with only docs, tests or CI commits release nothing.
The commit subjects decide: see the
[table](https://github.com/andrew-bierman/.github#versionyml). To choose the next
number yourself, raise `start` in [version.json](.github/version.json) in a PR.

A tag publishes nothing. When the operator wants it on npm, they run:

```bash
gh workflow run release.yml --ref vX.Y.Z
```

That run requires the Board conformance suite to pass, then publishes to npm's
`latest` dist-tag.
