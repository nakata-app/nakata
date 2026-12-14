import { expect, test } from "bun:test";
import { condenseErrorBody, HTML_ERROR_HINT } from "./error-body.ts";

// The real answer a Gemini call got through a blocking proxy (2026-10-30).
const GOOGLE_403 = "403 <!DOCTYPE html>\n<html lang=en>\n  <meta charset=utf-8>\n  <meta name=viewport content=\"initial-scale=1, minimum-scale=1, width=device-width\">\n  <title>Error 403 (Forbidden)!!1</title>\n  <style>\n    *{margin:0;padding:0}html,code{font:15px/22px arial,sans-serif}html{background:#fff;color:#222;padding:15px}body{margin:7% auto 0;max-width:390px;min-height:180px;padding:30px 0 15px}* > body{background:url(//www.google.com/images/errors/robot.png) 100% 5px no-repeat;padding-right:205px}p{margin:11px 0 22px;overflow:hidden}ins{color:#777;text-decoration:none}a img{border:0}@media screen and (max-width:772px){body{background:none;margin-top:0;max-width:none;padding-right:0}}#logo{background:url(//www.google.com/images/branding/googlelogo/1x/googlelogo_color_150x54dp.png) no-repeat;margin-left:-5px}@media only screen and (min-resolution:192dpi){#logo{background:url(//www.google.com/images/branding/googlelogo/2x/googlelogo_color_150x54dp.png) no-repeat 0% 0%/100% 100%;-moz-border-image:url(//www.google.com/images/branding/googlelogo/2x/googlelogo_color_150x54dp.png) 0}}@media only screen and (-webkit-min-device-pixel-ratio:2){#logo{background:url(//www.google.com/images/branding/googlelogo/2x/googlelogo_color_150x54dp.png) no-repeat;-webkit-background-size:100% 100%}}#logo{display:inline-block;height:54px;width:150px}\n  </style>\n  <a href=//www.google.com/><span id=logo aria-label=Google></span></a>\n  <p><b>403.</b> <ins>That\u2019s an error.</ins>\n  <p>Your client does not have permission to get URL <code>/v1beta/openai/chat/completions</code> from this server.  <ins>That\u2019s all we know.</ins>\n";

test("an HTML error page shrinks to its status, its own words and what it means", () => {
	const out = condenseErrorBody(GOOGLE_403);
	expect(GOOGLE_403.length).toBeGreaterThan(1500);
	expect(out.length).toBeLessThan(400);
	expect(out.startsWith("403 ")).toBe(true);
	expect(out).toContain("Your client does not have permission to get URL /v1beta/openai/chat/completions from this server.");
	expect(out).toContain(HTML_ERROR_HINT);
	expect(out).not.toContain("<");
	expect(out).not.toContain("background");
});

test("API errors that are not pages pass through untouched", () => {
	const json = '402 {"error":{"message":"Insufficient Balance","type":"invalid_request_error"}}';
	expect(condenseErrorBody(json)).toBe(json);
	expect(condenseErrorBody("Anthropic API 529: overloaded")).toBe("Anthropic API 529: overloaded");
	expect(condenseErrorBody("<html><head><title>Bad gateway</title></head><body></body></html>")).toBe(`Bad gateway (${HTML_ERROR_HINT})`);
	expect(condenseErrorBody(`502 <html><body>${"x ".repeat(500)}</body></html>`, 50).length).toBeLessThan(50 + 10 + HTML_ERROR_HINT.length);
});


test("known Turkish provider status messages are rendered in English", () => {
	expect(condenseErrorBody("qwen3.8-flash-next için sağlıklı endpoint yok")).toContain("No healthy endpoint is currently available");
	expect(condenseErrorBody("qwen3.8-flash-next için sağlıklı endpoint yok")).toContain('model "qwen3.8-flash-next"');
	expect(condenseErrorBody("Model şu anda dolu")).toBe("503 The model is currently at capacity. Please retry shortly.");
});
