import type { LocalCommand } from "../types.ts";

export const ssoCommand: LocalCommand = {
  type: "local",
  name: "sso",
  description: "Manage optional company single sign-on (OIDC).",
  async execute(input) {
    const action = (input.args[0] ?? "status").toLowerCase();
    const { isEnterpriseSecurityAddonActive } = await import("../../security/enterprise-policy.ts");
    if (!isEnterpriseSecurityAddonActive()) {
      return { content: "Company SSO belongs to the optional Nakata Enterprise Security plugin. Standard Nakata authentication is unchanged.", isError: true };
    }
    const {
      enterpriseSsoLogin,
      enterpriseSsoLogout,
      enterpriseSsoStatus,
    } = await import("../../security/enterprise-oidc.ts");
    if (action === "status") {
      const status = await enterpriseSsoStatus();
      return {
        content: [
          "Nakata Enterprise SSO",
          "  provider:      " + (status.configured ? "OIDC configured" : "not configured"),
          "  required:      " + (status.required ? "yes" : "no"),
          "  authenticated: " + (status.authenticated ? "yes" : "no"),
          ...(status.email ? ["  identity:      " + status.email] : []),
          ...(status.expiresAt ? ["  token expires: " + status.expiresAt] : []),
          ...(status.reason ? ["  status:        " + status.reason] : []),
        ].join("\n"),
      };
    }
    if (action === "login") {
      try {
        const status = await enterpriseSsoLogin();
        return { content: "✓ Company SSO authenticated" + (status.email ? "\n  " + status.email : "") + "\n  Token signature and enterprise claims verified." };
      } catch (error) {
        return { content: "Company SSO failed: " + (error instanceof Error ? error.message : String(error)), isError: true };
      }
    }
    if (action === "logout") {
      enterpriseSsoLogout();
      return { content: "Company SSO session cleared. Required enterprise access remains blocked until the next successful /sso login." };
    }
    return { content: "Usage: /sso [status|login|logout]", isError: true };
  },
};
