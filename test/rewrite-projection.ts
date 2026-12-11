import type { BoundaryContextPreview, ExtensionAPI } from "@earendil-works/pi-coding-agent";

function hasAssistantText(text: string) {
	return ({ messages }: BoundaryContextPreview["contextEntries"][number]) => messages.some((message) =>
		message.role === "assistant" && message.content.some((block) => block.type === "text" && block.text === text));
}

export default function (pi: ExtensionAPI) {
	const target = process.env.REWRITE_TARGET;
	const hideAfter = process.env.REWRITE_HIDE_AFTER;
	if (!target) throw new Error("Missing rewrite target");

	pi.on("agent_before_settle", ({ context, entries }) => {
		const latest = context.contextEntries.findLast(({ messages }) => messages.some((message) => message.role === "assistant"));
		if (!latest || !hasAssistantText(hideAfter ?? target)(latest)) return;
		const edited = context.contextEntries.findLast(hasAssistantText(target));
		if (!edited) return;
		return {
			entries: [...entries, {
				type: "context_edit",
				targetId: edited.sourceEntry.id,
				replacement: hideAfter ? null : { content: [{ type: "text", text: "REDACTED" }] },
			}],
		};
	});
}
