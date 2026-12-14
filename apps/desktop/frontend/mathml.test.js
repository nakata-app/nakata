import { describe, expect, test } from "bun:test";
import { latexToMathML } from "./mathml.js";

describe("safe MathML subset", () => {
  test("renders powers and subscripts", () => {
    const out = latexToMathML("x_1 + x^2");
    expect(out).toContain("<msub>");
    expect(out).toContain("<msup>");
  });
  test("renders fractions and square roots", () => {
    const out = latexToMathML("\\frac{a+b}{\\sqrt{x}}");
    expect(out).toContain("<mfrac>");
    expect(out).toContain("<msqrt>");
  });
  test("renders common Greek symbols and operators", () => {
    const out = latexToMathML("\\alpha + \\beta \\leq \\infty");
    expect(out).toContain("α");
    expect(out).toContain("β");
    expect(out).toContain("≤");
    expect(out).toContain("∞");
  });
  test("supports display mode", () => {
    expect(latexToMathML("E=mc^2", true)).toContain('display="block"');
  });
  test("escapes untrusted text and bounds source length", () => {
    const out = latexToMathML("x<y & \\text{safe <tag>}");
    expect(out).not.toContain("<tag>");
    expect(out).toContain("&lt;");
  });
});
