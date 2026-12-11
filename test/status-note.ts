import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
	pi.on("message_end", ({ message }) => {
		if (message.role !== "assistant") return;
		pi.sendMessage({ customType: "status-note", content: "Status note.", display: false }, { triggerTurn: false });
	});
}
