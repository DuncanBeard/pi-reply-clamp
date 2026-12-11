import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
	const starts: string[] = [];
	pi.on("message_start", ({ message }) => {
		if (message.role === "user") starts.push("user");
		if (message.role === "custom") starts.push(`custom:${message.customType}`);
	});
	pi.on("agent_settled", () => {
		pi.appendEntry("test/message-starts", starts.splice(0));
	});
}
