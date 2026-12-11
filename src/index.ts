// pi-web-research: an in-process deep research tool for Pi.
//
// Registers `web_research`, which plans subtopics with the session's own
// model, searches and fetches pages through pi-web-access's standalone web
// tool core (every configured provider works unchanged), synthesizes a cited
// report, runs optional gap-filling and fact-check rounds, and archives every
// run under ~/.pi/agent/pi-web-research/runs/.

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { StringEnum } from "@earendil-works/pi-ai";
import {
	runResearch,
	createStandaloneWebToolCore,
	type ResearchMode,
	type ResearchParams,
	type StandaloneWebToolCore,
} from "./pipeline.ts";
import { saveRun } from "./storage.ts";

/** Tool parameter schema. Only `question` is required; every other field has
 * a pipeline default, so the enums must be Type.Optional or TypeBox marks
 * them required and pi rejects question-only calls before the tool runs. */
export const WebResearchParameters = Type.Object({
	question: Type.String({ description: "The research question, as the user means it, with its constraints (dates, region, versions, budget)." }),
	mode: Type.Optional(
		StringEnum(["quick", "standard", "deep", "instant"] as const, {
			description:
				'How wide and deep the research goes. Instant is one search and one answer from the pages it finds, not fact-checked. Default: "standard".',
		}),
	),
	model: Type.Optional(Type.String({ description: 'Model to run the pipeline on, as "provider/id"; default is the session model.' })),
	maxPages: Type.Optional(
		Type.Number({ description: "Cap on distinct pages read across the whole run, follow-up rounds included. Default depends on mode (3-12)." }),
	),
	numResults: Type.Optional(Type.Number({ description: "Search results per query. Default 8." })),
	domains: Type.Optional(
		Type.Array(Type.String(), {
			description:
				'Research only these sites, e.g. ["go.dev", "pkg.go.dev"]. Passed to the search provider (some ignore it) and enforced on every page actually read.',
		}),
	),
	recencyFilter: Type.Optional(
		StringEnum(["day", "week", "month", "year"] as const, {
			description: "Restrict results by publication recency. Omit for no restriction (historical questions need this).",
		}),
	),
	followUps: Type.Optional(
		StringEnum(["on", "off"] as const, {
			description: "After the planned searches, up to two more rounds for what the findings leave open. Default on; off in instant.",
		}),
	),
	factCheck: Type.Optional(
		StringEnum(["on", "off"] as const, {
			description: "Verify the report's load-bearing claims against fresh searches. Default on; off in instant.",
		}),
	),
});

// TypeBox Static over the pi-schema StringEnum fields degrades to
// `unknown`, so the handler types them as unknown and casts once — the
// registered schema already constrains the values at runtime.
type WebResearchParams = {
	question: string;
	mode?: unknown;
	model?: unknown;
	maxPages?: unknown;
	numResults?: unknown;
	domains?: unknown;
	recencyFilter?: unknown;
	followUps?: unknown;
	factCheck?: unknown;
	[x: string]: unknown;
};

interface ResearchDetails extends Record<string, unknown> {
	question: string;
	mode: ResearchMode;
	model: string;
	subtopics: string[];
	queries: string[];
	pagesFetched: number;
	pagesFailed: number;
	rounds: number;
	notes: string[];
	factChecks: Array<{ claim: string; verdict: string; evidence: string }>;
	sources: Array<{ n: number; title: string; url: string }>;
	reportPath: string;
	archiveWarning?: string;
}

/** One standalone web tool core for the extension's lifetime: the core's
 * stored-result eviction queue is per instance, so a fresh core per run would
 * leak stored fetch results indefinitely. The tool is sequential, so sharing
 * is safe. */
let sharedCore: StandaloneWebToolCore | undefined;
function getSharedCore(): StandaloneWebToolCore {
	return (sharedCore ??= createStandaloneWebToolCore());
}

export default function webResearchExtension(pi: ExtensionAPI): void {
	pi.registerTool({
		name: "web_research",
		label: "Web Research",
		description:
			"Research a question across the web and return a cited report: plans subtopics, runs the searches in parallel, reads the pages, synthesizes a report with inline citations, then fact-checks its load-bearing claims. Takes minutes and spends model requests; run once per question, not as a quick lookup. Use when the user asks to research or investigate a topic, compare options with sources, or wants a sourced answer that needs many web pages.",
		promptSnippet: "web_research: plans, searches, reads pages, and writes a fact-checked cited report (minutes per run).",
		parameters: WebResearchParameters,
		// A whole research run is one long operation; keep concurrent runs out.
		executionMode: "sequential",
		async execute(toolCallId, params: WebResearchParams, signal, onUpdate, ctx) {
			const progress = (text: string) => {
				onUpdate?.({
					content: [{ type: "text", text }],
					details: { stage: text } satisfies Record<string, unknown>,
				});
			};

			const researchParams: ResearchParams = {
				question: String(params.question),
				mode: params.mode as ResearchMode | undefined,
				model: params.model as string | undefined,
				maxPages: params.maxPages as number | undefined,
				numResults: params.numResults as number | undefined,
				domains: params.domains as string[] | undefined,
				recencyFilter: params.recencyFilter as ResearchParams["recencyFilter"],
				followUps: params.followUps as "on" | "off" | undefined,
				factCheck: params.factCheck as "on" | "off" | undefined,
			};

			const result = await runResearch(researchParams, ctx, signal, progress, getSharedCore());

			let reportPath = "";
			let archiveWarning: string | undefined;
			try {
				reportPath = saveRun(result);
			} catch (err) {
				archiveWarning = `Could not archive this run: ${err instanceof Error ? err.message : String(err)}`;
				progress(archiveWarning);
			}

			const details: ResearchDetails = {
				question: result.question,
				mode: result.meta.mode,
				model: result.meta.model,
				subtopics: result.meta.subtopics,
				queries: result.meta.queries,
				pagesFetched: result.meta.pagesFetched,
				pagesFailed: result.meta.pagesFailed,
				rounds: result.meta.rounds,
				notes: result.notes,
				factChecks: result.factChecks,
				sources: result.sources,
				reportPath,
				...(archiveWarning ? { archiveWarning } : {}),
			};

			const footer = reportPath ? `\n\n(Archived to ${reportPath})` : archiveWarning ? `\n\n(⚠ ${archiveWarning})` : "";
			return {
				content: [{ type: "text", text: result.report + footer }],
				details,
			};
		},
	});
}
