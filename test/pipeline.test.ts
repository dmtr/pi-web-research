import { test } from "node:test";
import assert from "node:assert/strict";
import { runResearch, type StandaloneWebToolCore } from "../src/pipeline.ts";
import type { LlmContext } from "../src/llm.ts";

/** An LlmContext whose model answers from a scripted queue. */
function scriptedContext(replies: string[]): LlmContext {
	const model = { id: "test-model", provider: "test-provider" } as LlmContext["model"];
	const queue = [...replies];
	return {
		model,
		modelRegistry: {
			getAvailable: () => [model] as never,
			find: () => undefined,
			streamSimple: (_model, _context, _options) => ({
				result: async () => {
					const text = queue.shift();
					if (text === undefined) throw new Error("scripted model ran out of replies");
					return { stopReason: "stop", content: [{ type: "text", text }] };
				},
			}),
		},
	};
}

interface Hit {
	title: string;
	url: string;
	snippet: string;
}

/** A StandaloneWebToolCore stub: search hits are fixed, pages come from a map. */
function stubCore(hits: Hit[], pages: Record<string, string>): StandaloneWebToolCore {
	const core = {
		async webSearch(params: { queries?: string[] }) {
			const queries = params.queries ?? [];
			return {
				content: [{ type: "text", text: "searched" }],
				details: {},
				structuredContent: {
					queries: queries.map(query => ({ query, answer: "", error: null, results: hits })),
				},
			};
		},
		async fetchContent(params: { urls?: string[] }) {
			const urls = params.urls ?? [];
			return {
				content: [{ type: "text", text: "fetched" }],
				details: {},
				structuredContent: {
					urls: urls.map(url => ({
						url,
						title: `Page ${url}`,
						content: pages[url] ?? "",
						error: pages[url] ? null : "no content",
					})),
				},
			};
		},
		async sourceCheck() {
			return {
				content: [{ type: "text", text: "Decisive passage: the claim is right there." }],
				details: {},
			};
		},
	};
	return core as unknown as StandaloneWebToolCore;
}

const HITS: Hit[] = [
	{ title: "Alpha", url: "https://example.com/a", snippet: "sa" },
	{ title: "Beta", url: "https://example.com/b", snippet: "sb" },
	{ title: "Gamma", url: "https://example.com/c", snippet: "sc" },
];

test("standard run: plan, search, fetch, synthesize, fact-check", async () => {
	const replies = [
		// 1. plan: two subtopics, q1 duplicated across them (dedupe expected)
		'{"subtopics":[{"topic":"t1","queries":["q1","q2"]},{"topic":"t2","queries":["q3","q1"]}]}',
		// 2. synthesis
		"Answer body citing [1] and [2].",
		// 3. claims extraction
		'{"claims":["Claim A","Claim B"]}',
		// 4-5. verdicts
		'{"verdict":"supported","evidence":"passage confirms it"}',
		'{"verdict":"contradicted","evidence":"a later source disagrees"}',
	];
	const ctx = scriptedContext(replies);
	const core = stubCore(HITS, {
		"https://example.com/a": "content of a",
		"https://example.com/b": "content of b",
		"https://example.com/c": "content of c",
	});
	const stages: string[] = [];
	const result = await runResearch(
		{ question: "What?", mode: "standard", followUps: "off", factCheck: "on" },
		ctx,
		undefined,
		text => stages.push(text),
		core,
	);

	// dedupe: q1 appears in both subtopics, must be searched once
	assert.deepEqual(result.meta.queries, ["q1", "q2", "q3"]);
	assert.equal(result.meta.subtopics.length, 2);
	assert.equal(result.meta.pagesFetched, 3);
	assert.equal(result.meta.rounds, 1);

	assert.match(result.report, /Answer body citing \[1\] and \[2\]/);
	assert.match(result.report, /## Fact-check notes/);
	assert.match(result.report, /Claim A.*supported/s);
	assert.match(result.report, /Claim B.*contradicted/s);
	assert.match(result.report, /## Sources/);
	assert.equal(result.sources.length, 3);
	assert.equal(result.sources[0].url, "https://example.com/a");

	assert.ok(stages.some(s => s.includes("Planning")), "planning progress reported");
	assert.ok(stages.some(s => s.includes("Reading")), "fetch progress reported");
	assert.ok(stages.some(s => s.includes("Fact-checking")), "fact-check progress reported");
});

test("instant run: one search, one draft, no fact-check", async () => {
	const replies = [
		'{"subtopics":[{"topic":"t","queries":["q"]}]}',
		"Short answer with [1].",
	];
	const ctx = scriptedContext(replies);
	const core = stubCore(HITS.slice(0, 1), { "https://example.com/a": "only page" });
	const result = await runResearch(
		{ question: "Quick?", mode: "instant" },
		ctx,
		undefined,
		() => {},
		core,
	);
	assert.equal(result.meta.queries.length, 1);
	assert.deepEqual(result.factChecks, []);
	assert.equal(result.meta.rounds, 1);
	assert.doesNotMatch(result.report, /Fact-check notes/);
	assert.match(result.report, /## Sources/);
});

test("abort propagates", async () => {
	const controller = new AbortController();
	controller.abort();
	const ctx = scriptedContext(['{"subtopics":[{"topic":"t","queries":["q"]}]}']);
	const core = stubCore(HITS, {});
	await assert.rejects(
		runResearch({ question: "x" }, ctx, controller.signal, () => {}, core),
		/Abort|aborted/i,
	);
});
