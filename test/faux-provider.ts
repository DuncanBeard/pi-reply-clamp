import { appendFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxThinking, fauxToolCall, getCurrentSystemPrompt } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { Check } from "typebox/value";

const jsonValue = Type.Cyclic({
	JsonValue: Type.Union([
		Type.Null(), Type.Boolean(), Type.Number(), Type.String(),
		Type.Array(Type.Ref("JsonValue")), Type.Record(Type.String(), Type.Ref("JsonValue")),
	]),
}, "JsonValue");

const exact = { additionalProperties: false };
const script = Type.Array(Type.Union([
	Type.Object({ toolCall: Type.Object({ name: Type.String(), args: Type.Record(Type.String(), jsonValue) }) }, exact),
	Type.Object({ reportSystem: Type.Literal(true) }, exact),
	Type.Object({ error: Type.String() }, exact),
	Type.Object({ text: Type.String(), thinking: Type.Optional(Type.String()) }, exact),
]));

export default function (pi: ExtensionAPI) {
	const steps: unknown = JSON.parse(process.env.FAUX_STEPS ?? "[]");
	if (!Check(script, steps)) throw new Error("Invalid FAUX_STEPS");
	const log = process.env.FAUX_LOG;
	const faux = fauxProvider({ provider: "faux", models: [{ id: "scripted" }] });
	faux.setResponses(
		steps.map((step) => (context) => {
			if (log) appendFileSync(log, JSON.stringify(context.messages) + "\n");
			if ("toolCall" in step) {
				return fauxAssistantMessage(fauxToolCall(step.toolCall.name, step.toolCall.args), { stopReason: "toolUse" });
			}
			if ("reportSystem" in step) {
				const system = getCurrentSystemPrompt(context.messages);
				return fauxAssistantMessage([fauxThinking(system), fauxText("System prompt reported.")]);
			}
			if ("error" in step) return fauxAssistantMessage([], { stopReason: "error", errorMessage: step.error });
			const text = fauxText(step.text);
			return fauxAssistantMessage(step.thinking === undefined ? text : [fauxThinking(step.thinking), text]);
		}),
	);
	pi.registerProvider(faux.provider);
}
