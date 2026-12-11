import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { BoundaryContextPreview, ExtensionAPI, ExtensionContext, SessionBoundaryDraft, SessionEntry } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import {
	countWords, formatKickback, formatRecord, judge, parseClampCommand, parseKickbackDetails, parseRecordSummary,
	parseSessionState, parseSettings, resolvePolicy, shortestAttempt,
	type AcceptReason, type Attempt, type ClampDecision, type ClampPolicy, type ClampSettings, type KickbackDetails, type SessionState,
} from "./core.ts";

const kickbackType = "reply-clamp/kickback";
const recordType = "reply-clamp/record";
const sessionType = "reply-clamp/session";
type Cycle =
	| { phase: "idle" }
	| { phase: "clamping"; policy: ClampPolicy; model: string; hint: boolean; attempts: [Attempt, ...Attempt[]]; interjected: boolean; attemptFinished: boolean }
	| { phase: "done" };
type Clamping = Extract<Cycle, { phase: "clamping" }>;
type ContextEntries = BoundaryContextPreview["contextEntries"];

function isKickback(entry: SessionEntry): boolean {
	return entry.type === "custom_message" && entry.customType === kickbackType;
}

function entriesAfterAnchor(branch: readonly SessionEntry[], anchorId: string | null) {
	if (anchorId === null) return branch;
	const anchor = branch.findIndex(({ id }) => id === anchorId);
	return anchor < 0 ? [] : branch.slice(anchor + 1);
}

function entriesFromAttempt(branch: readonly SessionEntry[], { entryId }: Attempt) {
	const start = branch.findIndex(({ id }) => id === entryId);
	return start < 0 ? [] : branch.slice(start);
}

function entriesAfterKickback(cycleEntries: readonly SessionEntry[]) {
	const kickback = cycleEntries.findLastIndex(isKickback);
	return kickback < 0 ? [] : cycleEntries.slice(kickback + 1);
}

function stateForBranch(branch: readonly SessionEntry[], defaultHint: boolean): SessionState {
	const entry = branch.findLast((entry) => entry.type === "custom" && entry.customType === sessionType);
	const saved = entry?.type === "custom" ? parseSessionState(entry.data) : undefined;
	return saved ?? { enabled: true, limitOverride: null, hint: defaultHint };
}

function scopeAllows(scope: ClampSettings["scope"], hasUI: boolean): boolean {
	return scope === "all" || (hasUI && process.env.PI_SUBAGENT_ID === undefined);
}

function modelPolicy({ settings, model, state }: {
	settings: ClampSettings;
	model: ExtensionContext["model"];
	state: SessionState;
}): ClampPolicy | null {
	return model ? resolvePolicy(settings, model.provider, model.id, state.limitOverride) : null;
}

function isFinishedReply(reply: AssistantMessage): boolean {
	return (reply.stopReason === "stop" || reply.stopReason === "length") &&
		!reply.content.some((block) => block.type === "toolCall");
}

function judgeableNewestReply({ contextEntries, candidates }: { contextEntries: ContextEntries; candidates: readonly SessionEntry[] }) {
	const newest = candidates.findLast((entry) => entry.type === "message" && entry.message.role === "assistant");
	if (!newest) return;
	const entryId = newest.id;
	const reply = contextEntries.find(({ sourceEntry }) => sourceEntry.id === entryId)
		?.messages.findLast((message) => message.role === "assistant");
	if (!reply || !isFinishedReply(reply) ||
		!reply.content.some((block) => block.type === "text" && block.text.trim().length > 0)) return;
	return { entryId, reply };
}

function acceptanceDrafts({ clamp, cycleEntries, contextEntries, acceptedEntryId, reason }: {
	clamp: Clamping;
	cycleEntries: readonly SessionEntry[];
	contextEntries: ContextEntries;
	acceptedEntryId: string;
	reason: AcceptReason;
}): SessionBoundaryDraft[] | undefined {
	const accepted = contextEntries.find(({ sourceEntry }) => sourceEntry.id === acceptedEntryId)
		?.messages.findLast((message) => message.role === "assistant");
	if (!accepted) return;

	const { model, policy, hint, attempts } = clamp;
	const drafts: SessionBoundaryDraft[] = [];
	const firstId = attempts[0].entryId;
	const visibleIds = new Set(contextEntries.filter(({ messages }) => messages.length > 0).map(({ sourceEntry }) => sourceEntry.id));
	for (const entry of cycleEntries) {
		if (entry.id === acceptedEntryId || !visibleIds.has(entry.id)) continue;
		if (
			(entry.type === "message" && (entry.message.role === "assistant" || entry.message.role === "toolResult")) ||
			isKickback(entry)
		) {
			drafts.push({ type: "context_edit", targetId: entry.id, replacement: null });
		}
	}
	if (acceptedEntryId !== firstId) {
		const content = accepted.content.filter((block) => block.type === "text");
		drafts.push({ type: "context_edit", targetId: acceptedEntryId, replacement: { content } });
	}
	drafts.push({
		type: "custom",
		customType: recordType,
		data: { model, ...policy, hint, attempts, acceptedEntryId, reason },
	});
	return drafts;
}

export default function (pi: ExtensionAPI) {
	let cycle: Cycle = { phase: "idle" };
	let sessionState: SessionState | undefined;
	let run: { state: SessionState | undefined; anchorId: string | null } | undefined;
	const readSettings = () => parseSettings(pi.getSettings());

	pi.registerMessageRenderer(kickbackType, (message, { outputPad }, theme) => {
		const details = parseKickbackDetails(message.details);
		return details ? new Text(theme.fg("dim", formatKickback(details)), outputPad, 0) : undefined;
	});

	pi.registerEntryRenderer(recordType, (entry, _options, theme) => {
		const record = parseRecordSummary(entry.data);
		return record ? new Text(theme.fg("dim", formatRecord(record)), 1, 0) : undefined;
	});

	pi.on("session_start", (_event, ctx) => {
		const { settings, problems } = readSettings();
		sessionState = stateForBranch(ctx.sessionManager.getBranch(), settings.hint);
		if (ctx.hasUI) for (const problem of problems) ctx.ui.notify(problem, "warning");
	});

	pi.on("session_tree", (_event, ctx) => {
		const { settings } = readSettings();
		sessionState = stateForBranch(ctx.sessionManager.getBranch(), settings.hint);
	});

	pi.registerCommand("clamp", {
		description: "Show or change the session's reply clamp",
		getArgumentCompletions: (prefix) => {
			const matches = ["on", "off", "reset", "hint on", "hint off"].filter((value) => value.startsWith(prefix));
			return matches.length ? matches.map((value) => ({ value, label: value })) : null;
		},
		handler: async (args, ctx) => {
			const state = sessionState;
			if (!state) return;
			const command = parseClampCommand(args);
			let next: SessionState;
			switch (command.kind) {
				case "status": {
					if (!ctx.hasUI) return;
					const { settings } = readSettings();
					const policy = modelPolicy({ settings, model: ctx.model, state });
					const limit = policy ? `limit ${policy.limitWords} words, retry overage ${JSON.stringify(policy.retryOverage)}`
						: ctx.model ? "off for this model" : "no model selected";
					ctx.ui.notify(`reply clamp: ${state.enabled ? "enabled" : "disabled"}; ${limit}; hint ${state.hint ? "on" : "off"}; scope ${settings.scope}`, "info");
					return;
				}
				case "invalid":
					if (ctx.hasUI) ctx.ui.notify("Usage: /clamp [on | off | <positive integer> | reset | hint on | hint off]", "warning");
					return;
				case "enabled": next = { ...state, enabled: command.enabled }; break;
				case "limit": next = { ...state, limitOverride: command.limitWords }; break;
				case "reset": next = { ...state, limitOverride: null }; break;
				case "hint": next = { ...state, hint: command.hint }; break;
				default: {
					const exhaustive: never = command;
					return exhaustive;
				}
			}
			if (next.enabled === state.enabled && next.limitOverride === state.limitOverride && next.hint === state.hint) return;
			pi.appendEntry(sessionType, next);
			sessionState = next;
		},
	});

	pi.on("before_agent_start", (event, ctx) => {
		cycle = { phase: "idle" };
		const state = sessionState;
		run = { state, anchorId: ctx.sessionManager.getLeafId() };
		const { sections } = event.systemPromptOptions;
		if (state?.enabled && state.hint) {
			const { settings } = readSettings();
			const policy = modelPolicy({ settings, model: ctx.model, state });
			if (policy && scopeAllows(settings.scope, ctx.hasUI)) {
				sections["reply-length"] = `Keep each final reply under ${policy.limitWords} words, not counting fenced code blocks.`;
				return;
			}
		}
		delete sections["reply-length"];
	});

	pi.on("message_start", ({ message }) => {
		if (cycle.phase !== "clamping") return;
		if (message.role === "user" || message.role === "custom" || (message.role === "assistant" && cycle.attemptFinished)) {
			cycle.interjected = true;
		}
	});

	pi.on("message_end", ({ message }) => {
		if (cycle.phase === "clamping" && message.role === "assistant" && isFinishedReply(message)) {
			cycle.attemptFinished = true;
		}
	});

	pi.on("agent_before_settle", (event, ctx) => {
		if (cycle.phase === "done" || event.outcome === "aborted" || !run?.state?.enabled) return;
		const { anchorId, state } = run;
		const { contextEntries, pendingMessages } = event.context;
		const skipRetry = pendingMessages.length > 0 || event.continue;
		if (cycle.phase === "idle" && skipRetry) return;
		if (cycle.phase === "clamping" && cycle.interjected) {
			cycle = { phase: "done" };
			return;
		}

		const branch = ctx.sessionManager.getBranch();
		let cycleEntries = cycle.phase === "clamping" ? entriesFromAttempt(branch, cycle.attempts[0]) : [];
		const candidates = cycle.phase === "idle" ? entriesAfterAnchor(branch, anchorId) : entriesAfterKickback(cycleEntries);
		const last = event.outcome === "completed" ? judgeableNewestReply({ contextEntries, candidates }) : undefined;
		if (cycle.phase === "idle") {
			if (!last) return;
			const { entryId, reply } = last;
			const { settings } = readSettings();
			if (!scopeAllows(settings.scope, ctx.hasUI)) return;
			const policy = resolvePolicy(settings, reply.provider, reply.model, state.limitOverride);
			if (!policy) return;
			const words = countWords(reply);
			if (words <= policy.limitWords) return;
			cycle = {
				phase: "clamping", policy, model: `${reply.provider}/${reply.model}`, hint: state.hint,
				attempts: [{ entryId, words }], interjected: false, attemptFinished: false,
			};
			cycleEntries = entriesFromAttempt(branch, cycle.attempts[0]);
		} else if (last) {
			cycle.attempts.push({ entryId: last.entryId, words: countWords(last.reply) });
		}

		const verdict: ClampDecision = !last
			? { kind: "accept", entryId: shortestAttempt(cycle.attempts).entryId, reason: "error" }
			: judge(cycle.policy, cycle.attempts);
		if (verdict.kind === "retry" && !skipRetry) {
			const words = cycle.attempts.at(-1)?.words ?? cycle.attempts[0].words;
			const { limitWords: limit, retryOverage } = cycle.policy;
			cycle.attemptFinished = false;
			return {
				entries: [...event.entries, {
					type: "custom_message",
					customType: kickbackType,
					display: true,
					details: { words, limit, retry: cycle.attempts.length, totalRetries: retryOverage.length } satisfies KickbackDetails,
					content: `Your reply is ${words} words. The limit is ${limit} words, not counting fenced code blocks.
Rewrite it in at most ${limit} words. Keep the facts, decisions and next steps the user needs.
Write it as your first and only answer to the user's last message.
Tool calls are blocked for this rewrite, so answer from what you already have.`,
				}],
				continue: true,
			};
		}

		const drafts = acceptanceDrafts({
			clamp: cycle, cycleEntries, contextEntries,
			acceptedEntryId: verdict.kind === "accept" ? verdict.entryId : shortestAttempt(cycle.attempts).entryId,
			reason: verdict.kind === "accept" ? verdict.reason : "interrupted",
		});
		cycle = { phase: "done" };
		if (drafts) return { entries: [...event.entries, ...drafts] };
	});

	pi.on("tool_call", () => {
		if (cycle.phase !== "clamping" || cycle.interjected) return;
		return { block: true, reason: "Tool calls are blocked while you rewrite your reply to fit the length limit. Reply with text only." };
	});

	pi.on("agent_settled", () => {
		cycle = { phase: "idle" };
		run = undefined;
	});
}
