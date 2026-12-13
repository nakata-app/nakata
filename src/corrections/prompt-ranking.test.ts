import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CorrectionCompiler } from "./compiler.ts";
import { renderCorrectionPrompt } from "./prompt.ts";

describe("taste retrieval ranking", () => {
 test("project rules never leak across projects", () => {
  const home = mkdtempSync(join(tmpdir(), "taste-"));
  const compiler = new CorrectionCompiler({ home, now: () => 1000 });
  compiler.observe({ sessionId: "s", projectId: "a", source: "explicit_correction", ontology: "preference", scope: "project", topic: "architecture", statement: "Prefer repository A adapters", verified: true, outcome: "accepted" });
  expect(renderCorrectionPrompt({ home, projectId: "b", query: "architecture", now: () => 1000 })).not.toContain("repository A adapters");
 });
 test("query relevance outranks unrelated rule with same confidence", () => {
  const home = mkdtempSync(join(tmpdir(), "taste-"));
  const compiler = new CorrectionCompiler({ home, now: () => 1000 });
  compiler.observe({ sessionId: "s1", source: "explicit_correction", ontology: "preference", scope: "personal", topic: "verification", statement: "Verify tests before completion", verified: true, outcome: "accepted" });
  compiler.observe({ sessionId: "s2", source: "explicit_correction", ontology: "preference", scope: "personal", topic: "naming", statement: "Prefer short variable names", verified: true, outcome: "accepted" });
  const prompt = renderCorrectionPrompt({ home, projectId: "p", query: "verification tests", limit: 1, now: () => 1000 });
  expect(prompt).toContain("Verify tests before completion"); expect(prompt).not.toContain("Prefer short variable names");
 });
 test("reinforcement wins when relevance confidence and recency are otherwise equal", () => {
  const home = mkdtempSync(join(tmpdir(), "taste-reinforcement-"));
  const compiler = new CorrectionCompiler({ home, now: () => 1000 });
  compiler.observe({ sessionId: "base-a", source: "explicit_correction", ontology: "preference", scope: "personal", topic: "workflow", statement: "Prefer concise workflow summaries alpha", verified: true, outcome: "accepted" });
  compiler.observe({ sessionId: "base-b", source: "explicit_correction", ontology: "preference", scope: "personal", topic: "workflow", statement: "Prefer concise workflow summaries beta", verified: true, outcome: "accepted" });
  for (const sessionId of ["reinforce-1", "reinforce-2", "reinforce-3"]) {
   compiler.observe({ sessionId, source: "historical_session", ontology: "preference", scope: "personal", topic: "workflow", statement: "Prefer concise workflow summaries alpha", verified: false, outcome: "accepted" });
  }
  const prompt = renderCorrectionPrompt({ home, query: "concise workflow summaries", limit: 1, now: () => 1000 });
  expect(prompt).toContain("Prefer concise workflow summaries alpha");
  expect(prompt).not.toContain("Prefer concise workflow summaries beta");
 });
 test("contradiction penalty demotes an otherwise equally relevant promoted rule", () => {
  const home = mkdtempSync(join(tmpdir(), "taste-contradiction-"));
  const compiler = new CorrectionCompiler({ home, now: () => 1000 });
  compiler.observe({ sessionId: "base-a", source: "explicit_correction", ontology: "preference", scope: "personal", topic: "verification", statement: "Prefer concise verification summaries alpha", verified: true, outcome: "accepted" });
  compiler.observe({ sessionId: "base-b", source: "explicit_correction", ontology: "preference", scope: "personal", topic: "verification", statement: "Prefer concise verification summaries beta", verified: true, outcome: "accepted" });
  for (const sessionId of ["conflict-1", "conflict-2"]) {
   compiler.observe({ sessionId, source: "git_history", ontology: "preference", scope: "personal", topic: "verification", statement: "Prefer concise verification summaries alpha", verified: false, outcome: "rejected" });
  }
  const prompt = renderCorrectionPrompt({ home, query: "concise verification summaries", limit: 1, now: () => 1000 });
  expect(prompt).toContain("Prefer concise verification summaries beta");
  expect(prompt).not.toContain("Prefer concise verification summaries alpha");
 });
 test("retrieved workflow rules are surfaced as Director routing preferences", () => {
  const home = mkdtempSync(join(tmpdir(), "taste-routing-"));
  const compiler = new CorrectionCompiler({ home, now: () => 1000 });
  compiler.observe({ sessionId: "s", source: "explicit_correction", ontology: "preference", scope: "personal", topic: "workflow verification", statement: "Prefer independent verification after implementation", verified: true, outcome: "accepted" });
  const prompt = renderCorrectionPrompt({ home, query: "implement and verify", now: () => 1000 });
  expect(prompt).toContain("[orchestration]");
  expect(prompt).toContain("[routing preference] Prefer independent verification after implementation");
  expect(prompt).toContain("not evidence about the current repository");
 });
});
