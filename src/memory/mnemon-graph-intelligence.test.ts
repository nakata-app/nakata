import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  causalTrace,
  clearGraph,
  recallGraph,
  rememberGraph,
  type GraphEdgeInput,
  type GraphNode,
} from "./mnemon-graph.ts";

const homeDir = mkdtempSync(join(tmpdir(), "mnemon-graph-gen038-"));
afterAll(() => rmSync(homeDir, { recursive: true, force: true }));

function seed(namespace: string, nodes: GraphNode[], edges: GraphEdgeInput[]): void {
  const result = rememberGraph(nodes, edges, { homeDir, namespace });
  expect(result.edgesWritten).toBe(edges.length);
  expect(result.edgesDropped).toBe(0);
}

function hits(namespace: string, query: string) {
  return recallGraph({ views: ["semantic"], query, limit: 100 }, { homeDir, namespace });
}

test("GEN-038 bilingual/acronym/compound semantic Recall@1: 8/8 (both directions)", () => {
  const cases = [
    { label: "API gateway timeout", lower: "api gateway timeout", terms: ["api"] },
    { label: "Svelka CLI release", lower: "svelka cli release", terms: ["cli"] },
    { label: "UI rendering failure", lower: "ui rendering failure", terms: ["ui"] },
    { label: "ID mapping bug", lower: "id mapping bug", terms: ["id"] },
    { label: "URI parser defect", lower: "uri parser defect", terms: ["uri"] },
    { label: "SQLiteStore lifecycle", lower: "sqlite store lifecycle", terms: ["sqlite", "store"] },
    { label: "validateAuthToken rejected", lower: "validate auth token rejected", terms: ["auth", "token"] },
    { label: "provider_health_check failed", lower: "provider health check failed", terms: ["provider", "health"] },
  ];
  let passed = 0;
  for (const [i, sample] of cases.entries()) {
    const namespace = "tokens-" + i;
    try {
      seed(namespace, [
        { id: "source-" + i, label: sample.label },
        { id: "sink-" + i, label: "Destination" },
      ], [{ from: "source-" + i, to: "sink-" + i, relation: "related_to" }]);
      for (const term of sample.terms) {
        expect(hits(namespace, term)[0]?.edge.from, sample.label + " -> " + term).toBe("source-" + i);
      }
      // Reverse direction: uppercase/compound user query against lowercase words.
      clearGraph({ homeDir, namespace });
      seed(namespace, [
        { id: "source-" + i, label: sample.lower },
        { id: "sink-" + i, label: "Destination" },
      ], [{ from: "source-" + i, to: "sink-" + i, relation: "related_to" }]);
      const reverse = sample.label.split(" ")[0]!;
      expect(hits(namespace, reverse)[0]?.edge.from, "reverse " + sample.label).toBe("source-" + i);
      passed++;
    } finally {
      clearGraph({ homeDir, namespace });
    }
  }
  expect(passed).toBe(8);
  console.info("GEN-038 Tokenization Recall@1: " + passed + "/8 = 100%");
});

test("GEN-038 Turkish dotted/dotless-I integrity and diacritic folding", () => {
  const namespace = "turkish-safety";
  try {
    seed(namespace, [
      { id: "lights", label: "IŞIK hızı" },
      { id: "city", label: "İSTANBUL" },
      { id: "province", label: "IĞDIR" },
      { id: "accent", label: "çözüm üretimi" },
      { id: "target", label: "Nesne" },
    ], [
      { from: "lights", to: "target", relation: "related_to" },
      { from: "city", to: "target", relation: "related_to" },
      { from: "province", to: "target", relation: "related_to" },
      { from: "accent", to: "target", relation: "related_to" },
    ]);
    expect(hits(namespace, "işık")).toHaveLength(0);
    expect(hits(namespace, "isik")).toHaveLength(0);
    expect(hits(namespace, "ışık")[0]?.edge.from).toBe("lights");
    expect(hits(namespace, "istanbul").some((hit) => hit.edge.from === "city")).toBe(true);
    expect(hits(namespace, "I\u0307STANBUL").some((hit) => hit.edge.from === "city")).toBe(true);
    expect(hits(namespace, "ığdır").some((hit) => hit.edge.from === "province")).toBe(true);
    expect(hits(namespace, "cozum").some((hit) => hit.edge.from === "accent")).toBe(true);
  } finally {
    clearGraph({ homeDir, namespace });
  }
});

test("GEN-038 node-ID matching, corroboration and recency ranking: 4/4", () => {
  const namespace = "ids-ranking";
  let passed = 0;
  try {
    seed(namespace, [
      { id: "bug-429", label: "Unexpected Incident" },
      { id: "auth-service", label: "Authentication Gateway" },
      { id: "old-router", label: "Routing Layer" },
      { id: "recent-router", label: "Routing Layer" },
      { id: "strong-router", label: "Routing Layer" },
      { id: "sink", label: "Destination" },
    ], [
      { from: "bug-429", to: "sink", relation: "related_to", at: 1_700_000_000_000 },
      { from: "auth-service", to: "sink", relation: "related_to", at: 1_700_000_000_000 },
      { from: "old-router", to: "sink", relation: "related_to", weight: 1, at: 1_700_000_000_000 },
      { from: "recent-router", to: "sink", relation: "related_to", weight: 1, at: 1_800_000_000_000 },
      { from: "strong-router", to: "sink", relation: "related_to", weight: 3, at: 1_700_000_000_000 },
    ]);
    expect(hits(namespace, "bug-429")[0]?.edge.from).toBe("bug-429");
    passed++;
    expect(hits(namespace, "auth-service")[0]?.edge.from).toBe("auth-service");
    passed++;
    const routing = hits(namespace, "routing").map((hit) => hit.edge);
    expect(routing[0]?.from).toBe("strong-router");
    expect(routing[0]?.weight).toBe(3);
    passed++;
    expect(routing.slice(1).map((edge) => edge.from)).toEqual(["recent-router", "old-router"]);
    passed++;
  } finally {
    clearGraph({ homeDir, namespace });
  }
  expect(passed).toBe(4);
  console.info("GEN-038 Node-ID / Weight / Recency: " + passed + "/4 = 100%");
});

test("GEN-038 multi-hop causal trace and upstream mitigation discovery: 5/5", () => {
  const namespace = "multihop-trace";
  const options = { homeDir, namespace };
  let passed = 0;
  try {
    const ids = [
      "root-config-bug", "token-refresh-loop", "api-429-storm", "checkout-outage",
      "vendor-outage", "circuit-breaker", "retry-budget", "mitigation-result",
    ];
    seed(namespace, ids.map((id) => ({ id, label: id.replace(/-/g, " ") })), [
      { from: "root-config-bug", to: "token-refresh-loop", relation: "causes", at: 100, weight: 1 },
      { from: "token-refresh-loop", to: "api-429-storm", relation: "causes", at: 200, weight: 1 },
      { from: "api-429-storm", to: "checkout-outage", relation: "causes", at: 300, weight: 1 },
      { from: "vendor-outage", to: "checkout-outage", relation: "causes", at: 50, weight: 3 },
      { from: "circuit-breaker", to: "api-429-storm", relation: "prevents", at: 500, weight: 3 },
      { from: "retry-budget", to: "checkout-outage", relation: "prevents", at: 400, weight: 1 },
      { from: "checkout-outage", to: "mitigation-result", relation: "prevents", at: 450, weight: 1 },
    ]);
    const trace = causalTrace("checkout-outage", options);
    expect(trace.causes.map((edge) => edge.from)).toEqual([
      "vendor-outage", "api-429-storm", "token-refresh-loop", "root-config-bug",
    ]);
    expect(causalTrace("checkout-outage", { ...options, maxDepth: 1 }).causes).toHaveLength(2);
    passed++;
    expect(causalTrace("root-config-bug", options).effects.map((edge) => edge.to)).toEqual([
      "token-refresh-loop", "api-429-storm", "checkout-outage",
    ]);
    passed++;
    expect(trace.mitigations.some((edge) =>
      edge.from === "circuit-breaker" && edge.to === "api-429-storm")).toBe(true);
    expect(trace.mitigations.slice(0, 2).every((edge) =>
      edge.from === "checkout-outage" || edge.to === "checkout-outage")).toBe(true);
    passed++;
    expect(causalTrace(" Checkout Outage ", options).causes.map((edge) => edge.id))
      .toEqual(trace.causes.map((edge) => edge.id));
    passed++;
    const cyc = "cycle-trace";
    try {
      seed(cyc, [{ id: "A", label: "A" }, { id: "B", label: "B" }], [
        { from: "A", to: "B", relation: "causes" },
        { from: "B", to: "A", relation: "causes" },
      ]);
      const cycle = causalTrace("A", { homeDir, namespace: cyc, maxDepth: 5 });
      expect(cycle.causes.map((edge) => edge.from)).toEqual(["B"]);
      expect(cycle.effects.map((edge) => edge.to)).toEqual(["B"]);
      expect(new Set(cycle.causes.map((edge) => edge.id)).size).toBe(cycle.causes.length);
      passed++;
    } finally {
      clearGraph({ homeDir, namespace: cyc });
    }
  } finally {
    clearGraph(options);
  }
  expect(passed).toBe(5);
  console.info("GEN-038 Transitive Causal Trace: " + passed + "/5 = 100%");
});
