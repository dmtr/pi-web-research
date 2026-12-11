import { test } from "node:test";
import assert from "node:assert/strict";
import { completeText, parseJson, type LlmContext } from "../src/llm.ts";

test("parseJson reads a plain object", () => {
	assert.deepEqual(parseJson('{"a":1}'), { a: 1 });
});

test("parseJson reads fenced JSON", () => {
	assert.deepEqual(parseJson('Here you go:\n```json\n{"a": [1, 2]}\n```\nDone.'), { a: [1, 2] });
});

test("parseJson reads JSON inside prose", () => {
	assert.deepEqual(parseJson('Sure! {"subtopics": [], "note": "x"} hope that helps'), {
		subtopics: [],
		note: "x",
	});
});

test("parseJson stops at the first complete value; later braces ignored", () => {
	assert.deepEqual(parseJson('{"a": 1} and then an aside { oops }'), { a: 1 });
});

test("parseJson reads a top-level array", () => {
	assert.deepEqual(parseJson('["one", "two"]'), ["one", "two"]);
});

test("parseJson throws on garbage", () => {
	assert.throws(() => parseJson("no json here at all"), /Could not parse/);
});

/** An LlmContext whose streamSimple delegates to the given function. */
function ctxWith(streamSimple: LlmContext["modelRegistry"]["streamSimple"]): LlmContext {
	const model = { id: "m", provider: "p" } as LlmContext["model"];
	return { model, modelRegistry: { getAvailable: () => [model] as never, find: () => undefined, streamSimple } };
}

test("a non-success stop reason is a failed completion, not a truncated report", async () => {
	const ctx = ctxWith(() => ({
		result: async () => ({ stopReason: "length", content: [{ type: "text", text: "truncated text" }] }),
	}));
	await assert.rejects(
		completeText(ctx, ctx.model!, "hi"),
		/stop reason "length".*not trustworthy/,
	);
});

test("an error stop reason surfaces the provider diagnostic", async () => {
	const ctx = ctxWith(() => ({
		result: async () => ({ stopReason: "error", errorMessage: "429 rate limited", content: [] }),
	}));
	await assert.rejects(completeText(ctx, ctx.model!, "hi"), /429 rate limited/);
});

test("a provider that never settles fails at the deadline", async () => {
	const ctx = ctxWith(() => ({
		result: () => new Promise(() => {}), // never settles, ignores the signal
	}));
	await assert.rejects(completeText(ctx, ctx.model!, "hi", { deadlineMs: 30 }), /deadline/);
});

test("late caller cancellation rejects even if the provider ignores the signal", async () => {
	const controller = new AbortController();
	const ctx = ctxWith(() => ({
		result: () =>
			new Promise(() => {
				setTimeout(() => controller.abort(), 20);
			}),
	}));
	await assert.rejects(
		completeText(ctx, ctx.model!, "hi", { signal: controller.signal, deadlineMs: 10_000 }),
		/Aborted/,
	);
});

test("pre-aborted signal rejects before dispatching", async () => {
	const controller = new AbortController();
	controller.abort();
	let dispatched = false;
	const ctx = ctxWith(() => {
		dispatched = true;
		return { result: async () => ({ stopReason: "stop", content: [{ type: "text", text: "x" }] }) };
	});
	await assert.rejects(completeText(ctx, ctx.model!, "hi", { signal: controller.signal }), /Aborted/);
	assert.equal(dispatched, false, "model was not called");
});
