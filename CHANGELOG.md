# Changelog

## [0.1.0]

- Initial release. The clamp can send a final reply over `limitWords` (default 400) back to the model for a shorter rewrite. `retryOverage` sets the allowance for each retry and the maximum number of retries, by default `[0.25, 0.5]`. When the schedule runs out, the shortest reply wins.
- After the clamp accepts a reply, later turns see only that reply and the cached prompt prefix doesn't change. The drafts and the rewrite requests stay in the session file but leave the model's context.
- `/clamp` turns the clamp on or off for a session, sets or resets a session limit, and turns the hint on or off.
- The optional hint tells the model the limit in the system prompt. It is off by default.
- `scope` defaults to `"interactive"`, which skips sessions without a UI and pi-rex-agents children.
- A dim line shows each retry, and another shows the decision.
