import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
	const target = Number(process.env.TURN_CONT_AT);
	if (!Number.isSafeInteger(target) || target <= 0) throw new Error("Invalid TURN_CONT_AT");

	let turns = 0;
	pi.on("turn_end", ({ entries }) => {
		if (++turns !== target) return;
		return {
			entries: [...entries, { type: "custom_message", customType: "todo-nudge", content: "You have an open todo: run the tests.", display: false }],
			continue: true,
		};
	});
}
