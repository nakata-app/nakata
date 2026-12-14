import type { LocalCommand } from "../types.ts";
import {
  enterpriseSecurityPreferencePath,
  readEnterpriseSecurityPreference,
  setEnterpriseSecurityPreference,
} from "../../security/enterprise-activation.ts";
import { enterprisePolicyStatus, isEnterpriseSecurityAddonActive } from "../../security/enterprise-policy.ts";
import { loadConfiguredPlugins, pluginLoader } from "../../plugins/loader.ts";
import { pluginManager } from "../../plugins/plugin.ts";

const PLUGIN_ID = "nakata-enterprise-security";

export function createEnterpriseCommand(
  preferencePath: () => string = enterpriseSecurityPreferencePath,
): LocalCommand {
  return {
    type: "local",
    name: "enterprise",
    description: "Remember and manage the optional Nakata Enterprise Security add-on.",
    async execute(input, ctx) {
      const stateFile = preferencePath();
    const action = (input.args[0] ?? "status").toLowerCase();
    const mandatory = process.env.NAKATA_ENTERPRISE_SECURITY_REQUIRED === "1";

    if (action === "status") {
      const preference = readEnterpriseSecurityPreference(stateFile);
      const legacySettings = Array.isArray(ctx.settings.plugins) && ctx.settings.plugins.some((entry) =>
        entry === PLUGIN_ID || (!!entry && typeof entry === "object" &&
          ((entry as { id?: unknown }).id === PLUGIN_ID || (entry as { path?: unknown }).path === PLUGIN_ID) &&
          (entry as { enabled?: unknown }).enabled !== false),
      );
      const loaded = pluginManager.getPlugins().some(plugin => plugin.id === PLUGIN_ID);
      const enabled = mandatory || (preference.configured ? preference.enabled || !!preference.error : legacySettings || loaded);
      const policy = enterprisePolicyStatus();
      const source = mandatory ? "MDM enforced" : preference.error ? "persistent state unreadable · fail-closed" :
        preference.configured ? "persistent user choice" : legacySettings ? "legacy settings entry" : "default off";
      const preferenceLabel = preference.error ?? (preference.configured
        ? "saved at " + (preference.updatedAt ?? "unknown time")
        : "no saved choice");
      return {
        content: [
          "Nakata Enterprise Security",
          "  state:       " + (enabled ? "ENABLED" : "disabled"),
          "  source:      " + source,
          "  runtime:     " + (isEnterpriseSecurityAddonActive() ? "loaded" : enabled ? "restart/reload required" : "standard Nakata mode"),
          "  policy:      " + (enabled ? policy.ready ? "verified · SHA-256 pinned" : "NOT READY · " + (policy.reason ?? "managed policy missing; protected actions fail closed") : "not checked while disabled"),
          "  preference:  " + preferenceLabel,
          "  state file:  " + stateFile,
          "",
          "Use /enterprise enable or /enterprise disable to save an explicit choice.",
        ].join("\n"),
      };
    }

    if (action === "enable" || action === "on") {
      if (mandatory) {
        return { content: "Enterprise Security is already mandatory under MDM policy. A local preference cannot override it." };
      }
      const saved = setEnterpriseSecurityPreference(true, stateFile);
      if (saved.error) return { content: "Could not save Enterprise Security preference: " + saved.error, isError: true };
      await loadConfiguredPlugins([PLUGIN_ID], ctx.cwd, { enterpriseActivationFile: stateFile });
      const policy = enterprisePolicyStatus();
      return {
        content: [
          "✓ Nakata Enterprise Security enabled and saved as a persistent preference.",
          "  It no longer depends on settings.json.",
          policy.ready
            ? "  Managed policy: verified. Enterprise controls are active."
            : "  Managed policy: NOT READY. Protected actions remain fail-closed until a valid centrally managed policy is installed.",
          "  Use /enterprise status to inspect the state.",
        ].join("\n"),
      };
    }

    if (action === "disable" || action === "off") {
      if (mandatory) {
        return { content: "Cannot disable Enterprise Security: NAKATA_ENTERPRISE_SECURITY_REQUIRED=1 is enforced by the device administrator.", isError: true };
      }
      const saved = setEnterpriseSecurityPreference(false, stateFile);
      if (saved.error) return { content: "Could not save Enterprise Security preference: " + saved.error, isError: true };
      await pluginLoader.unloadPlugin(PLUGIN_ID);
      return {
        content: [
          "✓ Nakata Enterprise Security disabled and the choice was saved.",
          "  This explicit preference overrides any old settings.json plugin entry.",
          "  Standard Nakata permissions and capabilities are restored.",
        ].join("\n"),
      };
    }

    return {
      content: [
        "Usage: /enterprise [status|enable|disable]",
        "  status   Show the saved choice and policy readiness.",
        "  enable   Persistently enable the optional Enterprise Security add-on.",
        "  disable  Persistently disable it (unless MDM requires it).",
      ].join("\n"),
      isError: true,
    };
    },
  };
}

export const enterpriseCommand = createEnterpriseCommand();
