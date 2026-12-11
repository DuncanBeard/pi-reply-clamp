import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

function runPi(t, settings, steps, prompts) {
	const dir = mkdtempSync(join(tmpdir(), "pi-reply-clamp-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const log = join(dir, "requests.log");
	writeFileSync(log, "");
	writeFileSync(join(dir, "settings.json"), JSON.stringify(settings));
	const args = [
		"--mode", "json", "--no-session", "-ne",
		"-e", "./test/faux-provider.ts", "-e", ".",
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
			env: { ...process.env, PI_OFFLINE: "1", PI_CODING_AGENT_DIR: dir, FAUX_STEPS: JSON.stringify(steps), FAUX_LOG: log },
		},
	);
	const requests = readJsonLines(readFileSync(log, "utf8"));
	t.diagnostic(requestDump(requests));
	assert.ifError(result.error);
	assert.equal(result.status, 0, result.stderr);
	assert.doesNotMatch(result.stderr, /extension.*error/i);
	return { requests, events: readJsonLines(result.stdout) };
}

const conversation = (messages) => messages.map(({ role, content }) => ({ role, content }));
const textMessage = (role, text) => ({ role, content: [{ type: "text", text }] });

test("the rewrite preserves the request prefix and only its text reaches the next prompt", (t) => {
	const long = "This draft includes more detail than the reader needs. ".repeat(5).trim();
	const short = "Keep the key facts.";
	const thinking = "Rewrite reasoning must not reach the next prompt.";
	const firstPrompt = "Give me a summary.";
	const secondPrompt = "What comes next?";
	const { requests, events } = runPi(
		t,
		{ replyClamp: { limitWords: 20 } },
		[{ text: long }, { text: short, thinking }, { text: "Done." }],
		[firstPrompt, secondPrompt],
	);

	assert.equal(requests.length, 3);
	const [first, retry, next] = requests;
	assert.equal(first[0].role, "system");
	assert.deepEqual(conversation(first.slice(-1)), [textMessage("user", firstPrompt)]);
	assert.deepEqual(retry.slice(0, first.length), first);
	const retryTail = conversation(retry.slice(first.length));
	assert.equal(retryTail.length, 2);
	const [draft, kickback] = retryTail;
	assert.deepEqual(draft, textMessage("assistant", long));
	assert.equal(kickback.role, "user");
	assert.match(kickback.content[0].text, /^Your reply is 45 words\. The limit is 20 words,/);

	assert.deepEqual(next.slice(0, first.length), first);
	assert.deepEqual(conversation(next.slice(first.length)), [
		textMessage("assistant", short),
		textMessage("user", secondPrompt),
	]);
	const nextContext = JSON.stringify(next);
	assert.ok(!nextContext.includes(long), "the long draft must not reach the next prompt");
	assert.ok(!nextContext.includes("Your reply is 45 words."), "the kickback must not reach the next prompt");

	const replies = events.filter((event) => event.type === "message_end" && event.message.role === "assistant")
		.map((event) => event.message);
	assert.equal(replies.length, 3);
	assert.ok(replies[1].content.some((block) => block.type === "thinking" && block.thinking === thinking));
	assert.equal(replies[2].stopReason, "stop");
});
