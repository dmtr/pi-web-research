// The research pipeline: plan → search → fetch → synthesize → gap round →
// fact-check → cited report. Search and fetch go through pi-web-access's
// standalone web tool core, so every provider, key, and cache pi-web-access
// is configured with works here unchanged.

import { createStandaloneWebToolCore, type StandaloneWebToolCore } from "pi-web-access/web-tool-core.ts";
import type { LlmContext } from "./llm.ts";
import { completeText, parseJson, resolveModel } from "./llm.ts";

export type { StandaloneWebToolCore };

export type ResearchMode = "quick" | "standard" | "deep" | "instant";

export interface ResearchParams {
	question: string;
	mode?: ResearchMode;
	model?: string;
	maxPages?: number;
	numResults?: number;
	domains?: string[];
	recencyFilter?: string;
	followUps?: "on" | "off";
	factCheck?: "on" | "off";
}

export interface SourceRef {
	n: number;
	title: string;
	url: string;
}

export interface FetchedPage {
	title: string;
	url: string;
	content: string;
}

export interface FactVerdict {
	claim: string;
	verdict: string;
	evidence: string;
}

export interface ResearchResult {
	question: string;
	report: string;
	sources: SourceRef[];
	factChecks: FactVerdict[];
	meta: {
		mode: ResearchMode;
		model: string;
		subtopics: string[];
		queries: string[];
		pagesFetched: number;
		pagesFailed: number;
		rounds: number;
	};
}

export type Progress = (text: string) => void;

const MODE_BUDGET: Record<ResearchMode, { subtopics: number; queriesPerTopic: number; pages: number; gapRounds: number; factCheckClaims: number }> = {
	instant: { subtopics: 1, queriesPerTopic: 1, pages: 3, gapRounds: 0, factCheckClaims: 0 },
	quick: { subtopics: 2, queriesPerTopic: 1, pages: 5, gapRounds: 0, factCheckClaims: 2 },
	standard: { subtopics: 3, queriesPerTopic: 2, pages: 8, gapRounds: 1, factCheckClaims: 3 },
	deep: { subtopics: 5, queriesPerTopic: 2, pages: 12, gapRounds: 2, factCheckClaims: 5 },
};

const PAGE_CONTENT_CHARS = 6000;
const SYNTHESIS_INPUT_CHARS = 60_000;

interface Plan {
	subtopics: Array<{ topic: string; queries: string[] }>;
}

function planPrompt(question: string, mode: ResearchMode, budget: { subtopics: number; queriesPerTopic: number }): string {
	return `You are planning a web research run. Break the question into ${budget.subtopics} distinct subtopics and give exactly ${budget.queriesPerTopic} web search quer${budget.queriesPerTopic === 1 ? "y" : "ies"} per subtopic.

Rules:
- Queries are short web-search strings (no operators unless essential).
- Cover different facets; do not duplicate the same query across subtopics.
- Prefer queries likely to surface authoritative pages.
- Mode is "${mode}" (lower depth = fewer, broader subtopics).

Question: ${question}

Reply with ONLY this JSON, no prose:
{"subtopics":[{"topic":"...","queries":["...","..."]}]}`;
}

export async function runResearch(
	params: ResearchParams,
	ctx: LlmContext,
	signal: AbortSignal | undefined,
	progress: Progress,
	/** Test seam: the web tool core to search/fetch through. */
	core: StandaloneWebToolCore = createStandaloneWebToolCore(),
): Promise<ResearchResult> {
	const mode = params.mode ?? "standard";
	const budget = MODE_BUDGET[mode];
	const model = resolveModel(ctx, params.model);

	// 1. Plan
	progress(`Planning ${budget.subtopics} subtopic${budget.subtopics === 1 ? "" : "s"} for: ${params.question}`);
	const plan = parseJson<Plan>(
		await completeText(ctx, model, planPrompt(params.question, mode, budget), { signal }),
	);
	const subtopics = (plan.subtopics ?? []).slice(0, budget.subtopics);
	if (subtopics.length === 0) throw new Error("Planner returned no subtopics");
	const queries: string[] = [];
	const queryOwner = new Map<string, string>();
	for (const st of subtopics) {
		for (const q of (st.queries ?? []).slice(0, budget.queriesPerTopic)) {
			if (!queryOwner.has(q)) {
				queries.push(q);
				queryOwner.set(q, st.topic);
			}
		}
	}

	// 2. Search
	progress(`Searching ${queries.length} quer${queries.length === 1 ? "y" : "ies"} via pi-web-access`);
	const searchResult = await core.webSearch(
		{
			queries,
			numResults: params.numResults ?? 8,
			recencyFilter: params.recencyFilter as any,
			domainFilter: params.domains,
		},
		signal,
	);
	if (searchResult.isError) throw new Error(`Search failed: ${textOf(searchResult)}`);
	const search = searchResult.structuredContent as
		| { queries: Array<{ query: string; results: Array<{ title: string; url: string; snippet: string }> }> }
		| undefined;
	const hits: Array<{ title: string; url: string; snippet: string; query: string }> = [];
	for (const q of search?.queries ?? []) {
		for (const r of q.results ?? []) hits.push({ ...r, query: q.query });
	}
	if (hits.length === 0) throw new Error("Search returned no results");

	// 3. Fetch top pages, deduplicated by URL, original ranking order.
	const maxPages = params.maxPages ?? budget.pages;
	const seen = new Set<string>();
	const toFetch: Array<{ title: string; url: string }> = [];
	for (const hit of hits) {
		if (toFetch.length >= maxPages) break;
		let url: URL;
		try {
			url = new URL(hit.url);
		} catch {
			continue;
		}
		if (seen.has(url.href)) continue;
		if (!/^https?:$/.test(url.protocol)) continue;
		seen.add(url.href);
		toFetch.push({ title: hit.title, url: url.href });
	}
	progress(`Reading ${toFetch.length} pages`);
	const fetchResult = await core.fetchContent({ urls: toFetch.map(p => p.url), mode: "readable" }, signal);
	const fetch = fetchResult.structuredContent as
		| { urls: Array<{ url: string; title: string; content: string; error: string | null }> }
		| undefined;
	const pages: FetchedPage[] = [];
	let failed = 0;
	for (const u of fetch?.urls ?? []) {
		if (u.error || !u.content?.trim()) {
			failed++;
			continue;
		}
		const title = u.title?.trim() || toFetch.find(p => p.url === u.url)?.title || u.url;
		pages.push({ title, url: u.url, content: u.content.slice(0, PAGE_CONTENT_CHARS) });
	}
	if (pages.length === 0) throw new Error(`All ${failed} fetched pages failed to yield content`);

	// 4. Synthesize (with up to `gapRounds` follow-up search+read rounds).
	let report = "";
	let rounds = 0;
	report = await synthesize(ctx, model, params.question, pages, subtopics.map(s => s.topic), { signal });
	rounds++;

	if (params.followUps !== "off" && budget.gapRounds > 0) {
		for (let round = 0; round < budget.gapRounds; round++) {
			if (signal?.aborted) throw new Error("Aborted");
			const gaps = await findGaps(ctx, model, params.question, report, { signal });
			if (gaps.length === 0) break;
			progress(`Follow-up round ${round + 1}: ${gaps.join(", ")}`);
			const gapResult = await core.webSearch(
				{ queries: gaps, numResults: 4, recencyFilter: params.recencyFilter as any, domainFilter: params.domains },
				signal,
			);
			const gapSearch = gapResult.structuredContent as
				| { queries: Array<{ query: string; results: Array<{ title: string; url: string; snippet: string }> }> }
				| undefined;
			const gapHits: Array<{ title: string; url: string }> = [];
			const gapSeen = new Set(seen);
			for (const q of gapSearch?.queries ?? []) {
				for (const r of q.results ?? []) {
					if (gapSeen.has(r.url) || gapHits.length >= 3) continue;
					try {
						if (!/^https?:$/.test(new URL(r.url).protocol)) continue;
					} catch {
						continue;
					}
					gapSeen.add(r.url);
					gapHits.push({ title: r.title, url: r.url });
				}
			}
			if (gapHits.length > 0) {
				const gapFetch = await core.fetchContent({ urls: gapHits.map(p => p.url), mode: "readable" }, signal);
				const gapPages = gapFetch.structuredContent as
					| { urls: Array<{ url: string; title: string; content: string; error: string | null }> }
					| undefined;
				for (const u of gapPages?.urls ?? []) {
					if (u.error || !u.content?.trim()) continue;
					pages.push({
						title: u.title?.trim() || u.url,
						url: u.url,
						content: u.content.slice(0, PAGE_CONTENT_CHARS),
					});
				}
				report = await synthesize(ctx, model, params.question, pages, subtopics.map(s => s.topic), { signal, previousDraft: report });
				rounds++;
			}
		}
	}

	// 5. Fact-check the report's load-bearing claims against fresh searches.
	let factChecks: FactVerdict[] = [];
	if (params.factCheck !== "off" && budget.factCheckClaims > 0 && !signal?.aborted) {
		progress(`Fact-checking up to ${budget.factCheckClaims} claims`);
		factChecks = await factCheck(ctx, model, core, params.question, report, budget.factCheckClaims, params, { signal, progress });
	}

	// 6. Assemble final report with numbered source list.
	const sources: SourceRef[] = pages.map((p, i) => ({ n: i + 1, title: p.title, url: p.url }));
	let final = report;
	if (factChecks.length > 0) {
		final += "\n\n## Fact-check notes\n";
		for (const fc of factChecks) {
			final += `\n- **${fc.claim}** — ${fc.verdict}. ${fc.evidence}\n`;
		}
	}
	final += `\n\n## Sources\n`;
	for (const s of sources) final += `${s.n}. [${s.title}](${s.url})\n`;

	return {
		question: params.question,
		report: final,
		sources,
		factChecks,
		meta: {
			mode,
			model: `${model.provider}/${model.id}`,
			subtopics: subtopics.map(s => s.topic),
			queries,
			pagesFetched: pages.length,
			pagesFailed: failed,
			rounds,
		},
	};
}

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content.filter(c => c.type === "text").map(c => c.text ?? "").join(" ").trim();
}

async function synthesize(
	ctx: LlmContext,
	model: any,
	question: string,
	pages: FetchedPage[],
	topics: string[],
	options: { signal?: AbortSignal; previousDraft?: string },
): Promise<string> {
	let corpus = "";
	for (const [i, page] of pages.entries()) {
		corpus += `### [${i + 1}] ${page.title}\nURL: ${page.url}\n\n${page.content}\n\n`;
		if (corpus.length > SYNTHESIS_INPUT_CHARS) {
			corpus = corpus.slice(0, SYNTHESIS_INPUT_CHARS);
			break;
		}
	}
	const instruction = options.previousDraft
		? `You previously drafted a report from earlier sources. New sources have been added. Rewrite the report, merging anything the new sources add, correcting anything they contradict, and keeping what they do not touch.`
		: `Write the report that answers the question from the sources below.`;
	const prompt = `${instruction}

Requirements:
- Answer in markdown with clear sections; be specific and concrete.
- Cite sources inline with bracketed numbers like [1], [3][7] pointing at the source numbers given below. Every non-trivial claim must carry a citation.
- If sources disagree, say so and cite each side.
- Never invent facts or citation numbers; if the sources do not answer something, say what is missing.
- Do not include a source list at the end; it is appended separately.

Research question: ${question}
Planned subtopics: ${topics.join("; ")}

SOURCES:
${corpus}`;
	return completeText(ctx, model, prompt, { signal: options.signal });
}

async function findGaps(
	ctx: LlmContext,
	model: any,
	question: string,
	report: string,
	options: { signal?: AbortSignal },
): Promise<string[]> {
	const prompt = `Here is a research draft. Identify up to 2 specific, important gaps: things the question demands that the draft does not answer, or claims that need one more source. If there are no important gaps, return an empty list.

Research question: ${question}

DRAFT:
${report.slice(0, 20_000)}

Reply with ONLY this JSON, no prose:
{"queries":["..."]}`;
	const parsed = parseJson<{ queries?: string[] }>(await completeText(ctx, model, prompt, { signal: options.signal }));
	return (parsed.queries ?? []).filter(q => typeof q === "string" && q.trim()).slice(0, 2);
}

async function factCheck(
	ctx: LlmContext,
	model: any,
	core: StandaloneWebToolCore,
	question: string,
	report: string,
	maxClaims: number,
	params: ResearchParams,
	options: { signal?: AbortSignal; progress: Progress },
): Promise<FactVerdict[]> {
	const extractPrompt = `From this research report, list the ${maxClaims} most load-bearing, checkable factual claims (numbers, dates, named events, attributions). Skip opinions, generalities, and predictions.

REPORT:
${report.slice(0, 20_000)}

Reply with ONLY this JSON, no prose:
{"claims":["..."]}`;
	const parsed = parseJson<{ claims?: string[] }>(await completeText(ctx, model, extractPrompt, { signal: options.signal }));
	const claims = (parsed.claims ?? []).filter(c => typeof c === "string" && c.trim()).slice(0, maxClaims);

	const verdicts: FactVerdict[] = [];
	for (const claim of claims) {
		if (options.signal?.aborted) break;
		options.progress(`Checking claim: ${claim.slice(0, 80)}`);
		try {
			const check = await core.sourceCheck(
				{
					claim,
					numResults: 4,
					fetchContent: true,
					recencyFilter: params.recencyFilter as any,
					domainFilter: params.domains,
				},
				options.signal,
			);
			const checkText = textOf(check);
			if (!checkText.trim()) continue;
			const verdictPrompt = `A web search gathered passages about this claim. Judge the claim: supported, contradicted, or unverifiable from these passages. Quote or name the decisive passage briefly.

CLAIM: ${claim}

PASSAGES:
${checkText.slice(0, 12_000)}

Reply with ONLY this JSON, no prose:
{"verdict":"supported|contradicted|unverifiable","evidence":"one or two sentences"}`;
			const verdict = parseJson<{ verdict?: string; evidence?: string }>(
				await completeText(ctx, model, verdictPrompt, { signal: options.signal }),
			);
			verdicts.push({
				claim,
				verdict: (verdict.verdict ?? "unverifiable").toLowerCase(),
				evidence: verdict.evidence ?? "",
			});
		} catch (err) {
			if (options.signal?.aborted) throw new Error("Aborted");
			// A single failed check does not sink the run.
		}
	}
	return verdicts;
}
