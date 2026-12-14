import { expect, test } from "bun:test";
import { wrapForBrowser } from "./artifacts.ts";

test("HTML fragments are sandboxed with a restrictive CSP", () => {
  const html = wrapForBrowser("<p>Hello</p>", "html");
  expect(html).toContain("default-src 'none'");
  expect(html).toContain("script-src 'none'");
  expect(html).toContain("<p>Hello</p>");
});

test("full HTML documents cannot bypass preview CSP", () => {
  const html = wrapForBrowser("<!doctype html><html><head><title>Test</title></head><body><script>alert(1)</script></body></html>", "html");
  expect(html).toContain("<head><meta http-equiv=\"Content-Security-Policy\"");
  expect(html).toContain("script-src 'none'");
});

test("SVG previews block scripts and external resources", () => {
  const html = wrapForBrowser("<svg></svg>", "svg");
  expect(html).toContain("default-src 'none'");
  expect(html).toContain("script-src 'none'");
});
