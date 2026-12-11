import { test } from "node:test";
import assert from "node:assert/strict";
import {
	countWords, formatKickback, formatRecord, judge, parseClampCommand, parseKickbackDetails, parseRecordSummary,
	parseSessionState, parseSettings, resolvePolicy,
} from "../extensions/core.ts";

const text = (value) => ({ type: "text", text: value });
const assistant = (...content) => ({
	role: "assistant", content, api: "faux", provider: "faux", model: "scripted", stopReason: "stop", timestamp: 0,
	usage: {
		input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
});

for (const [description, prose, words] of [
	["plain prose across whitespace", "One two\nthree\tfour.", 4],
	["Unicode letters and numbers but not emoji or punctuation", "猫 — ٥ 🙂 déjà ¼", 4],
	["an unclosed fence with the wrong closing character", "Before\n```js\nnot counted\n~~~\nstill inside", 1],
	["a tilde fence with CRLF line endings", "First\r\n~~~txt\r\nnot counted\r\n~~~\r\nLast", 2],
	["a longer closing fence but not a shorter one", "First\n````js\nnot counted\n```\nstill inside\n`````\nLast", 2],
	["bullets and a table without their punctuation", "- red\n- blue\n| Food | Drink |\n| --- | --- |\n| Rice | Tea |", 6],
	["inline code", "Run `node --test`.", 3],
	["code indented by four spaces, even with fence markers", "    ```\n    return value;\n    ```\nAfter", 3],
]) {
	test(`countWords handles ${description}`, () => {
		assert.equal(countWords(assistant(text(prose))), words);
	});
}

test("countWords joins text blocks with newlines and removes both fence lines", () => {
	assert.equal(countWords(assistant(
		text("Count this"),
		text("   ```js\nnot counted"),
		text("   ``` also skipped\nCount that"),
	)), 4);
});

test("countWords ignores thinking and tool calls in an assistant message", () => {
	assert.equal(countWords(assistant(
		text("Hello"),
		{ type: "thinking", thinking: "Do not count this." },
		{ type: "toolCall", id: "call-1", name: "search", arguments: { query: "Do not count this either." } },
		text("reader"),
	)), 2);
});

const defaults = { limitWords: 400, retryOverage: [0.25, 0.5], models: [], hint: false, scope: "interactive" };

test("missing settings get defaults without problems", () => {
	for (const raw of [{ limitWords: 10 }, { replyClamp: {} }]) {
		const { settings, problems } = parseSettings(raw);
		assert.deepEqual(settings, defaults);
		assert.deepEqual(problems, []);
		assert.deepEqual(resolvePolicy(settings, "faux", "scripted", null), {
			limitWords: 400, retryOverage: [0.25, 0.5],
		});
	}
});

test("a non-object replyClamp reports a problem and uses defaults", () => {
	const { settings, problems } = parseSettings({ replyClamp: null });
	assert.deepEqual(settings, defaults);
	assert.equal(problems.length, 1);
	assert.match(problems[0], /replyClamp.*object/);
});

for (const [field, invalidValues] of [
	["limitWords", [0, -1, 1.5, "12", Infinity]],
	["retryOverage", [{ 0: 0.25 }, [0, -0.5], [Infinity], [NaN], ["0.25"], Array(1)]],
	["models", [null, [], { "faux/valid": 30, "faux/invalid": -1 }, { "faux/*": "30" }]],
	["hint", [null, "true", 1]],
	["scope", [true, "background"]],
]) {
	test(`an invalid ${field} uses only its own default`, () => {
		const config = { limitWords: 90, retryOverage: [0, 0.75], models: { "faux/*": 30 }, hint: true, scope: "all" };
		for (const value of invalidValues) {
			const { settings, problems } = parseSettings({ replyClamp: { ...config, [field]: value } });
			assert.deepEqual(settings, { ...config, models: [["faux/*", 30]], [field]: defaults[field] });
			assert.equal(problems.length, 1);
			assert.ok(problems[0].startsWith(`replyClamp.${field}`));
		}
	});
}

test("resolvePolicy keeps valid settings when other fields are invalid", () => {
	const { settings, problems } = parseSettings({ replyClamp: { limitWords: 0, hint: "off", retryOverage: [0] } });
	assert.equal(problems.length, 2);
	assert.ok(problems.some((problem) => problem.startsWith("replyClamp.limitWords")));
	assert.ok(problems.some((problem) => problem.startsWith("replyClamp.hint")));
	assert.deepEqual(resolvePolicy(settings, "faux", "scripted", null), { limitWords: 400, retryOverage: [0] });
});

test("resolvePolicy uses the first match in object order, not the most specific match", () => {
	for (const [models, limitWords] of [
		[{ "faux/*": 80, "faux/scripted": 50 }, 80],
		[{ "faux/scripted": 50, "faux/*": 80 }, 50],
	]) {
		const { settings, problems } = parseSettings({ replyClamp: { models } });
		assert.deepEqual(problems, []);
		assert.deepEqual(resolvePolicy(settings, "faux", "scripted", null), { limitWords, retryOverage: [0.25, 0.5] });
	}
});

test("resolvePolicy matches the whole provider/model string with only * as a wildcard", () => {
	const literal = "[dev]+(beta)?^$|\\name";
	const { settings } = parseSettings({
		replyClamp: { models: { "faux/gpt.*": 50, "faux/pre*post": 60, [`faux/${literal}`]: 70 } },
	});
	for (const [provider, model, limitWords] of [
		["faux", "gpt.5/pro", 50],
		["faux", "gptX5", 400],
		["faux", "not-gpt.5", 400],
		["other", "gpt.5", 400],
		["faux", "pre-mid-post", 60],
		["faux", "prepost", 60],
		["faux", "pre-mid-posted", 400],
		["faux", literal, 70],
	]) {
		assert.deepEqual(resolvePolicy(settings, provider, model, null), { limitWords, retryOverage: [0.25, 0.5] }, `${provider}/${model}`);
	}
});

test("a session override applies to disabled and enabled models without changing the schedule", () => {
	const { settings, problems } = parseSettings({ replyClamp: { retryOverage: [], models: { "local/*": null, "local/scripted": 90 } } });
	assert.deepEqual(problems, []);
	assert.equal(resolvePolicy(settings, "local", "scripted", null), null);
	assert.deepEqual(resolvePolicy(settings, "local", "scripted", 35), { limitWords: 35, retryOverage: [] });
	assert.deepEqual(resolvePolicy(settings, "other", "scripted", 35), { limitWords: 35, retryOverage: [] });
});

test("parseClampCommand recognizes the status, toggles, limit and reset", () => {
	for (const [args, command] of [
		["", { kind: "status" }],
		[" on ", { kind: "enabled", enabled: true }],
		["off", { kind: "enabled", enabled: false }],
		["300", { kind: "limit", limitWords: 300 }],
		["reset", { kind: "reset" }],
		["hint\t on", { kind: "hint", hint: true }],
		["hint off", { kind: "hint", hint: false }],
	]) assert.deepEqual(parseClampCommand(args), command);
});

test("parseClampCommand rejects extra args and values that aren't positive decimal integers", () => {
	for (const args of ["help", "on off", "hint", "hint maybe", "hint on off", "0", "-1", "1.5", "1e2", "0x12", "9007199254740993"]) {
		assert.deepEqual(parseClampCommand(args), { kind: "invalid" }, args);
	}
});

test("parseSessionState accepts only well-formed saved state", () => {
	const saved = { enabled: false, limitOverride: 250, hint: true };
	assert.deepEqual(parseSessionState(saved), saved);
	assert.deepEqual(parseSessionState({ ...saved, limitOverride: null }), { ...saved, limitOverride: null });
	for (const raw of [null, [], {}, { ...saved, enabled: 0 }, { ...saved, hint: "on" }, { ...saved, limitOverride: "250" }, { ...saved, limitOverride: 0 }]) {
		assert.equal(parseSessionState(raw), undefined);
	}
});

const policy = { limitWords: 100, retryOverage: [0.25, 0.5] };
const attempts = (...counts) => counts.map((words, index) => ({ entryId: ["draft", "retry-1", "retry-2"][index], words }));

for (const [description, counts, verdict] of [
	["accepts the draft at the 100-word limit", [100], { kind: "accept", entryId: "draft", reason: "within-limit" }],
	["asks for a first retry above the 100-word limit", [101], { kind: "retry" }],
	["accepts retry 1 at the 125-word ceiling", [170, 125], { kind: "accept", entryId: "retry-1", reason: "within-limit" }],
	["asks for a second retry above the 125-word ceiling", [170, 126], { kind: "retry" }],
	["accepts retry 2 at the 150-word ceiling even if earlier attempts were shorter", [124, 126, 150], { kind: "accept", entryId: "retry-2", reason: "within-limit" }],
	["keeps the shortest attempt when retry 2 exceeds 150 words", [170, 140, 151], { kind: "accept", entryId: "retry-1", reason: "schedule-exhausted" }],
	["keeps the earlier attempt on a tie for shortest", [155, 155, 160], { kind: "accept", entryId: "draft", reason: "schedule-exhausted" }],
]) {
	test(`judge ${description}`, () => {
		assert.deepEqual(judge(policy, attempts(...counts)), verdict);
	});
}

test("judge accepts 63 words at the 45-word limit plus 40% overage", () => {
	assert.deepEqual(judge({ limitWords: 45, retryOverage: [0.4] }, attempts(80, 63)), {
		kind: "accept", entryId: "retry-1", reason: "within-limit",
	});
});

test("judge accepts an over-limit draft when the schedule is empty", () => {
	assert.deepEqual(judge({ limitWords: 100, retryOverage: [] }, attempts(101)), {
		kind: "accept", entryId: "draft", reason: "schedule-exhausted",
	});
});

test("judge accepts the shortest attempt even past the retry schedule", () => {
	assert.deepEqual(judge({ limitWords: 100, retryOverage: [0.25] }, attempts(160, 140, 180)), {
		kind: "accept", entryId: "retry-1", reason: "schedule-exhausted",
	});
});

const kickbackDetails = { words: 1840, limit: 400, retry: 1, totalRetries: 2 };

test("formatKickback shows the word count, limit and position in the schedule", () => {
	const details = parseKickbackDetails(kickbackDetails);
	assert.ok(details);
	assert.equal(formatKickback(details), "reply clamp: 1,840 words, limit 400, asking for a rewrite (retry 1 of 2)");
	assert.equal(formatKickback({ ...details, limit: 1000, retry: 2 }),
		"reply clamp: 1,840 words, limit 1,000, asking for a rewrite (retry 2 of 2)");
});

test("parseKickbackDetails rejects malformed details", () => {
	for (const raw of [undefined, {}, { ...kickbackDetails, words: "1840" }, { ...kickbackDetails, limit: 0 }, { ...kickbackDetails, retry: 3 }]) {
		assert.equal(parseKickbackDetails(raw), undefined);
	}
});

const recordBase = { model: "faux/scripted", limitWords: 400, hint: false };
for (const [description, record, line] of [
	["one retry", { attempts: attempts(1840, 470), acceptedEntryId: "retry-1", reason: "within-limit" },
		"reply clamp: kept 470 words after 1 retry"],
	["two retries", { attempts: attempts(1840, 700, 590), acceptedEntryId: "retry-2", reason: "within-limit" },
		"reply clamp: kept 590 words after 2 retries"],
	["an exhausted schedule", { attempts: attempts(1840, 612, 900), acceptedEntryId: "retry-1", reason: "schedule-exhausted" },
		"reply clamp: schedule used up, kept the shortest (612 words)"],
	["record-only mode", { attempts: attempts(1840), acceptedEntryId: "draft", reason: "schedule-exhausted", retryOverage: [] },
		"reply clamp: record only, kept 1,840 words"],
	["a rewrite failure", { attempts: attempts(1840), acceptedEntryId: "draft", reason: "error" },
		"reply clamp: rewrite failed, kept the shortest (1,840 words)"],
	["an interrupted cycle", { attempts: attempts(1840, 612), acceptedEntryId: "retry-1", reason: "interrupted" },
		"reply clamp: interrupted, kept the shortest (612 words)"],
]) {
	test(`formatRecord describes ${description}`, () => {
		const summary = parseRecordSummary({ ...recordBase, retryOverage: [0.25, 0.5], ...record });
		assert.ok(summary);
		assert.equal(formatRecord(summary), line);
	});
}

test("parseRecordSummary needs only attempts, the accepted entry ID and the reason", () => {
	const record = { attempts: attempts(1840, 470), acceptedEntryId: "retry-1", reason: "within-limit" };
	const summary = { words: 470, retries: 1, reason: "within-limit" };
	assert.deepEqual(parseRecordSummary(record), summary);
	assert.deepEqual(parseRecordSummary({ ...record, retryOverage: [-1] }), summary);
});

test("parseRecordSummary rejects malformed summaries and unknown accepted entry IDs", () => {
	const record = { ...recordBase, retryOverage: [0.25], attempts: attempts(1840, 470), acceptedEntryId: "retry-1", reason: "within-limit" };
	for (const raw of [null, {}, { ...record, reason: "aborted" },
		{ ...record, attempts: attempts(1840, -1) }, { ...record, acceptedEntryId: "missing" }]) {
		assert.equal(parseRecordSummary(raw), undefined);
	}
});
