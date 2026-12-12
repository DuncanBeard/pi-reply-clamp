# pi-reply-clamp

Sends overlong final replies back to the model for a shorter rewrite. Some models answer with pages of text that you end up skimming.

A reply over the word limit goes back with a request to rewrite it. Each retry gets a larger allowance, and a fixed retry count ends the loop. Later turns see only the accepted reply, so the cached prompt prefix doesn't change. The drafts stay in the session file but leave the model's context.

## Install

The clamp needs a pi version with `agent_before_settle` and `context_edit`. It is tested with pi 1.5.2.

Install it for every pi session:

```bash
pi install git:github.com/DuncanBeard/pi-reply-clamp
```

This adds the package to `~/.pi/agent/settings.json`, and new pi sessions load it. To install it for one project only, run the same command with `-l` in that project. Pi then writes the package to the project's `.pi/settings.json` and loads it only when you trust the project.

To try it in one session without installing it:

```bash
pi -e git:github.com/DuncanBeard/pi-reply-clamp
```

To run it from a local clone:

```bash
git clone https://github.com/DuncanBeard/pi-reply-clamp
pi install ./pi-reply-clamp
```

To check that it loaded, run `/clamp` in pi. It shows whether the clamp is on, the limit and retry schedule for the current model, the hint state and the scope.

To update or remove it:

```bash
pi update git:github.com/DuncanBeard/pi-reply-clamp
pi remove git:github.com/DuncanBeard/pi-reply-clamp
```

## How a reply is judged

Fenced code blocks, thinking and tool calls don't count toward the limit. A word is a token with a letter or digit, so table pipes and bullet dashes don't count either.

A reply at or under `limitWords` passes. Retry *n* accepts up to `limitWords × (1 + retryOverage[n - 1])` words. With the defaults, retry 1 accepts 500 words and retry 2 accepts 600. If retry 2 is still too long, the clamp keeps the shortest reply. The request names `limitWords`, never the larger allowance, because a model told 500 aims for 500. Only final replies are checked, and tool calls are blocked during a rewrite.

## Configuration

`replyClamp`, in `~/.pi/agent/settings.json` or a trusted project's `.pi/settings.json`. Every field is optional:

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
| `limitWords` | `400` | Limit for models that no `models` key matches. A positive integer. |
| `retryOverage` | `[0.25, 0.5]` | Allowance for each retry, as a fraction over the limit. Numbers of at least 0. The length is the retry count. `[]` records over-limit replies without asking for rewrites. |
| `models` | `{}` | Limits by `provider/modelId` pattern, where `*` matches any run of characters. The first match, in key order, wins. A positive integer sets the limit. `null` turns the clamp off for that model. |
| `hint` | `false` | Starting value for the hint. |
| `scope` | `"interactive"` | `"interactive"` or `"all"`. |

An invalid field falls back to its default, and an interactive session shows a warning at startup. One bad value in `models` resets all of `models`, and a `replyClamp` that isn't an object resets every field.

## Commands

`/clamp` changes the current session from the next prompt on, and the session saves each change.

| Command | Effect |
| --- | --- |
| `/clamp` | Shows the clamp state, the current model's limit and schedule, the hint and the scope. |
| `/clamp on`, `/clamp off` | Turns the clamp on or off. |
| `/clamp <n>` | Sets a limit for every model, even those that a `null` pattern turns off. |
| `/clamp reset` | Clears the `/clamp <n>` limit only. |
| `/clamp hint on`, `/clamp hint off` | Turns the hint on or off. |

## Hint

The hint is off by default. When it is on and the clamp applies to the session and the model, the system prompt gets this sentence with the current limit, shown here with the default 400: "Keep each final reply under 400 words, not counting fenced code blocks." Toggling the hint mid-session costs one cache miss only on models that don't accept mid-conversation system messages.

## Scope

`"interactive"` skips sessions without a UI and pi-rex-agents children, which set `PI_SUBAGENT_ID`, so a subagent's report reaches its parent in full. `"all"` checks every session.

## What you see

The long draft still streams. Then a dim line appears for each retry, such as `reply clamp: 1,840 words, limit 400, asking for a rewrite (retry 1 of 2)`, and a dim line for the decision, such as `reply clamp: kept 470 words after 1 retry`.

## Known gaps

- The long draft shows while it streams.
- An abort mid-cycle leaves the cycle in the model's context. If a later handler returns `continue: false` after the clamp adds a kickback, the kickback stays in context without a rewrite.
- Each run gets at most one clamp cycle, even if an extension requests another reply after acceptance.
- A human or extension follow-up during a rewrite lifts the tool block and drops the cycle without edits. The cycle stays in context, and the clamp skips the reply to the follow-up.
- A pending message or a continuation another extension has already requested at settlement prevents a new cycle for that reply. During a rewrite, either one ends the cycle without another retry. If the rewrite still misses its allowance, the clamp keeps the shortest attempt and records the reason `interrupted`.
- Extension order matters. A continuation from an extension that loads after the clamp goes out in the same request as the kickback, and the clamp judges the answer as the rewrite. Load the clamp after extensions that request continuations when a run settles.
- Each blocked tool call during a rewrite costs another request. The retry schedule still limits the number of attempts.
- If the newest reply is hidden or can't be checked, the clamp doesn't look back at earlier replies to start a cycle.
- If another extension hides the reply the clamp would keep, the clamp leaves the remaining cycle messages in context.
- Threshold compaction between attempts puts the draft in its summary.
- On OpenAI Codex over WebSocket, pi sends the full body once after a cycle.
- A crash mid-cycle leaves the cycle in context, because cycle state lives in memory.
