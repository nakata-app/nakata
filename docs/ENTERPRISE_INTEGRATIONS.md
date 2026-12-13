# Enterprise identity, endpoint, network and SIEM integrations

This document describes the optional integrations implemented in the Nakata Enterprise Security plug-in. It is deliberately separate from ordinary Nakata authentication and defaults.

## Activation

The first-party extension is enabled with a deliberate in-product command, not a hand-edited settings entry:

```text
/enterprise status
/enterprise enable
/enterprise disable
```

Nakata stores this OS-user-wide preference in `~/.nakata/enterprise/activation.json` with owner-only file/directory permissions and atomic writes. It applies across projects and Nakata profiles, survives restarts, and overrides stale `settings.plugins` entries. If the saved state is corrupt or unsafe, the loader fails closed by loading the add-on rather than silently disabling it. Company-owned devices use the MDM-controlled `NAKATA_ENTERPRISE_SECURITY_REQUIRED=1` override, which cannot be cleared by `/enterprise disable` or a user preference.

## Managed integration file

Create `/etc/nakata/enterprise-integrations.json` and protect it with root/service ownership and mode 0600. The directory must not be writable by users. Configure the path and SHA-256 through the trusted service environment:

```sh
NAKATA_ENTERPRISE_INTEGRATIONS_FILE=/etc/nakata/enterprise-integrations.json
NAKATA_ENTERPRISE_INTEGRATIONS_SHA256=<64-character-sha256>
NAKATA_ENTERPRISE_INTEGRATIONS_REQUIRED=1  # make OIDC, MDM, EDR, SCIM, SIEM and proxy mandatory
```

When `NAKATA_ENTERPRISE_INTEGRATIONS_REQUIRED=1`, every supported integration category in this implementation is mandatory. Missing identity, Intune, Defender, SCIM, SIEM, or managed proxy configuration keeps protected actions blocked. Without this switch, each connector follows its own `required` flag and the integration pack can remain partially optional.

The integration file is size-bounded, opened without following symlinks, checked for safe ownership/permissions, and verified against the separately delivered SHA-256 pin. Secrets are environment-variable references, never literal values in the file.

Example (replace every sample tenant, client, host, and secret-variable name):

```json
{
  "version": 1,
  "identity": {
    "kind": "oidc",
    "required": true,
    "issuer": "https://login.microsoftonline.com/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee/v2.0",
    "clientId": "00000000-1111-2222-3333-444444444444",
    "redirectUri": "http://127.0.0.1:8765/callback",
    "allowedTenants": ["aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"],
    "allowedGroups": ["00000000-aaaa-bbbb-cccc-111111111111"],
    "allowedEmailDomains": ["example.com"],
    "requiredAmr": ["mfa"],
    "scopes": ["openid", "profile", "email"]
  },
  "microsoft": {
    "tenantId": "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
    "clientId": "55555555-6666-7777-8888-999999999999",
    "clientSecretEnv": "NAKATA_ENTRA_CLIENT_SECRET"
  },
  "mdm": {
    "kind": "intune",
    "required": true,
    "deviceIdEnv": "NAKATA_AAD_DEVICE_ID",
    "maxLastSyncAgeSeconds": 86400
  },
  "edr": {
    "kind": "defender",
    "required": true,
    "maxLastSeenAgeSeconds": 86400,
    "allowedRiskScores": ["Low"]
  },
  "scim": {
    "baseUrl": "https://identity.example.com/scim/v2",
    "tokenEnv": "NAKATA_SCIM_READ_TOKEN",
    "required": false
  },
  "scimProvisioning": {
    "enabled": true,
    "required": true,
    "tokenEnv": "NAKATA_SCIM_PROVISIONING_TOKEN",
    "bindHost": "127.0.0.1",
    "port": 8768
  },
  "egress": {
    "required": true,
    "proxyUrl": "https://proxy.example.com:8443"
  },
  "siem": {
    "kind": "splunk-hec",
    "endpoint": "https://splunk.example.com:8088/services/collector/event",
    "tokenEnv": "NAKATA_SPLUNK_HEC_TOKEN",
    "required": true,
    "source": "nakata-enterprise-security",
    "sourcetype": "_json",
    "index": "security"
  }
}
```

Generate the pin only after the configuration is finalized:

```sh
shasum -a 256 /etc/nakata/enterprise-integrations.json
```

## Identity: OIDC SSO

The separate `/sso` command supports:

- `/sso status`
- `/sso login`
- `/sso logout`

It uses OpenID Connect Authorization Code + PKCE with a loopback callback. The implementation validates the discovery issuer, RS256 signature against the provider JWKS, audience/authorized party, expiration and issued-at times, state, nonce, tenant, group, email domain, and optional `amr` authentication-method claims. The stored signed ID token is held in a private local file; its signature and claims are revalidated when the plugin starts and on scheduled posture refresh.

The configured `requiredAmr` is a claim check, not an MFA authenticator. The identity provider must enforce MFA and Conditional Access (prefer phishing-resistant FIDO2/passkeys/security keys). Configure the provider to emit the expected authentication-method claim; if it does not, the check will fail closed. Do not treat the presence of an `amr` value alone as proof that every sign-in satisfied a particular corporate MFA policy unless the IdP's claim semantics have been verified.

This implementation supports OIDC, not SAML. The existing Nakata `/login` remains the Nakata inference-account login; it is not replaced by company SSO.

## MDM: Microsoft Intune

The connector queries Microsoft Graph managed devices, requires exactly one device match (configured Entra device ID preferred; otherwise the managed device name), verifies `complianceState=Compliant`, and enforces a maximum `lastSyncDateTime` age.

The Entra application needs the appropriate Microsoft Graph application permission, such as `DeviceManagementManagedDevices.Read.All`, and administrator consent. The actual enrollment, compliance policy, configuration profiles, OS restrictions, disk encryption, and remediation actions remain Intune responsibilities. Nakata reads compliance; it does not enroll devices or deploy Intune profiles.

For reliable device identification, set `NAKATA_AAD_DEVICE_ID` to the exact Entra/Azure AD device ID at launch through MDM. Hostname fallback is less reliable when names are duplicated or do not match the managed-device record.

## EDR: Microsoft Defender for Endpoint

The connector queries Defender for Endpoint machine inventory and requires a unique match, active sensor health, a permitted risk score (defaults to Low), and recent `lastSeen` telemetry.

The Entra application needs the Defender API application permission `Machine.Read.All` and administrator consent. The device must already be onboarded to Defender for Endpoint and reporting. Nakata checks the provider's state; it does not install the sensor, quarantine a host, remediate malware, or replace Defender's prevention/response policies.

Only Intune and Defender for Endpoint have code connectors in this iteration. Jamf/Kandji, CrowdStrike, SentinelOne, and other MDM/EDR systems are not implemented by these modules.

## SCIM 2.0 provisioning service

Nakata now has a separate inbound SCIM 2.0 service. This is distinct from the optional outbound scim directory lookup above.

Enable it in the integrity-pinned scimProvisioning object. The default private store is ~/.nakata/enterprise/scim/provisioning.json; dataFile is an optional absolute-path override. Generate a dedicated high-entropy bearer secret (at least 32 bytes) and supply it to the service through the environment variable named by tokenEnv:

~~~sh
openssl rand -hex 32
export NAKATA_SCIM_PROVISIONING_TOKEN='<secret from your secret manager>'
bun run scim:serve
~~~

The service binds only to 127.0.0.1 or ::1. For a remote identity provider, put an authenticated TLS reverse proxy in front of it and forward to http://127.0.0.1:8768/scim/v2. Do not change bindHost to a public interface. Terminate TLS at the reverse proxy, restrict inbound network sources to the IdP, protect the bearer token in a secret manager, and monitor service health. The Nakata SCIM process itself does not terminate public TLS.

Supported resource lifecycle endpoints:

- GET/POST /scim/v2/Users
- GET/PUT/PATCH/DELETE /scim/v2/Users/{id}
- GET/POST /scim/v2/Groups
- GET/PUT/PATCH/DELETE /scim/v2/Groups/{id}
- GET /scim/v2/ServiceProviderConfig, /Schemas, and /ResourceTypes

The service implements user and group create/read/replace/patch/delete, direct User group membership, case-insensitive uniqueness checks, active=false deprovisioning, paged lists, simple eq filters, ETags/If-Match, filtered email PATCH paths (for example emails[type eq "work"].value), bounded request sizes, bearer authentication, and a private local provisioning store. User deactivation or deletion is checked again at the next protected tool attempt, not only at the five-minute posture refresh. The store uses atomic writes and a cross-process lock so restarts do not discard provisioning records.

scimProvisioning.required=true makes the local provisioning record mandatory during OIDC sign-in/refresh. NAKATA_ENTERPRISE_INTEGRATIONS_REQUIRED=1 also makes the inbound service mandatory. If the service is unavailable, the store cannot be read, or the signed-in user is absent/inactive, the protected path fails closed.

This is a deliberately bounded SCIM 2.0 implementation, not a claim of full RFC 7644 coverage. Bulk operations, complex filter expressions, nested group membership, password changes, and sort are not supported. Group membership is limited to direct User members. The IdP should be configured to use the advertised ServiceProviderConfig and the supported User/Group schema subset. Test provisioning/deprovisioning in a staging tenant before connecting production identities.

Run the service under a process supervisor (for example launchd on macOS or systemd on Linux) with automatic restart, a dedicated service account, resource limits, and a protected environment/secret injection path. The Enterprise Security plugin does not start or supervise the SCIM process. The local store and its parent directories must remain private to that account; never put the bearer secret in the JSON integrations file.

The separate scim object remains an outbound, read-only GET /Users lookup to another SCIM directory. It can independently require that a user exists and is active in that remote directory. It does not create or update the local Nakata provisioning database. Set its required flag only when you want both independent controls.


## Egress proxy

When configured, Nakata sets `HTTP_PROXY`, `HTTPS_PROXY`, and `ALL_PROXY` (and their lowercase variants) for Bun fetch and inherited child processes, and removes inherited `NO_PROXY` bypass values. The proxy endpoint must itself be covered by the managed policy's `allowedEgressHosts`.

This is application-process proxy configuration, not a host firewall. It cannot force arbitrary raw sockets, unrelated applications, IPv6/QUIC, another browser, or processes that deliberately ignore proxy environment variables through the company gateway. Enforce default-deny network egress, DNS policy, proxy bypass prevention, IPv6/QUIC controls, and sanctioned-AI-only access with Intune/Defender plus a secure web gateway/firewall at the endpoint/network layer. A successful Nakata proxy check does not prove OS-wide egress enforcement.

## SIEM

The connector sends bounded, metadata-only event records to Splunk HTTP Event Collector or a configured HTTPS webhook. Splunk HEC is successful only when both the HTTP response and its JSON acknowledgement code indicate success. Events include session start, posture checks, tool-attempt metadata, and tool-result outcome; prompt text, raw tool inputs, and tool outputs are not sent.

Store the HEC/webhook credential in the environment variable named by tokenEnv. Each event is first written to a private durable local outbox (0700 directory, 0600 state file) and only removed after confirmed delivery. Network, HTTP, HEC-acknowledgement, or process-interruption failures leave the record pending. The plugin retries the queue at startup and every 15 seconds using leases and exponential backoff. siem.queueFile can override the default path and must be an absolute path on private local storage.

For a required SIEM, a failed delivery or a pre-existing backlog blocks protected tool execution until the outbox drains. A tool-result event is necessarily emitted after the tool already ran; its delivery failure cannot retroactively undo that action. Events include a stable eventId and an Idempotency-Key header so a collector or downstream indexer can deduplicate retries.

Delivery is at-least-once, not exactly-once: a process can crash after the collector accepted an event but before the local acknowledgement was persisted. The same event may then be retried after its lease expires. Configure downstream deduplication on eventId; do not assume Splunk HEC itself enforces the idempotency header. Protect the outbox from disk loss and include its pending/oldest-event state in monitoring. A local outbox is durable against process restart, but it is not a substitute for a replicated enterprise collector or backup strategy.

## Enforcement freshness

MDM/EDR/integration checks run at plug-in activation and every five minutes. A successful mandatory posture result is valid for ten minutes; if the next refresh fails, or the attestation ages out, protected Nakata actions fail closed. `/doctor --live` forces a fresh check and reports each connector's result. Identity expiry and signed claims are checked again during the refresh.

This is a workstation-level safety decision; a company should also apply Conditional Access at the IdP and network/device quarantine at its MDM/EDR. Do not rely on a CLI process as the sole control plane for session revocation or device isolation.

## Policy allowlist hosts

The base `enterprise-policy.json` host allowlist must include every integration destination actually in use, for example:

- `login.microsoftonline.com`
- `graph.microsoft.com`
- `api.security.microsoft.com`
- `identity.example.com` (SCIM service)
- `splunk.example.com` (SIEM)
- `proxy.example.com` (proxy endpoint)
- the exact OIDC issuer/discovery/JWKS host

Do not use broad wildcard domains unless the security team has explicitly reviewed their scope. Integration destinations are checked against the same managed host allowlist as other Enterprise Security egress.

## Operational caveats

- No credentials, tenant IDs, issuer URLs, SCIM endpoint, proxy or SIEM destination from a real organization have been supplied for this development task. Live tenant authentication, Graph permissions, endpoint enrollment, proxy routing and SIEM delivery have therefore not been validated against a company's production tenant.
- OIDC discovery/JWKS, Microsoft Entra token exchange, Intune/Defender API response handling, SCIM provisioning, Splunk HEC delivery/retry, and Bun fetch routing through a controlled loopback proxy have local HTTP tests. Additional negative cases use deterministic fixtures. These tests validate the local transport and decision behavior, not the availability, licensing, permissions, configuration, or correctness of your organization's live IdP/Intune/Defender/SCIM/SIEM services.
- SAML, full RFC 7644 Bulk/complex-filter/nested-group support, Jamf/Kandji, CrowdStrike/SentinelOne, host-wide firewall enforcement, CASB, semantic DLP/OCR, device isolation, and an enterprise SOC/SOAR incident-response workflow are outside this implementation.
