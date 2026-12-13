#!/usr/bin/env bun
import { enterpriseIntegrationsRequired, loadEnterpriseIntegrationConfig } from "../../src/security/enterprise-integrations.ts";
import { enterpriseScimStorePath, enterpriseScimToken, startEnterpriseScimServer } from "../../src/security/enterprise-scim-service.ts";

const config = loadEnterpriseIntegrationConfig();
const scim = config?.scimProvisioning;
if (!scim?.enabled) {
  throw new Error("Inbound SCIM provisioning is not enabled in the integrity-pinned enterprise integrations config.");
}
if (enterpriseIntegrationsRequired() && !scim.required) {
  throw new Error("NAKATA_ENTERPRISE_INTEGRATIONS_REQUIRED=1 requires scimProvisioning.required=true.");
}
const token = enterpriseScimToken(config!);
const server = startEnterpriseScimServer({
  hostname: scim.bindHost,
  port: scim.port,
  token,
  storePath: enterpriseScimStorePath(config!),
});
process.stderr.write(
  "[enterprise-scim] listening on http://" + scim.bindHost + ":" + server.port +
  "/scim/v2 · bearer authentication enabled · loopback only\n",
);
process.stderr.write(
  "[enterprise-scim] expose externally only through an authenticated TLS reverse proxy; do not bind this service to a public interface\n",
);

let stopping = false;
const stop = async (): Promise<void> => {
  if (stopping) return;
  stopping = true;
  server.stop(true);
  process.exit(0);
};
process.once("SIGINT", () => { void stop(); });
process.once("SIGTERM", () => { void stop(); });
