// Run archive: every completed research run is saved as JSON under
// ~/.pi/agent/pi-web-research/runs/ and appended to index.jsonl, so past
// research can be re-read or searched offline later.

import { mkdirSync, appendFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ResearchResult } from "./pipeline.ts";

export function runsDir(): string {
	return join(homedir(), ".pi", "agent", "pi-web-research", "runs");
}

export interface SavedRun {
	id: string;
	savedAt: string;
	question: string;
	mode: string;
	model: string;
	report: string;
	sources: Array<{ n: number; title: string; url: string }>;
	factChecks: Array<{ claim: string; verdict: string; evidence: string }>;
	meta: ResearchResult["meta"];
}

/** Save a run; returns the JSON file path. Throws on filesystem errors. */
export function saveRun(result: ResearchResult, dir: string = runsDir()): string {
	mkdirSync(dir, { recursive: true });
	// Millisecond timestamps alone collide across concurrent pi processes;
	// a random suffix keeps the ID collision-resistant.
	const id = `${new Date().toISOString().replace(/[:.]/g, "-")}-${randomBytes(4).toString("hex")}`;
	const record: SavedRun = {
		id,
		savedAt: new Date().toISOString(),
		question: result.question,
		mode: result.meta.mode,
		model: result.meta.model,
		report: result.report,
		sources: result.sources,
		factChecks: result.factChecks,
		meta: result.meta,
	};
	const filePath = join(dir, `${id}.json`);
	writeFileSync(filePath, JSON.stringify(record, null, "\t") + "\n", "utf8");
	appendFileSync(join(dir, "index.jsonl"), JSON.stringify({ id, savedAt: record.savedAt, question: record.question, mode: record.mode, file: `${id}.json` }) + "\n", "utf8");
	return filePath;
}
