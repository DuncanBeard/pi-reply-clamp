import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
	const target = Number(process.env.NOTE_AT);
	if (!Number.isSafeInteger(target) || target <= 0) throw new Error("Invalid NOTE_AT");

	let settles = 0;
	pi.on("agent_before_settle", ({ entries }) => {
		if (++settles !== target) return;
		return {
			entries: [...entries, { type: "custom_message", customType: "settle-note", content: "Settle note.", display: false }],
			continue: true,
		};
	});
}
