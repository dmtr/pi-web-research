import { test } from "node:test";
import assert from "node:assert/strict";
import { WebResearchParameters } from "../src/index.ts";

test("only `question` is required; every other parameter is optional", () => {
	// TypeBox marks every property not wrapped in Type.Optional as required;
	// the pipeline defaults must therefore not be required.
	const required = WebResearchParameters.required ?? [];
	assert.deepEqual([...required].sort(), ["question"]);
});

test("enum parameters advertise their values", () => {
	assert.deepEqual(WebResearchParameters.properties.mode.enum, ["quick", "standard", "deep", "instant"]);
	assert.deepEqual(WebResearchParameters.properties.recencyFilter.enum, ["day", "week", "month", "year"]);
	assert.deepEqual(WebResearchParameters.properties.followUps.enum, ["on", "off"]);
	assert.deepEqual(WebResearchParameters.properties.factCheck.enum, ["on", "off"]);
});

test("recencyFilter is optional so historical questions are expressible", () => {
	assert.equal(WebResearchParameters.required?.includes("recencyFilter"), false);
});
