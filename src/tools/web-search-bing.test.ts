import { describe, expect, test } from "bun:test";
import { bingRealUrl, parseBingResults, parseExaMcpResults } from "./web-search.ts";

const real = "https://havadurumu15gunluk.xyz/havadurumu/90/ankara-hava-durumu-15-gunluk.html";
const b64 = Buffer.from(real).toString("base64").replace(/=+$/, "");
const row = (title: string, snippet: string) =>
	`<li class="b_algo" data-id iid=SERP.1><div class="b_tpcn"><a class="tilk" href="x"></a></div>` +
	`<h2><a target="_blank" href="https://www.bing.com/ck/a?!&amp;&amp;p=abc&amp;u=a1${b64}&amp;ntb=1" h="ID=SERP">${title}</a></h2>` +
	`<div class="b_caption"><p class="b_lineclamp2"><span class="news_dt">14 saat &#246;nce</span>&nbsp;&#0183;&#32;${snippet}</p></div></li>`;

describe("Bing fallback parser", () => {
	test("decodes the real URL from a ck/a redirect", () => {
		expect(bingRealUrl(`https://www.bing.com/ck/a?!&amp;p=1&amp;u=a1${b64}&amp;ntb=1`)).toBe(real);
		expect(bingRealUrl("https://example.com/page")).toBe("https://example.com/page");
	});
	test("parses title, url and snippet from result rows", () => {
		const html = `<ol id="b_results">${row("<strong>Ankara Hava Durumu</strong> 15 G&#252;nl&#252;k", "Ankara hava durumu 15 g&#252;nl&#252;k")}${row("Second", "two")}</ol>`;
		const results = parseBingResults(html, 10);
		expect(results.length).toBe(2);
		expect(results[0]).toEqual({ title: "Ankara Hava Durumu 15 Günlük", url: real, snippet: "14 saat önce · Ankara hava durumu 15 günlük" });
		expect(parseBingResults(html, 1).length).toBe(1);
	});
	test("a page without result rows yields nothing", () => {
		expect(parseBingResults("<html>captcha</html>", 5)).toEqual([]);
	});
});

describe("Exa public MCP fallback parser", () => {
	const sampleText = [
		"Title: Cross Site Scripting Prevention - OWASP Cheat Sheet Series",
		"URL: https://cheatsheetseries.owasp.org/cheatsheets/Cross_Site_Scripting_Prevention_Cheat_Sheet.html",
		"Published: N/A",
		"Author: N/A",
		"Highlights:",
		"## XSS Defense Philosophy",
		"XSS happens when an application puts untrusted data into a page.",
		"",
		"Title: Cross-site scripting (XSS) - MDN",
		"URL: https://developer.mozilla.org/en-US/docs/Web/Security/Attacks/XSS",
		"Highlights:",
		"Cross-site scripting is a security exploit.",
	].join("\n");

	test("parses SSE data frames into SearchResult rows", () => {
		const sse = `event: message\ndata: ${JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			result: { content: [{ type: "text", text: sampleText }] },
		})}\n`;
		const results = parseExaMcpResults(sse, 5);
		expect(results.length).toBe(2);
		expect(results[0]?.title).toBe("Cross Site Scripting Prevention - OWASP Cheat Sheet Series");
		expect(results[0]?.url).toBe("https://cheatsheetseries.owasp.org/cheatsheets/Cross_Site_Scripting_Prevention_Cheat_Sheet.html");
		expect(results[0]?.snippet).toContain("XSS Defense Philosophy");
		expect(results[1]?.url).toBe("https://developer.mozilla.org/en-US/docs/Web/Security/Attacks/XSS");
		expect(parseExaMcpResults(sse, 1).length).toBe(1);
	});

	test("parses plain JSON responses and ignores JSON-RPC error payloads", () => {
		const plain = JSON.stringify({ result: { content: [{ type: "text", text: sampleText }] } });
		expect(parseExaMcpResults(plain, 2).length).toBe(2);
		const errPayload = `event: message\ndata: ${JSON.stringify({ error: { code: -32000, message: "rate limited" } })}\n`;
		expect(parseExaMcpResults(errPayload, 5)).toEqual([]);
		expect(parseExaMcpResults("", 5)).toEqual([]);
	});
});
