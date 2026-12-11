import type { ContextEditEntryDraft, ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
	const target = Number(process.env.HIDE_ON_SETTLE);
	if (!Number.isSafeInteger(target) || target <= 0) throw new Error("Invalid HIDE_ON_SETTLE");

	let settles = 0;
	pi.on("agent_before_settle", ({ context, entries }) => {
		if (++settles !== target) return;
		const edits = context.contextEntries
			.filter(({ messages }) => messages.some((message) => message.role === "assistant" &&
				message.content.some((block) => block.type === "text" && block.text.startsWith("HIDE "))))
			.map(({ sourceEntry }): ContextEditEntryDraft => ({ type: "context_edit", targetId: sourceEntry.id, replacement: null }));
		return { entries: [...entries, ...edits] };
	});
}
