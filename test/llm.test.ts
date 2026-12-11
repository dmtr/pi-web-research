import { test } from "node:test";
import assert from "node:assert/strict";
import { parseJson } from "../src/llm.ts";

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

test("parseJson reads a top-level array", () => {
	assert.deepEqual(parseJson('["one", "two"]'), ["one", "two"]);
});

test("parseJson throws on garbage", () => {
	assert.throws(() => parseJson("no json here at all"), /Could not parse/);
});
