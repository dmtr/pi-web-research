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
		): { result(): Promise<{ stopReason: string; errorMessage?: string; content: Array<{ type: string; text?: string }> }> };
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

/** Stop reasons that mean the model finished its reply normally. Anything
 * else (length, error, content_filter, unknown) is a failed completion, not
 * a report the caller can trust. */
const SUCCESS_STOP_REASONS = new Set(["stop", "end_turn", "stop_sequence", "natural_stop"]);

const DEFAULT_DEADLINE_MS = 300_000;

export interface CompleteOptions {
	signal?: AbortSignal;
	system?: string;
	/** Per-call wall-clock deadline in ms. Default 5 minutes. */
	deadlineMs?: number;
}

/** One text-in/text-out completion. Throws on abort, deadline, empty output,
 * and non-successful stop reasons (with the provider's diagnostic). */
export async function completeText(
	ctx: LlmContext,
	model: Model<any>,
	prompt: string,
	options: CompleteOptions = {},
): Promise<string> {
	if (options.signal?.aborted) throw new Error("Aborted");

	const messages: Message[] = [];
	if (options.system) {
		messages.push({ role: "system", content: [{ type: "text", text: options.system }], timestamp: Date.now() });
	}
	messages.push({ role: "user", content: [{ type: "text", text: prompt }], timestamp: Date.now() });

	// Compose the caller's signal with a per-call deadline so a hung request
	// cannot stall a research run indefinitely.
	const deadlineController = new AbortController();
	const deadlineTimer = setTimeout(() => deadlineController.abort(), options.deadlineMs ?? DEFAULT_DEADLINE_MS);
	let composedSignal = deadlineController.signal;
	if (options.signal) {
		composedSignal = AbortSignal.any?.([options.signal, deadlineController.signal]) ?? deadlineController.signal;
	}

	// Some providers ignore the abort signal; race the completion against the
	// composed signal so a hung request still fails fast on deadline/cancel.
	let raceSettled = false;
	const completionPromise = ctx.modelRegistry
		.streamSimple(model, { messages }, { cacheRetention: "none", signal: composedSignal })
		.result();
	const failFast = new Promise<never>((_, reject) => {
		const onAbort = () => {
			if (raceSettled) return;
			const message = options.signal?.aborted
				? "Aborted"
				: `Model call exceeded ${options.deadlineMs ?? DEFAULT_DEADLINE_MS}ms deadline`;
			reject(new Error(message));
		};
		composedSignal.addEventListener("abort", onAbort, { once: true });
	});

	try {
		const response = await Promise.race([completionPromise, failFast]);
		raceSettled = true;

		if (options.signal?.aborted) throw new Error("Aborted");
		if (deadlineController.signal.aborted && !options.signal?.aborted) {
			throw new Error(`Model call exceeded ${options.deadlineMs ?? DEFAULT_DEADLINE_MS}ms deadline`);
		}
		if (response.stopReason === "aborted") throw new Error("Aborted");
		if (!SUCCESS_STOP_REASONS.has(response.stopReason)) {
			throw new Error(
				`Model call finished with stop reason "${response.stopReason}"` +
					(response.errorMessage ? `: ${response.errorMessage}` : " (no text was produced)") +
					`; the result is not trustworthy, refusing to use it.`,
			);
		}

		const text = (Array.isArray(response.content) ? response.content : [])
			.filter(part => part.type === "text" && typeof part.text === "string")
			.map(part => part.text!)
			.join("")
			.trim();

		if (!text) {
			throw new Error(`Model returned no text (stop reason: ${response.stopReason}).`);
		}
		return text;
	} finally {
		raceSettled = true;
		clearTimeout(deadlineTimer);
		// If the race was lost, the completion may reject later; do not let it
		// surface as an unhandled rejection after we already threw.
		completionPromise.catch(() => {});
	}
}

/** Extract the first complete JSON value from a model reply. Tolerates code
 * fences and prose around the JSON, but will not span garbage: the first
 * opener is matched to its own closing bracket with nesting counted, so a
 * valid object followed by a brace-bearing aside still parses. Throws when
 * nothing parses. */
export function parseJson<T>(raw: string): T {
	const candidates: string[] = [];
	const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
	if (fenced) candidates.push(fenced[1]);
	candidates.push(raw);

	for (const candidate of candidates) {
		const trimmed = candidate.trim();
		// Whole reply is the JSON: cheapest and most common case.
		try {
			return JSON.parse(trimmed) as T;
		} catch {
			// fall through to extraction
		}
		const extracted = extractFirstJsonValue(trimmed);
		if (extracted !== undefined) {
			try {
				return JSON.parse(extracted) as T;
			} catch {
				// try next candidate
			}
		}
	}
	throw new Error("Could not parse JSON from model reply");
}

/** First complete top-level JSON value in `text`, or undefined. */
function extractFirstJsonValue(text: string): string | undefined {
	const openIndex = text.search(/[{[]/);
	if (openIndex === -1) return undefined;
	const open = text[openIndex];
	const close = open === "{" ? "}" : "]";
	let depth = 0;
	let inString = false;
	let escaped = false;
	for (let i = openIndex; i < text.length; i++) {
		const ch = text[i];
		if (inString) {
			if (escaped) escaped = false;
			else if (ch === "\\") escaped = true;
			else if (ch === '"') inString = false;
			continue;
		}
		if (ch === '"') inString = true;
		else if (ch === open) depth++;
		else if (ch === close && --depth === 0) {
			return text.slice(openIndex, i + 1);
		}
	}
	return undefined;
}
