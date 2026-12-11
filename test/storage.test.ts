import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveRun } from "../src/storage.ts";

const RESULT = {
	question: "Test question?",
	report: "Report body",
	sources: [{ n: 1, title: "S", url: "https://example.com" }],
	factChecks: [],
	meta: {
		mode: "standard" as const,
		model: "p/m",
		subtopics: ["t"],
		queries: ["q"],
		pagesFetched: 1,
		pagesFailed: 0,
		rounds: 1,
	},
};

test("saveRun writes a JSON file and appends to index.jsonl", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-web-research-"));
	try {
		const path = saveRun(RESULT as never, dir);
		const files = readdirSync(dir).sort();
		assert.ok(files.includes("index.jsonl"), "index.jsonl written");
		assert.equal(files.filter(f => f.endsWith(".json")).length, 1, "one run JSON");

		const record = JSON.parse(readFileSync(path, "utf8"));
		assert.equal(record.question, "Test question?");
		assert.equal(record.report, "Report body");

		const indexLine = JSON.parse(readFileSync(join(dir, "index.jsonl"), "utf8"));
		assert.equal(indexLine.question, "Test question?");
		assert.equal(indexLine.file, record.id + ".json");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
