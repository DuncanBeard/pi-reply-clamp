import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
	const target = Number(process.env.END_NOTE_AT);
	if (!Number.isSafeInteger(target) || target <= 0) throw new Error("Invalid END_NOTE_AT");

	let ends = 0;
	pi.on("agent_end", () => {
		if (++ends !== target) return;
		pi.sendMessage({ customType: "end-note", content: "Usage note.", display: false }, { triggerTurn: false });
	});
}
