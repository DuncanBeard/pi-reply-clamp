# AGENTS.md

This repo is a pi extension that sends overlong final replies back to the model for a shorter rewrite, so that later turns see only the accepted reply. The source lives at [`DuncanBeard/pi-reply-clamp`](https://github.com/DuncanBeard/pi-reply-clamp). It is not published to npm yet; it installs with `pi install git:github.com/DuncanBeard/pi-reply-clamp`.

## Layout

- `extensions/reply-clamp.ts` is the pi entry point. `agent_before_settle` runs the clamp cycle, and `message_start` detects interjections that lift the rewrite's tool block. The entry point also adds the hint, registers `/clamp` and the renderers, and warns about invalid settings.
- `extensions/core.ts` holds the pure functions: settings parsing, `resolvePolicy`, `countWords`, `judge`, command parsing and the display lines. It imports only types from pi.
- `test/core.test.mjs` unit-tests `core.ts`. `test/e2e.test.mjs` runs real `pi --mode json` and checks the requests and session entries.
- `test/faux-provider.ts` scripts model responses and logs requests. `test/interject.ts` queues human or custom follow-ups.
- Note fixtures: `test/turn-note.ts` appends at turn end, `test/turn-cont.ts` appends and continues at a chosen turn, and `test/settle-note.ts` appends and continues at a chosen settlement.
- `test/status-note.ts` and `test/end-note.ts` send notes without triggering a turn, at `message_end` and `agent_end` respectively. `test/message-start-probe.ts` records user and custom message starts.
- `test/hide-replies.ts` hides marked replies at a chosen settlement.
- `test/rewrite-projection.ts` tests composition with another extension's redaction or omission. `test/rewind-clamp.ts` rewinds the branch to test clamp state restoration.
- `README.md` holds the user docs and `CHANGELOG.md` the release notes, which pi shows.
- `SPEC.md` and `docs/design-notes.md` are the design record. Read `docs/design-notes.md` before you change a decision the spec makes.
- `SPEC.md`, `docs/`, `test/` and `AGENTS.md` are not published, because the `files` list in `package.json` leaves them out.

## Git identity (required)

- Commit and push **only** as `Duncan Beard <duncan@duncanbeard.com>`. This is the user's explicit choice for this repo. Never use an `@microsoft.com` address or the `duncanbeard_microsoft` account.
- Windows git's global identity is the Microsoft one. This repo's local config overrides it and must stay set. On a fresh clone:
  ```bash
  git config user.name "Duncan Beard"
  git config user.email "duncan@duncanbeard.com"
  ```
  Before every commit, `git config user.email` must print `duncan@duncanbeard.com`.
- The remote URL includes `DuncanBeard@` so that Git Credential Manager picks the personal account:
  ```bash
  git remote set-url origin https://DuncanBeard@github.com/DuncanBeard/pi-reply-clamp.git
  ```

## Package rules

- Keep `pi-package` in `keywords`.
- Packages that pi provides (`@earendil-works/pi-ai`, `pi-agent-core`, `pi-coding-agent`, `pi-tui`, `typebox`) belong in `peerDependencies` with the range `"*"`. Never in `dependencies`. `extensions/` imports `pi-coding-agent` and `pi-ai` for types and `pi-tui` for `Text`, so those three are listed. Add a package to the list when `extensions/` starts importing it. The tests use only Node built-ins and pi itself.
- `files` lists exactly what gets published. After changing it, run `npm pack --dry-run`. The tarball holds `package.json`, `README.md`, `CHANGELOG.md`, `LICENSE` and `extensions/`.
- This repo is public. Keep internal hostnames and details out.

## Test

Load check, which doesn't call a model. Don't use `pi --help` for this, because it doesn't report extension load errors. A load failure prints `Extension ... error` on stderr; no such line means it loaded. A trailing EPIPE trace from `pi` is harmless:

```bash
{ printf '{"id":"1","type":"get_commands"}\n'; sleep 8; } | timeout 60 pi --mode rpc --no-session -ne -ns -np --offline -e . 2>/tmp/rpc.err >/dev/null
grep -i "extension.*error" /tmp/rpc.err || echo "OK: loaded"
```

Tests, which take about 10 seconds and call no real model:

```bash
node --test "test/*.test.mjs"
```

`npm test` runs the same command. Don't use `node --test test/`. On Node 22 and later, Node treats the argument as a glob and the run fails.

JSON mode has no UI, so the e2e tests set `scope` to `"all"`. They don't cover the renderers, the `/clamp` status line or the invalid-setting warning, which need `ctx.ui`.

## Release

1. Commit with the identity above. The working tree must be clean.
2. Add a `CHANGELOG.md` entry for the version before bumping.
3. Bump the version and tag, then push:
   ```bash
   npm version patch   # or minor / major
   git push --follow-tags
   ```
   `package.json` already says `0.1.0`, so for that release run `git tag v0.1.0` instead of `npm version`.

Git installs track the repo, so this is all a release needs. To publish to npm as well, follow the steps in `pi-registry-update`'s `AGENTS.md`. Push and publish only when Duncan asks.
