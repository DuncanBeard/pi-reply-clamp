import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
	pi.on("turn_end", ({ entries }) => ({
		entries: [...entries, { type: "custom_message", customType: "turn-note", content: "Turn note.", display: false }],
	}));
}
