import type { BoundaryContextPreview, ExtensionAPI, SessionBoundaryDraft, SessionEntry } from "@earendil-works/pi-coding-agent";
import { countWords, judge, parseSettings, resolvePolicy, shortestAttempt, type Attempt, type ClampPolicy, type Verdict } from "./core.ts";

const kickbackType = "reply-clamp/kickback";
type Cycle =
	| { phase: "idle" }
	| { phase: "clamping"; policy: ClampPolicy; model: string; hint: boolean; attempts: [Attempt, ...Attempt[]] };
type Clamping = Extract<Cycle, { phase: "clamping" }>;
type AcceptReason = Extract<Verdict, { kind: "accept" }>["reason"] | "error";
type SessionState = { enabled: boolean; limitOverride: number | null; hint: boolean };

function lastReply({ contextEntries }: BoundaryContextPreview) {
	const projected = contextEntries.findLast(({ messages }) => messages.some((message) => message.role === "assistant"));
	const reply = projected?.messages.findLast((message) => message.role === "assistant");
	if (projected && reply) return { entryId: projected.sourceEntry.id, reply };
}

function acceptanceDrafts({ clamp, branch, acceptedEntryId, reason }: {
	clamp: Clamping;
	branch: readonly SessionEntry[];
	acceptedEntryId: string;
	reason: AcceptReason;
}): SessionBoundaryDraft[] {
	const { model, policy, hint, attempts } = clamp;
	const drafts: SessionBoundaryDraft[] = [];
	const firstId = attempts[0].entryId;
	const start = policy.retryOverage.length === 0 ? -1 : branch.findIndex((entry) => entry.id === firstId);
	const cycleEntries = start < 0 ? [] : branch.slice(start);
	for (const entry of cycleEntries) {
		if (entry.id === acceptedEntryId) continue;
		if (
			(entry.type === "message" && (entry.message.role === "assistant" || entry.message.role === "toolResult")) ||
			(entry.type === "custom_message" && entry.customType === kickbackType)
		) {
			drafts.push({ type: "context_edit", targetId: entry.id, replacement: null });
		}
	}
	if (acceptedEntryId !== firstId) {
		const accepted = cycleEntries.find((entry) => entry.id === acceptedEntryId);
		if (accepted?.type === "message" && accepted.message.role === "assistant") {
			const content = accepted.message.content.filter((block) => block.type === "text");
			drafts.push({ type: "context_edit", targetId: acceptedEntryId, replacement: { content } });
		}
	}
	drafts.push({
		type: "custom",
		customType: "reply-clamp/record",
		data: { model, ...policy, hint, attempts, acceptedEntryId, reason },
	});
	return drafts;
}

export default function (pi: ExtensionAPI) {
	let cycle: Cycle = { phase: "idle" };
	let sessionState: SessionState | undefined;

	pi.on("session_start", (_event, ctx) => {
		const { settings, problems } = parseSettings(pi.getSettings());
		sessionState = { enabled: true, limitOverride: null, hint: settings.hint };
		for (const problem of problems) ctx.ui.notify(problem, "warning");
	});

	pi.on("agent_before_settle", (event, ctx) => {
		if (event.outcome === "aborted") return;
		const last = event.outcome === "completed" ? lastReply(event.context) : undefined;
		if (last?.reply.content.some((block) => block.type === "toolCall")) return;
		if (cycle.phase === "idle") {
			if (!sessionState?.enabled || !last) return;
			const { entryId, reply } = last;
			if (reply.stopReason !== "stop" && reply.stopReason !== "length") return;
			if (!reply.content.some((block) => block.type === "text")) return;

			const { settings } = parseSettings(pi.getSettings());
			if (settings.scope === "interactive" && (!ctx.hasUI || process.env.PI_SUBAGENT_ID !== undefined)) return;
			const policy = resolvePolicy(settings, reply.provider, reply.model, sessionState.limitOverride);
			if (!policy) return;
			const words = countWords(reply);
			if (words <= policy.limitWords) return;
			cycle = {
				phase: "clamping", policy, model: `${reply.provider}/${reply.model}`, hint: sessionState.hint,
				attempts: [{ entryId, words }],
			};
		} else if (event.outcome === "completed") {
			if (!last || cycle.attempts.some(({ entryId }) => entryId === last.entryId)) return;
			cycle.attempts.push({ entryId: last.entryId, words: countWords(last.reply) });
		}

		const verdict: Verdict | { kind: "accept"; entryId: string; reason: "error" } = event.outcome === "error"
			? { kind: "accept", entryId: shortestAttempt(cycle.attempts).entryId, reason: "error" }
			: judge(cycle.policy, cycle.attempts);
		if (verdict.kind === "retry") {
			const words = cycle.attempts.at(-1)?.words ?? cycle.attempts[0].words;
			const { limitWords: limit, retryOverage } = cycle.policy;
			return {
				entries: [...event.entries, {
					type: "custom_message",
					customType: kickbackType,
					display: true,
					details: { words, limit, retry: cycle.attempts.length, totalRetries: retryOverage.length },
					content: `Your reply is ${words} words. The limit is ${limit} words, not counting fenced code blocks.
Rewrite it in at most ${limit} words. Keep the facts, decisions and next steps the user needs.
Write it as your first and only answer to the user's last message.
Tool calls are blocked for this rewrite, so answer from what you already have.`,
				}],
				continue: true,
			};
		}

		const drafts = acceptanceDrafts({
			clamp: cycle, branch: ctx.sessionManager.getBranch(), acceptedEntryId: verdict.entryId, reason: verdict.reason,
		});
		cycle = { phase: "idle" };
		return { entries: [...event.entries, ...drafts] };
	});

	pi.on("tool_call", () => {
		if (cycle.phase === "clamping") {
			return { block: true, reason: "Tool calls are blocked while you rewrite your reply to fit the length limit. Reply with text only." };
		}
	});

	pi.on("agent_settled", () => {
		cycle = { phase: "idle" };
	});
}
