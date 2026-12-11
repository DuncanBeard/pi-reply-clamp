# Design notes

These notes record why pi-reply-clamp works the way it does. [SPEC.md](../SPEC.md) says what to build. File paths in `pi-coding-agent` and `pi-ai` refer to the installed pi 1.7.0 packages.

## The problem

Some models answer with pages of text, most of it filler, and the reader skims it. The clamp checks the length of each final reply and asks the model for a shorter rewrite when the reply is too long. Two conditions shape the design:

- The next turn must see only the accepted reply. Nothing from the back-and-forth may stay in context.
- The cached prompt prefix from earlier turns must not change. The only new tokens should be the accepted reply.

## The mechanism

pi 1.7.0 already has the two features the clamp needs.

`agent_before_settle` is the last point where an extension can act before a run goes idle. Its handler can append session entries and ask for one more model request. It fires after pi's own retries, compaction and queued follow-ups have finished, so the reply it sees is the reply the user will read. `turn_end` can also request a continuation, but a steering message queued while the model was writing would then go out in the same request as the kickback.

A `context_edit` entry hides an earlier entry from future model context, or replaces that entry's content. It only appends to the session. The hidden entry stays in the session file, the scrollback, `/tree` and exports.

A clamp cycle therefore runs like this. The long reply is persisted. A hidden kickback message asks for a rewrite, and the extension requests a continuation. pi builds the retry with its normal request code. Once a reply is accepted, `context_edit` entries hide the drafts and the kickbacks. Because pi builds the retry itself, the tools, the system prompt and the cache markers are byte-identical to the first request.

## Alternatives considered

| Option | What it does | Why it was rejected or kept |
| --- | --- | --- |
| `agent_before_settle` plus `context_edit` | Kicks the reply back in the session, then hides the cycle from later turns. | Chosen. The prefix stays stable because pi's own code builds every request. |
| Replace the message in `message_end` | Calls `ctx.modelRegistry.complete()` with a rebuilt context, then returns the short reply as the final message. | Rejected. The extension would have to rebuild the tools, the system prompt and the cache markers byte for byte, or the whole prefix misses the cache. It also holds up `message_end` for a full generation and gives `getContextUsage()` the wrong usage numbers. |
| Filter in the `context` hook | Drops the cycle's messages each time a request is built. | Rejected. A changed list makes pi rebuild the prompt and tools into a new leading system message, which puts the cache at risk. |
| Prompt instruction or `max_tokens` alone | Tells the model the limit, or caps output tokens. | Rejected as the whole answer. `max_tokens` cuts a reply off mid-sentence, and an instruction alone is what already fails. The instruction survives as the optional hint. |

## Why the original draft is dropped, not moved into thinking

1. The extension can't sign a thinking block. pi's Anthropic serializer turns an unsigned thinking block into plain text (`pi-ai/dist/api/anthropic-messages.js`, around lines 1242 to 1258). The draft would come back as visible assistant text, which is what the clamp removed. Other providers use signed or encrypted reasoning too, and pi drops thinking completely when the model changes (`pi-ai/dist/api/transform-messages.js`, lines 91 to 103).
2. Even if it worked, the draft would be sent with every later request until compaction. Those are the tokens the clamp exists to save.
3. Nothing is lost. `context_edit` only appends, so the draft stays in the session.

The accepted rewrite also loses its own thinking. That thinking is about the rewrite request ("the user wants this shorter"), and pi sends same-model signed thinking back to the model on later turns. The spec's live check confirms that Anthropic accepts a final turn with its thinking removed.

## Cache behavior

For Anthropic, pi puts the cache marker on the last user-role message (`pi-ai/dist/api/anthropic-messages.js`, line 1318).

| Request | Sends | Cache |
| --- | --- | --- |
| R1, the original | tools, system, earlier turns, user message | Writes through the user message. |
| R2, the rewrite | R1 plus the draft and the kickback | Reads through the user message, then pays for the draft and the kickback. |
| R3, the next turn | earlier turns, user message, accepted reply, next user message | Reads through the user message, then pays for the accepted reply and the new message. |

Without the clamp, R3 would pay for the long draft instead of the accepted reply. Later turns therefore lose no cache hits, and their uncached part gets smaller. The only extra cost is R2. These numbers come from reading the serializer, not from a measurement, and the spec's live check measures them.

OpenAI Codex over WebSocket is the one known exception. pi sends only the new input there, by referring to the previous response, when the new input extends the last request plus its response exactly (`getCachedWebSocketInputDelta` in `pi-ai/dist/api/openai-codex-responses.js`). After a cycle it won't, so pi sends the full body once.

## Decisions

Duncan made these calls in the design review:

- Fenced code blocks don't count toward the limit. The complaint is about filler prose, and a requested snippet shouldn't force a rewrite that cuts code.
- `/clamp off` turns the clamp off for the session, for answers that are meant to be long.
- The hint, which states the limit in the system prompt, ships off. Duncan will try it and judge it by feel. Each record entry stores the hint state so the clamp rates can be compared later.

These are defaults proposed in the design that Duncan didn't overrule:

- The clamp skips sessions with no UI and pi-rex-agents children (`PI_SUBAGENT_ID`). Otherwise it would cut a reviewer's report before the parent reads it.
- Tool calls are blocked during a rewrite, and the tools stay declared. Changing the tool list would change the cached prefix.
- The kickback states the limit, never the overage ceiling. A model told it has 500 words aims for 500.
- The overage allowance doesn't end the loop by itself, because a model can keep missing every ceiling. The length of the retry schedule is the cap, and when the schedule runs out the shortest attempt wins.
- `retryOverage: []` records overlong replies without asking for rewrites. Running in that mode first measures the problem before the clamp is turned on.
- The 400-word default limit is a placeholder to tune.

## Decisions made during the build

Version 0.1.0 uses the error path when a rewrite has no judgeable reply, as well as when the provider reports an error. Keeping the shortest attempt preserves a usable answer when the rewrite fails.

During a rewrite, a `message_start` with role `user` or `custom` marks an interjection. pi emits these events for delivered steers and follow-ups, but not for kickbacks or boundary notes. An assistant `message_start` after a finished attempt also marks an interjection. An attempt finishes when the assistant message ends with stop reason `stop` or `length` and no tool calls. Each kickback clears that signal. An interjection lifts the tool block and drops the cycle at settlement without edits or a record.

Pending messages or an earlier handler's continuation at settlement prevent a new cycle for that reply. If a cycle is active and no interjection occurred, the clamp accepts the judge's choice. If the judge would retry, the clamp keeps the shortest attempt with reason `"interrupted"` and sends no kickback.

Before a cycle, candidates come after the run's starting leaf. A null anchor means the whole branch. A non-null anchor missing from the branch means no candidates. During a cycle, candidates come after the newest kickback. The clamp checks only the newest assistant entry in those bounds. Its projected reply must be visible, have stop reason `stop` or `length`, contain non-blank text and have no tool calls. If it fails any of those checks, the clamp doesn't look back.

On acceptance, the clamp skips hide edits for entries that the context projection already omits. If the chosen reply is no longer visible, the clamp drops the cycle without edits or a record. Each run gets at most one cycle. A continuation after acceptance or a drop cannot start another.

`/clamp reset` clears the limit override only, so it leaves the enable and hint choices alone. The hint is omitted when the clamp is off or would skip the session or model. That avoids asking for a limit the clamp won't check.

`judge` compares the actual overage fraction to the allowance. Multiplying out the ceiling can round down at the boundary, as it does for a 45-word limit with 40% overage. It also treats a schedule as exhausted at or past its last retry, so an extra attempt can't reopen it.

The spec was written for pi 1.7.0. The installed pi 1.5.2 already supports the boundary events and context edits, so 0.1.0 was built and tested against it. Run the tests with `node --test "test/*.test.mjs"` because Node 22 and later treat the directory argument in `node --test test/` as a glob and do not find the tests.

## Ideas for later

- Collapse the streaming draft once it passes the limit. `pi.registerMarkdownTransformer` runs during streaming (`isStreaming`) and only changes the display. This is untested.
- Clean up model context after an aborted cycle. An abort skips `agent_before_settle`, so the cycle's entries stay in context.
- Write a script that reads the `reply-clamp/record` entries in saved sessions and reports clamp rates per model, with the hint on and off.
- Persist the cycle state, so a crash in the middle of a cycle doesn't leave the cycle in context.
