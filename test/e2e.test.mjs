import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const readJsonLines = (text) => text.split("\n").filter((line) => line.trim()).map((line) => JSON.parse(line));

function requestDump(requests) {
	return requests.flatMap((messages, i) => [
		`Request ${i + 1}:`,
		...messages.map(({ role, content, sections, toolsAdded }) => {
			const types = typeof content === "string" ? ["string"] : content.map((block) => block.type);
			if (sections) types.push(`${Object.keys(sections).length} sections`);
			if (toolsAdded) types.push(`${toolsAdded.length} tools`);
			const text = typeof content === "string"
				? content
				: content.map((block) => block.text ?? block.thinking ?? block.name ?? "").join(" ");
			return `  ${role} [${types.join("+")}] ${JSON.stringify(text.slice(0, 60))}`;
		}),
	]).join("\n");
}

function runPi(t, { steps, prompts, settings, saveSession = false, sessionFile, extensions = [], afterExtensions = [], env = {} }) {
	const dir = mkdtempSync(join(tmpdir(), "pi-reply-clamp-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const log = join(dir, "requests.log");
	const sessionDir = join(dir, "sessions");
	writeFileSync(log, "");
	writeFileSync(join(dir, "settings.json"), JSON.stringify({
		replyClamp: { scope: "all", limitWords: 20, ...settings },
	}));
	const sessionArgs = sessionFile ? ["--session", sessionFile]
		: saveSession ? ["--session-dir", sessionDir] : ["--no-session"];
	const args = [
		"--mode", "json", "-ne",
		...sessionArgs,
		"-e", "./test/faux-provider.ts", ...extensions.flatMap((path) => ["-e", path]), "-e", ".",
		...afterExtensions.flatMap((path) => ["-e", path]),
		"--provider", "faux", "--model", "scripted",
		...prompts,
	];
	const windows = process.platform === "win32";
	const result = spawnSync(
		windows ? `pi ${args.map((arg) => `"${arg}"`).join(" ")}` : "pi",
		windows ? [] : args,
		{
			cwd: root,
			encoding: "utf8",
			timeout: 60_000,
			shell: windows,
			env: { ...process.env, ...env, PI_OFFLINE: "1", PI_CODING_AGENT_DIR: dir, FAUX_STEPS: JSON.stringify(steps), FAUX_LOG: log },
		},
	);
	const requests = readJsonLines(readFileSync(log, "utf8"));
	assert.ifError(result.error);
	assert.equal(result.status, 0, result.stderr);
	assert.doesNotMatch(result.stderr, /extension.*error/i);
	const events = readJsonLines(result.stdout);
	const entries = events.filter((event) => event.type === "entry_appended").map((event) => event.entry);
	if (!saveSession) return { requests, events, entries };

	const files = readdirSync(sessionDir, { recursive: true }).filter((file) => file.endsWith(".jsonl"));
	assert.equal(files.length, 1);
	const savedFile = join(sessionDir, files[0]);
	const history = readJsonLines(readFileSync(savedFile, "utf8"));
	return { requests, events, entries, history, sessionFile: savedFile };
}

const conversation = (messages) => messages.map(({ role, content }) => ({ role, content }));
const textMessage = (role, text) => ({ role, content: [{ type: "text", text }] });
const kickbacks = (entries) => entries.filter((entry) => entry.type === "custom_message" && entry.customType === "reply-clamp/kickback");
const records = (entries) => entries.filter((entry) => entry.type === "custom" && entry.customType === "reply-clamp/record");
const contextEdits = (entries) => entries.filter((entry) => entry.type === "context_edit");
const blockReason = "Tool calls are blocked while you rewrite your reply to fit the length limit. Reply with text only.";

function assertSingleReply({ requests, events }, reply) {
	assert.equal(requests.length, 1);
	const replies = events.filter((event) => event.type === "message_end" && event.message.role === "assistant");
	assert.deepEqual(conversation(replies.map((event) => event.message)), [textMessage("assistant", reply)]);
}

test("message_start reports follow-ups but not kickbacks or extension notes", async (t) => {
	for (const [label, custom, expected] of [["human", "0", "user"], ["custom", "1", "custom:other-extension"]]) {
		await t.test(label, (t) => {
			const { requests, entries } = runPi(t, {
				extensions: ["./test/message-start-probe.ts", "./test/interject.ts", "./test/turn-note.ts", "./test/status-note.ts"],
				afterExtensions: ["./test/settle-note.ts"],
				env: { INTERJECT_AT: "2", INTERJECT_TEXT: "Please follow up.", INTERJECT_CUSTOM: custom, NOTE_AT: "1" },
				steps: [{ text: "draft ".repeat(40).trim() }, { text: "Short rewrite." }, { text: "Follow-up answer." }],
				prompts: ["Give me a summary."],
			});

			assert.equal(requests.length, 3);
			const reminders = kickbacks(entries);
			assert.equal(reminders.length, 1);
			const rewriteRequest = conversation(requests[1]);
			for (const note of [reminders[0].content, "Turn note.", "Settle note.", "Status note."]) {
				assert.ok(rewriteRequest.some(({ role, content }) => role === "user" && content[0].text === note), note);
			}
			assert.deepEqual(conversation(requests[2].slice(-1)), [textMessage("user", "Please follow up.")]);
			const observed = entries.filter((entry) => entry.type === "custom" && entry.customType === "test/message-starts");
			assert.deepEqual(observed.map(({ data }) => data), [["user", expected]]);
		});
	}
});

test("a reply under the limit makes one request with no kickback or record", (t) => {
	const reply = "Keep the key facts.";
	const run = runPi(t, { steps: [{ text: reply }], prompts: ["Give me a summary."] });

	assertSingleReply(run, reply);
	assert.deepEqual(kickbacks(run.entries), []);
	assert.deepEqual(records(run.entries), []);
});

test("the rewrite preserves the request prefix and only its text reaches the next prompt", (t) => {
	const long = "This draft includes more detail than the reader needs. ".repeat(5).trim();
	const short = "Keep the key facts.";
	const thinking = "Rewrite reasoning must not reach the next prompt.";
	const firstPrompt = "Give me a summary.";
	const secondPrompt = "What comes next?";
	const instruction = `Your reply is 45 words. The limit is 20 words, not counting fenced code blocks.
Rewrite it in at most 20 words. Keep the facts, decisions and next steps the user needs.
Write it as your first and only answer to the user's last message.
Tool calls are blocked for this rewrite, so answer from what you already have.`;
	const { requests, history } = runPi(t, {
		settings: { limitWords: 10, models: { "faux/scripted": 20 } },
		steps: [{ text: long }, { text: short, thinking }, { text: "Done." }],
		prompts: [firstPrompt, secondPrompt],
		saveSession: true,
	});

	t.diagnostic(requestDump(requests));
	assert.equal(requests.length, 3);
	const [first, retry, next] = requests;
	assert.equal(first[0].role, "system");
	assert.deepEqual(conversation(first.slice(-1)), [textMessage("user", firstPrompt)]);
	assert.deepEqual(retry.slice(0, first.length), first);
	assert.deepEqual(conversation(retry.slice(first.length)), [
		textMessage("assistant", long),
		textMessage("user", instruction),
	]);

	assert.deepEqual(next.slice(0, first.length), first);
	assert.deepEqual(conversation(next.slice(first.length)), [
		textMessage("assistant", short),
		textMessage("user", secondPrompt),
	]);

	const replies = history.filter((entry) => entry.type === "message" && entry.message.role === "assistant");
	assert.equal(replies.length, 3);
	const [draft, rewrite, nextReply] = replies;
	assert.deepEqual(conversation([draft.message, nextReply.message]), [
		textMessage("assistant", long), textMessage("assistant", "Done."),
	]);
	assert.deepEqual(rewrite.message.content.map(({ type, text, thinking }) => ({ type, value: text ?? thinking })), [
		{ type: "thinking", value: thinking }, { type: "text", value: short },
	]);
	const reminders = kickbacks(history);
	assert.equal(reminders.length, 1);
	const [kickback] = reminders;
	assert.equal(kickback.content, instruction);
	assert.equal(kickback.display, true);
	assert.deepEqual(kickback.details, { words: 45, limit: 20, retry: 1, totalRetries: 2 });

	const edits = contextEdits(history);
	assert.deepEqual(edits.map(({ targetId, replacement }) => ({ targetId, replacement })), [
		{ targetId: draft.id, replacement: null },
		{ targetId: kickback.id, replacement: null },
		{ targetId: rewrite.id, replacement: { content: textMessage("assistant", short).content } },
	]);
	assert.ok(edits.every((edit) => history.indexOf(edit) > history.indexOf(rewrite)));
	assert.deepEqual(records(history).map((entry) => entry.data), [{
		model: "faux/scripted", limitWords: 20, retryOverage: [0.25, 0.5], hint: false,
		attempts: [{ entryId: draft.id, words: 45 }, { entryId: rewrite.id, words: 4 }],
		acceptedEntryId: rewrite.id, reason: "within-limit",
	}]);
});

test("an exhausted schedule keeps the shortest of three attempts", (t) => {
	const draft = "draft ".repeat(40).trim();
	const shortest = "first rewrite ".repeat(14).trim();
	const last = "second rewrite ".repeat(17).trim();
	const nextPrompt = "What comes next?";
	const { requests, entries } = runPi(t, {
		settings: { retryOverage: [0.25, 0.5] },
		steps: [{ text: draft }, { text: shortest }, { text: last }, { text: "Done." }],
		prompts: ["Give me a summary.", nextPrompt],
	});

	assert.equal(requests.length, 4);
	const [first, retry1, retry2, next] = requests;
	for (const request of [retry1, retry2, next]) assert.deepEqual(request.slice(0, first.length), first);
	assert.deepEqual(conversation(next.slice(first.length)), [
		textMessage("assistant", shortest),
		textMessage("user", nextPrompt),
	]);
	assert.deepEqual(kickbacks(entries).map(({ details }) => details), [
		{ words: 40, limit: 20, retry: 1, totalRetries: 2 },
		{ words: 28, limit: 20, retry: 2, totalRetries: 2 },
	]);
	assert.match(retry2.at(-1).content[0].text, /^Your reply is 28 words\. The limit is 20 words,/);
	const decisions = records(entries);
	assert.equal(decisions.length, 1);
	assert.equal(decisions[0].data.reason, "schedule-exhausted");
	assert.deepEqual(decisions[0].data.attempts.map(({ words }) => words), [40, 28, 34]);
	assert.equal(decisions[0].data.acceptedEntryId, decisions[0].data.attempts[1].entryId);
});

test("notes after each reply do not restart the clamp cycle", (t) => {
	const shortest = "first rewrite ".repeat(14).trim();
	const { requests, history, sessionFile } = runPi(t, {
		extensions: ["./test/turn-note.ts"],
		steps: [
			{ text: "draft ".repeat(40).trim() },
			{ text: shortest },
			...Array.from({ length: 6 }, () => ({ text: "long rewrite ".repeat(17).trim() })),
		],
		prompts: ["Give me a summary."],
		saveSession: true,
	});

	assert.equal(requests.length, 3, `${kickbacks(history).length} kickbacks`);
	assert.equal(kickbacks(history).length, 2);
	assert.deepEqual(records(history).map(({ data }) => data.reason), ["schedule-exhausted"]);
	const notes = history.filter((entry) => entry.type === "custom_message" && entry.customType === "turn-note");
	assert.equal(notes.length, 3);
	assert.ok(contextEdits(history).every(({ targetId }) => !notes.some(({ id }) => id === targetId)));

	const nextPrompt = "What comes next?";
	const [next] = runPi(t, { sessionFile, steps: [{ text: "Done." }], prompts: [nextPrompt] }).requests;
	const [first] = requests;
	assert.deepEqual(next.slice(0, first.length), first);
	const note = textMessage("user", "Turn note.");
	assert.deepEqual(conversation(next.slice(first.length)), [
		note, textMessage("assistant", shortest), note, note, textMessage("user", nextPrompt),
	]);
});

function assertAcceptedRewrite(history, draftWords, rewriteWords) {
	const [draft, rewrite] = history.filter((entry) => entry.type === "message" &&
		entry.message.role === "assistant" && entry.message.stopReason === "stop");
	assert.equal(kickbacks(history).length, 1);
	assert.deepEqual(records(history).map(({ data }) => data), [{
		model: "faux/scripted", limitWords: 20, retryOverage: [0.25, 0.5], hint: false,
		attempts: [{ entryId: draft.id, words: draftWords }, { entryId: rewrite.id, words: rewriteWords }],
		acceptedEntryId: rewrite.id, reason: "within-limit",
	}]);
}

const turnNote = textMessage("user", "Turn note.");
const settleNote = textMessage("user", "Settle note.");
const overload = { error: "529 overloaded_error: Overloaded" };
const blockedRead = { toolCall: { name: "read", args: { path: "SPEC.md" } } };
for (const { name, extensions, afterExtensions, retry, beforeRewrite, afterRewrite } of [
	{
		name: "turn notes during a blocked tool call",
		extensions: ["./test/turn-note.ts"], retry: [blockedRead], beforeRewrite: [turnNote, turnNote], afterRewrite: [turnNote],
	},
	{
		name: "a settle note appended after the kickback",
		afterExtensions: ["./test/settle-note.ts"], retry: [], beforeRewrite: [settleNote], afterRewrite: [],
	},
	{
		name: "turn notes during an overloaded rewrite",
		extensions: ["./test/turn-note.ts"], retry: [overload], beforeRewrite: [turnNote, turnNote], afterRewrite: [turnNote],
	},
	{
		name: "an overloaded rewrite already hidden by pi",
		retry: [overload], beforeRewrite: [], afterRewrite: [],
	},
]) {
	test(`the next request keeps only the accepted reply after ${name}`, (t) => {
		const rewrite = "Short rewrite.";
		const nextPrompt = "What comes next?";
		const { requests, events, history } = runPi(t, {
			extensions, afterExtensions, env: { NOTE_AT: "1" }, saveSession: true,
			steps: [{ text: "draft ".repeat(40).trim() }, ...retry, { text: rewrite }, { text: "Done." }],
			prompts: ["Give me a summary.", nextPrompt],
		});

		assert.equal(requests.length, 3 + retry.length);
		const [first] = requests;
		const next = requests.at(-1);
		assert.deepEqual(next.slice(0, first.length), first);
		assert.deepEqual(conversation(next.slice(first.length)), [
			...beforeRewrite, textMessage("assistant", rewrite), ...afterRewrite, textMessage("user", nextPrompt),
		]);
		assertAcceptedRewrite(history, 40, 2);
		if (retry.includes(blockedRead)) {
			const toolEnds = events.filter(({ type }) => type === "tool_execution_end");
			assert.deepEqual(toolEnds.map(({ isError, result }) => [isError, result.content]), [
				[true, [{ type: "text", text: blockReason }]],
			]);
		}
		if (retry.includes(overload)) {
			const failed = history.find((entry) => entry.type === "message" && entry.message.role === "assistant" &&
				entry.message.stopReason === "error");
			assert.ok(failed);
			assert.deepEqual(contextEdits(history).filter(({ targetId }) => targetId === failed.id)
				.map(({ replacement }) => replacement), [null], "only pi should hide the failed attempt");
		}
	});
}

test("a settle continuation after acceptance cannot start a second cycle in the run", (t) => {
	const rewrite = "Short rewrite.";
	const { requests, history } = runPi(t, {
		afterExtensions: ["./test/settle-note.ts"], env: { NOTE_AT: "2" }, saveSession: true,
		steps: [{ text: "draft ".repeat(40).trim() }, { text: rewrite }, { text: "more ".repeat(40).trim() }, { text: "Another rewrite." }],
		prompts: ["Give me a summary."],
	});

	assertAcceptedRewrite(history, 40, 2);
	assert.equal(requests.length, 3);
	const [first, , continuation] = requests;
	assert.deepEqual(continuation.slice(0, first.length), first);
	assert.deepEqual(conversation(continuation.slice(first.length)), [textMessage("assistant", rewrite), settleNote]);
});

test("an earlier settle continuation can use tools without starting a clamp cycle", (t) => {
	const draft = "draft ".repeat(40).trim();
	const { requests, events, entries } = runPi(t, {
		extensions: ["./test/settle-note.ts"], env: { NOTE_AT: "1" },
		steps: [{ text: draft }, blockedRead, { text: "Note answered." }, { text: "Done." }],
		prompts: ["Give me a summary.", "What comes next?"],
	});

	assert.deepEqual(kickbacks(entries), []);
	assert.deepEqual(records(entries), []);
	const toolEnds = events.filter(({ type }) => type === "tool_execution_end");
	assert.deepEqual(toolEnds.map(({ isError }) => isError), [false]);
	assert.equal(requests.length, 4);
	assert.deepEqual(conversation(requests[1].slice(requests[0].length)), [textMessage("assistant", draft), settleNote]);
});

const endNote = textMessage("user", "Usage note.");
test("a pending note on the first reply prevents a clamp cycle", (t) => {
	const draft = "draft ".repeat(40).trim();
	const nextPrompt = "What comes next?";
	const { requests, entries } = runPi(t, {
		extensions: ["./test/end-note.ts"], env: { END_NOTE_AT: "1" },
		steps: [{ text: draft }, { text: "Done." }],
		prompts: ["Give me a summary.", nextPrompt],
	});

	assert.equal(requests.length, 2);
	assert.deepEqual(kickbacks(entries), []);
	assert.deepEqual(records(entries), []);
	assert.deepEqual(conversation(requests[1].slice(requests[0].length)), [
		textMessage("assistant", draft), endNote, textMessage("user", nextPrompt),
	]);
});

test("a pending note does not keep a draft alongside an accepted rewrite", (t) => {
	const rewrite = "Short rewrite.";
	const nextPrompt = "What comes next?";
	const { requests, history } = runPi(t, {
		extensions: ["./test/end-note.ts"], env: { END_NOTE_AT: "2" }, saveSession: true,
		steps: [{ text: "draft ".repeat(40).trim() }, { text: rewrite }, { text: "Done." }],
		prompts: ["Give me a summary.", nextPrompt],
	});

	assertAcceptedRewrite(history, 40, 2);
	assert.equal(requests.length, 3);
	const [first, , next] = requests;
	assert.deepEqual(next.slice(0, first.length), first);
	assert.deepEqual(conversation(next.slice(first.length)), [
		textMessage("assistant", rewrite), endNote, textMessage("user", nextPrompt),
	]);
});

for (const { name, extension, env, note, nextPrompts } of [
	{
		name: "a pending note", extension: "end-note", env: { END_NOTE_AT: "2" }, note: endNote,
		nextPrompts: ["What comes next?"],
	},
	{
		name: "an earlier settle continuation", extension: "settle-note", env: { NOTE_AT: "2" }, note: settleNote,
		nextPrompts: [],
	},
]) {
	test(`${name} ends a live cycle that would otherwise retry`, (t) => {
		const draft = "draft ".repeat(40).trim();
		const rewrite = "rewrite ".repeat(28).trim();
		const { requests, entries } = runPi(t, {
			extensions: [`./test/${extension}.ts`], env,
			steps: [{ text: draft }, { text: rewrite }, { text: "Done." }],
			prompts: ["Give me a summary.", ...nextPrompts],
		});

		assert.equal(kickbacks(entries).length, 1);
		const decisions = records(entries);
		assert.deepEqual(decisions.map(({ data }) => data.reason), ["interrupted"]);
		assert.deepEqual(decisions[0].data.attempts.map(({ words }) => words), [40, 28]);
		assert.equal(decisions[0].data.acceptedEntryId, decisions[0].data.attempts[1].entryId);
		assert.equal(requests.length, 3);
		const [first, , next] = requests;
		assert.deepEqual(next.slice(0, first.length), first);
		assert.deepEqual(conversation(next.slice(first.length)), [
			textMessage("assistant", rewrite), note, ...nextPrompts.map((prompt) => textMessage("user", prompt)),
		]);
	});
}

test("an earlier turn's reply cannot become an attempt when the cycle is hidden", (t) => {
	const earlier = "Earlier reply.";
	const thinking = "Reasoning about the earlier question.";
	const nextPrompt = "What comes next?";
	const { requests, history } = runPi(t, {
		extensions: ["./test/hide-replies.ts"],
		env: { HIDE_ON_SETTLE: "3" },
		steps: [
			{ text: earlier, thinking },
			{ text: "HIDE " + "draft ".repeat(40).trim() },
			{ text: "HIDE this rewrite." },
			{ text: "Done." },
		],
		prompts: ["First question.", "Give me a summary.", nextPrompt],
		saveSession: true,
	});

	assert.equal(requests.length, 4);
	assert.equal(kickbacks(history).length, 1);
	const [original, draft, rewrite] = history.filter((entry) => entry.type === "message" && entry.message.role === "assistant");
	assert.deepEqual(contextEdits(history).filter(({ targetId }) => targetId === original.id).map(({ replacement }) => replacement),
		[], "the earlier reply must have no context edits");
	assert.deepEqual(records(history), []);
	assert.deepEqual(contextEdits(history).map(({ targetId, replacement }) => ({ targetId, replacement })), [
		{ targetId: draft.id, replacement: null },
		{ targetId: rewrite.id, replacement: null },
	]);
	const [, first, , next] = requests;
	assert.deepEqual(conversation(first.filter(({ role }) => role === "assistant")), [
		{ role: "assistant", content: [{ type: "thinking", thinking }, { type: "text", text: earlier }] },
	]);
	assert.deepEqual(next.slice(0, first.length), first);
});

for (const latest of ["   ", "HIDE the follow-up answer."]) {
	const hidden = latest.startsWith("HIDE ");
	test(`a ${hidden ? "hidden" : "whitespace-only"} follow-up reply does not start a cycle on the first answer`, (t) => {
		const firstAnswer = "first answer ".repeat(20).trim();
		const followUp = "Also, what is the title?";
		const nextPrompt = "What comes next?";
		const { requests, history } = runPi(t, {
			extensions: ["./test/interject.ts", ...(hidden ? ["./test/hide-replies.ts"] : [])],
			env: { INTERJECT_AT: "1", INTERJECT_TEXT: followUp, INTERJECT_CUSTOM: "0", HIDE_ON_SETTLE: "1" },
			steps: [{ text: firstAnswer }, { text: latest }, { text: "Done." }, { text: "Unexpected rewrite." }],
			prompts: ["Give me a summary.", nextPrompt], saveSession: true,
		});

		assert.deepEqual(kickbacks(history), []);
		assert.deepEqual(records(history), []);
		const [, last] = history.filter((entry) => entry.type === "message" && entry.message.role === "assistant");
		assert.deepEqual(contextEdits(history).map(({ targetId, replacement }) => ({ targetId, replacement })),
			hidden ? [{ targetId: last.id, replacement: null }] : []);
		assert.equal(requests.length, 3);
		const [first, , next] = requests;
		assert.deepEqual(next.slice(0, first.length), first);
		assert.deepEqual(conversation(next.slice(first.length)), [
			textMessage("assistant", firstAnswer), textMessage("user", followUp),
			...(hidden ? [] : [textMessage("assistant", latest)]), textMessage("user", nextPrompt),
		]);
	});
}

test("a hidden final reply does not start a cycle on an older reply", (t) => {
	const { requests, entries } = runPi(t, {
		extensions: ["./test/hide-replies.ts"],
		env: { HIDE_ON_SETTLE: "2" },
		steps: [{ text: "earlier ".repeat(40).trim() }, { text: "HIDE my reply." }, { text: "Unexpected rewrite." }],
		prompts: ["/clamp off", "First question.", "/clamp on", "Second question."],
	});

	assert.equal(requests.length, 2);
	assert.deepEqual(kickbacks(entries), []);
	assert.deepEqual(records(entries), []);
});

test("an earlier extension's redaction survives acceptance of a rewrite", (t) => {
	const rewrite = "This rewrite contains sensitive text.";
	const nextPrompt = "What comes next?";
	const { requests, entries } = runPi(t, {
		extensions: ["./test/rewrite-projection.ts"],
		env: { REWRITE_TARGET: rewrite },
		steps: [{ text: "draft ".repeat(40).trim() }, { text: rewrite }, { text: "Done." }],
		prompts: ["Give me a summary.", nextPrompt],
	});

	assert.equal(requests.length, 3);
	const [first, , next] = requests;
	assert.deepEqual(next.slice(0, first.length), first);
	assert.deepEqual(conversation(next.slice(first.length)), [
		textMessage("assistant", "REDACTED"),
		textMessage("user", nextPrompt),
	]);
	assert.equal(records(entries)[0].data.reason, "within-limit");
});

for (const [label, draftWords] of [["draft", 27], ["rewrite", 40]]) {
	test(`hiding the shortest ${label} leaves the rest of the cycle in context`, (t) => {
		const draft = "draft ".repeat(draftWords).trim();
		const rewrite = "first rewrite ".repeat(14).trim();
		const last = "second rewrite ".repeat(17).trim();
		const shortest = label === "draft" ? draft : rewrite;
		const nextPrompt = "What comes next?";
		const { requests, history } = runPi(t, {
			saveSession: true,
			extensions: ["./test/rewrite-projection.ts"],
			env: { REWRITE_TARGET: shortest, REWRITE_HIDE_AFTER: last },
			steps: [{ text: draft }, { text: rewrite }, { text: last }, { text: "Done." }],
			prompts: ["Give me a summary.", nextPrompt],
		});

		assert.equal(requests.length, 4);
		const [first, , , next] = requests;
		assert.deepEqual(next.slice(0, first.length), first);
		assert.deepEqual(conversation(next.slice(first.length).filter(({ role }) => role === "assistant")), [
			textMessage("assistant", label === "draft" ? rewrite : draft),
			textMessage("assistant", last),
		]);
		const hidden = history.find((entry) => entry.type === "message" && entry.message.role === "assistant" &&
			entry.message.content.some((block) => block.type === "text" && block.text === shortest));
		assert.ok(hidden);
		assert.deepEqual(contextEdits(history).map(({ targetId, replacement }) => ({ targetId, replacement })), [
			{ targetId: hidden.id, replacement: null },
		]);
		assert.deepEqual(records(history), []);
	});
}

test("a hidden rewrite leaves no candidate after the kickback", (t) => {
	const draft = "draft ".repeat(40).trim();
	const { requests, entries, history } = runPi(t, {
		extensions: ["./test/hide-replies.ts"],
		env: { HIDE_ON_SETTLE: "2" },
		steps: [{ text: draft }, { text: "HIDE this rewrite." }, { text: "Done." }],
		prompts: ["Give me a summary.", "What comes next?"],
		saveSession: true,
	});

	assert.equal(requests.length, 3);
	assert.equal(kickbacks(entries).length, 1);
	const original = history.find((entry) => entry.type === "message" && entry.message.role === "assistant");
	assert.deepEqual(records(entries).map(({ data: { attempts, acceptedEntryId, reason } }) => ({ attempts, acceptedEntryId, reason })), [{
		attempts: [{ entryId: original.id, words: 40 }], acceptedEntryId: original.id, reason: "error",
	}]);
	assert.deepEqual(conversation(requests[2].slice(requests[0].length)), [
		textMessage("assistant", draft), textMessage("user", "What comes next?"),
	]);
});

test("a provider error during a rewrite keeps the shortest completed attempt", (t) => {
	const draft = "draft ".repeat(40).trim();
	const shortest = "first rewrite ".repeat(14).trim();
	const error = "Scripted permanent failure.";
	const { requests, events, entries, history } = runPi(t, {
		steps: [{ text: draft }, { text: shortest, thinking: "Rewrite reasoning." }, { error }, { text: "Done." }],
		prompts: ["Give me a summary.", "What comes next?"],
		saveSession: true,
	});

	assert.equal(requests.length, 4);
	assert.equal(kickbacks(entries).length, 2);
	assert.ok(events.some(({ type, message }) => type === "message_end" && message.role === "assistant" &&
		message.stopReason === "error" && message.errorMessage === error));
	const [original, rewrite] = history.filter((entry) => entry.type === "message" && entry.message.role === "assistant");
	assert.deepEqual(records(entries).map(({ data: { attempts, acceptedEntryId, reason } }) => ({ attempts, acceptedEntryId, reason })), [{
		attempts: [{ entryId: original.id, words: 40 }, { entryId: rewrite.id, words: 28 }], acceptedEntryId: rewrite.id, reason: "error",
	}]);
	assert.deepEqual(conversation(requests[3].slice(requests[0].length)), [
		textMessage("assistant", shortest), textMessage("user", "What comes next?"),
	]);
});

test("an empty rewrite fails the cycle and leaves the original reply in context", (t) => {
	const draft = "draft ".repeat(40).trim();
	const thinking = "Reasoning about the original question.";
	const nextPrompt = "What comes next?";
	const { requests, entries, history } = runPi(t, {
		steps: [{ text: draft, thinking }, { text: "" }, { text: "Done." }],
		prompts: ["Give me a summary.", nextPrompt],
		saveSession: true,
	});

	assert.equal(requests.length, 3);
	const [first, retry, next] = requests;
	const original = history.find((entry) => entry.type === "message" && entry.message.role === "assistant");
	assert.ok(original);
	const decisions = records(entries);
	assert.equal(decisions.length, 1);
	assert.equal(decisions[0].data.reason, "error");
	assert.equal(decisions[0].data.acceptedEntryId, original.id);
	assert.deepEqual(decisions[0].data.attempts, [{ entryId: original.id, words: 40 }]);
	assert.deepEqual(next.slice(0, first.length), first);
	assert.deepEqual(next.slice(first.length, -1), retry.slice(first.length, -1));
	assert.deepEqual(conversation(next.slice(first.length)), [
		{ role: "assistant", content: [{ type: "thinking", thinking }, { type: "text", text: draft }] },
		textMessage("user", nextPrompt),
	]);
});

test("a tool call during a rewrite is blocked and neither call nor result reach the next prompt", (t) => {
	const draft = "draft ".repeat(40).trim();
	const rewrite = "first rewrite ".repeat(11).trim();
	const nextPrompt = "What comes next?";
	const { requests, events, entries } = runPi(t, {
		steps: [
			{ text: draft },
			{ toolCall: { name: "read", args: { path: "SPEC.md" } } },
			{ text: rewrite },
			{ text: "Done." },
		],
		prompts: ["Give me a summary.", nextPrompt],
	});

	const toolEnds = events.filter((event) => event.type === "tool_execution_end");
	assert.equal(toolEnds.length, 1);
	const [blocked] = toolEnds;
	assert.equal(blocked.isError, true);
	assert.deepEqual(blocked.result.content, [{ type: "text", text: blockReason }]);

	assert.equal(requests.length, 4);
	const [first, retry, afterTool, next] = requests;
	for (const request of [retry, afterTool, next]) assert.deepEqual(request.slice(0, first.length), first);
	assert.ok(afterTool.some(({ role, content }) => role === "assistant" &&
		content.some((block) => block.type === "toolCall" && block.id === blocked.toolCallId)));
	assert.ok(afterTool.some(({ role, toolCallId }) => role === "toolResult" && toolCallId === blocked.toolCallId));
	assert.deepEqual(conversation(next.slice(first.length)), [
		textMessage("assistant", rewrite),
		textMessage("user", nextPrompt),
	]);
	assert.equal(kickbacks(entries).length, 1);
	const decisions = records(entries);
	assert.equal(decisions.length, 1);
	assert.equal(decisions[0].data.reason, "within-limit");
	assert.deepEqual(decisions[0].data.attempts.map(({ words }) => words), [40, 22]);
});

function assertRewriteFollowUp(t, custom) {
	const draft = "draft ".repeat(40).trim();
	const rewrite = "A shorter reply.";
	const followUp = "Read the title in SPEC.md.";
	const answer = "long answer ".repeat(20).trim();
	const nextPrompt = "What comes next?";
	const { requests, events, entries, history } = runPi(t, {
		saveSession: custom,
		extensions: ["./test/interject.ts"],
		env: { INTERJECT_AT: "2", INTERJECT_TEXT: followUp, INTERJECT_CUSTOM: custom ? "1" : "0" },
		steps: [
			{ text: draft },
			{ text: rewrite },
			{ toolCall: { name: "read", args: { path: "SPEC.md", limit: 1 } } },
			{ text: answer },
			{ text: "Done." },
		],
		prompts: ["Give me a summary.", nextPrompt],
	});

	assert.equal(requests.length, 5);
	const [first, , answering, afterTool, next] = requests;
	if (custom) {
		assert.deepEqual(history.filter((entry) => entry.type === "custom_message" && entry.customType === "other-extension")
			.map(({ content, display }) => ({ content, display })), [{ content: followUp, display: false }]);
	}
	const reminders = kickbacks(entries);
	assert.equal(reminders.length, 1);
	assert.deepEqual(conversation(answering.slice(first.length)), [
		textMessage("assistant", draft),
		textMessage("user", reminders[0].content),
		textMessage("assistant", rewrite),
		textMessage("user", followUp),
	]);

	const toolEnds = events.filter((event) => event.type === "tool_execution_end");
	assert.equal(toolEnds.length, 1);
	assert.equal(toolEnds[0].isError, false, JSON.stringify(toolEnds[0].result));
	assert.deepEqual(contextEdits(entries), []);
	assert.deepEqual(records(entries), []);
	assert.deepEqual(afterTool.slice(0, answering.length), answering);
	assert.deepEqual(next.slice(0, afterTool.length), afterTool);
	assert.deepEqual(conversation(next.slice(afterTool.length)), [
		textMessage("assistant", answer),
		textMessage("user", nextPrompt),
	]);
}

test("a human follow-up drops the cycle, can use tools and gets no kickback", (t) => {
	assertRewriteFollowUp(t, false);
});

test("a custom follow-up drops the cycle, can use tools and gets no kickback", (t) => {
	assertRewriteFollowUp(t, true);
});

test("a turn-end continuation after a rewrite drops the cycle and can use tools", (t) => {
	const draft = "draft ".repeat(40).trim();
	const rewrite = "Short rewrite.";
	const nudge = "You have an open todo: run the tests.";
	const nextPrompt = "What comes next?";
	const { requests, events, entries } = runPi(t, {
		extensions: ["./test/turn-cont.ts"], env: { TURN_CONT_AT: "2" },
		steps: [
			{ text: draft },
			{ text: rewrite },
			{ toolCall: { name: "read", args: { path: "package.json", limit: 1 } } },
			{ text: "Tests not run." },
			{ text: "Done." },
		],
		prompts: ["Give me a summary.", nextPrompt],
	});

	const toolEnds = events.filter(({ type }) => type === "tool_execution_end");
	assert.deepEqual(toolEnds.map(({ isError }) => isError), [false]);
	assert.deepEqual(contextEdits(entries), []);
	assert.deepEqual(records(entries), []);
	const reminders = kickbacks(entries);
	assert.equal(reminders.length, 1);
	assert.equal(requests.length, 5);
	const [first, , answering, afterTool, next] = requests;
	assert.deepEqual(conversation(answering.slice(first.length)), [
		textMessage("assistant", draft), textMessage("user", reminders[0].content),
		textMessage("assistant", rewrite), textMessage("user", nudge),
	]);
	assert.deepEqual(afterTool.slice(0, answering.length), answering);
	assert.deepEqual(next.slice(0, afterTool.length), afterTool);
	assert.deepEqual(conversation(next.slice(afterTool.length)), [
		textMessage("assistant", "Tests not run."), textMessage("user", nextPrompt),
	]);
});

test("words in a fenced code block do not trigger a rewrite", (t) => {
	const reply = "Here is the example.\n```js\nconst items = [];\n" + "items.push('an example value');\n".repeat(15) + "```\nUse it as needed.";
	const run = runPi(t, { steps: [{ text: reply }], prompts: ["Give me an example."] });

	assertSingleReply(run, reply);
	assert.deepEqual(kickbacks(run.entries), []);
	assert.deepEqual(records(run.entries), []);
});

test("/clamp off lets an over-limit reply pass without a kickback or record", (t) => {
	const reply = "draft ".repeat(40).trim();
	const prompt = "Give me a summary.";
	const run = runPi(t, {
		settings: { hint: true },
		steps: [{ text: reply }, { text: "A shorter reply." }],
		prompts: ["/clamp off", prompt],
	});

	assertSingleReply(run, reply);
	assert.deepEqual(conversation(run.requests[0].filter(({ role }) => role === "user")), [textMessage("user", prompt)]);
	assert.equal(run.requests[0][0].sections["reply-length"], undefined);
	assert.deepEqual(kickbacks(run.entries), []);
	assert.deepEqual(records(run.entries), []);
});

test("the effective system prompt contains one hint when on and none after hint off", (t) => {
	const { requests, events } = runPi(t, {
		settings: { models: { "faux/scripted": null } },
		steps: [{ reportSystem: true }, { reportSystem: true }],
		prompts: ["/clamp 80", "/clamp hint on", "First report.", "/clamp hint off", "Second report."],
	});

	assert.equal(requests.length, 2);
	const replies = events.filter((event) => event.type === "message_end" && event.message.role === "assistant");
	assert.equal(replies.length, 2);
	const [on, off] = replies.map(({ message }) => message.content.find(({ type }) => type === "thinking")?.thinking);
	assert.ok(on && off, "expected both effective system prompt reports");
	const section = "<reply-length>\nKeep each final reply under 80 words, not counting fenced code blocks.\n</reply-length>";
	assert.equal(on.split(section).length - 1, 1);
	assert.equal(on.split("<reply-length>").length - 1, 1);
	assert.doesNotMatch(off, /reply-length|not counting fenced code blocks/);
});

test("a resumed session restores the last clamp state on its branch", (t) => {
	const initial = runPi(t, {
		settings: { hint: true },
		steps: [{ text: "Ready." }],
		prompts: ["Say hello.", "/clamp 30", "/clamp off", "/clamp reset"],
		saveSession: true,
	});
	assertSingleReply(initial, "Ready.");
	assert.deepEqual(initial.history
		.filter((entry) => entry.type === "custom" && entry.customType === "reply-clamp/session")
		.map(({ data }) => data), [
		{ enabled: true, limitOverride: 30, hint: true },
		{ enabled: false, limitOverride: 30, hint: true },
		{ enabled: false, limitOverride: null, hint: true },
	]);

	const reply = "draft ".repeat(40).trim();
	const resumed = runPi(t, {
		steps: [{ text: reply }, { text: "A shorter reply." }],
		prompts: ["Give me a summary."],
		sessionFile: initial.sessionFile,
	});
	assertSingleReply(resumed, reply);
	assert.deepEqual(kickbacks(resumed.entries), []);
	assert.deepEqual(records(resumed.entries), []);
});

test("rewinding before /clamp off restores the clamp state for that branch", (t) => {
	const { requests, history } = runPi(t, {
		saveSession: true,
		extensions: ["./test/rewind-clamp.ts"],
		steps: [{ text: "Ready." }, { text: "draft ".repeat(40).trim() }, { text: "A shorter reply." }],
		prompts: ["Say hello.", "/clamp 25", "/clamp off", "/rewind-clamp", "Give me a summary."],
	});

	assert.deepEqual(history.filter((entry) => entry.type === "custom" && entry.customType === "reply-clamp/session")
		.map(({ data }) => data), [
		{ enabled: true, limitOverride: 25, hint: false },
		{ enabled: false, limitOverride: 25, hint: false },
	]);
	assert.deepEqual(kickbacks(history).map(({ details }) => details), [
		{ words: 40, limit: 25, retry: 1, totalRetries: 2 },
	]);
	assert.equal(requests.length, 3);
});

test("an empty schedule records an over-limit reply without retrying or editing it", (t) => {
	const reply = "draft ".repeat(40).trim();
	const run = runPi(t, {
		settings: { retryOverage: [], hint: true },
		steps: [{ text: reply }],
		prompts: ["Give me a summary."],
	});

	assertSingleReply(run, reply);
	assert.deepEqual(kickbacks(run.entries), []);
	assert.deepEqual(contextEdits(run.entries), []);
	const decisions = records(run.entries);
	assert.equal(decisions.length, 1);
	const { attempts, acceptedEntryId, reason, hint } = decisions[0].data;
	assert.equal(reason, "schedule-exhausted");
	assert.equal(hint, true);
	assert.deepEqual(attempts.map(({ words }) => words), [40]);
	assert.equal(acceptedEntryId, attempts[0].entryId);
});
