// Model access for the research pipeline.
//
// Everything runs in-process through the session's own ModelRegistry
// (ctx.modelRegistry), so the pipeline uses the same providers, keys, and
// virtual models the session already has. streamSimple is the provider-neutral
// path that routes virtual models; complete() does not (pi-web-access #574).

import type { Message, Model, ThinkingLevel } from "@earendil-works/pi-ai";

/** The slice of ExtensionContext/ModelRegistry the pipeline needs. Keeping it
 * structural lets tests pass a stub without importing pi internals. */
export interface LlmContext {
	model: Model<any> | undefined;
	modelRegistry: {
		getAvailable(): Model<any>[];
		find(provider: string, modelId: string): Model<any> | undefined;
		streamSimple(
			model: Model<any>,
			context: { messages: Message[] },
			options?: {
				sessionId?: string;
				cacheRetention?: "none";
				signal?: AbortSignal;
				reasoning?: ThinkingLevel;
			},
		): { result(): Promise<{ stopReason: string; content: Array<{ type: string; text?: string }> }> };
	};
}

/** Resolve the model to run the pipeline on: an explicit "provider/id"
 * override, else the session's current model. */
export function resolveModel(ctx: LlmContext, override?: string): Model<any> {
	if (override && override.trim()) {
		const slash = override.indexOf("/");
		const provider = slash === -1 ? undefined : override.slice(0, slash);
		const id = slash === -1 ? override : override.slice(slash + 1);
		const found = provider
			? ctx.modelRegistry.find(provider, id)
			: ctx.modelRegistry.getAvailable().find(m => m.id === id);
		if (!found) {
			throw new Error(`Model "${override}" is not available; check /models or drop the model override.`);
		}
		return found;
	}
	if (!ctx.model) {
		throw new Error("No model selected in this session and no model override given.");
	}
	return ctx.model;
}

/** One text-in/text-out completion. Throws on abort or empty responses. */
export async function completeText(
	ctx: LlmContext,
	model: Model<any>,
	prompt: string,
	options: { signal?: AbortSignal; system?: string; maxOutputTokens?: number } = {},
): Promise<string> {
	const messages: Message[] = [];
	if (options.system) {
		messages.push({ role: "system", content: [{ type: "text", text: options.system }], timestamp: Date.now() });
	}
	messages.push({ role: "user", content: [{ type: "text", text: prompt }], timestamp: Date.now() });

	const response = await ctx.modelRegistry
		.streamSimple(model, { messages }, { cacheRetention: "none", signal: options.signal })
		.result();

	if (options.signal?.aborted) throw new Error("Aborted");
	if (response.stopReason === "aborted") throw new Error("Aborted");

	const text = (Array.isArray(response.content) ? response.content : [])
		.filter(part => part.type === "text" && typeof part.text === "string")
		.map(part => part.text!)
		.join("")
		.trim();

	if (!text) {
		throw new Error(`Model returned no text (stop reason: ${response.stopReason}).`);
	}
	return text;
}

/** Extract the first JSON value from a model reply. Tolerates code fences,
 * prose preambles, and trailing commentary. Throws when nothing parses. */
export function parseJson<T>(raw: string): T {
	const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
	const candidates: string[] = [];
	if (fenced) candidates.push(fenced[1]);
	candidates.push(raw);

	for (const candidate of candidates) {
		const trimmed = candidate.trim();
		const start = Math.min(
			...[trimmed.indexOf("{"), trimmed.indexOf("[")].filter(i => i !== -1).concat([Infinity]),
		);
		if (start === Infinity) continue;
		const open = trimmed[start];
		const close = open === "{" ? "}" : "]";
		const end = trimmed.lastIndexOf(close);
		if (end <= start) continue;
		try {
			return JSON.parse(trimmed.slice(start, end + 1)) as T;
		} catch {
			// try next candidate
		}
	}
	throw new Error("Could not parse JSON from model reply");
}
