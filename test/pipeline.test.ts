import { test } from "node:test";
import assert from "node:assert/strict";
import { runResearch, type StandaloneWebToolCore } from "../src/pipeline.ts";
import type { LlmContext } from "../src/llm.ts";

/** An LlmContext whose model answers from a scripted queue. Records every
 * user prompt so tests can assert on what the model was actually shown. */
function scriptedContext(replies: string[]): LlmContext & { prompts: string[] } {
	const model = { id: "test-model", provider: "test-provider" } as LlmContext["model"];
	const queue = [...replies];
	const prompts: string[] = [];
	return {
		model,
		prompts,
		modelRegistry: {
			getAvailable: () => [model] as never,
			find: () => undefined,
			streamSimple: (_model, context, _options) => ({
				result: async () => {
					const texts: string[] = [];
					for (const m of context.messages) {
						if (m.role !== "user") continue;
						if (typeof m.content === "string") {
							texts.push(m.content);
							continue;
						}
						for (const c of m.content) {
								if (c.type === "text") texts.push((c as { text: string }).text);
							}
					}
					prompts.push(...texts);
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

/** A StandaloneWebToolCore stub: search hits are fixed, pages come from a map.
 * overrides replaces whole methods, receiving the original params. */
function stubCore(
	hits: Hit[],
	pages: Record<string, string>,
	overrides: Record<string, (params: unknown) => unknown> = {},
): StandaloneWebToolCore {
	const core = {
		async webSearch(params: { queries?: string[] }) {
			if (overrides.webSearch) return overrides.webSearch(params);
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
			if (overrides.fetchContent) return overrides.fetchContent(params);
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
			if (overrides.sourceCheck) return overrides.sourceCheck(undefined);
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

	// the synthesis prompt must contain every page the source list claims
	const synthPrompt = ctx.prompts.find(p => p.includes("SOURCES:"));
	assert.ok(synthPrompt, "synthesis prompt captured");
	for (const url of ["example.com/a", "example.com/b", "example.com/c"]) {
		assert.ok(synthPrompt.includes(url), `synthesis saw ${url}`);
	}

	assert.ok(stages.some(s => s.includes("Planning")), "planning progress reported");
	assert.ok(stages.some(s => s.includes("Reading")), "fetch progress reported");
	assert.ok(stages.some(s => s.includes("Fact-checking")), "fact-check progress reported");
});

test("page selection is round-robin across queries, not first-query-dominant", async () => {
	// query 1 has 3 results, query 2 has 1; maxPages 3 must include query 2's.
	const core = stubCore([], {}, {
		webSearch: () => ({
			content: [{ type: "text", text: "searched" }],
			details: {},
			structuredContent: {
				queries: [
					{
						query: "q1",
						answer: "",
						error: null,
						results: [
							{ title: "A", url: "https://example.com/a", snippet: "" },
							{ title: "B", url: "https://example.com/b", snippet: "" },
							{ title: "C", url: "https://example.com/c", snippet: "" },
						],
					},
					{
						query: "q2",
						answer: "",
						error: null,
						results: [{ title: "D", url: "https://example.com/d", snippet: "" }],
					},
				],
			},
		}),
		fetchContent: params => {
			const urls = (params as { urls?: string[] }).urls ?? [];
			return {
				content: [{ type: "text", text: "fetched" }],
				details: {},
				structuredContent: {
					urls: urls.map(url => ({ url, title: url, content: `content ${url}`, error: null })),
				},
			};
		},
	});
	const ctx = scriptedContext([
		'{"subtopics":[{"topic":"t","queries":["q1","q2"]}]}',
		"Draft [1][2][3].",
	]);
	const result = await runResearch(
		{ question: "Q?", mode: "instant", maxPages: 3, factCheck: "off" },
		ctx,
		undefined,
		() => {},
		core,
	);
	assert.deepEqual(
		result.sources.map(s => s.url),
		["https://example.com/a", "https://example.com/d", "https://example.com/b"],
	);
});

test("gap rounds: overlapping URLs dedupe, previous draft reaches the rewrite", async () => {
	const gapHits: Hit[] = [
		{ title: "Delta (new)", url: "https://example.com/d", snippet: "" },
		{ title: "Alpha (overlap)", url: "https://example.com/a", snippet: "" },
	];
	const core = stubCore(HITS, {
		"https://example.com/a": "content of a",
		"https://example.com/b": "content of b",
		"https://example.com/c": "content of c",
		"https://example.com/d": "content of d",
	}, {
		webSearch: params => {
			const queries = (params as { queries?: string[] }).queries ?? [];
			const isGap = !queries.includes("q1");
			const results = isGap ? gapHits : HITS;
			return {
					content: [{ type: "text", text: "searched" }],
				details: {},
				structuredContent: { queries: queries.map(query => ({ query, answer: "", error: null, results })) },
			};
		},
	});
	// deep mode, followUps default on: 2 gap rounds
	const ctx = scriptedContext([
		'{"subtopics":[{"topic":"t","queries":["q1"]}]}',
		"First draft [1].",
		'{"queries":["gap query"]}',
		"Second draft merging [4].",
		'{"queries":[]}', // second gap round: nothing left
	]);
	const result = await runResearch(
		{ question: "Q?", mode: "deep", factCheck: "off" },
		ctx,
		undefined,
		() => {},
		core,
	);

	assert.equal(result.meta.rounds, 2);
	assert.equal(result.meta.pagesFetched, 4, "one new page added, overlap skipped");
	// every URL appears exactly once in the sources
	const urls = result.sources.map(s => s.url);
	assert.equal(new Set(urls).size, urls.length, "no duplicate sources");

	// the rewrite prompt carries the previous draft text
	const rewritePrompt = ctx.prompts.find(p => p.includes("PREVIOUS DRAFT"));
	assert.ok(rewritePrompt, "previous draft forwarded to rewrite");
	assert.ok(rewritePrompt.includes("First draft [1]."));
	// and the corpus includes the new page
	assert.ok(rewritePrompt.includes("content of d"), "new evidence in corpus");
	// even allocation: all four pages present in the rewrite prompt
	for (const content of ["content of a", "content of b", "content of c", "content of d"]) {
		assert.ok(rewritePrompt.includes(content), `${content} kept in corpus`);
	}
	assert.match(result.report, /Second draft/);
});

test("valid JSON with a wrong shape is rejected by plan validation", async () => {
	const ctx = scriptedContext(["{\"subtopics\": \"nope\"}"]);
	await assert.rejects(
		runResearch({ question: "Q?" }, ctx, undefined, () => {}, stubCore(HITS, {})),
		/Planner returned no subtopics array/,
	);
});

test("garbage plan reply fails at JSON parsing", async () => {
	const ctx = scriptedContext(["I will not produce JSON, sorry {oops"]);
	await assert.rejects(
		runResearch({ question: "Q?" }, ctx, undefined, () => {}, stubCore(HITS, {})),
		/Could not parse JSON/,
	);
});

test("a malformed queries field is normalized, not searched character-by-character", async () => {
	const core = stubCore(HITS, { "https://example.com/a": "a" });
	const ctx = scriptedContext([
		'{"subtopics":[{"topic":"t","queries":"react"}]}', // string, not array
		"Draft [1].",
	]);
	const result = await runResearch(
		{ question: "Q?", mode: "instant", factCheck: "off" },
		ctx,
		undefined,
		() => {},
		core,
	);
	assert.deepEqual(result.meta.queries, ["react"]);
});

test("search isError surfaces as a failure", async () => {
	const core = stubCore([], {}, {
		webSearch: () => ({
			content: [{ type: "text", text: "Error: no search provider is configured" }],
			details: { error: "no search provider is configured" },
			isError: true,
			structuredContent: { queries: [] },
		}),
	});
	const ctx = scriptedContext(['{"subtopics":[{"topic":"t","queries":["q"]}]}']);
	await assert.rejects(
		runResearch({ question: "Q?" }, ctx, undefined, () => {}, core),
		/Search failed: .*no search provider/,
	);
});

test("failed fact-check is visible, never a verdict from an error payload", async () => {
	const core = stubCore(HITS, {
		"https://example.com/a": "a",
		"https://example.com/b": "b",
		"https://example.com/c": "c",
	}, {
		sourceCheck: () => ({
			content: [{ type: "text", text: "Error: every source_check search failed for this claim" }],
			details: { error: "all searches failed" },
			isError: true,
		}),
	});
	const ctx = scriptedContext([
		'{"subtopics":[{"topic":"t","queries":["q"]}]}',
		"Draft [1].",
		'{"claims":["Claim A"]}',
	]);
	const result = await runResearch(
		{ question: "Q?", mode: "quick", factCheck: "on", followUps: "off" },
		ctx,
		undefined,
		() => {},
		core,
	);
	assert.equal(result.factChecks.length, 1);
	assert.equal(result.factChecks[0].verdict, "check failed");
	assert.match(result.report, /check failed/);
});

test("invalid verdict strings degrade to unverifiable, not unchecked", async () => {
	const core = stubCore(HITS, {
		"https://example.com/a": "a",
		"https://example.com/b": "b",
		"https://example.com/c": "c",
	});
	const ctx = scriptedContext([
		'{"subtopics":[{"topic":"t","queries":["q"]}]}',
		"Draft [1].",
		'{"claims":["Claim A"]}',
		'{"verdict":"SUPER DUPER TRUE","evidence":"trust me"}',
	]);
	const result = await runResearch(
		{ question: "Q?", mode: "quick", factCheck: "on", followUps: "off" },
		ctx,
		undefined,
		() => {},
		core,
	);
	assert.equal(result.factChecks[0].verdict, "unverifiable");
});

test("instant run: one search, one draft, no fact-check", async () => {
	const ctx = scriptedContext([
		'{"subtopics":[{"topic":"t","queries":["q"]}]}',
		"Short answer with [1].",
	]);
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

test("zero-passage fact-check yields unverifiable, not a verdict from formatted emptiness", async () => {
	const core = stubCore(HITS, {
		"https://example.com/a": "a",
		"https://example.com/b": "b",
		"https://example.com/c": "c",
	}, {
		sourceCheck: () => ({
			content: [{ type: "text", text: "Source check for the claim; no passages were found." }],
			details: { passageCount: 0 },
			// deliberately NOT an error result, with nonempty formatted text
		}),
	});
	const ctx = scriptedContext([
		'{"subtopics":[{"topic":"t","queries":["q"]}]}',
		"Draft [1].",
		'{"claims":["Claim A"]}',
	]);
	const result = await runResearch(
		{ question: "Q?", mode: "quick", factCheck: "on", followUps: "off" },
		ctx,
		undefined,
		() => {},
		core,
	);
	assert.equal(result.factChecks[0].verdict, "unverifiable");
	// no verdict prompt was needed — nothing to judge
	assert.ok(!ctx.prompts.some(p => p.includes("PASSAGES:")), "no verdict call without passages");
});

test("a failed gap rewrite keeps the previous draft and does not commit the new pages", async () => {
	const gapHits: Hit[] = [{ title: "Delta (new)", url: "https://example.com/d", snippet: "" }];
	const core = stubCore(HITS, {
		"https://example.com/a": "content of a",
		"https://example.com/b": "content of b",
		"https://example.com/c": "content of c",
		"https://example.com/d": "content of d",
	}, {
		webSearch: params => {
			const queries = (params as { queries?: string[] }).queries ?? [];
			const isGap = !queries.includes("q1");
			const results = isGap ? gapHits : HITS;
			return {
				content: [{ type: "text", text: "searched" }],
				details: {},
				structuredContent: { queries: queries.map(query => ({ query, answer: "", error: null, results })) },
			};
		},
	});
	// The scripted model has no reply for the gap rewrite, so the rewrite
	// throws — the run must keep the draft, drop the staged pages, and note it.
	const ctx = scriptedContext([
		'{"subtopics":[{"topic":"t","queries":["q1"]}]}',
		"Good draft [1].",
		'{"queries":["gap query"]}',
	]);
	const result = await runResearch(
		{ question: "Q?", mode: "standard", factCheck: "off" },
		ctx,
		undefined,
		() => {},
		core,
	);
	assert.equal(result.meta.pagesFetched, 3, "staged gap pages not committed");
	assert.equal(result.meta.rounds, 1);
	assert.match(result.report, /Good draft \[1\]/);
	assert.ok(result.notes.some(n => n.includes("Follow-up rewrite failed")), "failure noted");
	assert.ok(!result.sources.some(s => s.url.includes("example.com/d")), "new page not in sources");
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

test("gap planning failure keeps the draft and records a note", async () => {
	const core = stubCore(HITS, {
		"https://example.com/a": "a",
		"https://example.com/b": "b",
		"https://example.com/c": "c",
	});
	const ctx = scriptedContext([
		'{"subtopics":[{"topic":"t","queries":["q1"]}]}',
		"Only draft [1].",
		"no json at all, the model rambled", // findGaps parse failure
	]);
	const result = await runResearch(
		{ question: "Q?", mode: "standard", factCheck: "off" },
		ctx,
		undefined,
		() => {},
		core,
	);
	assert.equal(result.meta.rounds, 1);
	assert.match(result.report, /Only draft \[1\]/);
	assert.ok(result.notes.some(n => n.includes("Follow-up planning failed")), "note recorded");
	assert.match(result.report, /## Run notes/);
});
