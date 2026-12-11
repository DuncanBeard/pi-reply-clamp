import type { AssistantMessage } from "@earendil-works/pi-ai";

export type ClampPolicy = { limitWords: number; retryOverage: number[] };
export type Attempt = { entryId: string; words: number };
export type Verdict =
	| { kind: "retry" }
	| { kind: "accept"; entryId: string; reason: "within-limit" | "schedule-exhausted" };

export type AcceptReason = Extract<Verdict, { kind: "accept" }>["reason"] | "error";
export type KickbackDetails = { words: number; limit: number; retry: number; totalRetries: number };
type RecordSummary = { words: number; retries: number; reason: AcceptReason };

export type ClampSettings = ClampPolicy & {
	models: [pattern: string, limitWords: number | null][];
	hint: boolean;
	scope: "interactive" | "all";
};

export type SessionState = { enabled: boolean; limitOverride: number | null; hint: boolean };
type ClampCommand =
	| { kind: "status" }
	| { kind: "enabled"; enabled: boolean }
	| { kind: "limit"; limitWords: number }
	| { kind: "reset" }
	| { kind: "hint"; hint: boolean }
	| { kind: "invalid" };

export function parseClampCommand(args: string): ClampCommand {
	const command = args.trim().replace(/\s+/g, " ");
	switch (command) {
		case "": return { kind: "status" };
		case "on":
		case "off": return { kind: "enabled", enabled: command === "on" };
		case "reset": return { kind: "reset" };
		case "hint on":
		case "hint off": return { kind: "hint", hint: command === "hint on" };
	}
	if (/^\d+$/.test(command)) {
		const limitWords = Number(command);
		if (Number.isSafeInteger(limitWords) && limitWords > 0) return { kind: "limit", limitWords };
	}
	return { kind: "invalid" };
}

export function countWords(message: AssistantMessage | readonly AssistantMessage["content"][number][]): number {
	const blocks = "content" in message ? message.content : message;
	const text = blocks.filter((block) => block.type === "text").map((block) => block.text).join("\n");
	let fence: string | undefined;
	let words = 0;

	for (const line of text.split(/\r\n?|\n/)) {
		const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
		if (fence !== undefined) {
			if (marker?.startsWith(fence)) fence = undefined;
			continue;
		}
		if (marker !== undefined) {
			fence = marker;
			continue;
		}
		for (const token of line.split(/\s+/)) {
			if (/[\p{L}\p{N}]/u.test(token)) words++;
		}
	}
	return words;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parsePositiveInteger(value: unknown): number | undefined {
	return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;
}

export function parseSessionState(raw: unknown): SessionState | undefined {
	if (!isRecord(raw)) return undefined;
	const { enabled, hint, limitOverride: limit } = raw;
	if (typeof enabled !== "boolean" || typeof hint !== "boolean") return undefined;
	const limitOverride = limit === null ? null : parsePositiveInteger(limit);
	if (limitOverride !== undefined) return { enabled, limitOverride, hint };
}

function parseRetryOverage(value: unknown): number[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const entries: unknown[] = value;
	const schedule: number[] = [];
	for (const entry of entries) {
		if (typeof entry !== "number" || !Number.isFinite(entry) || entry < 0) return undefined;
		schedule.push(entry);
	}
	return schedule;
}

function parseModels(value: unknown): ClampSettings["models"] | undefined {
	if (!isRecord(value)) return undefined;
	const models: ClampSettings["models"] = [];
	for (const [pattern, limit] of Object.entries(value)) {
		const parsed = limit === null ? null : parsePositiveInteger(limit);
		if (parsed === undefined) return undefined;
		models.push([pattern, parsed]);
	}
	return models;
}

export function parseSettings(raw: unknown): { settings: ClampSettings; problems: string[] } {
	const settings: ClampSettings = { limitWords: 400, retryOverage: [0.25, 0.5], models: [], hint: false, scope: "interactive" };
	const problems: string[] = [];
	if (!isRecord(raw) || !Object.hasOwn(raw, "replyClamp")) return { settings, problems };
	const config = raw["replyClamp"];
	if (!isRecord(config)) return { settings, problems: ["replyClamp must be an object."] };

	const readField = <K extends keyof ClampSettings>({ key, parse, expected }: {
		key: K;
		parse: (value: unknown) => ClampSettings[K] | undefined;
		expected: string;
	}): void => {
		if (!Object.hasOwn(config, key)) return;
		const value = parse(config[key]);
		if (value === undefined) problems.push(`replyClamp.${key} must be ${expected}.`);
		else settings[key] = value;
	};

	readField({ key: "limitWords", parse: parsePositiveInteger, expected: "a positive integer" });
	readField({ key: "retryOverage", parse: parseRetryOverage, expected: "an array of finite, non-negative numbers" });
	readField({ key: "models", parse: parseModels, expected: "an object whose values are positive integers or null" });
	readField({ key: "hint", parse: (value) => typeof value === "boolean" ? value : undefined, expected: "a boolean" });
	readField({
		key: "scope",
		parse: (value) => value === "interactive" || value === "all" ? value : undefined,
		expected: '"interactive" or "all"',
	});
	return { settings, problems };
}

export function resolvePolicy(
	settings: ClampSettings,
	provider: string,
	modelId: string,
	sessionOverride: number | null,
): ClampPolicy | null {
	const { retryOverage } = settings;
	if (sessionOverride !== null) return { limitWords: sessionOverride, retryOverage };

	const model = `${provider}/${modelId}`;
	for (const [pattern, limitWords] of settings.models) {
		const source = pattern.split(/\*+/).map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*");
		if (new RegExp(`^${source}$`, "su").test(model)) {
			return limitWords === null ? null : { limitWords, retryOverage };
		}
	}
	return { limitWords: settings.limitWords, retryOverage };
}

export function shortestAttempt(attempts: readonly [Attempt, ...Attempt[]]): Attempt {
	return attempts.reduce((best, attempt) => attempt.words < best.words ? attempt : best);
}

export function judge(policy: ClampPolicy, attempts: readonly [Attempt, ...Attempt[]]): Verdict {
	const n = attempts.length - 1;
	const last = attempts[n] ?? attempts[0];
	const overage = n === 0 ? 0 : policy.retryOverage[n - 1];
	const actualOverage = (last.words - policy.limitWords) / policy.limitWords;
	if (overage !== undefined && actualOverage <= overage) {
		return { kind: "accept", entryId: last.entryId, reason: "within-limit" };
	}
	if (n !== policy.retryOverage.length) return { kind: "retry" };

	return { kind: "accept", entryId: shortestAttempt(attempts).entryId, reason: "schedule-exhausted" };
}

function parseWordCount(value: unknown): number | undefined {
	return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;
}

export function parseKickbackDetails(raw: unknown): KickbackDetails | undefined {
	if (!isRecord(raw)) return undefined;
	const words = parseWordCount(raw.words);
	const limit = parsePositiveInteger(raw.limit);
	const retry = parsePositiveInteger(raw.retry);
	const totalRetries = parsePositiveInteger(raw.totalRetries);
	if (words === undefined || limit === undefined || retry === undefined || totalRetries === undefined || retry > totalRetries) {
		return undefined;
	}
	return { words, limit, retry, totalRetries };
}

export function parseRecordSummary(raw: unknown): RecordSummary | undefined {
	if (!isRecord(raw)) return undefined;
	const { model, limitWords, retryOverage, hint, reason, attempts, acceptedEntryId } = raw;
	if (typeof model !== "string" || parsePositiveInteger(limitWords) === undefined ||
		parseRetryOverage(retryOverage) === undefined || typeof hint !== "boolean") return undefined;
	if (reason !== "within-limit" && reason !== "schedule-exhausted" && reason !== "error") return undefined;
	if (typeof acceptedEntryId !== "string" || !Array.isArray(attempts)) return undefined;
	const entries: unknown[] = attempts;
	let words: number | undefined;
	for (const attempt of entries) {
		if (!isRecord(attempt) || typeof attempt.entryId !== "string") return undefined;
		const count = parseWordCount(attempt.words);
		if (count === undefined) return undefined;
		if (attempt.entryId === acceptedEntryId) words = count;
	}
	if (words !== undefined) return { words, retries: entries.length - 1, reason };
}

const formatNumber = new Intl.NumberFormat("en-US");

export function formatKickback({ words, limit, retry, totalRetries }: KickbackDetails): string {
	return `reply clamp: ${formatNumber.format(words)} words, limit ${formatNumber.format(limit)}, asking for a rewrite (retry ${formatNumber.format(retry)} of ${formatNumber.format(totalRetries)})`;
}

export function formatRecord({ words, retries, reason }: RecordSummary): string {
	const count = `${formatNumber.format(words)} ${words === 1 ? "word" : "words"}`;
	switch (reason) {
		case "within-limit":
			return retries === 0 ? `reply clamp: kept ${count}`
				: `reply clamp: kept ${count} after ${formatNumber.format(retries)} ${retries === 1 ? "retry" : "retries"}`;
		case "schedule-exhausted":
			return retries === 0 ? `reply clamp: record only, kept ${count}`
				: `reply clamp: schedule used up, kept the shortest (${count})`;
		case "error":
			return `reply clamp: rewrite failed, kept the shortest (${count})`;
		default: {
			const exhaustive: never = reason;
			return exhaustive;
		}
	}
}
