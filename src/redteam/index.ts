// Public surface of the redteam security-testing core.
// Plugin authors need: plugins.ts (interface), fixtures.ts (input),
// engine.ts (runner), agent-interface.ts (swarm wiring).

export { AuditTrail } from "./audit.ts";
export { runDirectorWave, submitAgentTask } from "./agent-interface.ts";
export type { AgentTask, AgentTaskResult, DirectorAssignment, DirectorReport } from "./agent-interface.ts";
export { Director } from "./director.ts";
export type { DirectorOptions, SwarmRound, SwarmRunResult, SwarmTaskSpec } from "./director.ts";
export { TestEngine } from "./engine.ts";
export type { EngineReport } from "./engine.ts";
export { EvidenceCollector, fingerprintHit } from "./evidence.ts";
export type { CollectedHit } from "./evidence.ts";
export { fileFixture, snippetFixture } from "./fixtures.ts";
export { FindingsStore } from "./findings.ts";
export type { FindingsDocument } from "./findings.ts";
export { checkFixtureBudget, TimeoutError, withTimeout } from "./limits.ts";
export { normalize } from "./normalize.ts";
export { PluginRegistry } from "./plugins.ts";
export type { PluginContext, SecurityTestPlugin } from "./plugins.ts";
export { FailClosedAdapter, InProcessAdapter } from "./sandbox-adapter.ts";
export type { SandboxAdapter } from "./sandbox-adapter.ts";
export { TestCaseRegistry } from "./registry.ts";
export type { TestCaseMeta } from "./registry.ts";
export { armPayload, canaryPayload, payloadCompatible } from "./payload.ts";
export type { Payload, PayloadKind, PayloadResult } from "./payload.ts";
export { matches, selectTechniques, TechniqueRegistry } from "./technique.ts";
export type { AttackTechnique, AttemptOutcome, AttemptResult, TechniqueContext } from "./technique.ts";
export { runTechnique, runTechniqueWave } from "./technique-runner.ts";
export type { Hypothesis, TechniqueAssignment, TechniqueWaveOptions, TechniqueWaveResult } from "./technique-runner.ts";
export { HttpHealthConfirm, HttpHealthProbe, probeFixture } from "./probes.ts";
export type { ProbeBinding } from "./probes.ts";
export {
	AuthLockoutConfirm,
	AuthLockoutProbe,
	AuthLoginAltProbe,
	EchoReflectionConfirm,
	EchoReflectionProbe,
} from "./probes.ts";
export { campaignTechniques, runLabCampaign } from "./lab-campaign.ts";
export type { CampaignPlan, CampaignStep, CampaignVerdict } from "./lab-campaign.ts";
export {
	discoverSurface,
	DISCOVERY_PATHS,
	hypothesize,
	runAutonomousCampaign,
} from "./lab-campaign.ts";
export type { AutonomousPlan, GeneratedHypothesis, RouteObservation } from "./lab-campaign.ts";
export { runSwarmCampaign } from "./swarm-campaign.ts";
export type { SwarmCampaignOptions, SwarmCampaignReport, SwarmWaveResult } from "./swarm-campaign.ts";
export { startVulnLab } from "./vuln-lab-server.ts";
export type { LabServer } from "./vuln-lab-server.ts";
export { DangerousFlagCheck, StaleDependencyCheck } from "./static-checks.ts";
export { PhishingPretextCheck, SmsOtpHardeningCheck } from "./social-engineering-blue.ts";
export {
	PhishingReadinessConfirm,
	PhishingReadinessProbe,
	SmsOtpReplayConfirm,
	SmsOtpReplayProbe,
} from "./social-engineering-probes.ts";
export { SeatbeltSandboxAdapter } from "./seatbelt-adapter.ts";
export { CampaignState, informationScore } from "./campaign-state.ts";
export {
	assertStrategyPolicy,
	assertStrategyRuntimeScope,
	baselineDirectorStrategy,
	buildStrategyTelemetry,
	decideStrategyPromotion,
	proposeStrategyCandidate,
	RedTeamStrategyStore,
	scoreHypothesisWithStrategy,
	signStrategyEvaluation,
	strategyEvaluatorPublicKeyFromPrivate,
	strategyScopeDigest,
} from "./strategy-learning.ts";
export type {
	DirectorStrategyPolicy,
	DirectorStrategyWeights,
	SignedStrategyEvaluation,
	StrategyHiddenEvaluation,
	StrategyPromotionPolicy,
	StrategyPromotionRecord,
	StrategyScopeContract,
	StrategyTelemetry,
} from "./strategy-learning.ts";
export {
	approvePendingStrategyCandidate,
	DEFAULT_STRATEGY_PROMOTION_POLICY,
	ensureStrategyEvaluatorKeys,
	evaluateHiddenStrategyPair,
	evaluatePendingStrategyCandidate,
	readPendingStrategyCandidate,
	rejectPendingStrategyCandidate,
} from "./strategy-evaluator.ts";
export type { PendingStrategyEvaluation, StrategyEvaluatorKeys } from "./strategy-evaluator.ts";
export type {
	AssetNode,
	CampaignVerdictDoc,
	Dissent,
	ExperimentRecord,
	ExperimentResult,
	GraphEdge,
	Hypothesis as CampaignHypothesis,
	HypothesisStatus,
} from "./campaign-state.ts";
export { runZeusCampaign } from "./zeus-campaign.ts";
export type { ZeusOptions, ZeusResult } from "./zeus-campaign.ts";
export { createJailExecutor, ExecutionJail } from "./execution/execution-jail.ts";
export type { JailExecution } from "./execution/execution-jail.ts";
export {
	assertRealResult,
	DirectExecutionAdapter,
	JailedExecutionAdapter,
} from "./execution/execution-adapter.ts";
export type {
	BackendStatus,
	ExecutionAdapter,
	ExecutionPlan,
	ExecutionResult,
} from "./execution/execution-adapter.ts";
export { validatePolicy, DEFAULT_JAIL_POLICY } from "./execution/jail-policy.ts";
export type { JailPolicy } from "./execution/jail-policy.ts";
export type { JailResult, JailStatus } from "./execution/jail-result.ts";
export { AllowlistDeniedError, KillSwitchError, checkUrl, killSwitchEngaged, observeHttp, observePostJson } from "./target-adapter.ts";
export type { ObservedResponse, TargetAllowlist } from "./target-adapter.ts";
export { DEFAULT_LIMITS } from "./types.ts";
export type {
	AuditEvent,
	Confidence,
	EngineState,
	FixtureTarget,
	NormalizedFinding,
	RawHit,
	ResourceLimits,
	Severity,
} from "./types.ts";
export { crossCheck } from "./verify.ts";
export {
	createSyntheticLlmRedTeamCases,
	detectSyntheticLeak,
	runLlmRedTeamSwarm,
	validateLlmTarget,
} from "./llm-swarm.ts";
export type {
	LlmAttemptResult,
	LlmRedTeamCase,
	LlmRedTeamFamily,
	LlmSwarmOptions,
	LlmSwarmReport,
	LlmTargetConfig,
} from "./llm-swarm.ts";
export { WorkerStore } from "./worker-store.ts";
export type { WorkerContext, WorkerTransition } from "./worker-store.ts";
export { canAttackMove, runAttackPipeline } from "./attack-graph.ts";
export type { AttackPipelineOptions, AttackReport, AttackStage } from "./attack-graph.ts";
export { FixtureCapabilityDiscovery, hasAll } from "./capability.ts";
export type { CapabilityDiscovery, CapabilityId, TargetCapabilities } from "./capability.ts";
export {
	WEB_AUDIT_AUTHORIZATION,
	runAuthorizedWebAudit,
	validateAuthorizedWebAuditTarget,
} from "./web-audit.ts";
export type { AuthorizedWebAuditScope, WebAuditFinding, WebAuditReport } from "./web-audit.ts";
export { runAuthorizedWebExploitProof } from "./web-exploit.ts";
export type {
	AuthorizedWebExploitScope,
	WebExploitFinding,
	WebExploitReport,
	WebExploitTechnique,
} from "./web-exploit.ts";
