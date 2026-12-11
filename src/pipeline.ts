// The research pipeline: plan → search → fetch → synthesize → gap round →
// fact-check → cited report. Search and fetch go through pi-web-access's
// standalone web tool core, so every provider, key, and cache pi-web-access
// is configured with works here unchanged.

import { createStandaloneWebToolCore, type StandaloneWebToolCore } from "pi-web-access/web-tool-core.ts";
import type { RecencyFilter } from "pi-web-access/source-check.ts";
import type { LlmContext } from "./llm.ts";
import { completeText, parseJson, resolveModel } from "./llm.ts";

export { createStandaloneWebToolCore };
export type { StandaloneWebToolCore };

export type ResearchMode = "quick" | "standard" | "deep" | "instant";

export interface ResearchParams {
	question: string;
	mode?: ResearchMode;
	model?: string;
	/** Cap on distinct pages read across the whole run, gap rounds included. */
	maxPages?: number;
	numResults?: number;
	/** Research only these sites. Passed to the search provider (which may
	 * ignore it) and enforced on every page we actually read. */
	domains?: string[];
	recencyFilter?: RecencyFilter;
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
	verdict: "supported" | "contradicted" | "unverifiable" | "check failed";
	evidence: string;
}

export interface ResearchResult {
	question: string;
	report: string;
	sources: SourceRef[];
	factChecks: FactVerdict[];
	notes: string[];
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
const PREVIOUS_DRAFT_CHARS = 20_000;
/** Minimum chars per page kept when the synthesis budget is spread evenly. */
const MIN_CHARS_PER_PAGE = 1500;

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

/** Validate and normalize a planner reply: string topics, non-empty string
 * queries, deduplicated. Throws when nothing usable remains. */
function normalizePlan(raw: unknown, budget: { subtopics: number; queriesPerTopic: number }): { topics: string[]; queries: string[]; owners: Map<string, string> } {
	const parsed = raw as Plan | null;
	if (!parsed || !Array.isArray(parsed.subtopics)) {
		throw new Error("Planner returned no subtopics array");
	}
	const topics: string[] = [];
	const queries: string[] = [];
	const owners = new Map<string, string>();
	for (const st of parsed.subtopics.slice(0, budget.subtopics)) {
		const topic = typeof st?.topic === "string" && st.topic.trim() ? st.topic.trim() : `Subtopic ${topics.length + 1}`;
		const rawQueries = Array.isArray(st?.queries)
			? st.queries
			: typeof st?.queries === "string"
				? [st.queries]
				: [];
		let added = 0;
		for (const q of rawQueries) {
			if (added >= budget.queriesPerTopic) break;
			if (typeof q !== "string") continue;
			const query = q.trim();
			if (!query || owners.has(query)) continue;
			queries.push(query);
			owners.set(query, topic);
			added++;
		}
		if (added > 0 || typeof st?.topic === "string") topics.push(topic);
	}
	if (queries.length === 0) throw new Error("Planner returned no usable queries");
	return { topics, queries, owners };
}

/** Canonical form for page identity across rounds: hash stripped, trailing
 * slash dropped, host lowercased. */
function canonicalUrl(raw: string): string | undefined {
	try {
		const url = new URL(raw);
		if (!/^https?:$/.test(url.protocol)) return undefined;
		url.hash = "";
		if (url.pathname.length > 1 && url.pathname.endsWith("/")) url.pathname = url.pathname.slice(0, -1);
		return url.href;
	} catch {
		return undefined;
	}
}

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content.filter(c => c.type === "text").map(c => c.text ?? "").join(" ").trim();
}

interface SearchStructured {
	queries: Array<{ query: string; results: Array<{ title: string; url: string; snippet: string }> }>;
}

interface FetchStructured {
	urls: Array<{ url: string; title: string; content: string; error: string | null }>;
}

/** Whether a URL is allowed by the domain filter (empty filter allows all). */
function domainAllowed(url: string, domains: string[] | undefined): boolean {
	if (!domains || domains.length === 0) return true;
	try {
		const host = new URL(url).hostname.toLowerCase();
		return domains.some(d => {
			const wanted = d.toLowerCase().replace(/^\*\./, "").replace(/^\./, "");
			return host === wanted || host.endsWith("." + wanted);
		});
	} catch {
		return false;
	}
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

	const maxPages = params.maxPages !== undefined ? Math.max(1, Math.floor(params.maxPages)) : budget.pages;
	const numResults = params.numResults !== undefined ? Math.max(1, Math.min(25, Math.floor(params.numResults))) : 8;
	const notes: string[] = [];

	// 1. Plan
	progress(`Planning ${budget.subtopics} subtopic${budget.subtopics === 1 ? "" : "s"} for: ${params.question}`);
	const plan = normalizePlan(
		parseJson(await completeText(ctx, model, planPrompt(params.question, mode, budget), { signal })),
		budget,
	);
	const { topics, queries } = plan;

	// 2. Search
	progress(`Searching ${queries.length} quer${queries.length === 1 ? "y" : "ies"} via pi-web-access`);
	const searchResult = await core.webSearch(
		{
			queries,
			numResults,
			recencyFilter: params.recencyFilter,
			domainFilter: params.domains,
		},
		signal,
	);
	if (signal?.aborted) throw new Error("Aborted");
	if (searchResult.isError) throw new Error(`Search failed: ${textOf(searchResult)}`);
	const search = searchResult.structuredContent as SearchStructured | undefined;

	// Round-robin across queries so one broad query cannot crowd out the
	// others: take hit 0 of every query, then hit 1 of every query, ...
	const perQuery: SearchStructured["queries"] = (search?.queries ?? []).filter(q => Array.isArray(q.results));
	const ranked: Array<{ title: string; url: string; snippet: string; query: string }> = [];
	for (let rank = 0; perQuery.length > 0 && ranked.length < maxPages * 2; rank++) {
		let added = false;
		for (const q of perQuery) {
			const hit = q.results[rank];
			if (!hit) continue;
			ranked.push({ ...hit, query: q.query });
			added = true;
		}
		if (!added) break;
	}
	if (ranked.length === 0) throw new Error("Search returned no results");

	// 3. Fetch top pages: canonical-URL dedupe (the key is for identity only —
	// the original URL is fetched, since /page and /page/ can differ),
	// domain-enforced, capped at maxPages *distinct attempts* across the whole
	// run so failing fetches still consume budget.
	const pages: FetchedPage[] = [];
	const attempted = new Set<string>();
	const selectInto = (
		list: Array<{ title: string; url: string }>,
		max?: number,
	): Array<{ title: string; url: string }> => {
		const chosen: Array<{ title: string; url: string }> = [];
		const limit = Math.min(max ?? maxPages, maxPages - attempted.size);
		for (const hit of list) {
			if (chosen.length >= limit) break;
			const canonical = canonicalUrl(hit.url);
			if (!canonical || attempted.has(canonical)) continue;
			if (!domainAllowed(hit.url, params.domains)) continue;
			attempted.add(canonical);
			chosen.push({ title: hit.title, url: hit.url });
		}
		return chosen;
	};
	const absorbFetched = (fetched: FetchStructured | undefined, expected: Array<{ title: string; url: string }>): { added: FetchedPage[]; failed: number } => {
		const added: FetchedPage[] = [];
		let failed = 0;
		for (const u of fetched?.urls ?? []) {
			// A redirect may land outside the domain filter; enforce on the
			// URL the fetch actually reports as the page's address too.
			if (!domainAllowed(u.url, params.domains)) {
				failed++;
				continue;
			}
			if (u.error || !u.content?.trim()) {
				failed++;
				continue;
			}
			const title = u.title?.trim() || expected.find(p => p.url === u.url)?.title || u.url;
			added.push({ title, url: u.url, content: u.content.slice(0, PAGE_CONTENT_CHARS) });
		}
		return { added, failed };
	};

	const toFetch = selectInto(ranked);
	progress(`Reading ${toFetch.length} pages`);
	const fetchResult = await core.fetchContent({ urls: toFetch.map(p => p.url), mode: "readable" }, signal);
	if (signal?.aborted) throw new Error("Aborted");
	if (fetchResult.isError && !(fetchResult.structuredContent as FetchStructured | undefined)?.urls?.length) {
		throw new Error(`Fetching pages failed: ${textOf(fetchResult)}`);
	}
	const fetch = fetchResult.structuredContent as FetchStructured | undefined;
	let failed = 0;
	for (const u of fetch?.urls ?? []) {
		if (!domainAllowed(u.url, params.domains)) {
			failed++;
			continue;
		}
		if (u.error || !u.content?.trim()) {
			failed++;
			continue;
		}
		const title = u.title?.trim() || toFetch.find(p => p.url === u.url)?.title || u.url;
		pages.push({ title, url: u.url, content: u.content.slice(0, PAGE_CONTENT_CHARS) });
	}
	if (pages.length === 0) throw new Error(`All ${failed} fetched pages failed to yield content${fetchResult.isError ? `: ${textOf(fetchResult)}` : ""}`);

	// 4. Synthesize, then up to `gapRounds` follow-up search+read rounds that
	// merge new evidence into a rewrite.
	let report = await synthesize(ctx, model, params.question, pages, topics, { signal });
	let rounds = 1;

	if (params.followUps !== "off" && budget.gapRounds > 0) {
		for (let round = 0; round < budget.gapRounds; round++) {
			if (signal?.aborted) throw new Error("Aborted");
			let gaps: string[] = [];
			try {
				gaps = await findGaps(ctx, model, params.question, report, { signal });
			} catch (err) {
				if (signal?.aborted) throw new Error("Aborted");
				notes.push(`Follow-up planning failed (${err instanceof Error ? err.message : String(err)}); kept the previous draft.`);
				break;
			}
			if (gaps.length === 0) break;
			if (attempted.size >= maxPages) break;

			progress(`Follow-up round ${round + 1}: ${gaps.join(", ")}`);
			const gapResult = await core.webSearch(
				{ queries: gaps, numResults: 4, recencyFilter: params.recencyFilter, domainFilter: params.domains },
				signal,
			);
			if (signal?.aborted) throw new Error("Aborted");
			if (gapResult.isError) {
				notes.push(`Follow-up search failed: ${textOf(gapResult)}`);
				continue;
			}
			const gapSearch = gapResult.structuredContent as SearchStructured | undefined;
			const gapHits: Array<{ title: string; url: string }> = [];
			for (const q of gapSearch?.queries ?? []) {
				for (const r of q.results ?? []) {
					gapHits.push({ title: r.title, url: r.url });
				}
			}
			const gapToFetch = selectInto(gapHits, 3);
			if (gapToFetch.length === 0) continue;

			const gapFetch = await core.fetchContent({ urls: gapToFetch.map(p => p.url), mode: "readable" }, signal);
			if (signal?.aborted) throw new Error("Aborted");
			const { added: newPages, failed: gapFailed } = absorbFetched(
				gapFetch.structuredContent as FetchStructured | undefined,
				gapToFetch,
			);
			failed += gapFailed;
			// No new readable evidence: a rewrite with nothing new to merge is
			// a wasted model call that can only degrade the draft.
			if (newPages.length === 0) continue;

			// Stage the new pages: they are committed to `pages` (and thus to
			// the source list) only if the rewrite that cites them succeeds.
			const combinedPages = [...pages, ...newPages];
			try {
				report = await synthesize(ctx, model, params.question, combinedPages, topics, { signal, previousDraft: report });
				pages.push(...newPages);
				rounds++;
			} catch (err) {
				if (signal?.aborted) throw new Error("Aborted");
				notes.push(`Follow-up rewrite failed (${err instanceof Error ? err.message : String(err)}); kept the previous draft.`);
				break;
			}
		}
	}

	// 5. Fact-check the report's load-bearing claims against fresh searches.
	let factChecks: FactVerdict[] = [];
	if (params.factCheck !== "off" && budget.factCheckClaims > 0 && !signal?.aborted) {
		progress(`Fact-checking up to ${budget.factCheckClaims} claims`);
		factChecks = await factCheck(ctx, model, core, params.question, report, budget.factCheckClaims, params, { signal, progress, notes });
	}

	// 6. Assemble final report. Every page in `pages` was available to the
	// final synthesis (the corpus is spread evenly across exactly these), so
	// the numbered source list matches what the model saw.
	const sources: SourceRef[] = pages.map((p, i) => ({ n: i + 1, title: p.title, url: p.url }));
	let final = report;
	if (factChecks.length > 0) {
		final += "\n\n## Fact-check notes\n";
		for (const fc of factChecks) {
			final += `\n- **${fc.claim}** — ${fc.verdict}. ${fc.evidence}\n`;
		}
	}
	if (notes.length > 0) {
		final += "\n## Run notes\n";
		for (const n of notes) final += `\n- ${n}\n`;
	}
	final += `\n\n## Sources\n`;
	for (const s of sources) final += `${s.n}. [${s.title}](${s.url})\n`;

	return {
		question: params.question,
		report: final,
		sources,
		factChecks,
		notes,
		meta: {
			mode,
			model: `${model.provider}/${model.id}`,
			subtopics: topics,
			queries,
			pagesFetched: pages.length,
			pagesFailed: failed,
			rounds,
		},
	};
}

/** Build the synthesis corpus: every page is included, its content trimmed to
 * an even share of the input budget so late pages (gap-round evidence) are
 * never silently dropped. */
function buildCorpus(pages: FetchedPage[]): string {
	const perPage = Math.max(MIN_CHARS_PER_PAGE, Math.floor(SYNTHESIS_INPUT_CHARS / Math.max(1, pages.length)));
	let corpus = "";
	for (const [i, page] of pages.entries()) {
		const content = page.content.length > perPage ? page.content.slice(0, perPage) : page.content;
		corpus += `### [${i + 1}] ${page.title}\nURL: ${page.url}\n\n${content}\n\n`;
	}
	return corpus;
}

async function synthesize(
	ctx: LlmContext,
	model: any,
	question: string,
	pages: FetchedPage[],
	topics: string[],
	options: { signal?: AbortSignal; previousDraft?: string },
): Promise<string> {
	const corpus = buildCorpus(pages);
	const previous = options.previousDraft
		? `\nPREVIOUS DRAFT (rewrite this, merging the new evidence):\n\n${options.previousDraft.slice(0, PREVIOUS_DRAFT_CHARS)}\n`
		: "";
	const instruction = options.previousDraft
		? `New sources have been added to the set below. Rewrite the previous draft, merging anything the new sources add, correcting anything they contradict, and keeping what they do not touch. Source numbers are the positions in SOURCES below.`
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
${previous}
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
	const parsed = parseJson<{ queries?: unknown }>(await completeText(ctx, model, prompt, { signal: options.signal }));
	if (!Array.isArray(parsed.queries)) throw new Error("reply had no queries array");
	return parsed.queries.filter(q => typeof q === "string" && q.trim()).map(q => (q as string).trim()).slice(0, 2);
}

const VERDICTS = new Set(["supported", "contradicted", "unverifiable"]);

async function factCheck(
	ctx: LlmContext,
	model: any,
	core: StandaloneWebToolCore,
	question: string,
	report: string,
	maxClaims: number,
	params: ResearchParams,
	options: { signal?: AbortSignal; progress: Progress; notes: string[] },
): Promise<FactVerdict[]> {
	let claims: string[] = [];
	try {
		const extractPrompt = `From this research report, list the ${maxClaims} most load-bearing, checkable factual claims (numbers, dates, named events, attributions). Skip opinions, generalities, and predictions.

REPORT:
${report.slice(0, 20_000)}

Reply with ONLY this JSON, no prose:
{"claims":["..."]}`;
		const parsed = parseJson<{ claims?: unknown }>(await completeText(ctx, model, extractPrompt, { signal: options.signal }));
		if (!Array.isArray(parsed.claims)) throw new Error("reply had no claims array");
		claims = parsed.claims
			.filter(c => typeof c === "string" && c.trim())
			.map(c => (c as string).trim())
			.slice(0, maxClaims);
	} catch (err) {
		if (options.signal?.aborted) throw new Error("Aborted");
		options.notes.push(`Claim extraction failed (${err instanceof Error ? err.message : String(err)}); skipped fact-checking.`);
		return [];
	}
	if (claims.length === 0) return [];

	const verdicts: FactVerdict[] = [];
	for (const claim of claims) {
		if (options.signal?.aborted) throw new Error("Aborted");
		options.progress(`Checking claim: ${claim.slice(0, 80)}`);
		try {
			const check = await core.sourceCheck(
				{
					claim,
					numResults: 4,
					fetchContent: true,
					recencyFilter: params.recencyFilter,
					domainFilter: params.domains,
				},
				options.signal,
			);
			if (options.signal?.aborted) throw new Error("Aborted");
			if (check.isError) {
				verdicts.push({ claim, verdict: "check failed", evidence: `the evidence search returned an error: ${textOf(check).slice(0, 200)}` });
				continue;
			}
			// The core formats a nonempty result even when every query came
			// back empty; passageCount is the truth. Fall back to text only when
			// the core did not report a count.
			const details = check.details as { passageCount?: unknown };
			const passageCount = typeof details.passageCount === "number" ? details.passageCount : undefined;
			const checkText = textOf(check);
			if (passageCount === 0 || (passageCount === undefined && !checkText.trim())) {
				verdicts.push({ claim, verdict: "unverifiable", evidence: "the evidence search returned no passages" });
				continue;
			}
			const verdictPrompt = `A web search gathered passages about this claim. Judge the claim: supported, contradicted, or unverifiable from these passages. Quote or name the decisive passage briefly.

CLAIM: ${claim}

PASSAGES:
${checkText.slice(0, 12_000)}

Reply with ONLY this JSON, no prose:
{"verdict":"supported|contradicted|unverifiable","evidence":"one or two sentences"}`;
			const parsed = parseJson<{ verdict?: unknown; evidence?: unknown }>(
				await completeText(ctx, model, verdictPrompt, { signal: options.signal }),
			);
			const verdict = typeof parsed.verdict === "string" ? parsed.verdict.toLowerCase() : "";
			verdicts.push({
				claim,
				verdict: VERDICTS.has(verdict) ? (verdict as FactVerdict["verdict"]) : "unverifiable",
				evidence: typeof parsed.evidence === "string" ? parsed.evidence : "",
			});
		} catch (err) {
			if (options.signal?.aborted) throw new Error("Aborted");
			verdicts.push({ claim, verdict: "check failed", evidence: err instanceof Error ? err.message : String(err) });
		}
	}
	return verdicts;
}
