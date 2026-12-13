import { expect, test } from "bun:test";
import { stripVTControlCharacters } from "node:util";
import { RESET } from "./shared/paint.ts";
import { getTheme } from "./shared/theme.ts";
import { fitAnsi, paintSelected, renderBorderBox, renderOverlayPanel } from "./view-chrome.ts";

test("border chrome preserves geometry and does not mutate input rows", () => {
 const theme={...getTheme(undefined),presentation:"eva" as const};
 const input=["alpha","beta"];
 const output=renderBorderBox(input,12,theme,{height:5}).map(stripVTControlCharacters);
 expect(output).toHaveLength(5);
 expect(output[0]).toBe("┌──────────┐");
 expect(output.at(-1)).toBe("└──────────┘");
 expect(output.every(line=>line.length===12)).toBe(true);
 expect(input).toEqual(["alpha","beta"]);
});

test("overlay chrome preserves the leading spacer and indent", () => {
 const rows=renderOverlayPanel(["x"],16,getTheme(undefined)).map(stripVTControlCharacters);
 expect(rows[0]).toBe("");
 expect(rows.slice(1).every(row=>row.startsWith(" "))).toBe(true);
 expect(stripVTControlCharacters(fitAnsi("abc",5))).toBe("abc  ");
});

test("selection paint reopens the selected band after inner resets", () => {
 const text=`a${RESET}b`;
 const painted=paintSelected(text,true,getTheme(undefined),undefined,undefined,5);
 expect(stripVTControlCharacters(painted)).toBe("ab   ");
 expect(painted.endsWith(RESET)).toBe(true);
});
