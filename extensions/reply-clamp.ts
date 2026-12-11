import type { BoundaryContextPreview, ExtensionAPI, ExtensionContext, SessionBoundaryDraft, SessionEntry } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import {
	countWords, formatKickback, formatRecord, judge, parseClampCommand, parseKickbackDetails, parseRecordSummary,
	parseSessionState, parseSettings, resolvePolicy, shortestAttempt,
	type AcceptReason, type Attempt, type ClampPolicy, type ClampSettings, type KickbackDetails, type SessionState, type Verdict,
} from "./core.ts";

const kickbackType = "reply-clamp/kickback";
const recordType = "reply-clamp/record";
const sessionType = "reply-clamp/session";
type Cycle =
	| { phase: "idle" }
	| { phase: "clamping"; policy: ClampPolicy; model: string; hint: boolean; attempts: [Attempt, ...Attempt[]] };
type Clamping = Extract<Cycle, { phase: "clamping" }>;

function isUserEntry(entry: SessionEntry): boolean {
	return entry.type === "custom_message" || (entry.type === "message" && entry.message.role === "user");
}

function isKickback(entry: SessionEntry | undefined): boolean {
	return entry?.type === "custom_message" && entry.customType === kickbackType;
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

function lastJudgeableReply({ contextEntries }: BoundaryContextPreview) {
	const projected = contextEntries.findLast(({ messages }) => messages.some((message) => message.role === "assistant"));
	const reply = projected?.messages.findLast((message) => message.role === "assistant");
	if (!projected || !reply || (reply.stopReason !== "stop" && reply.stopReason !== "length")) return;
	if (!reply.content.some((block) => block.type === "text" && block.text.trim().length > 0) ||
		reply.content.some((block) => block.type === "toolCall")) return;
	return { entryId: projected.sourceEntry.id, reply };
}

function acceptanceDrafts({ clamp, branch, contextEntries, acceptedEntryId, reason }: {
	clamp: Clamping;
	branch: readonly SessionEntry[];
	contextEntries: BoundaryContextPreview["contextEntries"];
	acceptedEntryId: string;
	reason: AcceptReason;
}): SessionBoundaryDraft[] {
	const { model, policy, hint, attempts } = clamp;
	const drafts: SessionBoundaryDraft[] = [];
	const firstId = attempts[0].entryId;
	const start = branch.findIndex((entry) => entry.id === firstId);
	const cycleEntries = start < 0 ? [] : branch.slice(start);
	for (const entry of cycleEntries) {
		if (entry.id === acceptedEntryId) continue;
		if (
			(entry.type === "message" && (entry.message.role === "assistant" || entry.message.role === "toolResult")) ||
			isKickback(entry)
		) {
			drafts.push({ type: "context_edit", targetId: entry.id, replacement: null });
		}
	}
	if (acceptedEntryId !== firstId) {
		const accepted = contextEntries.find(({ sourceEntry }) => sourceEntry.id === acceptedEntryId)
			?.messages.findLast((message) => message.role === "assistant");
		if (accepted) {
			const content = accepted.content.filter((block) => block.type === "text");
			drafts.push({ type: "context_edit", targetId: acceptedEntryId, replacement: { content } });
		}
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
	let runState: SessionState | undefined;

	pi.registerMessageRenderer(kickbackType, (message, { outputPad }, theme) => {
		const details = parseKickbackDetails(message.details);
		return details ? new Text(theme.fg("dim", formatKickback(details)), outputPad, 0) : undefined;
	});

	pi.registerEntryRenderer(recordType, (entry, _options, theme) => {
		const record = parseRecordSummary(entry.data);
		return record ? new Text(theme.fg("dim", formatRecord(record)), 1, 0) : undefined;
	});

	pi.on("session_start", (_event, ctx) => {
		const { settings, problems } = parseSettings(pi.getSettings());
		sessionState = stateForBranch(ctx.sessionManager.getBranch(), settings.hint);
		if (ctx.hasUI) for (const problem of problems) ctx.ui.notify(problem, "warning");
	});

	pi.on("session_tree", (_event, ctx) => {
		const { settings } = parseSettings(pi.getSettings());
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
					const { settings } = parseSettings(pi.getSettings());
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
		runState = sessionState;
		const { sections } = event.systemPromptOptions;
		if (runState?.enabled && runState.hint) {
			const { settings } = parseSettings(pi.getSettings());
			const policy = modelPolicy({ settings, model: ctx.model, state: runState });
			if (policy && scopeAllows(settings.scope, ctx.hasUI)) {
				sections["reply-length"] = `Keep each final reply under ${policy.limitWords} words, not counting fenced code blocks.`;
				return;
			}
		}
		delete sections["reply-length"];
	});

	pi.on("agent_before_settle", (event, ctx) => {
		if (event.outcome === "aborted") return;
		const branch = ctx.sessionManager.getBranch();
		const pending = event.context.pendingMessages.length > 0;
		if (cycle.phase === "clamping") {
			const firstId = cycle.attempts[0].entryId;
			const start = branch.findIndex((entry) => entry.id === firstId);
			if (pending || (start >= 0 && branch.slice(start + 1).some((entry) => isUserEntry(entry) && !isKickback(entry)))) {
				cycle = { phase: "idle" };
			}
		}
		if (pending) return;
		const candidate = event.outcome === "completed" ? lastJudgeableReply(event.context) : undefined;
		const last = cycle.phase === "clamping" && cycle.attempts.some(({ entryId }) => entryId === candidate?.entryId)
			? undefined : candidate;
		if (cycle.phase === "idle") {
			if (!runState?.enabled || !last) return;
			const { entryId, reply } = last;

			const { settings } = parseSettings(pi.getSettings());
			if (!scopeAllows(settings.scope, ctx.hasUI)) return;
			const policy = resolvePolicy(settings, reply.provider, reply.model, runState.limitOverride);
			if (!policy) return;
			const words = countWords(reply);
			if (words <= policy.limitWords) return;
			cycle = {
				phase: "clamping", policy, model: `${reply.provider}/${reply.model}`, hint: runState.hint,
				attempts: [{ entryId, words }],
			};
		} else if (last) {
			cycle.attempts.push({ entryId: last.entryId, words: countWords(last.reply) });
		}

		const verdict: Verdict | { kind: "accept"; entryId: string; reason: "error" } = !last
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
			clamp: cycle, branch, contextEntries: event.context.contextEntries, acceptedEntryId: verdict.entryId, reason: verdict.reason,
		});
		cycle = { phase: "idle" };
		return { entries: [...event.entries, ...drafts] };
	});

	pi.on("tool_call", (_event, ctx) => {
		if (cycle.phase === "clamping" && isKickback(ctx.sessionManager.getBranch().findLast(isUserEntry))) {
			return { block: true, reason: "Tool calls are blocked while you rewrite your reply to fit the length limit. Reply with text only." };
		}
	});

	pi.on("agent_settled", () => {
		cycle = { phase: "idle" };
		runState = undefined;
	});
}
