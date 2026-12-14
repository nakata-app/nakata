import {test,expect} from "bun:test";
import {readFileSync} from "node:fs";
const html=readFileSync(new URL("./index.html",import.meta.url),"utf8");
const css=readFileSync(new URL("./focus-studio.css",import.meta.url),"utf8");
test("Signature wraps real native effort select, preserving all effort values",()=>{
 expect(html).toContain('class="signature-effort-control"');
 expect(html).toContain('class="signature-effort-icon"');
 expect((html.match(/id="effort-picker"/g)??[])).toHaveLength(1);
 for(const value of ["","low","medium","high","max"])expect(html).toContain(`value="${value}"`);
 expect(html).toContain('id="model-picker"');
 expect(html).toContain('id="send-button"');
});
test("Composer polish is opt-in Signature only; Current wrapper is inert",()=>{
 expect(css).toContain(".composer .signature-effort-control { display:contents; }");
 expect(css).toContain("html.minimal.ui-signature .composer .signature-effort-control {");
 expect(css).toContain("html.minimal.ui-signature .composer .effort-picker {");
 expect(css).toContain("html.minimal.ui-signature .composer .send-area button#send-button {");
 expect(css).toContain("@container (max-width:470px)");
 expect(css).toContain("prefers-reduced-motion:reduce");
});

test("Nakata's black/ivory logo is preserved within neutral Signature",()=>{
 expect(html).toContain('fill="#111111"');
 expect(css).toContain("html.minimal.ui-signature .wordmark svg,");
 expect(css).toContain("html.minimal.ui-signature .onboarding-mark svg {");
 expect(css).toContain("filter:none;");
 expect(css).not.toContain("grayscale(1)");
});
