import {
  activateEnterpriseSecurityAddon,
  deactivateEnterpriseSecurityAddon,
  enterprisePolicyStatus,
  enterpriseIdentityGateStatus,
  setEnterpriseIdentityGate,
  setEnterprisePostureGate,
} from "../security/enterprise-policy.ts";
import {
  applyEnterpriseEgressProxy,
  checkEnterpriseIntegrations,
  enterpriseIntegrationsRequired,
  isEnterpriseSiemRequired,
  restoreEnterpriseEgressProxy,
  sendEnterpriseAuditEvent,
  flushEnterpriseAuditQueue,
  loadEnterpriseIntegrationConfig,
} from "../security/enterprise-integrations.ts";
import { refreshEnterpriseIdentityGate } from "../security/enterprise-oidc.ts";
import { checkEnterpriseScimUserProvisioning } from "../security/enterprise-scim-service.ts";
import { definePlugin } from "./plugin.ts";

let postureRefreshTimer: ReturnType<typeof setInterval> | undefined;
let siemRetryTimer: ReturnType<typeof setInterval> | undefined;
let postureRefreshRunning = false;

async function refreshPosture(ctx: { log: (message: string) => void }, sessionId: string): Promise<void> {
  if (postureRefreshRunning) return;
  postureRefreshRunning = true;
  try {
    let proxy;
    try {
      proxy = applyEnterpriseEgressProxy();
    } catch (error) {
      const reason = "Enterprise integrations configuration could not be loaded: " + (error instanceof Error ? error.message : String(error));
      setEnterpriseIdentityGate(true, false, reason);
      setEnterprisePostureGate(true, false, reason);
      ctx.log(reason);
      return;
    }
    if (!proxy.ok && (proxy.configured || proxy.required || enterpriseIntegrationsRequired())) {
      const reason = "Required enterprise egress proxy is unavailable: " + proxy.detail;
      setEnterpriseIdentityGate(true, false, reason);
      setEnterprisePostureGate(true, false, reason);
      ctx.log(reason);
      return;
    }
    const identity = await refreshEnterpriseIdentityGate();
    const integrations = await checkEnterpriseIntegrations({ userName: identity.email });
    const required = enterpriseIntegrationsRequired() || !integrations.ready || integrations.checks.some(check => check.required);
    const failed = integrations.checks.filter(check => check.required && !check.ok);
    const reason = integrations.reason ?? (failed.length ? failed.map(check => check.id + ": " + check.detail).join("; ") : undefined);
    setEnterprisePostureGate(required, integrations.ready, reason, 600_000);
    if (!integrations.ready) ctx.log("Enterprise integration posture check failed: " + (reason ?? "unknown"));
    try {
      await sendEnterpriseAuditEvent({
        action: "nakata.enterprise.posture_check",
        outcome: integrations.ready ? "success" : "failure",
        sessionId,
        actor: identity.email,
        reason,
        attributes: { ready: integrations.ready, required, checkCount: integrations.checks.length },
      });
    } catch (error) {
      if (isEnterpriseSiemRequired()) setEnterprisePostureGate(true, false, "Required SIEM posture event delivery failed.");
      ctx.log("SIEM posture event delivery failed: " + (error instanceof Error ? error.message : String(error)));
    }
  } finally {
    postureRefreshRunning = false;
  }
}

const enterpriseSecurityPlugin = definePlugin({
  id: "nakata-enterprise-security",
  name: "Nakata Enterprise Security",
  version: "1.1.0",
  description: "Optional, company-managed identity, device posture, egress and AI data controls.",
  async activate(ctx) {
    activateEnterpriseSecurityAddon();
    const policy = enterprisePolicyStatus();
    if (!policy.ready) {
      ctx.log("Enterprise Security enabled but not ready: " + (policy.reason ?? "managed policy unavailable"));
      setEnterprisePostureGate(true, false, "Managed policy is not ready.");
      return;
    }
    await refreshPosture(ctx, ctx.sessionId);
    postureRefreshTimer = setInterval(() => {
      void refreshPosture(ctx, ctx.sessionId).catch(error => {
        setEnterprisePostureGate(true, false, error instanceof Error ? error.message : "Enterprise posture refresh failed.");
        ctx.log("Enterprise posture refresh failed closed.");
      });
    }, 300_000);
    postureRefreshTimer.unref?.();
    void flushEnterpriseAuditQueue({ limit: 500 }).then(result => {
      if (result.pending > 0 || result.failed > 0) ctx.log("SIEM durable retry completed: " + result.delivered + " delivered, " + result.pending + " pending.");
    }).catch(error => ctx.log("SIEM durable retry could not run: " + (error instanceof Error ? error.message : String(error))));
    siemRetryTimer = setInterval(() => {
      void flushEnterpriseAuditQueue({ limit: 500 }).then(result => {
        if (result.delivered > 0 || result.failed > 0) ctx.log("SIEM durable retry: " + result.delivered + " delivered, " + result.failed + " failed, " + result.pending + " pending.");
      }).catch(error => ctx.log("SIEM durable retry failed: " + (error instanceof Error ? error.message : String(error))));
    }, 15_000);
    siemRetryTimer.unref?.();
    try {
      await sendEnterpriseAuditEvent({
        action: "nakata.enterprise.session_start",
        outcome: "info",
        sessionId: ctx.sessionId,
        actor: enterpriseIdentityGateStatus().actor,
        attributes: { policyReady: policy.ready },
      });
    } catch (error) {
      ctx.log("SIEM session-start delivery failed: " + (error instanceof Error ? error.message : String(error)));
    }
  },
  hooks: [
    {
      event: "PreToolUse",
      async handler(ctx, input) {
        // Re-read the local SCIM lifecycle state before every protected tool
        // attempt. This makes IdP PATCH active=false / DELETE effective on the
        // next tool call instead of waiting for the five-minute posture timer.
        try {
          const managedConfig = loadEnterpriseIntegrationConfig();
          if (enterpriseIntegrationsRequired() || managedConfig?.scimProvisioning?.required) {
            const actor = enterpriseIdentityGateStatus().actor;
            if (!actor) {
              setEnterpriseIdentityGate(true, false, "Required SCIM identity has no authenticated actor.");
              return { decision: "block" as const, reason: "Required SCIM identity is unavailable; tool execution was stopped." };
            }
            const provisioned = checkEnterpriseScimUserProvisioning(actor, managedConfig);
            if (!provisioned.ok) {
              setEnterpriseIdentityGate(true, false, "SCIM provisioning check failed: " + provisioned.detail);
              return { decision: "block" as const, reason: "SCIM user is not actively provisioned; tool execution was stopped." };
            }
          }
        } catch (error) {
          setEnterpriseIdentityGate(true, false, error instanceof Error ? error.message : "SCIM provisioning check failed.");
          return { decision: "block" as const, reason: "SCIM provisioning could not be verified; tool execution was stopped." };
        }
        try {
          await sendEnterpriseAuditEvent({
            action: "nakata.enterprise.tool_attempt",
            outcome: "info",
            sessionId: ctx.sessionId,
            actor: enterpriseIdentityGateStatus().actor,
            resource: String(input.tool_name ?? input.toolName ?? "unknown"),
            attributes: {
              provider: typeof input.provider === "string" ? input.provider : null,
              model: typeof input.model === "string" ? input.model : null,
            },
          });
        } catch (error) {
          const reason = error instanceof Error ? error.message : "SIEM delivery failed.";
          ctx.log("SIEM tool-attempt delivery failed: " + reason);
          if (isEnterpriseSiemRequired()) return { decision: "block" as const, reason: "Required SIEM audit delivery failed; tool execution was stopped." };
        }
      },
    },
    {
      event: "PostToolUse",
      async handler(ctx, input) {
        try {
          const response = input.tool_response && typeof input.tool_response === "object"
            ? input.tool_response as Record<string, unknown>
            : {};
          await sendEnterpriseAuditEvent({
            action: "nakata.enterprise.tool_result",
            outcome: response.isError === true ? "failure" : "success",
            sessionId: ctx.sessionId,
            actor: enterpriseIdentityGateStatus().actor,
            resource: String(input.tool_name ?? input.toolName ?? "unknown"),
          });
        } catch (error) {
          ctx.log("SIEM tool-result delivery failed: " + (error instanceof Error ? error.message : String(error)));
        }
      },
    },
  ],
  async deactivate() {
    if (postureRefreshTimer) clearInterval(postureRefreshTimer);
    if (siemRetryTimer) clearInterval(siemRetryTimer);
    postureRefreshTimer = undefined;
    siemRetryTimer = undefined;
    postureRefreshRunning = false;
    if (process.env.NAKATA_ENTERPRISE_SECURITY_REQUIRED === "1") {
      // MDM-mandated enforcement cannot be cleared by a user-driven plugin unload.
      // The last posture attestation expires after ten minutes and then blocks.
      activateEnterpriseSecurityAddon();
      return;
    }
    setEnterprisePostureGate(false, false, "Enterprise Security plugin is disabled.");
    setEnterpriseIdentityGate(false, false, "Enterprise Security plugin is disabled.");
    restoreEnterpriseEgressProxy();
    deactivateEnterpriseSecurityAddon();
  },
});

export default enterpriseSecurityPlugin;
