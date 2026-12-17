#!/usr/bin/env node
// Read-only syntax and explicit-public-export guard. It supplements, never replaces,
// the repository typecheck, behavioral tests, and build. No compiler-API dependency.
import { parseSync } from "@babel/core";
import { execFileSync } from "node:child_process";
import { constants, closeSync, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SOURCE = /\.(?:ts|tsx|mts|cts)$/;
const MAX_SOURCE_BYTES = 16 * 1024 * 1024;
const REPOSITORY_BASE = "3b8ad67673c8ec6925c392d82bd3dd79fa3c66a2";
// The public Apache-2.0 repository starts from a squashed import, so the
// pre-OSS commits above do not exist in its history. There the policy anchors
// on the OSS root commit instead ("chore: open-source release under
// Apache-2.0"), which already contains every retirement reviewed against
// REPOSITORY_BASE. The historical base still wins wherever it is present.
const OSS_RELEASE_BASE = "468a95de0c93a565b32705f2b3ae260861df5d72";
const REPOSITORY_BASELINES = [REPOSITORY_BASE, OSS_RELEASE_BASE];
// Reviewed retirement, NOT a new baseline: GPT Live replaced Qwen realtime.
// Keep every other export/deletion comparison against the original refactor base.
const VOICE_RETIREMENT = "099def02b8aded9d03493ab9d7776d99fe7f2469";
// Reviewed retirements (2026-10-18 dead-code audit): leftover React/Ink views and
// one unused asset, superseded by the immediate-mode tui2 renderers/views. Each
// was unreachable from every entrypoint (bin/, tests, scripts/, reference/, labs/)
// and had zero inbound references; see the audit report for the reachability proof.
// NOT a new baseline: the remaining export/deletion comparison is against the
// original refactor base.
const REVIEWED_DELETED_MODULES = new Set([
 "src/cost-router/cost-indicator.tsx",
 "src/tui2/shared/DiffViewer.tsx",
 "src/tui2/shared/SessionPanel.tsx",
 "src/tui2/shared/WhatsAppSetup.tsx",
 "src/tui2/shared/assets/sailor-dance-chafa.ts",
 // Same audit: unused files inside the vendored src/ink fork (dead components/
 // hooks/helpers). src/ink is excluded from tsc, so each was proven unreachable
 // by reachability-from-roots plus a zero-reference grep across the whole repo
 // (scripts/docs/readFileSync included); the live ink surface in index.ts (Box,
 // Text, useInput, useApp) and the live termio/* submodules are untouched.
 "src/ink/Ansi.tsx",
 "src/ink/components/Button.tsx",
 "src/ink/components/constants.ts",
 "src/ink/components/Link.tsx",
 "src/ink/components/Newline.tsx",
 "src/ink/components/NoSelect.tsx",
 "src/ink/components/RawAnsi.tsx",
 "src/ink/components/Spacer.tsx",
 "src/ink/hooks/use-animation-frame.ts",
 "src/ink/hooks/use-declared-cursor.ts",
 "src/ink/hooks/use-search-highlight.ts",
 "src/ink/hooks/use-tab-status.ts",
 "src/ink/hooks/use-terminal-title.ts",
 "src/ink/hooks/use-terminal-viewport.ts",
 "src/ink/measure-element.ts",
 "src/ink/termio.ts",
 "src/ink/termio/env.ts",
 "src/ink/termio/execFileNoThrow.ts",
 "src/voice/realtime.ts",
 "scripts/smoke-wire-contract-live.ts",
 "scripts/smoke-wire-idlewake-live.ts",
 "scripts/smoke-wire-listener-live.ts",
 "scripts/smoke-wire-singleton-live.ts",
 "src/commands/builtin/wire-broadcast-command.test.ts",
 "src/tasks/active-tasks.test.ts",
 "src/tasks/active-tasks.ts",
 "src/tools/wire-council.test.ts",
 "src/tools/wire-council.ts",
 // Deep test audit (2026-10-18): modules with zero inbound references anywhere
 // in the repo (code, tests, scripts, docs; sibling-relative imports checked
 // too) — proven unreachable by reachability-from-roots plus a zero-reference
 // grep. src/harness/skill-library.ts is intentionally KEPT (referenced by
 // docs/agi-harness-research-gaps.md as a planned feature).
 "src/billing/timesheet.ts",
 "src/evolution/research-store.ts",
 "src/evolution/replay.ts",
 "src/gateway/whatsapp-tts.ts",
 "src/agent/cancellation.ts",
 "src/advisor/index.ts",
 "src/gateway/index.ts",
 "src/plugins/index.ts",
 "src/tui2/shared/usePushToTalk.ts",
 // Parallel review (2026-11-18): modules emptied by the export sweep, dropped with
 // zero remaining imports (verified read-only by review agents).
 "src/presence/joi/presence.ts",
 "src/witness/types.ts",
 // Core pruning Wave 1 (2026-12-01): 100% unreachable dead modules and self-only
 // test orphans proven by full bin/ + apps/desktop/ + scripts/ import graph +
 // repo-wide string/basename grep.
 "scripts/verification-harness.ts",
 "src/continuation/parity.test.ts",
 "src/continuation/parity.ts",
 "src/engine-core/controls-math.test.ts",
 "src/engine-core/controls-math.ts",
 "src/engine-core/player.test.ts",
 "src/engine-core/player.ts",
 "src/interactive-core/event-adapter.test.ts",
 "src/interactive-core/event-adapter.ts",
 "src/interactive-core/frame-projector.test.ts",
 "src/interactive-core/frame-projector.ts",
 "src/interactive-core/lifecycle.test.ts",
 "src/interactive-core/lifecycle.ts",
 "src/interactive-core/runtime-probe.test.ts",
 "src/interactive-core/runtime-probe.ts",
 "src/interactive-core/runtime.test.ts",
 "src/interactive-core/runtime.ts",
 "src/interactive-core/session-loader.test.ts",
 "src/interactive-core/session-loader.ts",
 "src/interactive-core/terminal-owner.test.ts",
 "src/interactive-core/terminal-owner.ts",
 "src/interactive-core/worker-process.test.ts",
 "src/interactive-core/worker-process.ts",
 "src/presence/animation.test.ts",
 "src/presence/animation.ts",
 "src/presence/ansi.ts",
 "src/presence/feature-flag.test.ts",
 "src/presence/feature-flag.ts",
 "src/presence/joi/idle-frames.ts",
 "src/presence/joi/kitty-avatar.test.ts",
 "src/presence/joi/kitty-avatar.ts",
 "src/presence/joi/mimic-generator.ts",
 "src/presence/joi/panel.test.ts",
 "src/presence/joi/panel.ts",
 "src/presence/joi/renderer.test.ts",
 "src/presence/joi/renderer.ts",
 "src/presence/lifecycle.ts",
 "src/presence/state.test.ts",
 "src/presence/state.ts",
 "src/presence/types.ts",
 "src/telemetry/trailing-turn-ablation.test.ts",
 "src/telemetry/trailing-turn-eligibility.ts",
 "src/tools/set-goal.test.ts",
 "src/tools/set-goal.ts",
 "src/tui2/shared/conversation-store.test.ts",
 "src/tui2/shared/conversation-store.ts",
 "src/tui2/typeahead.test.ts",
 "src/tui2/typeahead.ts",
 "src/verification-harness/fixtures.ts",
 "src/verification-harness/run.ts",
 "src/verification-harness/score.ts",
 "src/witness/hook-runner.ts",
 "src/workbench/page.ts",
 "src/workbench/server.test.ts",
 "src/workbench/server.ts",
 // Core pruning Wave 2A (2026-12-02): unproven/blocked synthetic harness & lab
 // modules (agi-harness toy simulator, evolution-lab/control-loop with 0 accepted
 // generations, zero-caller skill-library & evolution evaluator). Live value
 // preserved: corrections, evolution store/observer/completion-gate, harness
 // learning/failure-memory/meta-improvement, bench, redteam.
 "scripts/agi-harness-evidence.ts",
 "scripts/agi-harness-live.ts",
 "scripts/agi-harness-run.ts",
 "scripts/evolution-harness.ts",
 "src/agi-harness/agent.test.ts",
 "src/agi-harness/agent.ts",
 "src/agi-harness/evidence.test.ts",
 "src/agi-harness/evidence.ts",
 "src/agi-harness/learning.test.ts",
 "src/agi-harness/learning.ts",
 "src/agi-harness/live-arm.test.ts",
 "src/agi-harness/live-arm.ts",
 "src/agi-harness/loop.test.ts",
 "src/agi-harness/loop.ts",
 "src/agi-harness/metrics.test.ts",
 "src/agi-harness/metrics.ts",
 "src/agi-harness/prng.test.ts",
 "src/agi-harness/prng.ts",
 "src/agi-harness/run.test.ts",
 "src/agi-harness/run.ts",
 "src/agi-harness/types.ts",
 "src/agi-harness/verifier.test.ts",
 "src/agi-harness/verifier.ts",
 "src/agi-harness/world.test.ts",
 "src/agi-harness/world.ts",
 "src/evolution/evaluator.ts",
 "src/harness/skill-library.ts",
 // Reviewed retirements (2026-12-02 Wave 2B pruning): unwired/zero-writer
 // subsystems (src/lifecycle, src/auditor + standalone auditor CLIs, unwired
 // src/act V2 speculative modules) and superseded TUI1 Ink remnants in
 // src/tui2/shared/ (ImageWizard, InsightsPanel, markdown, mouse, reverse-search).
 // Live value preserved: src/act V1 core, src/director, src/shadow, src/advisor,
 // src/proof-chain, src/taint, src/voice, native TUI2/TUI3 renderers.
 "bin/svelka-auditor.ts",
 "scripts/render-demo.tsx",
 "scripts/smoke-engine-harness-v2.ts",
 "scripts/smoke-image-deha-wizard.tsx",
 "scripts/smoke-markdown.tsx",
 "scripts/smoke-mouse.ts",
 "scripts/smoke-plan-usage.tsx",
 "scripts/smoke-reverse-search.ts",
 "src/act/authority.test.ts",
 "src/act/authority.ts",
 "src/act/children.test.ts",
 "src/act/children.ts",
 "src/act/effects.test.ts",
 "src/act/effects.ts",
 "src/act/harness.test.ts",
 "src/act/harness.ts",
 "src/act/leases.test.ts",
 "src/act/leases.ts",
 "src/act/supervision.test.ts",
 "src/act/supervision.ts",
 "src/act/v2-end-to-end.test.ts",
 "src/auditor/checks.test.ts",
 "src/auditor/checks.ts",
 "src/auditor/pre-guard.ts",
 "src/auditor/run.test.ts",
 "src/auditor/run.ts",
 "src/auditor/scope.ts",
 "src/auditor/tmux.test.ts",
 "src/auditor/tmux.ts",
 "src/lifecycle/abandon-stuck-goal.test.ts",
 "src/lifecycle/actor.ts",
 "src/lifecycle/coordination.ts",
 "src/lifecycle/evidence-store.ts",
 "src/lifecycle/failure.test.ts",
 "src/lifecycle/goal-store.ts",
 "src/lifecycle/hardening-a.test.ts",
 "src/lifecycle/hardening-b.test.ts",
 "src/lifecycle/index.ts",
 "src/lifecycle/lifecycle.test.ts",
 "src/lifecycle/m6-act-consumer.test.ts",
 "src/lifecycle/obligation-store.ts",
 "src/lifecycle/reconciler.ts",
 "src/lifecycle/resume-context.ts",
 "src/lifecycle/resume-injection.test.ts",
 "src/lifecycle/shared-responsibility.test.ts",
 "src/lifecycle/stale-and-resume.test.ts",
 "src/lifecycle/types.ts",
 "src/lifecycle/wire-protocol.ts",
 "src/tui2/shared/ImageWizard.tsx",
 "src/tui2/shared/InsightsPanel.tsx",
 "src/tui2/shared/markdown-stream.test.tsx",
 "src/tui2/shared/markdown.tsx",
 "src/tui2/shared/mouse.ts",
 "src/tui2/shared/reverse-search.ts",
 // Reviewed retirements (2026-12-02 Wave 3A pruning): full retirement of
 // React/Ink/Yoga (src/ink, src/native-ts, 41 Ink/Yoga-only smoke scripts, and
 // 4 legacy Ink wizard .tsx entrypoints replaced by native ANSI .ts prompts).
 // Live pure terminal primitives extracted cleanly to src/termio/ (ansi, csi,
 // dec, tokenize, parse-keypress + parse-keypress.test, stringWidth,
 // supports-hyperlinks) with all 11 primitive/lifecycle smoke suites preserved.
 "scripts/smoke-bidi.ts",
 "scripts/smoke-clearTerminal.ts",
 "scripts/smoke-colorize.ts",
 "scripts/smoke-dom-tree.ts",
 "scripts/smoke-event-classes.ts",
 "scripts/smoke-event-handlers.ts",
 "scripts/smoke-events-dispatcher.ts",
 "scripts/smoke-events-input.ts",
 "scripts/smoke-events-keyboard.ts",
 "scripts/smoke-find-owner-chain.ts",
 "scripts/smoke-focus.ts",
 "scripts/smoke-frame.ts",
 "scripts/smoke-geometry.ts",
 "scripts/smoke-hit-test.ts",
 "scripts/smoke-line-width-cache.ts",
 "scripts/smoke-log-update.ts",
 "scripts/smoke-measure-text.ts",
 "scripts/smoke-model-picker-wrap.tsx",
 "scripts/smoke-optimizer.ts",
 "scripts/smoke-osc.ts",
 "scripts/smoke-output.ts",
 "scripts/smoke-parser.ts",
 "scripts/smoke-reconciler-owner-chain.ts",
 "scripts/smoke-render-border.ts",
 "scripts/smoke-render-node-reflow.ts",
 "scripts/smoke-render-to-screen.ts",
 "scripts/smoke-screen.ts",
 "scripts/smoke-searchHighlight.ts",
 "scripts/smoke-selection.ts",
 "scripts/smoke-sgr.ts",
 "scripts/smoke-squash-text-nodes.ts",
 "scripts/smoke-stdin-error.tsx",
 "scripts/smoke-streaming-text.ts",
 "scripts/smoke-tabstops.ts",
 "scripts/smoke-terminal-focus-state.ts",
 "scripts/smoke-terminal-querier.ts",
 "scripts/smoke-terminal.ts",
 "scripts/smoke-termio-style-equal.ts",
 "scripts/smoke-widest-line.ts",
 "scripts/smoke-wrap-text.ts",
 "scripts/smoke-yoga-enums.ts",
 "src/ink/bidi.ts",
 "src/ink/clearTerminal.ts",
 "src/ink/colorize.ts",
 "src/ink/components/AlternateScreen.tsx",
 "src/ink/components/App.tsx",
 "src/ink/components/AppContext.ts",
 "src/ink/components/Box.tsx",
 "src/ink/components/ClockContext.tsx",
 "src/ink/components/CursorDeclarationContext.ts",
 "src/ink/components/ErrorOverview.tsx",
 "src/ink/components/ScrollBox.tsx",
 "src/ink/components/StdinContext.ts",
 "src/ink/components/TerminalFocusContext.tsx",
 "src/ink/components/TerminalSizeContext.tsx",
 "src/ink/components/Text.tsx",
 "src/ink/constants.ts",
 "src/ink/cursor.ts",
 "src/ink/devtools.ts",
 "src/ink/dom.ts",
 "src/ink/events/click-event.ts",
 "src/ink/events/dispatcher.ts",
 "src/ink/events/emitter.ts",
 "src/ink/events/event-handlers.ts",
 "src/ink/events/event.ts",
 "src/ink/events/focus-event.ts",
 "src/ink/events/input-event.ts",
 "src/ink/events/keyboard-event.ts",
 "src/ink/events/paste-event.ts",
 "src/ink/events/resize-event.ts",
 "src/ink/events/terminal-event.ts",
 "src/ink/events/terminal-focus-event.ts",
 "src/ink/focus.ts",
 "src/ink/frame.ts",
 "src/ink/get-max-width.ts",
 "src/ink/global.d.ts",
 "src/ink/hit-test.ts",
 "src/ink/hooks/use-app.ts",
 "src/ink/hooks/use-input.ts",
 "src/ink/hooks/use-interval.ts",
 "src/ink/hooks/use-selection.ts",
 "src/ink/hooks/use-stdin.ts",
 "src/ink/hooks/use-terminal-focus.ts",
 "src/ink/index.ts",
 "src/ink/ink.tsx",
 "src/ink/instances.ts",
 "src/ink/layout/engine.ts",
 "src/ink/layout/geometry.ts",
 "src/ink/layout/node.ts",
 "src/ink/layout/yoga.ts",
 "src/ink/line-width-cache.ts",
 "src/ink/log-update.ts",
 "src/ink/measure-text.ts",
 "src/ink/node-cache.ts",
 "src/ink/optimizer.ts",
 "src/ink/output.ts",
 "src/ink/parse-keypress.test.ts",
 "src/ink/parse-keypress.ts",
 "src/ink/reconciler.ts",
 "src/ink/render-border.ts",
 "src/ink/render-node-to-output.ts",
 "src/ink/render-to-screen.ts",
 "src/ink/renderer.ts",
 "src/ink/root.ts",
 "src/ink/screen.ts",
 "src/ink/searchHighlight.ts",
 "src/ink/selection.ts",
 "src/ink/squash-text-nodes.ts",
 "src/ink/stringWidth.ts",
 "src/ink/styles.ts",
 "src/ink/supports-hyperlinks.ts",
 "src/ink/tabstops.ts",
 "src/ink/terminal-focus-state.ts",
 "src/ink/terminal-querier.ts",
 "src/ink/terminal.ts",
 "src/ink/termio/ansi.ts",
 "src/ink/termio/csi.ts",
 "src/ink/termio/dec.ts",
 "src/ink/termio/esc.ts",
 "src/ink/termio/osc.ts",
 "src/ink/termio/parser.ts",
 "src/ink/termio/sgr.ts",
 "src/ink/termio/tokenize.ts",
 "src/ink/termio/types.ts",
 "src/ink/useTerminalNotification.ts",
 "src/ink/warn.ts",
 "src/ink/widest-line.ts",
 "src/ink/wrap-text.ts",
 "src/ink/wrapAnsi.ts",
 "src/native-ts/yoga-layout/enums.ts",
 "src/native-ts/yoga-layout/index.ts",
 "src/tui2/shared/EmailGate.tsx",
 "src/tui2/shared/StartupPicker.tsx",
 "src/tui2/shared/WirePicker.tsx",
 // Reviewed retirements (2026-12-02 Wave 3B pruning): orphaned Ink-fork shims
 // and dead vendor declarations after Wave 3A retired React/Ink/Yoga.
 "scripts/smoke-bootstrap-state.ts",
 "scripts/smoke-early-input.ts",
 "src/bootstrap/state.ts",
 "src/utils/debug.ts",
 "src/utils/earlyInput.ts",
 "src/utils/fullscreen.ts",
 "src/utils/log.ts",
 "src/vendor-shims.d.ts",
 // Reviewed retirements (2026-12-02 Wave 4 — verified by 3 parallel Nakata
 // Ollama Cloud audit workers + independent source audit): superseded
 // wire-orchestration, deprecated wire-inbox stub, unused advisor HTTP MCP
 // dev server, and zero-ref py-imports.d.ts.
 "scripts/advisor-live-mcp.mjs",
 "src/advisor/mcp-http.test.ts",
 "src/advisor/mcp-http.ts",
 "src/tools/wire-inbox.identity.test.ts",
 "src/tools/wire-inbox.ts",
 "src/tui2/wire-orchestration.test.ts",
 "src/tui2/wire-orchestration.ts",
]);
// Reviewed retirements (2026-11-18 parallel audit): 138 removed exports, each
// verified read-only by six parallel review agents — removal commit identified
// (predominantly bd5081fe "remove exported declarations nothing references", plus
// 94a8bacd API narrowing, a7fc9ce5 rebrand, bc4890b6 mascot redraw), zero live
// references confirmed repo-wide (rg across src/ and scripts/), re-export/facade
// and orphan-test checks clean. This is a REVIEWED LIST, not a baseline move:
// the export/deletion comparison stays against 3b8ad676.
const REVIEWED_EXPORT_REMOVALS = new Set([
 "src/account/observability.ts::debugAccount",
 "src/advisor/protocol.ts::DEFAULT_ADVISOR_SYSTEM_PROMPT",
 "src/advisor/types.ts::ADVISOR_CHECKPOINT_REASONS",
 "src/agent/ultrathink.ts::detectThinkTier",
 "src/agent/ultrathink.ts::thinkBudgetTokens",
 "src/agent/ultrathink.ts::thinkEffort",
 "src/agent/verification.ts::isVerifierUnreachable",
 "src/agent/verification.ts::providerHasCredentials",
 "src/agent/verification.ts::providerReachable",
 "src/agent/workstate.ts::WORK_STATE_CLOSE_TAG",
 "src/agent/workstate.ts::WORK_STATE_OPEN_TAG",
 "src/agi-harness/learning.ts::LEARNING_PROBES_PER_KEY",
 "src/agi-harness/metrics.ts::Corpus",
 "src/agi-harness/world.ts::BUG_SIGNAL_NOISE",
 "src/artifacts/store.ts::bodyHash",
 "src/auditor/tmux.ts::spawnBg",
 "src/bench/types.ts::BENCH_MODES",
 "src/cli/at-mention.ts::imageMarkdownInfo",
 "src/cli/best-of-n.ts::hasBestOfNFlag",
 "src/cli/best-of-n.ts::resolveBestOfNApply",
 "src/cli/best-of-n.ts::resolveBestOfNJudge",
 "src/cli/best-of-n.ts::resolveBestOfNKeep",
 "src/commands/builtin/goal.ts::hashGoalCheck",
 "src/corrections/session-harvest.ts::MIN_DAYS_BETWEEN_TASTE_OFFERS",
 "src/director/workflow.ts::WORKFLOW_PATTERN_NAMES",
 "src/director/workflow.ts::WorkflowRunState",
 "src/director/workflow.ts::WorkflowRunnerDeps",
 "src/director/workflow.ts::executePhase",
 "src/director/workflow.ts::getPattern",
 "src/director/workflow.ts::hasMorePhases",
 "src/director/workflow.ts::initWorkflowRun",
 "src/director/workflow.ts::patternHelp",
 "src/director/workflow.ts::workflowProgress",
 "src/gateway/whatsappSetup.ts::launchdLoaded",
 "src/harness/failure-memory.ts::detectPatterns",
 "src/harness/integration.ts::getActiveGuardrails",
 "src/harness/integration.ts::getPendingProposals",
 "src/harness/skill-library.ts::deleteSkill",
 "src/harness/skill-library.ts::listSkills",
 "src/harness/skill-library.ts::retrieveSkills",
 "src/harness/skill-library.ts::saveSkill",
 "src/harness/skill-library.ts::skillLibraryPaths",
 "src/hooks/types.ts::HookInputBase",
 "src/image/studio.ts::FREE_IMAGE_MODELS",
 "src/ink/hooks/use-selection.ts::useHasSelection",
 "src/ink/render-to-screen.ts::renderToScreen",
 "src/ink/root.ts::Root",
 "src/ink/root.ts::createRoot",
 "src/ink/termio/osc.ts::CLEAR_TERMINAL_TITLE",
 "src/ink/termio/osc.ts::_resetLinuxCopyCache",
 "src/ink/termio/types.ts::TextSegment",
 "src/ink/useTerminalNotification.ts::TerminalNotification",
 "src/ink/useTerminalNotification.ts::useTerminalNotification",
 "src/license/llm-bundled.ts::fetchBundledLlmKey",
 "src/license/llm-bundled.ts::saveBundledKey",
 "src/license/llm-provision.ts::revokeLlmKey",
 "src/license/register.ts::registerInvite",
 "src/lifecycle/types.ts::VerifierCheckResult",
 "src/lsp/client.ts::LspResponse",
 "src/lsp/types.ts::DidChangeTextDocumentParams",
 "src/lsp/types.ts::DidCloseTextDocumentParams",
 "src/lsp/types.ts::DidOpenTextDocumentParams",
 "src/lsp/types.ts::InitializeParams",
 "src/lsp/types.ts::TextDocumentContentChangeEvent",
 "src/lsp/types.ts::TextDocumentIdentifier",
 "src/lsp/types.ts::TextDocumentItem",
 "src/lsp/types.ts::VersionedTextDocumentIdentifier",
 "src/lsp/types.ts::WorkspaceFolder",
 "src/native-ts/yoga-layout/index.ts::loadYoga",
 "src/permission/types.ts::PermissionRule",
 "src/presence/animation.ts::gaze",
 "src/presence/joi/kitty-avatar.ts::mimicKittySequence",
 "src/presence/joi/kitty-avatar.ts::mimicOverlay",
 "src/presence/joi/mimic-generator.ts::cachedVideo",
 "src/presence/joi/mimic-generator.ts::queueMimic",
 "src/prompts/system.ts::SVELKA_DOCS_MAP_URL",
 "src/prompts/system.ts::computeEnvInfo",
 "src/prompts/system.ts::enhanceSystemPromptWithEnvDetails",
 "src/proof-chain/store.ts::clearCommitIntents",
 "src/proof-chain/store.ts::recordCommitment",
 "src/proof-chain/store.ts::verifyCommitment",
 "src/session/sqlite-store.ts::getSessionStats",
 "src/session/sqlite-store.ts::migrateAllJsonlSessions",
 "src/session/sqlite-store.ts::migrateJsonlSession",
 "src/session/sqlite-store.ts::searchMessages",
 "src/session/store.ts::readSessionHistoryPageAsync",
 "src/session/usage.ts::lookupPrice",
 "src/shadow/divergence.ts::detectHomogenization",
 "src/shadow/prior-feed.ts::synthesizePriorsForDomain",
 "src/shadow/types.ts::DEFAULT_BUDGET",
 "src/skills/store.ts::removeArchivedAgentSkill",
 "src/subtitle/translate.ts::TRANSLATE_USAGE",
 "src/subtitle/translate.ts::TranslateBuild",
 "src/subtitle/translate.ts::TranslateRequest",
 "src/subtitle/translate.ts::buildTranslatePrompt",
 "src/telemetry/index.ts::Metric",
 "src/telemetry/index.ts::recordMetric",
 "src/telemetry/index.ts::traceProviderCall",
 "src/telemetry/index.ts::traceToolExecution",
 "src/telemetry/latency-probe.ts::isLatencyProbeActive",
 "src/tools/wire-agents.ts::addWireAgent",
 "src/tools/wire-listener-singleton.ts::DEFAULT_WIRE_RELAY",
 "src/tools/wire-listener-singleton.ts::peekWireMessages",
 "src/tui2/shared/App.tsx::TUTORIAL_ACTIONS",
 "src/tui2/shared/App.tsx::TUTORIAL_CARDS",
 "src/tui2/shared/App.tsx::followTranscriptIfSticky",
 "src/tui2/shared/App.tsx::isSelectionCopyReady",
 "src/tui2/shared/App.tsx::isStalled",
 "src/tui2/shared/App.tsx::resolveMainMouseTrackingMode",
 "src/tui2/shared/App.tsx::shouldUseAltScreenForMouse",
 "src/tui2/shared/App.tsx::startSelectionAutoScroll",
 "src/tui2/shared/InsightsPanel.tsx::InsightsPanel",
 "src/tui2/shared/InsightsPanel.tsx::durationMetricLabel",
 "src/tui2/shared/index.tsx::enqueueSteeringMessage",
 "src/tui2/shared/kitty.ts::KITTY_MOOD_PERIOD_MS",
 "src/tui2/shared/terminal-image.tsx::TerminalMoonLogo",
 "src/tui2/shared/tui-visuals.ts::ELLIPSIS_FRAMES",
 "src/tui2/shared/tui-visuals.ts::ShimmerSegment",
 "src/tui2/shared/tui-visuals.ts::shimmerSegments",
 "src/tui2/shared/tui-visuals.ts::toolActionLabel",
 "src/tui2/shared/tui-visuals.ts::toolDetailLine",
 "src/tui2/shared/types.ts::AppProps",
 "src/tui2/shared/types.ts::EffortPickerPrompt",
 "src/tui2/shared/types.ts::ModelPickerPrompt",
 "src/tui2/shared/types.ts::SkillPickerPrompt",
 "src/tui2/shared/vim.ts::UNDO_CAP",
 "src/tui2/swarm-view.ts::sessionLabel",
 "src/tui2/terminal-image.ts::moonImageSequence",
 "src/tui2/view.ts::activityPhaseKind",
 "src/tui2/view.ts::formatThinkingDuration",
 "src/video/pricing.ts::secondsForBudget",
 "src/voice/config.ts::isVoiceInputReady",
 "src/workbench/board.ts::BoardStore",
 "src/workbench/board.ts::formatCardId",
 "src/workbench/git-actions.ts::GitFileStatus",
 "src/workbench/server.ts::startWorkbench",
 "src/workbench/server.ts::workbenchMain",
 // Reviewed retirements (2026-12-02 Wave 2B pruning): unwired V2 speculative
 // re-exports removed from src/act/index.ts (zero external callers; V1 core intact).
 "src/act/index.ts::superviseParent",
 "src/act/index.ts::parentCleared",
 "src/act/index.ts::ChildPolicy",
 "src/act/index.ts::SupervisionDecision",
 "src/act/index.ts::LeaseStore",
 "src/act/index.ts::LeaseError",
 "src/act/index.ts::budgetExhausted",
 "src/act/index.ts::extendBudget",
 "src/act/index.ts::Lease",
 "src/act/index.ts::Budget",
 "src/act/index.ts::AuthorityStore",
 "src/act/index.ts::ApprovalStore",
 "src/act/index.ts::AuthorityError",
 "src/act/index.ts::isCurrentlyAuthorized",
 "src/act/index.ts::AuthorityGrant",
 "src/act/index.ts::Approval",
 "src/act/index.ts::ApprovalStatus",
 "src/act/index.ts::EffectStore",
 "src/act/index.ts::EffectError",
 "src/act/index.ts::hasUnresolvedEffects",
 "src/act/index.ts::idempotencyKey",
 "src/act/index.ts::isEffectResolved",
 "src/act/index.ts::EFFECT_RESOLVED",
 "src/act/index.ts::EFFECT_UNRESOLVED",
 "src/act/index.ts::EffectRecord",
 "src/act/index.ts::EffectStatus",
 "src/act/index.ts::delegate",
 "src/act/index.ts::evaluateJoin",
 "src/act/index.ts::parentMayComplete",
 "src/act/index.ts::isChildAcceptable",
 "src/act/index.ts::childDisposition",
 "src/act/index.ts::DelegationSpec",
 "src/act/index.ts::DelegationRecord",
 "src/act/index.ts::ChildDisposition",
 "src/act/index.ts::JoinResult",
 "src/act/index.ts::HARNESS_OWNERSHIP",
 "src/act/index.ts::hasBudget",
 "src/act/index.ts::isAuthorized",
 "src/act/index.ts::harnessDisposition",
 "src/act/index.ts::GuardState",
 "src/act/index.ts::AuthorityFact",
 "src/act/index.ts::EvidenceFact",
 "src/act/index.ts::HarnessView",
 // ef2ed3c (2026-12-16) "remove redteam and enterprise security modules from
 // OSS tree": the enterprise-only plugin filter went with them; zero remaining
 // references repo-wide. Removed after OSS_RELEASE_BASE, so it only shows up
 // when the policy is anchored on the OSS history.
 "src/cli/headless-runtime-setup.ts::filterEnterprisePlugins",
]);

export function isReviewedApiRetirement(error) {
 if (error.kind === "deleted-module") return REVIEWED_DELETED_MODULES.has(error.path);
 if (error.kind !== "removed-export") return false;
 return (error.path === "src/voice/index.ts" && ["startRealtime", "RealtimeCallbacks", "RealtimeOptions"].includes(error.name)) ||
  (error.path === "src/voice/scripts.ts" && error.name === "VOICE_REALTIME_SCRIPT") ||
  (error.path === "src/tools/wire-listener-singleton.ts" && ["DEFAULT_IMMEDIATE_ACK", "tryClaimAndAck"].includes(error.name)) ||
  REVIEWED_EXPORT_REMOVALS.has(`${error.path}::${error.name}`);
}

function git(cwd, args) {
 const env = { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1" };
 for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES"]) delete env[name];
 return execFileSync("git", ["-c", "core.fsmonitor=false", ...args], {
  cwd, env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024,
  stdio: ["ignore", "pipe", "pipe"],
 });
}

function hasCommit(root, sha) {
 try { git(root, ["cat-file", "-e", `${sha}^{commit}`]); return true; }
 catch { return false; }
}

/** First pinned repository-policy baseline present in this clone. */
export function selectRepositoryBaseline(root, baselines = REPOSITORY_BASELINES) {
 const found = baselines.find(sha => hasCommit(root, sha));
 if (found) return found;
 throw new Error(`repository policy baseline not found: none of ${baselines.join(", ")} is in this clone (shallow clone? run \`git fetch --unshallow\`)`);
}

function list(raw) { return [...new Set(raw.split("\0").filter(Boolean))].sort(); }
function parse(code, path) {
 return parseSync(code, {
  filename: path, babelrc: false, configFile: false,
  parserOpts: { sourceType: "unambiguous", plugins: ["typescript", ...(path.endsWith(".tsx") ? ["jsx"] : []), "decorators-legacy"] },
 });
}

function bindingNames(pattern) {
 if (!pattern) return [];
 if (pattern.type === "Identifier") return [pattern.name];
 if (pattern.type === "AssignmentPattern") return bindingNames(pattern.left);
 if (pattern.type === "RestElement") return bindingNames(pattern.argument);
 if (pattern.type === "ArrayPattern") return pattern.elements.flatMap(bindingNames);
 if (pattern.type === "ObjectPattern") return pattern.properties.flatMap(p => bindingNames(p.type === "RestElement" ? p.argument : p.value));
 return [];
}

function explicitExports(ast) {
 const names = new Map();
 const stars = [];
 for (const node of ast.program.body) {
  if (node.type === "ExportDefaultDeclaration" || node.type === "TSExportAssignment") { names.set("default", "value"); continue; }
  if (node.type === "ExportAllDeclaration") { stars.push(`${node.exportKind ?? "value"}:${node.source.value}`); continue; }
  if (node.type !== "ExportNamedDeclaration") continue;
  for (const item of node.specifiers ?? []) {
   const name = item.exported?.name ?? item.exported?.value;
   if (name) names.set(name, node.exportKind === "type" || item.exportKind === "type" ? "type" : "reexport");
  }
  const declaration = node.declaration;
  if (!declaration) continue;
  const kind = declaration.type === "TSInterfaceDeclaration" || declaration.type === "TSTypeAliasDeclaration" ? "type" : "value";
  if (declaration.id?.name) names.set(declaration.id.name, kind);
  for (const item of declaration.declarations ?? []) for (const name of bindingNames(item.id)) names.set(name, kind);
 }
 return { names, stars: stars.sort() };
}

function inside(root, path) {
 const rel = relative(root, path);
 return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith("../") && !rel.startsWith("..\\"));
}

function readSource(root, path) {
 const full = resolve(root, path);
 if (!inside(root, full)) throw new Error("source path escapes repository");
 const stat = lstatSync(full);
 if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("source is not a regular non-symlink file");
 if (!inside(root, realpathSync(full))) throw new Error("source resolves outside repository");
 // Leaf substitution is refused; this preflight is not a filesystem sandbox.
 const fd = openSync(full, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
 try {
  const opened = fstatSync(fd);
  if (!opened.isFile() || opened.size > MAX_SOURCE_BYTES) throw new Error("source is not regular or exceeds the 16 MiB audit bound");
  return readFileSync(fd, "utf8");
 } finally { closeSync(fd); }
}

export function inspectRefactor({ cwd = process.cwd(), base, repositoryPolicy = false }) {
 if (repositoryPolicy) {
  if (base !== undefined && !REPOSITORY_BASELINES.includes(base)) throw new Error("repository policy baseline cannot be overridden");
 } else if (typeof base !== "string" || !/^[0-9a-f]{7,40}$/i.test(base)) throw new Error("--base must be an existing commit SHA (7-40 hexadecimal characters)");
 const root = realpathSync(git(cwd, ["rev-parse", "--show-toplevel"]).trim());
 if (repositoryPolicy) base = selectRepositoryBaseline(root);
 const resolvedBase = git(root, ["rev-parse", "--verify", `${base}^{commit}`]).trim();
 const head = git(root, ["rev-parse", "HEAD"]).trim();
 git(root, ["merge-base", "--is-ancestor", resolvedBase, head]);
 // The OSS squash already contains the voice retirement; only the historical
 // monorepo base can (and must) still prove it is an ancestor of HEAD.
 if (repositoryPolicy && resolvedBase === REPOSITORY_BASE) git(root, ["merge-base", "--is-ancestor", VOICE_RETIREMENT, head]);
 const sourcePaths = list(git(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"])).filter(p => SOURCE.test(p));
 const baselinePaths = new Set(list(git(root, ["ls-tree", "-r", "-z", "--name-only", resolvedBase, "--"])));
 const changedPaths = list(git(root, ["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--name-only", "-z", resolvedBase, "--"])).filter(p => SOURCE.test(p));
 const syntaxErrors = [], apiErrors = [], parsed = new Map();
 const deleted = new Set(list(git(root, ["ls-files", "--deleted", "-z"])));
 for (const path of sourcePaths) {
  if (deleted.has(path)) continue;
  try { parsed.set(path, explicitExports(parse(readSource(root, path), path))); }
  catch (error) { syntaxErrors.push({ path, error: error instanceof Error ? error.message : String(error) }); }
 }
 for (const path of changedPaths) {
  if (!baselinePaths.has(path)) continue;
  if (deleted.has(path) || !sourcePaths.includes(path)) { apiErrors.push({ path, kind: "deleted-module" }); continue; }
  const after = parsed.get(path);
  if (!after) continue; // A failed source read/parse is already a blocking error.
  let before;
  try { before = explicitExports(parse(git(root, ["show", `${resolvedBase}:${path}`]), path)); }
  catch (error) { apiErrors.push({ path, kind: "unreadable-baseline", error: error instanceof Error ? error.message : String(error) }); continue; }
  for (const [name, kind] of before.names) {
   if (!after.names.has(name)) apiErrors.push({ path, name, kind: "removed-export" });
   else if (kind === "value" && after.names.get(name) === "type") apiErrors.push({ path, name, kind: "value-became-type-only" });
  }
  if (JSON.stringify(before.stars) !== JSON.stringify(after.stars)) apiErrors.push({ path, kind: "export-star-routing-changed" });
 }
 if (git(root, ["rev-parse", "HEAD"]).trim() !== head) apiErrors.push({ path: ".git/HEAD", kind: "concurrent-head-change" });
 const reviewedApiChanges = repositoryPolicy ? apiErrors.filter(isReviewedApiRetirement) : [];
 const blockingApiErrors = repositoryPolicy ? apiErrors.filter(error => !isReviewedApiRetirement(error)) : apiErrors;
 return { ok: syntaxErrors.length === 0 && blockingApiErrors.length === 0, base: resolvedBase, head, checkedFiles: parsed.size, changedModules: changedPaths.length, syntaxErrors, apiErrors: blockingApiErrors, reviewedApiChanges };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
 try {
  const args = process.argv.slice(2);
  let base, cwd, repositoryPolicy = false;
  for (let i = 0; i < args.length; i++) {
   if (args[i] === "--base" && args[i + 1]) base = args[++i];
   else if (args[i] === "--root" && args[i + 1]) cwd = args[++i];
   else if (args[i] === "--repository-policy") repositoryPolicy = true;
   else throw new Error("usage: refactor-integrity.mjs (--base COMMIT | --repository-policy) [--root CHECKOUT]");
  }
  const report = inspectRefactor({ cwd, base, repositoryPolicy });
  console.log(JSON.stringify(report, null, 2));
  process.exitCode = report.ok ? 0 : 1;
 } catch (error) {
  console.error(`Refactor integrity check failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 2;
 }
}
