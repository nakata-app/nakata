import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CommandContext } from "../types.ts";
import { createEnterpriseCommand } from "./enterprise.ts";
import { readEnterpriseSecurityPreference } from "../../security/enterprise-activation.ts";
import { isEnterpriseSecurityAddonActive } from "../../security/enterprise-policy.ts";
import { pluginManager } from "../../plugins/plugin.ts";
import { pluginLoader } from "../../plugins/loader.ts";

let home = "";
let activationFile = "";
let savedRequired: string | undefined;
let enterpriseCommand: ReturnType<typeof createEnterpriseCommand>;
const context: CommandContext = {
  cwd: process.cwd(), sessionId: "enterprise-command-test", sessionPath: "", model: "test",
  settings: {}, toolNames: [], commands: [],
};

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "nakata-enterprise-command-"));
  activationFile = join(home, "enterprise", "activation.json");
  enterpriseCommand = createEnterpriseCommand(() => activationFile);
  savedRequired = process.env.NAKATA_ENTERPRISE_SECURITY_REQUIRED;
  delete process.env.NAKATA_ENTERPRISE_SECURITY_REQUIRED;
});

afterEach(async () => {
  await pluginLoader.unloadAll();
  for (const plugin of pluginManager.getPlugins()) await pluginManager.unregister(plugin.id);
  if (savedRequired === undefined) delete process.env.NAKATA_ENTERPRISE_SECURITY_REQUIRED;
  else process.env.NAKATA_ENTERPRISE_SECURITY_REQUIRED = savedRequired;
  rmSync(home, { recursive: true, force: true });
});

describe("/enterprise command", () => {
  test("enables and remembers the add-on without writing settings.json", async () => {
    const result = await enterpriseCommand.execute({ args: ["enable"], raw: "/enterprise enable" }, context);
    expect(result.content).toContain("enabled and saved as a persistent preference");
    expect(isEnterpriseSecurityAddonActive()).toBe(true);
    expect(readEnterpriseSecurityPreference(activationFile)).toMatchObject({ configured: true, enabled: true });
    expect(result.content).toContain("NOT READY");
  });

  test("disables and remembers the choice, then unloads the add-on", async () => {
    await enterpriseCommand.execute({ args: ["enable"], raw: "/enterprise enable" }, context);
    const result = await enterpriseCommand.execute({ args: ["disable"], raw: "/enterprise disable" }, context);
    expect(result.content).toContain("disabled and the choice was saved");
    expect(isEnterpriseSecurityAddonActive()).toBe(false);
    expect(readEnterpriseSecurityPreference(activationFile)).toMatchObject({ configured: true, enabled: false });
  });

  test("MDM-required activation cannot be disabled by a user command", async () => {
    process.env.NAKATA_ENTERPRISE_SECURITY_REQUIRED = "1";
    const result = await enterpriseCommand.execute({ args: ["disable"], raw: "/enterprise disable" }, context);
    expect(result.isError).toBe(true);
    expect(result.content).toContain("enforced by the device administrator");
    expect(readEnterpriseSecurityPreference(activationFile)).toMatchObject({ configured: false, enabled: false });
  });

  test("status reports an explicit saved choice and its source", async () => {
    await enterpriseCommand.execute({ args: ["enable"], raw: "/enterprise enable" }, context);
    const result = await enterpriseCommand.execute({ args: ["status"], raw: "/enterprise status" }, context);
    expect(result.content).toContain("state:       ENABLED");
    expect(result.content).toContain("persistent user choice");
    expect(result.content).toContain("activation.json");
  });
});
