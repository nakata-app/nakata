#!/usr/bin/env bun
// Smoke test: WebSearch's DuckDuckGo HTML result parser (parseResults), a
// clean-room regex parser (the brittle part of the feature), previously untested.
// Hermetic: a fixed HTML fixture, no network. parseResults exported for testing.

import { parseResults } from "../src/tools/web-search.ts";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean): void {
	if (cond) {
		pass++;
		console.error(`  ok   ${name}`);
	} else {
		fail++;
		console.error(`  FAIL ${name}`);
	}
}

// Representative DDG HTML (2 result blocks): a uddg-wrapped href with &rut tail,
// a <b> tag in the title, and an &amp; entity in the second href.
const HTML = `
<div class="result results_links results_links_deep web-result">
  <h2 class="result__title">
    <a rel="nofollow" class="result__a" href="/l/?uddg=https%3A%2F%2Fexample.com%2Ffoo&rut=abc">Example <b>Foo</b></a>
  </h2>
  <div class="result__snippet">A snippet about foo.</div>
</div>
<div class="result results_links web-result">
  <h2 class="result__title">
    <a rel="nofollow" class="result__a" href="/l/?uddg=https%3A%2F%2Fexample.org%2Fbar&amp;rut=x">Bar Title</a>
  </h2>
  <div class="result__snippet">Bar snippet here.</div>
</div>`;

function main(): void {
	const r = parseResults(HTML, 10);
	check("parses both result blocks", r.length === 2);
	check("decodes the uddg-wrapped real URL", r[0]?.url === "https://example.com/foo");
	check("strips HTML tags from the title", r[0]?.title === "Example Foo");
	check("extracts the snippet", r[0]?.snippet.includes("snippet about foo"));
	check("decodes an &amp; entity in the href before extracting uddg", r[1]?.url === "https://example.org/bar");
	check("second result title parsed", r[1]?.title === "Bar Title");

	// maxResults cap
	check("respects maxResults", parseResults(HTML, 1).length === 1);

	// no results -> empty (not an error/throw)
	check("non-matching HTML yields zero results", parseResults("<html><body>nothing here</body></html>", 10).length === 0);

	console.error(`\nsmoke-websearch: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
