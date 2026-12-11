import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
	pi.registerCommand("rewind-clamp", {
		description: "Rewind to before the latest clamp state entry",
		handler: async (_args, ctx) => {
			const entry = ctx.sessionManager.getBranch().findLast((entry) =>
				entry.type === "custom" && entry.customType === "reply-clamp/session");
			if (!entry?.parentId) throw new Error("Missing parent of latest clamp state entry");
			const { cancelled } = await ctx.navigateTree(entry.parentId);
			if (cancelled) throw new Error("Clamp rewind was cancelled");
		},
	});
}
