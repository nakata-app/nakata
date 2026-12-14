import {describe,expect,test} from "bun:test";
import {colorToAnsi, getTheme,themeNames} from "./theme.ts";

describe("opt-in Signature TUI flow",()=>{
 test("is selectable alongside the default ledger theme and graphite",()=>{
  expect(themeNames()).toContain("signature");
  expect(getTheme(undefined).name).toBe("ledger");
  expect(getTheme("graphite").header).toBe("rgb(230,180,90)");
  expect(getTheme("signature").name).toBe("signature");
 });
 test("uses quiet neutral hierarchy and honest distinguishable tool states",()=>{
  const t=getTheme("signature");
  expect(t.screenBg).toBe("rgb(12,14,18)");
  expect(t.toolRunning).not.toBe(t.toolOk);
  expect(t.toolError).not.toBe(t.toolOk);
  expect(t.toolTitle).not.toBe(t.toolMeta);
  expect(t.toolPendingBg).not.toBe(t.toolSuccessBg);
  expect(t.toolErrorBg).not.toBe(t.toolSuccessBg);
  for(const c of [t.header,t.toolRunning,t.toolOk,t.toolError,t.toolName,t.markdown.heading])
   expect(colorToAnsi(c!)).toMatch(/^\x1b\[38;2;/);
 });
});
