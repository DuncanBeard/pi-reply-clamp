import type { ExtensionAPI, SessionBoundaryDraft } from "@earendil-works/pi-coding-agent";

const kickbackType = "reply-clamp/kickback";
type Attempt = { entryId: string; words: number };
type Cycle =
	| { phase: "idle" }
	| { phase: "clamping"; firstAttempt: Attempt; limitWords: number; model: string };

function readLimitWords(pi: ExtensionAPI): number {
	const settings = pi.getSettings();
	const clamp = "replyClamp" in settings ? settings.replyClamp : undefined;
	const limit = typeof clamp === "object" && clamp !== null && "limitWords" in clamp ? clamp.limitWords : undefined;
	return typeof limit === "number" && Number.isInteger(limit) && limit > 0 ? limit : 400;
}

export default function (pi: ExtensionAPI) {
	let cycle: Cycle = { phase: "idle" };

	pi.on("agent_before_settle", (event, ctx) => {
		const previous = cycle;
		cycle = { phase: "idle" };
		if (event.outcome !== "completed") return;

		const projected = event.context.contextEntries.findLast(({ messages }) => messages.some((m) => m.role === "assistant"));
		const reply = projected?.messages.findLast((m) => m.role === "assistant");
		if (!projected || !reply || (reply.stopReason !== "stop" && reply.stopReason !== "length")) return;
		const text = reply.content.filter((block) => block.type === "text");
		if (text.length === 0) return;
		const words = text.map((block) => block.text).join(" ").split(/\s+/).filter(Boolean).length;
		const attempt: Attempt = { entryId: projected.sourceEntry.id, words };

		if (previous.phase === "idle") {
			const limitWords = readLimitWords(pi);
			if (words <= limitWords) return;
			cycle = { phase: "clamping", firstAttempt: attempt, limitWords, model: `${reply.provider}/${reply.model}` };
			return {
				entries: [...event.entries, {
					type: "custom_message",
					customType: kickbackType,
					display: true,
					content: `Your reply is ${words} words. The limit is ${limitWords} words, not counting fenced code blocks.
Rewrite it in at most ${limitWords} words. Keep the facts, decisions and next steps the user needs.
Write it as your first and only answer to the user's last message.
Tool calls are blocked for this rewrite, so answer from what you already have.`,
				}],
				continue: true,
			};
		}

		const { firstAttempt, limitWords, model } = previous;
		const branch = ctx.sessionManager.getBranch();
		const start = branch.findIndex((entry) => entry.id === firstAttempt.entryId);
		if (start < 0 || attempt.entryId === firstAttempt.entryId) return;
		const entries: SessionBoundaryDraft[] = [...event.entries];
		for (const entry of branch.slice(start)) {
			if (entry.id === attempt.entryId) continue;
			if (
				(entry.type === "message" && (entry.message.role === "assistant" || entry.message.role === "toolResult")) ||
				(entry.type === "custom_message" && entry.customType === kickbackType)
			) {
				entries.push({ type: "context_edit", targetId: entry.id, replacement: null });
			}
		}
		entries.push(
			{ type: "context_edit", targetId: attempt.entryId, replacement: { content: text } },
			{
				type: "custom",
				customType: "reply-clamp/record",
				data: {
					model, limitWords, retryOverage: [0], hint: false,
					attempts: [firstAttempt, attempt], acceptedEntryId: attempt.entryId,
					reason: words <= limitWords ? "within-limit" : "schedule-exhausted",
				},
			},
		);
		return { entries };
	});
}
