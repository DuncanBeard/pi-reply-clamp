import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
	const target = Number(process.env.INTERJECT_AT);
	const text = process.env.INTERJECT_TEXT;
	if (!Number.isSafeInteger(target) || target <= 0 || !text) throw new Error("Invalid interjection settings");

	let starts = 0;
	pi.on("message_start", ({ message }) => {
		if (message.role !== "assistant" || ++starts !== target) return;
		if (process.env.INTERJECT_CUSTOM === "1") {
			pi.sendMessage({ customType: "other-extension", content: text, display: false }, { deliverAs: "followUp", triggerTurn: true });
		} else {
			pi.sendUserMessage(text, { deliverAs: "followUp" });
		}
	});
}
