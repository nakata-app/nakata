import { expect, test } from "bun:test";
import { isReadOnlyBashCommand as facade } from "./engine.ts";
import { isFilesystemEditBashAllowed, isReadOnlyBashCommand } from "./shell-classifier.ts";

test("permission facade retains the canonical shell classifier", () => {
 expect(facade).toBe(isReadOnlyBashCommand);
 expect(isReadOnlyBashCommand("ls -la")).toBe(true);
 expect(isReadOnlyBashCommand("git diff")).toBe(false);
});

test("shell extraction preserves refusal of command execution and redirection", () => {
 for (const command of ["echo x > output", "ls; touch x", "find . -exec command {} +", "rg --pre command needle .", "echo $(command)", "ls\ncommand"]) {
  expect(isReadOnlyBashCommand(command)).toBe(false);
 }
 for (const command of ["touch x; command", "echo x > y", "mkdir x | command"]) expect(isFilesystemEditBashAllowed(command)).toBe(false);
 expect(isFilesystemEditBashAllowed("mkdir output")).toBe(true);
});
