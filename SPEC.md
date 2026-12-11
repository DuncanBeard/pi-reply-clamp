# pi-reply-clamp spec

Some models answer with pages of text that Duncan ends up skimming. This pi extension checks the length of each final reply. If a reply is too long, the extension asks the model to rewrite it shorter. Each retry gets a configurable overage allowance, and a fixed retry count stops the loop. Once a reply is accepted, later turns see the conversation as if the model had given the short reply the first time. The cached prompt prefix from earlier turns does not change.

This spec is the whole brief. Read the cited pi docs before you write code, because pi changes between releases. The spec was written against pi 1.7.0.

## Brief

- **Outcome.** The finished, tested package in `E:/Repos/pi-reply-clamp`. It is done when every step under [Build order](#build-order) meets its completion criterion.
- **Scope.** Work in the clone at `E:/Repos/pi-reply-clamp`, whose remote is `https://github.com/DuncanBeard/pi-reply-clamp`. Write only inside that clone. Read anything you need. Use `E:/Repos/pi-default-timeout` as the model for layout, package rules, the faux-provider e2e tests and `AGENTS.md`. [docs/design-notes.md](docs/design-notes.md) explains why the design is what it is. Read it before you change anything this spec decides.
- **Commit policy.** Commit locally on `main` in small steps. The repo's local config sets the identity `Duncan Beard <duncan@duncanbeard.com>`. Before every commit, check that `git config user.email` prints that address. Don't push, change the remote or the repo's settings, publish to npm, or add the package to `~/.pi/agent/settings.json`. Duncan does those steps himself.
- **Report.** Include the commit SHAs, the test output, the numbers from the live check, the result of the TUI check, and every step or check you skipped with the reason.

## Build order

Each step ends with a check. Don't start a step until the step before it passes.

1. **Prove the mechanism.** The design depends on two pi features, `agent_before_settle` continuation and `context_edit` omission. Build the smallest extension that clamps one long reply. Write one faux-provider e2e test whose script is a long reply, then a short reply, then a second user prompt. It is done when the test shows all three of these:
   - Request 2's messages start with request 1's messages, deep-equal.
   - Request 3's messages are request 1's messages followed by the short reply and the second prompt.
   - Request 3 contains no long reply and no kickback text.

   If pi can't do this, stop. Report what you observed and don't build further.
2. **Pure core.** Write `countWords`, `resolvePolicy` and `judge` (see [Behavior](#behavior)) as pure functions with unit tests. It is done when `node --test test/` passes and covers every rule in [Counting words](#counting-words), [Settings](#settings) and [Judging an attempt](#judging-an-attempt).
3. **Cycle wiring.** Connect the core to pi's events (see [The clamp cycle](#the-clamp-cycle)). It is done when the e2e cases in [Tests](#tests) pass.
4. **Commands, session state and hint.** It is done when the command and hint e2e cases pass.
5. **Display.** Add the two renderers. It is done when you have seen both lines in a real TUI session. Use the rex CLI (`/skill:rex`) to drive pi in a pane if it is available. If no tool can reach the TUI, report the renderers as unverified.
6. **Live check.** Run once against a real model. See [Live check](#live-check). It is done when you have reported the cache numbers and confirmed that the provider didn't reject the request with the stripped thinking.
7. **Package.** Replace the status `README.md` with user docs. Write `CHANGELOG.md` (version 0.1.0), `AGENTS.md`, `LICENSE` (MIT) and `package.json`, all in `pi-default-timeout`'s style. Leave `SPEC.md` and `docs/` out of the published `files`. It is done when the load check from `pi-default-timeout/AGENTS.md` prints `OK: loaded`, `npm pack --dry-run` lists only the intended files, and the tests pass.

## Behavior

### Pi features this depends on

- `agent_before_settle` is the last point where an extension can act before pi goes idle. Its handler can append entries and request one more model request with `continue: true`. See `docs/extensions.md`, the section "agent_start / agent_end / agent_before_settle / agent_settled", and the `turn_end` section after it for how drafts and continuation behave.
- A `context_edit` draft hides an earlier entry from future model context (`replacement: null`) or replaces its content (`replacement: { content }`). The raw entry stays in the session file. See `docs/session-format.md`, the ContextEditEntry section, and `ContextEditEntryDraft` in `dist/core/extensions/types.d.ts`.
- Boundary handlers chain. Return `entries: [...event.entries, ...yours]` so that drafts from other extensions survive. Set `continue: true` only to request a retry, and never return `continue: false`.

### Which replies are checked

At `agent_before_settle`, find the last assistant message in `event.context.contextEntries`. Its entry ID is `sourceEntry.id`. Check the reply only when all of these are true:

- `event.outcome` is `"completed"`.
- The message's `stopReason` is `"stop"` or `"length"`.
- The message has at least one text block.
- The clamp is enabled for this session (see [Commands](#commands)).
- [Scope](#scope) allows it.
- `resolvePolicy` returns a policy for the message's own `provider` and `model` fields. Those fields name the model that actually answered, which matters for virtual models.

Replies in the middle of a run, those with tool calls, are never checked.

### Counting words

`countWords(message)` counts the words in the message's text blocks. It ignores thinking blocks and tool calls.

- Join the text blocks with `\n`.
- Remove fenced code blocks. A fence opens on a line that, after up to 3 spaces of indentation, starts with at least three backticks or at least three tildes. It closes on the next line that starts with the same character repeated at least as many times. A fence with no closing line runs to the end of the text.
- Split the remaining text on whitespace. Count only the tokens that contain a letter or a digit (`/[\p{L}\p{N}]/u`), so table pipes, bullet dashes and `---` don't count.

Inline code counts as words. Indented code blocks count as words.

### Settings

All settings live under the `replyClamp` key in pi settings, which you read with `pi.getSettings()`. Every field is optional.

```json
{
	"replyClamp": {
		"limitWords": 400,
		"retryOverage": [0.25, 0.5],
		"models": { "github-copilot/gpt-5*": 300, "local/*": null },
		"hint": false,
		"scope": "interactive"
	}
}
```

| Field | Default | Meaning |
| --- | --- | --- |
| `limitWords` | `400` | The word limit for models that no `models` pattern matches. It must be a positive integer. 400 is only a starting point for Duncan to tune. |
| `retryOverage` | `[0.25, 0.5]` | The retry schedule. Entry *n* is the allowance for retry *n*. Its length is the maximum number of retries. `[]` means the extension records over-limit replies but never asks for a rewrite. Each entry must be a finite number of at least 0. |
| `models` | `{}` | Patterns of the form `provider/modelId`. `*` matches any run of characters and nothing else is special. The first matching key, in object order, wins. A number sets that model's limit. `null` turns the clamp off for that model. |
| `hint` | `false` | Whether the system prompt tells the model the limit up front. See [Hint](#hint). |
| `scope` | `"interactive"` | Either `"interactive"` or `"all"`. See [Scope](#scope). |

`resolvePolicy(settings, provider, modelId, sessionOverride)` returns `{ limitWords, retryOverage }`, or `null` when the clamp is off for that model. A session limit set with `/clamp <n>` replaces the limit for every model, including models that a `null` pattern turns off. If a field is invalid, use its default and warn once with `ctx.ui.notify` at `session_start`, the same way `pi-default-timeout` does.

### Judging an attempt

```ts
type ClampPolicy = { limitWords: number; retryOverage: number[] };
type Attempt = { entryId: string; words: number };
type Verdict =
	| { kind: "retry" }
	| { kind: "accept"; entryId: string; reason: "within-limit" | "schedule-exhausted" };
```

`judge(policy, attempts)` follows these rules:

- `n = attempts.length - 1` is the number of retries so far.
- The ceiling is `limitWords` when `n` is 0, and `limitWords × (1 + retryOverage[n - 1])` after that.
- If the last attempt's word count is at or under the ceiling, accept the last attempt with reason `within-limit`.
- Otherwise, if `n` equals `retryOverage.length`, accept the shortest attempt with reason `schedule-exhausted`. If two attempts tie, take the earlier one.
- Otherwise, retry.

A cycle therefore has at most `1 + retryOverage.length` attempts. The overage allowance alone would not end the loop, because a model can keep missing every ceiling. The schedule length is what guarantees the loop ends.

### The clamp cycle

The extension keeps this state in memory:

```ts
type Cycle =
	| { phase: "idle" }
	| { phase: "clamping"; policy: ClampPolicy; model: string; hint: boolean; attempts: Attempt[] };
```

At `agent_before_settle`:

1. **When idle**, do nothing if the reply is not checked or if it fits within the policy's `limitWords`. Otherwise, start a cycle with that reply as the first attempt and go to step 3.
2. **When clamping**, if the outcome is `"error"`, accept the shortest attempt so far with reason `error` (step 4). Otherwise, add the last assistant message as a new attempt.
3. Run `judge`. On a retry, return a kickback draft and `continue: true`. The kickback is a `custom_message` with `customType: "reply-clamp/kickback"` and `display: true`. Its content follows this template. The template gives the model the limit, never the ceiling, because a model told it has 500 words aims for 500.

   ```
   Your reply is {words} words. The limit is {limit} words, not counting fenced code blocks.
   Rewrite it in at most {limit} words. Keep the facts, decisions and next steps the user needs.
   Write it as your first and only answer to the user's last message.
   Tool calls are blocked for this rewrite, so answer from what you already have.
   ```

4. On accept, return these drafts and go back to idle:
   - Walk `ctx.sessionManager.getBranch()` from the first attempt's entry to the leaf. Omit (`replacement: null`) every assistant message, every tool result, and every `custom_message` whose `customType` is `"reply-clamp/kickback"`. Skip the accepted entry. Leave user messages and other extensions' entries alone.
   - If the accepted attempt is not the first attempt, replace its content with its text blocks only. Its thinking is about the rewrite, and pi sends same-model thinking back to the model on later turns (`pi-ai/dist/api/transform-messages.js`, around line 99). If the first attempt is accepted, leave its thinking alone, because that thinking is about the user's request.
   - Add a `custom` entry with `customType: "reply-clamp/record"` and `data: { model, limitWords, retryOverage, hint, attempts, acceptedEntryId, reason }`. `reason` is the verdict's reason, or `error` when step 2 ended the cycle.

   When the first attempt is over the limit and `retryOverage` is `[]`, step 4 runs with no edits and writes only the record.

**Tool calls during a cycle.** While clamping, the `tool_call` handler returns `{ block: true, reason: "Tool calls are blocked while you rewrite your reply to fit the length limit. Reply with text only." }`. Keep the tool list unchanged, because changing it changes the cached prefix.

**Aborts.** When `agent_settled` reports `event.aborted`, go back to idle without making any edits. An abort skips `agent_before_settle`, so the cycle's entries stay in model context. This is accepted for 0.1.0.

### Invariants

The e2e tests assert these:

1. **Stable prefix.** Every request in a cycle, and the first request after it, starts with the exact messages of the cycle's first request, system message included.
2. **One reply per cycle.** After a cycle, model context holds exactly one assistant message from that cycle, and no kickback.
3. **Thinking removed after a rewrite.** The accepted message has no thinking blocks unless it is the first attempt.
4. **Prompt and tools unchanged.** The extension never changes tools or prompt sections during a cycle. The hint section changes only in `before_agent_start`.
5. **Bounded loop.** A cycle makes at most `1 + retryOverage.length` attempts.
6. **History kept.** The session file keeps every attempt. The extension only appends.

Don't use the `context` hook. When it returns a changed list, pi rebuilds the prompt and tools into a new leading system message, which breaks invariant 1. See `docs/extensions.md`, the "context" section.

### Commands

Register `/clamp`. Session state is `{ enabled, limitOverride, hint }`. Save it with `pi.appendEntry("reply-clamp/session", state)` on every change. Rebuild it from `ctx.sessionManager.getBranch()` on `session_start` and `session_tree`, as the "State Management" section of `docs/extensions.md` shows. Settings provide the starting values.

| Command | Effect |
| --- | --- |
| `/clamp` | Shows whether the clamp is enabled, the limit and schedule for the current model, the hint state, and the scope. |
| `/clamp off` and `/clamp on` | Turn the clamp off or on for this session. |
| `/clamp <n>` | Sets a word limit for this session that applies to every model. |
| `/clamp reset` | Clears the session override and uses the settings again. |
| `/clamp hint on` and `/clamp hint off` | Turn the hint on or off for this session. |

Changes take effect on the next prompt. No `/reload` is needed. Offer argument completions for the fixed words.

### Hint

Duncan wants to try the hint and judge it by feel, so it ships off by default and the session toggle switches it on. When the hint is on, `before_agent_start` sets `event.systemPromptOptions.sections["reply-length"]` to `Keep each final reply under {limit} words, not counting fenced code blocks.` The limit comes from `resolvePolicy` for `ctx.model`. When the hint is off, delete that key. Pi turns either change into one system patch, so toggling the hint costs one cache miss on models that don't accept mid-conversation system messages. The record entry stores the hint state, so Duncan can compare clamp rates later.

### Scope

With `scope: "interactive"`, check replies only when `ctx.hasUI` is true and `process.env.PI_SUBAGENT_ID` is unset. pi-rex-agents sets that variable in every child it launches (pi-rex-agents `docs/tools.md`, "Child-context hint"). Without this rule, the clamp would shorten subagents' reports to their parent. With `scope: "all"`, check replies in every mode. The e2e tests use `"all"` because JSON mode has no UI.

### Display

- Register a message renderer for `reply-clamp/kickback`. It shows one dim line, for example `reply clamp: 1,840 words, limit 400, asking for a rewrite (retry 1 of 2)`. Store the numbers it needs in the message's `details`.
- Register an entry renderer for `reply-clamp/record`. It shows one dim line, for example `reply clamp: kept 470 words after 1 retry`, or `reply clamp: schedule used up, kept the shortest (612 words)`.

The long draft still streams on screen before the rewrite, because pi has no documented hook that hides an assistant message while it streams. This is accepted for 0.1.0.

## Tests

Copy the `pi-default-timeout` harness. It runs `pi --mode json --no-session -ne` with a scripted faux provider and a temporary `PI_CODING_AGENT_DIR`. Extend `test/faux-provider.ts` in two ways:

- Each response function appends `JSON.stringify(context.messages)` as one line to the file named by `FAUX_LOG`.
- Support `{ text, thinking }` steps with `fauxThinking`.

The tests assert on that log and on the JSON events.

Unit tests:

- `countWords`: plain prose, a closed fence, an unclosed fence, a tilde fence, a longer closing fence, bullets and tables, inline code.
- `resolvePolicy`: defaults, first-match order, `*` patterns, `null`, an invalid field falling back to its default, and a session override applied over `null`.
- `judge`: a pass on the first attempt, a pass within the retry 1 ceiling, a pass within the retry 2 ceiling, a used-up schedule keeping the shortest attempt, a tie, and an empty schedule.

E2E cases, all with `scope: "all"` and a small `limitWords`:

1. A reply under the limit makes one request, with no kickback and no record.
2. Long, then short, then a second prompt. Assert invariants 1, 2, 3 and 6. Give the short reply a thinking block, and check that request 3 omits it.
3. Long, long, long with `retryOverage: [0.25, 0.5]`. The run makes three requests for the first prompt, and the next request holds only the shortest attempt (invariant 5).
4. A retry makes a tool call. `tool_execution_end` reports an error with the block reason, and the request after the cycle has no tool call or tool result from the cycle.
5. A long reply made mostly of a fenced code block, with prose under the limit, passes.
6. After `/clamp off`, a long reply gets no kickback. If prompts passed as CLI arguments don't dispatch extension commands in JSON mode, drive this case over `--mode rpc` instead.
7. With the hint on, the section appears once in the system message. After the hint is turned off, it is gone. Read the system message with a step like `pi-default-timeout`'s `reportSystem`.
8. With `retryOverage: []`, a long reply makes one request, writes a record entry, and makes no edits.

## Live check

Run one session against a real model that uses the `anthropic-messages` API with thinking on. Pick it from `pi --list-models`. Use `scope: "all"`, `limitWords: 50`, JSON mode, and a saved session. Send a prompt that gets a long answer, then a second short prompt. From the `message_end` events, report `usage.input`, `usage.cacheRead` and `usage.cacheWrite` for request 1 (the long reply), request 2 (the rewrite) and request 3 (the second prompt).

Expected results:

- Requests 2 and 3 both read the cache through the first user message.
- Request 3 has no error from the rewrite's removed thinking.

Pi puts the Anthropic cache marker on the last user-role message (`pi-ai/dist/api/anthropic-messages.js`, around line 1318). That placement is why the expected numbers hold. If they don't hold, report the numbers and stop.

## Known gaps in 0.1.0

- The long draft is visible while it streams.
- An abort in the middle of a cycle leaves the cycle in model context.
- If threshold compaction runs between attempts, its summary includes the draft.
- On OpenAI Codex over WebSocket, the request after a cycle can't chain from the previous response, so pi sends the full body once (`pi-ai/dist/api/openai-codex-responses.js`, `getCachedWebSocketInputDelta`).
- Cycle state lives in memory. If pi crashes in the middle of a cycle, the cycle stays in model context.

## Out of scope

- Hiding or collapsing the streaming draft.
- Checking replies in the middle of a run that contain tool calls.
- Scripts that collect clamp statistics.
- Publishing, creating a remote, and installing the package.
