#!/usr/bin/env bun

import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as publicCorrections from "../src/corrections/index.ts";
import {
	CorrectionCompiler,
	type CorrectionEvidenceInput,
	correctionStoreDir,
	readCorrectionEvidence,
	readCorrectionState,
	renderCorrectionPrompt,
} from "../src/corrections/index.ts";
import { attestRuntimeContext, attestRuntimeContextAsync } from "../src/corrections/internal.ts";

let passed = 0;
let failed = 0;
function check(name: string, condition: boolean): void {
	if (condition) passed++;
	else { failed++; console.error(`FAIL ${name}`); }
}

function evidence(overrides: Partial<CorrectionEvidenceInput> = {}): CorrectionEvidenceInput {
	return {
		sessionId: "session-a", projectId: "project-a", source: "verified_behavior",
		ontology: "preference", scope: "project", topic: "response-length",
		statement: "Yanıtları kısa tut", verified: true, outcome: "accepted", ...overrides,
	};
}

if (process.argv[2] === "--child") {
	const home = process.argv[3]!;
	const n = Number(process.argv[4]);
	new CorrectionCompiler({ home }).observe(evidence({ sessionId: `child-${n}`, topic: `child-${n}`, statement: `Tercih ${n}` }));
	process.exit(0);
}

const root = realpathSync(mkdtempSync(join(tmpdir(), "svelka-corrections-")));
const home = join(root, "profile-home");
const projects = ["a", "b", "c"].map((name) => join(root, `repo-${name}`));
const git = (cwd: string, ...args: string[]) => {
	const result = spawnSync("git", args, { cwd, encoding: "utf8" });
	if (result.status !== 0) throw new Error(result.stderr);
};
for (const project of projects) {
	mkdirSync(project); git(project, "init", "-q"); git(project, "config", "user.email", "smoke@example.invalid");
	git(project, "config", "user.name", "Smoke"); writeFileSync(join(project, "README.md"), "test\n"); git(project, "add", "README.md"); git(project, "commit", "-qm", "init");
}
const attestations = projects.map((cwd) => attestRuntimeContext({ cwd, sessionId: "setup" }).projectAttestation);
const asyncAttestation = await attestRuntimeContextAsync({ cwd: projects[0]!, sessionId: "setup-async" });
const sessions = ["trusted-a", "trusted-b", "trusted-c", "trusted-d"].map((sessionId) => attestRuntimeContext({ cwd: projects[0]!, sessionId }).sessionAttestation);
// Local importer fixtures use their own explicit session/project IDs.
// Attested runtime inputs are checked separately below; never mix identities.
const compiler = new CorrectionCompiler({ home, now: () => 1_750_000_000_000 });

try {
	check("async runtime attestation preserves the trusted project identity", asyncAttestation.projectAttestation.digest === attestations[0]!.digest && asyncAttestation.projectAttestation.head === attestations[0]!.head);
	check("store is runtime-home scoped", correctionStoreDir(home) === join(home, ".svelka", "corrections"));
	check("public corrections API cannot mint attestations", !("attestProject" in publicCorrections) && !("attestSession" in publicCorrections) && !("attestRuntimeContext" in publicCorrections));
	const emptyRepo = join(root, "empty-repo"); mkdirSync(emptyRepo);
	let emptyRepoRejected = false; try { attestRuntimeContext({ cwd: emptyRepo, sessionId: "empty" }); } catch { emptyRepoRejected = true; }
	check("project attestation rejects a non-git or unborn repository", emptyRepoRejected);
	const absent = join(root, "absent-home");
	check("read APIs do not create an absent profile", readCorrectionEvidence({ home: absent }).length === 0 && readCorrectionState({ home: absent }).candidates.length === 0 && !existsSync(absent));

	const attestedHome = join(root, "attested-local");
	const attested = new CorrectionCompiler({ home: attestedHome, projectAttestation: attestations[0], sessionAttestation: sessions[0] });
	let mismatchRejected = false;
	try { attested.observe(evidence()); } catch { mismatchRejected = true; }
	check("local runtime rejects mismatched attestation before writing", mismatchRejected && !existsSync(attestedHome));
	const bound = attested.observe(evidence({ sessionId: "trusted-a", projectId: attestations[0]!.digest }));
	check("matching local runtime attestation is accepted", bound.evidence.sessionId === "trusted-a" && bound.evidence.projectId === attestations[0]!.digest);

	const oneOff = compiler.observe(evidence({ source: "one_off_request", topic: "open-now", statement: "Bu dosyayı şimdi aç" }));
	check("one-off request is evidence only", oneOff.candidate === undefined);
	const first = compiler.observe(evidence());
	const repeated = compiler.observe(evidence({ sessionId: "session-b" }));
	check("two independent verified signals promote", first.candidate?.status === "candidate" && repeated.candidate?.status === "promoted");
	const duplicate = compiler.observe(evidence({ sessionId: "session-b" }));
	check("duplicate evidence is idempotent", duplicate.candidate?.evidenceIds.length === 2);
	const persistedDuplicateFirst = new CorrectionCompiler({ home, now: () => 100 }).observe(evidence({ sessionId: "persisted-duplicate", topic: "duplicate-time", statement: "Aynı kanıt" }));
	const persistedDuplicateSecond = new CorrectionCompiler({ home, now: () => 200 }).observe(evidence({ sessionId: "persisted-duplicate", topic: "duplicate-time", statement: "Aynı kanıt" }));
	check("duplicate observe returns the exact persisted evidence", JSON.stringify(persistedDuplicateFirst.evidence) === JSON.stringify(persistedDuplicateSecond.evidence) && persistedDuplicateSecond.evidence.observedAt === 100);

	const compact = compiler.observe(evidence({ sessionId: "compact", source: "explicit_correction", topic: "density", statement: "Kısa yaz", conflictKey: "density", polarity: "compact" }));
	const detailed = compiler.observe(evidence({ sessionId: "detailed", source: "explicit_correction", topic: "density", statement: "Ayrıntılı yaz", conflictKey: "density", polarity: "detailed" }));
	check("explicit opposite polarity supersedes", readCorrectionState({ home }).candidates.find((c) => c.id === compact.candidate?.id)?.status === "superseded" && detailed.candidate?.status === "promoted");
	const terse = compiler.observe(evidence({ sessionId: "terse", source: "explicit_correction", topic: "density", statement: "Tek cümle yaz", conflictKey: "density", polarity: "terse" }));
	compiler.rollback(terse.candidate!.id, "user rollback");
	let chain = readCorrectionState({ home }).candidates.filter((c) => c.conflictKey === "density");
	check("rolling back chain head restores only its direct predecessor", chain.filter((c) => c.status === "promoted").map((c) => c.id).join() === detailed.candidate?.id);
	compiler.rollback(detailed.candidate!.id, "user rollback");
	chain = readCorrectionState({ home }).candidates.filter((c) => c.conflictKey === "density");
	check("second rollback restores the original without two active heads", chain.filter((c) => c.status === "promoted").map((c) => c.id).join() === compact.candidate?.id);

	const compatibleA = compiler.observe(evidence({ sessionId: "compat-a", source: "explicit_correction", topic: "format", statement: "Başlık kullan" }));
	const compatibleB = compiler.observe(evidence({ sessionId: "compat-b", source: "explicit_correction", topic: "format", statement: "Liste kullan" }));
	const otherOntology = compiler.observe(evidence({ sessionId: "compat-rule", source: "explicit_correction", ontology: "rule", topic: "format", statement: "Test çalıştır" }));
	check("same-topic compatible statements do not supersede", [compatibleA, compatibleB, otherOntology].every((r) => r.candidate?.status === "promoted"));
	const verifiedConflict = compiler.observe(evidence({ sessionId: "verified-conflict", topic: "verified-density", statement: "Kısa cevap", conflictKey: "verified-density", polarity: "compact" }));
	check("verified behavior accepts trusted normalized conflict semantics", verifiedConflict.evidence.conflictKey === "verified-density" && verifiedConflict.evidence.polarity === "compact");
	let oneOffConflictRejected = false;
	try { compiler.observe(evidence({ sessionId: "one-off-conflict", source: "one_off_request", topic: "one-off-density", statement: "Şimdi kısa cevap", conflictKey: "one-off-density", polarity: "compact" })); } catch { oneOffConflictRejected = true; }
	check("one-off requests cannot carry persistent conflict semantics", oneOffConflictRejected);
	const enrichBase = compiler.observe(evidence({ sessionId: "enrich-a", source: "explicit_correction", topic: "enrich", statement: "Sade yaz" }));
	compiler.observe(evidence({ sessionId: "enrich-b", source: "explicit_correction", topic: "enrich", statement: "Sade yaz", conflictKey: "enrich", polarity: "plain" }));
	check("later explicit evidence enriches existing candidate conflict metadata", readCorrectionState({ home }).candidates.find((c) => c.id === enrichBase.candidate?.id)?.conflictKey === "enrich");
	const reassertA = compiler.observe(evidence({ sessionId: "reassert-a", source: "explicit_correction", topic: "reassert", statement: "Kısa", conflictKey: "reassert", polarity: "short" }));
	const reassertB = compiler.observe(evidence({ sessionId: "reassert-b", source: "explicit_correction", topic: "reassert", statement: "Uzun", conflictKey: "reassert", polarity: "long" }));
	compiler.observe(evidence({ sessionId: "reassert-c", source: "explicit_correction", topic: "reassert", statement: "Kısa", conflictKey: "reassert", polarity: "short" }));
	check("latest explicit evidence reasserts an existing polarity as active head", readCorrectionState({ home }).candidates.find((c) => c.id === reassertA.candidate?.id)?.status === "promoted" && readCorrectionState({ home }).candidates.find((c) => c.id === reassertB.candidate?.id)?.status === "superseded");
	const inactiveA = compiler.observe(evidence({ sessionId: "inactive-a", source: "explicit_correction", topic: "inactive", statement: "A", conflictKey: "inactive", polarity: "a" }));
	const inactiveB = compiler.observe(evidence({ sessionId: "inactive-b", source: "explicit_correction", topic: "inactive", statement: "B", conflictKey: "inactive", polarity: "b" }));
	const inactiveC = compiler.observe(evidence({ sessionId: "inactive-c", source: "explicit_correction", topic: "inactive", statement: "C", conflictKey: "inactive", polarity: "c" }));
	compiler.rollback(inactiveB.candidate!.id, "inactive rollback"); compiler.rollback(inactiveC.candidate!.id, "active rollback");
	check("inactive-middle then active-head rollback restores nearest valid ancestor", readCorrectionState({ home }).candidates.filter((c) => c.conflictKey === "inactive" && c.status === "promoted").map((c) => c.id).join() === inactiveA.candidate?.id);

	const evidencePath = join(correctionStoreDir(home), "evidence.jsonl");
	const statePath = join(correctionStoreDir(home), "state.json");
	const eventsBeforeRollbackRebuild = readFileSync(evidencePath, "utf8");
	check("rollback and supersede decisions are append-only audit events", eventsBeforeRollbackRebuild.includes('"kind":"rollback"') && eventsBeforeRollbackRebuild.includes('"kind":"evidence"'));
	rmSync(statePath);
	const rebuilt = readCorrectionState({ home });
	check("derived state rebuilds deterministically from append-only events", rebuilt.candidates.filter((c) => c.conflictKey === "density" && c.status === "promoted").map((c) => c.id).join() === compact.candidate?.id);
	check("read-only rebuild does not recreate derived state", !existsSync(statePath));

	let crashed = false;
	const crashCompiler = new CorrectionCompiler({ home, failureInjector: (point) => { if (point === "after_event_append") throw new Error("injected crash"); } });
	try { crashCompiler.observe(evidence({ sessionId: "crash-a", source: "explicit_correction", topic: "crash-recovery", statement: "Çökmeden öğren" })); } catch { crashed = true; }
	const recovered = compiler.observe(evidence({ sessionId: "crash-a", source: "explicit_correction", topic: "crash-recovery", statement: "Çökmeden öğren" }));
	check("retry reconciles event appended before state crash", crashed && recovered.candidate?.status === "promoted" && readCorrectionEvidence({ home }).filter((e) => e.sessionId === "crash-a").length === 1);

	for (const [statement, topic] of [
		["Anahtar sk-proj-abcdefghijklmnopqrstuvwxyz123456", "secret"],
		["Dosya (/Users/alice/private/code.ts) içinde", "path"],
		["alice@example.com kullanıcısı", "email"],
		["`const x = 1` kullan", "inline-code"],
		["https://example.com/private adresi", "url"],
		["/etc", "root-path"],
		["src/private.ts dosyası", "path-fragment"],
		["def secret(x): return x", "python-code"],
		["x => x + 1", "arrow-code"],
	]) {
		let rejected = false;
		try { compiler.observe(evidence({ statement, topic })); } catch { rejected = true; }
		check(`privacy rejects ${topic}`, rejected);
	}
	let metadataRejected = false;
	try { compiler.observe(evidence({ projectId: "alice@example.com", topic: "metadata" })); } catch { metadataRejected = true; }
	check("privacy rejects identity metadata", metadataRejected);
	const nonFiniteHome = join(root, "non-finite"); let nonFiniteRejected = false;
	try { new CorrectionCompiler({ home: nonFiniteHome, now: () => Number.NaN }).observe(evidence()); } catch { nonFiniteRejected = true; }
	check("non-finite observedAt is rejected before any write", nonFiniteRejected && !existsSync(nonFiniteHome));

	const globalHome = join(root, "global-home");
	const unverifiedGlobal = new CorrectionCompiler({ home: globalHome, projectAttestation: attestations[0], sessionAttestation: sessions[0] }).observe(evidence({ scope: "global", behaviorCode: "verify-before-claim", verified: false }));
	const ontologyTwin = new CorrectionCompiler({ home: globalHome, projectAttestation: attestations[0], sessionAttestation: sessions[0] }).observe(evidence({ scope: "global", behaviorCode: "verify-before-claim", ontology: "rule", verified: false }));
	check("global evidence identity includes ontology semantics", ontologyTwin.evidence.id !== unverifiedGlobal.evidence.id);
	for (let i = 0; i < 3; i++) {
		new CorrectionCompiler({ home: globalHome, projectAttestation: attestations[i], sessionAttestation: sessions[i] }).observe(evidence({ sessionId: `caller-session-${i}`, projectId: `caller-lie-${i}`, scope: "global", behaviorCode: "verify-before-claim", topic: "PRIVATE TOPIC", statement: "Tamamlandı demeden önce kanıt göster" }));
	}
	const globalRaw = readFileSync(join(correctionStoreDir(globalHome), "evidence.jsonl"), "utf8") + readFileSync(join(correctionStoreDir(globalHome), "state.json"), "utf8");
	const globalState = readCorrectionState({ home: globalHome });
	const verifiedTwin = readCorrectionEvidence({ home: globalHome }).find((item) => item.verified && item.projectDigest === unverifiedGlobal.evidence.projectDigest && item.sessionDigest === unverifiedGlobal.evidence.sessionDigest);
	check("verified global evidence is distinct from an earlier unverified twin", verifiedTwin !== undefined && verifiedTwin.id !== unverifiedGlobal.evidence.id && readCorrectionEvidence({ home: globalHome }).length === 5);
	check("global store contains only behavior code/counts, no raw fields", !globalRaw.includes("Tamamlandı") && !globalRaw.includes("PRIVATE TOPIC") && !globalRaw.includes("caller-") && !globalRaw.includes("conflictKey") && !globalRaw.includes(projects[0]!) && globalState.aggregates.some((a) => a.behaviorCode === "verify-before-claim" && a.acceptedCount === 3));
	const globalPrompt = renderCorrectionPrompt({ home: globalHome, projectId: "project-a", query: "kanıt", limit: 4 });
	check("global prompt uses only safe behavior-code mapping", globalPrompt.includes("Verify completion claims with evidence") && !globalPrompt.includes("Tamamlandı") && !globalPrompt.includes("PRIVATE"));
	new CorrectionCompiler({ home: globalHome, projectAttestation: attestations[0], sessionAttestation: sessions[3] }).observe(evidence({ scope: "global", behaviorCode: "verify-before-claim", outcome: "failed", topic: "ignored", statement: "ignored" }));
	new CorrectionCompiler({ home: globalHome, projectAttestation: attestations[1], sessionAttestation: sessions[3] }).observe(evidence({ scope: "global", behaviorCode: "verify-before-claim", outcome: "rejected", topic: "ignored", statement: "ignored" }));
	check("global aggregate counts every outcome", readCorrectionState({ home: globalHome }).aggregates.some((a) => a.acceptedCount === 3 && a.failedCount === 1 && a.rejectedCount === 1));
	let unknownBehaviorRejected = false;
	try { new CorrectionCompiler({ home: globalHome, projectAttestation: attestations[0], sessionAttestation: sessions[0] }).observe(evidence({ scope: "global", behaviorCode: "raw-user-text" as any })); } catch { unknownBehaviorRejected = true; }
	check("unknown global behavior text is rejected", unknownBehaviorRejected);
	const globalCandidate = readCorrectionState({ home: globalHome }).candidates.find((c) => c.behaviorCode === "verify-before-claim")!;
	new CorrectionCompiler({ home: globalHome }).rollback(globalCandidate.id, "global rollback");
	check("global rollback updates aggregate and removes it from prompt", !renderCorrectionPrompt({ home: globalHome, projectId: "x" }).includes("Verify completion claims") && readCorrectionState({ home: globalHome }).aggregates.find((a) => a.behaviorCode === "verify-before-claim")?.acceptedCount === 0);
	const otherGlobalHome = join(root, "global-home-other");
	new CorrectionCompiler({ home: otherGlobalHome, projectAttestation: attestations[0], sessionAttestation: sessions[0] }).observe(evidence({ scope: "global", behaviorCode: "verify-before-claim" }));
	check("global correlation digests are store-salted", readCorrectionEvidence({ home: globalHome })[0]?.projectDigest !== readCorrectionEvidence({ home: otherGlobalHome })[0]?.projectDigest);

	const fakeHome = join(root, "fake-global");
	for (let i = 0; i < 3; i++) {
		new CorrectionCompiler({ home: fakeHome, projectAttestation: attestations[i], sessionAttestation: sessions[0] }).observe(evidence({ sessionId: `invented-${i}`, projectId: `invented-${i}`, scope: "global", behaviorCode: "verify-before-claim", topic: "fake", statement: "Sahte global" }));
	}
	check("one session cannot manufacture global independence", !readCorrectionState({ home: fakeHome }).candidates.some((c) => c.status === "promoted"));
	let noAttestation = false;
	try { new CorrectionCompiler({ home: fakeHome }).observe(evidence({ scope: "global", behaviorCode: "verify-before-claim", topic: "untrusted", statement: "Güvensiz global" })); } catch { noAttestation = true; }
	check("global evidence requires runtime project attestation", noAttestation);

	compiler.observe(evidence({ sessionId: "personal", source: "explicit_correction", scope: "personal", projectId: undefined, topic: "language", statement: "Türkçe konuş" }));
	const prompt = renderCorrectionPrompt({ home, projectId: "project-a", query: "Türkçe kısa", explicit: ["Tek paragraf"], repoRules: ["Testleri çalıştır"], limit: 2 });
	check("prompt precedence is explicit, repo, project, personal, global", ["[explicit]", "[repo]", "[project]", "[personal]", "[global]"].every((label, i, all) => i === 0 || prompt.indexOf(all[i - 1]!) < prompt.indexOf(label)));
	check("prompt enforces learned top-N", (prompt.match(/^- \[learned\]/gm) ?? []).length <= 2);
	const durabilityPoints: string[] = [];
	new CorrectionCompiler({ home, onDurabilityPoint: (point) => durabilityPoints.push(point) }).observe(evidence({ sessionId: "durable", topic: "durability", statement: "Kalıcı yaz" }));
	check("atomic state rename is followed by parent directory fsync", durabilityPoints.indexOf("after_state_rename") < durabilityPoints.indexOf("after_parent_fsync"));
	const firstAppendHome = join(root, "first-append-crash"); const firstAppendPoints: string[] = []; let firstAppendCrashed = false;
	try {
		new CorrectionCompiler({ home: firstAppendHome, onDurabilityPoint: (point) => firstAppendPoints.push(point), failureInjector: (point) => { if (point === "after_event_append") throw new Error("injected first-append crash"); } })
			.observe(evidence({ sessionId: "first-append", source: "explicit_correction", topic: "first-append", statement: "İlk kaydı koru" }));
	} catch { firstAppendCrashed = true; }
	check("first event fsyncs its newly created parent entry before the injected append crash", firstAppendCrashed && firstAppendPoints.indexOf("after_event_parent_fsync") >= 0 && firstAppendPoints.indexOf("after_event_parent_fsync") < firstAppendPoints.indexOf("after_event_append") && readCorrectionEvidence({ home: firstAppendHome }).length === 1);
	const framed = readFileSync(evidencePath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
	check("event records are sequenced and hash-chained", framed.every((record, i) => record.seq === i + 1 && typeof record.hash === "string" && typeof record.prevHash === "string"));
	const validBeforePartial = readCorrectionState({ home }).candidates.length;
	writeFileSync(evidencePath, `${readFileSync(evidencePath, "utf8")}{\"partial\":`, "utf8");
	check("read ignores only a trailing partial frame without mutation", readCorrectionState({ home }).candidates.length === validBeforePartial && readFileSync(evidencePath, "utf8").endsWith('{"partial":'));
	compiler.observe(evidence({ sessionId: "after-partial", topic: "partial-recovery", statement: "Devam et" }));
	check("writer truncates trailing partial frame before append", !readFileSync(evidencePath, "utf8").includes('{"partial":'));
	const checkpoint = JSON.parse(readFileSync(statePath, "utf8")); checkpoint.lastEventHash = "f".repeat(64); checkpoint.eventCount += 9;
	writeFileSync(statePath, JSON.stringify(checkpoint));
	check("checkpoint mismatch rebuilds instead of silently skipping log", readCorrectionState({ home }).candidates.length === validBeforePartial + 1);
	compiler.observe(evidence({ sessionId: "checkpoint-repair", topic: "checkpoint", statement: "Onar" }));
	const repairedCheckpoint = JSON.parse(readFileSync(statePath, "utf8"));
	check("writer repairs checkpoint hash/count binding", repairedCheckpoint.eventCount === readFileSync(evidencePath, "utf8").trim().split("\n").length && repairedCheckpoint.lastEventHash !== "f".repeat(64));
	const statusBeforeTamper = readCorrectionState({ home }).candidates[0]!.status;
	const tamperedDerived = JSON.parse(readFileSync(statePath, "utf8")); tamperedDerived.candidates[0].status = statusBeforeTamper === "promoted" ? "rejected" : "promoted";
	writeFileSync(statePath, JSON.stringify(tamperedDerived));
	check("derived-state integrity mismatch rebuilds from event source", readCorrectionState({ home }).candidates[0]!.status === statusBeforeTamper);

	const missingLogHome = join(root, "missing-authoritative-log");
	new CorrectionCompiler({ home: missingLogHome }).observe(evidence({ sessionId: "missing-log", source: "explicit_correction", topic: "missing-log", statement: "Kaydı kaybetme" }));
	rmSync(join(correctionStoreDir(missingLogHome), "evidence.jsonl"));
	let missingLogClosed = false; try { readCorrectionState({ home: missingLogHome }); } catch { missingLogClosed = true; }
	let missingEvidenceClosed = false; try { readCorrectionEvidence({ home: missingLogHome }); } catch { missingEvidenceClosed = true; }
	check("non-empty checkpoint fails closed when its authoritative event log is missing", missingLogClosed && missingEvidenceClosed);
	const shortLogHome = join(root, "short-authoritative-log");
	const shortCompiler = new CorrectionCompiler({ home: shortLogHome });
	shortCompiler.observe(evidence({ sessionId: "short-a", source: "explicit_correction", topic: "short-a", statement: "Birinci kayıt" }));
	shortCompiler.observe(evidence({ sessionId: "short-b", source: "explicit_correction", topic: "short-b", statement: "İkinci kayıt" }));
	const shortLogPath = join(correctionStoreDir(shortLogHome), "evidence.jsonl");
	const shortRaw = readFileSync(shortLogPath, "utf8"); writeFileSync(shortLogPath, shortRaw.slice(0, shortRaw.indexOf("\n") + 1));
	let shortLogClosed = false; try { readCorrectionState({ home: shortLogHome }); } catch { shortLogClosed = true; }
	let shortEvidenceClosed = false; try { readCorrectionEvidence({ home: shortLogHome }); } catch { shortEvidenceClosed = true; }
	check("non-empty checkpoint fails closed when its authoritative event log is shorter", shortLogClosed && shortEvidenceClosed);
	const staleHome = join(root, "stale-checkpoint"); const staleCompiler = new CorrectionCompiler({ home: staleHome });
	staleCompiler.observe(evidence({ sessionId: "stale-a", source: "explicit_correction", topic: "stale-a", statement: "İlk tercih" }));
	const staleCheckpoint = readFileSync(join(correctionStoreDir(staleHome), "state.json"), "utf8");
	staleCompiler.observe(evidence({ sessionId: "stale-b", source: "explicit_correction", topic: "stale-b", statement: "İkinci tercih" }));
	writeFileSync(join(correctionStoreDir(staleHome), "state.json"), staleCheckpoint);
	check("valid stale checkpoint replays a longer authoritative log", readCorrectionEvidence({ home: staleHome }).length === 2 && readCorrectionState({ home: staleHome }).candidates.length === 2);

	const childCount = 12;
	const children = Array.from({ length: childCount }, (_, i) => Bun.spawn([process.execPath, "run", import.meta.path, "--child", home, String(i)], { stdout: "pipe", stderr: "pipe" }));
	const exits = await Promise.all(children.map((child) => child.exited));
	check("concurrent writers truly overlap and exit cleanly", exits.every((code) => code === 0));
	check("parallel lock preserves all events", readCorrectionEvidence({ home }).filter((e) => e.sessionId?.startsWith("child-")).length === childCount);

	const dirMode = statSync(correctionStoreDir(home)).mode & 0o777;
	const evidenceMode = statSync(evidencePath).mode & 0o777;
	const stateMode = statSync(statePath).mode & 0o777;
	check("private store permissions are 0700/0600", dirMode === 0o700 && evidenceMode === 0o600 && stateMode === 0o600);
	const beforeRead = { evidence: readFileSync(evidencePath, "utf8"), state: readFileSync(statePath, "utf8"), em: statSync(evidencePath).mtimeMs, sm: statSync(statePath).mtimeMs };
	readCorrectionEvidence({ home }); readCorrectionState({ home });
	check("read APIs do not mutate existing disk state", readFileSync(evidencePath, "utf8") === beforeRead.evidence && readFileSync(statePath, "utf8") === beforeRead.state && statSync(evidencePath).mtimeMs === beforeRead.em && statSync(statePath).mtimeMs === beforeRead.sm);
	chmodSync(correctionStoreDir(home), 0o500);
	check("read APIs work in a read-only profile", readCorrectionState({ home }).candidates.length > 0);
	chmodSync(correctionStoreDir(home), 0o700);

	const corruptHome = join(root, "corrupt");
	mkdirSync(correctionStoreDir(corruptHome), { recursive: true });
	writeFileSync(join(correctionStoreDir(corruptHome), "evidence.jsonl"), "{broken\n");
	let corruptClosed = false;
	try { readCorrectionState({ home: corruptHome }); } catch { corruptClosed = true; }
	check("corrupt event log fails closed", corruptClosed);
	const symlinkHome = join(root, "symlink-home"); const symlinkTarget = join(root, "symlink-target"); mkdirSync(join(symlinkHome, ".svelka"), { recursive: true }); mkdirSync(symlinkTarget); const symlinkTargetMode = statSync(symlinkTarget).mode; symlinkSync(symlinkTarget, correctionStoreDir(symlinkHome));
	let symlinkRejected = false; try { new CorrectionCompiler({ home: symlinkHome }).observe(evidence()); } catch { symlinkRejected = true; }
	check("store refuses a symlink root without chmod/write-through", symlinkRejected && readdirSync(symlinkTarget).length === 0 && statSync(symlinkTarget).mode === symlinkTargetMode);
	for (const ancestor of ["home", ".svelka"] as const) {
		const external = join(root, `ancestor-${ancestor.replace(".", "")}-target`); mkdirSync(external);
		const visibleHome = join(root, `ancestor-${ancestor.replace(".", "")}-visible`);
		if (ancestor === "home") symlinkSync(external, visibleHome);
		else { mkdirSync(visibleHome); symlinkSync(external, join(visibleHome, ".svelka")); }
		let rejected = false; try { new CorrectionCompiler({ home: visibleHome }).observe(evidence({ sessionId: `ancestor-${ancestor}` })); } catch { rejected = true; }
		check(`store refuses ${ancestor} ancestor symlink without creating entries in its external target`, rejected && readdirSync(external).length === 0);
	}
	const parentTarget = join(root, "ancestor-parent-target"); const parentProfile = join(parentTarget, "profile"); mkdirSync(parentProfile, { recursive: true });
	const parentLink = join(root, "ancestor-parent-link"); symlinkSync(parentTarget, parentLink);
	let parentRejected = false; try { new CorrectionCompiler({ home: join(parentLink, "profile") }).observe(evidence({ sessionId: "ancestor-parent" })); } catch { parentRejected = true; }
	check("store refuses a symlink above runtime home without creating entries in its external target", parentRejected && readdirSync(parentProfile).length === 0);
} finally {
	rmSync(root, { recursive: true, force: true });
}

console.log(`correction compiler: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
