import { expect, test } from "bun:test";
import * as legacy from "./App.tsx";
import { computePickerWindow, movePickerIndex, PICKER_DESCRIPTION_MIN_ROWS, providerDisplayName } from "./picker-layout.ts";
import { formatMessageTimestamp } from "./timestamp-format.ts";

test("legacy presentation exports retain the canonical implementations", () => {
 expect(legacy.computePickerWindow).toBe(computePickerWindow);
 expect(legacy.movePickerIndex).toBe(movePickerIndex);
 expect(legacy.PICKER_DESCRIPTION_MIN_ROWS).toBe(PICKER_DESCRIPTION_MIN_ROWS);
 expect(legacy.providerDisplayName).toBe(providerDisplayName);
 expect(legacy.formatMessageTimestamp).toBe(formatMessageTimestamp);
});

test("isolated picker layout keeps selection inside narrow windows", () => {
 const models=Array.from({length:40},(_,i)=>`gpt-fixture-${i}`);
 for (const index of [0,10,39]) {
  const range=computePickerWindow(24,models,index,50);
  expect(range.start).toBeLessThanOrEqual(index); expect(range.end).toBeGreaterThan(index);
  expect(range.end).toBeLessThanOrEqual(models.length);
 }
 expect(providerDisplayName("ollama/glm-5.2")).toBe("Ollama Cloud");
});
