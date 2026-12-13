# Nakata Enterprise AI Security

## Objective

Protect company data and systems when employees, agents, plugins, MCP servers, and model providers use AI. This is a layered security design, not a claim that one application can make an entire enterprise breach-proof.

A company of 250,000 people needs a centrally managed control plane and controls at the identity, endpoint, application, data, network, and response layers. Nakata is the AI execution and policy-enforcement point inside that larger architecture.

## Optional extension — not a Nakata default

Nakata Enterprise Security is a first-party optional plugin. It is not enabled for ordinary Nakata users and does not change the normal Computer Use, image/video, web, or agent experience unless the OS user deliberately enables the add-on or a company administrator mandates it and supplies a managed policy.

Enable or disable the add-on deliberately from Nakata itself:

```text
/enterprise status
/enterprise enable
/enterprise disable
```

The choice is saved in Nakata's private OS-user-wide state at `~/.nakata/enterprise/activation.json`, not in `settings.json`. The file is owner-only (0600) inside a private directory (0700), written atomically, and loaded automatically at the next Nakata start. An explicit saved disable overrides an old `settings.plugins` entry. No startup prompt or reminder is required, and ordinary Nakata remains in standard mode until the user explicitly enables the add-on.

A corrupt or unsafe saved activation state does not silently turn security off: Nakata loads the add-on fail-closed and `/enterprise status` reports the problem. `/enterprise enable` without a valid centrally managed policy leaves protected actions blocked until the policy is installed.

For company-owned devices where employees must not be able to turn it off, MDM sets `NAKATA_ENTERPRISE_SECURITY_REQUIRED=1` in the managed Nakata launch environment. The loader then forces the built-in plugin on even if the user's settings say `enabled: false` or omit it. This variable and the policy path/digest must be delivered by a root/MDM-managed service, not by a user shell profile.

The managed deployment supplies the policy-file path and digest separately through root/MDM-managed service environment variables. The plugin being enabled without a valid managed policy is **not** treated as off: it fails closed and `/doctor` reports it as not ready.

## Runtime controls implemented in Nakata

When the optional plugin is enabled and its managed policy verifies:

1. The runtime loads the policy file on each decision. It requires a pinned SHA-256 digest, a regular non-symlink file, a bounded file size, a root/current-service-account owner, and no group/world write permission. A missing, malformed, unsafe, or digest-mismatched policy fails closed.
2. Every provider created by the normal provider factory is wrapped. Before a prompt is sent, Nakata checks the provider type, the exact HTTPS endpoint host, sensitive-data indicators, and image-payload policy. The same provider boundary applies to streaming and non-streaming completions, health checks, and model-list requests.
3. The enterprise tool gate runs before PreToolUse hooks, permission modes, user approval, or execution. Therefore `bypassPermissions`, `autoMode`, and hook approvals cannot override the enterprise deny decision.
4. External tools are selected by the company's exact allowlist. MCP tool calls require both the generic `MCP` permission, an approved server, and exact per-server tool names. WebFetch/Fetch require an HTTPS destination on the egress-host allowlist. Newly introduced tools fail closed until reviewed.
5. Computer Use is **not hard-coded off**. A company may include `ComputerUse` in `allowedExternalTools` and then narrow its app/operation scope using Nakata's normal permission rules and a managed device policy. To disable it in one company, omit it from the allowlist or add it to `blockedTools`. The same policy-driven approach applies to shell and other powerful tools; this extension does not globally remove these capabilities from Nakata.
6. Direct network-backed capabilities such as image/video generation, vision fallback, remote STT/TTS and other optional services require an exact entry in `allowedServices` plus matching endpoint hosts in `allowedEgressHosts`. This is a per-company switch, not a global Nakata default. Raw image/reference uploads to media vendors remain blocked because they bypass the model DLP gateway. To permit Computer Use screenshots or vision input to the model, set `allowImagePayloads: true`, add `image-aware DLP` to `allowedServices`, and ensure the provider endpoint is the company image-inspection AI gateway (not a direct vendor endpoint). Raw audio transfer requires the parallel `allowAudioPayloads: true` plus `audio-aware DLP` service approval. The text scanner cannot inspect pixels or audio content.
7. Slash commands, local tools, external tools, providers, MCP servers, and individual MCP capabilities each have separate allowlists. A user permission mode such as `bypassPermissions` cannot override an enterprise deny decision.
8. Sensitive-data indicators are checked for provider requests and outbound tool inputs. Live credential-like content is always blocked. Financial, personal, and confidential indicators require explicit destination approval.

The policy is deliberately explicit: an unlisted provider, endpoint, MCP server, or external tool is not implicitly trusted.

## Data classes and current DLP limits

The deterministic scanner detects high-signal examples:
- Credential indicators such as common API-token formats, private-key blocks, bearer tokens, and credential-bearing connection strings.
- Payment-card candidates only when their Luhn checksum is valid, plus checksum-valid IBANs.
- High-signal personal identifiers such as SSN-shaped values and checksum-valid Turkish identity numbers.
- Explicit labels such as `COMPANY CONFIDENTIAL`, `INTERNAL ONLY`, `RESTRICTED`, and `PROPRIETARY`.

This is a first deterministic DLP layer, not semantic classification. It does not reliably discover every customer record, source-code secret, trade secret, health record, legal matter, or sensitive fact embedded in ordinary prose. It does not OCR images, PDFs, screenshots, or video. Before a company enables those data classes at scale, it must connect a proper enterprise DLP/content-inspection service at the upload, browser, endpoint, and network boundaries. The production policy should allow only the company AI gateway host for model traffic; do not allow direct vendor hosts when the gateway is expected to inspect content. The image switch should stay false until an image-aware inspection service is in front of the provider.

## Policy installation

Start from `docs/enterprise-policy.example.json`, change the provider, host, MCP, tool, and data-class destinations to the company's approved inventory, then store the policy in a centrally managed location.

Generate the policy digest after finalizing the file:

```sh
shasum -a 256 /etc/nakata/enterprise-policy.json
```

Set these variables in a root/MDM-managed service environment, not in a user's shell profile:

```sh
NAKATA_ENTERPRISE_POLICY_FILE=/etc/nakata/enterprise-policy.json
NAKATA_ENTERPRISE_POLICY_SHA256=<64-character-sha256-from-managed-deployment>
NAKATA_ENTERPRISE_SECURITY_REQUIRED=1  # only for company-mandated devices
```

The file must be readable by the Nakata service account, must not be a symlink, and must not be group/world writable. Protect the environment that supplies the digest with the same administrative controls as the policy file. A user who can edit both a policy and its digest can change the policy; the digest is an integrity pin only when it is delivered through a separately managed trust channel.

The example policy is intentionally restrictive: shell is blocked, only one MCP server and a short list of tools are approved, and raw image uploads stay off. Computer Use is not blocked by code: to permit it for this company, add `ComputerUse` to `allowedExternalTools`; then use app-scoped permission rules and managed endpoint controls to narrow where it can act. To block Computer Use for another company, omit it or add it to `blockedTools`. Add an exact service name to `allowedServices` (and its HTTPS host to `allowedEgressHosts`) to enable optional network-backed capabilities. The sample is a template, not a drop-in production policy.

## Implemented integration connectors

The optional plugin's first-party OIDC, Microsoft Intune, Microsoft Defender for Endpoint, inbound SCIM 2.0 User/Group lifecycle service, optional outbound SCIM directory lookup, application-process egress proxy configuration, and Splunk HEC/HTTPS webhook audit connectors are documented in [ENTERPRISE_INTEGRATIONS.md](ENTERPRISE_INTEGRATIONS.md). The SCIM service supports a bounded RFC 7644 subset and binds to loopback behind an operator-managed TLS reverse proxy. The SIEM connector uses a local durable at-least-once outbox with retry and downstream event IDs. These are real code paths with simulated/integration tests, but no production organization's IdP/tenant/proxy/SIEM credentials were supplied or validated. OIDC is implemented (not SAML); Intune/Defender checks read existing endpoint records (they do not enroll or remediate hosts); proxy environment settings are application-level (not OS firewall enforcement).

## Required enterprise architecture outside Nakata

Nakata cannot see or control a user's other browser, personal device, unmanaged AI website, mail client, SaaS account, or arbitrary process. Deploy these controls centrally:

### Identity and access
- SSO through the corporate identity provider; phishing-resistant MFA (FIDO2/passkeys/security keys).
- Corporate identity-provider configuration, high availability for inbound SCIM, TLS reverse proxying, secret rotation, and monitoring. Nakata rechecks local SCIM state on protected tool attempts, but it is not a substitute for IdP-side session revocation, MDM quarantine, or an enterprise identity control plane.
- Short-lived, scoped credentials; workload identities for agents; no shared service accounts.
- Conditional access using device health, user risk, location/risk signals, and session age.
- RBAC/ABAC by department, project, data class, and business purpose.

### Managed endpoints
- MDM compliance and endpoint detection/response on every supported workstation.
- Disk encryption, secure boot, OS updates, application allowlisting, least-privileged users, and managed browser profiles.
- Restrict local admin, credential dumping, unsigned plugins, unmanaged extensions, and unapproved remote-control applications.
- Use endpoint DLP to detect copy/paste, file upload, clipboard, print, removable-media, and screenshot exfiltration.
- Quarantine devices and revoke sessions automatically after high-confidence compromise signals.

### Network and AI access
- Force managed devices through a secure web gateway / egress firewall with default-deny outbound policy.
- Permit model traffic only to the approved AI gateway/provider endpoints; control DNS, IP, SNI, proxy bypass, IPv6, QUIC, and direct socket egress.
- Use a company AI gateway to authenticate users, enforce tenant and data-class policy, redact, meter, rate-limit, and log prompts and responses in accordance with privacy/retention law.
- Block consumer AI services and unapproved browser extensions from managed devices, or route them through a sanctioned CASB/DLP control.
- Do not assume HTTPS proxying inspects encrypted content. Where TLS inspection is lawful and technically supported, deploy managed certificates and explicit exclusions; otherwise enforce at the sanctioned AI gateway and endpoint.

### Data protection
- Classification labels and ownership for source code, customer data, financial records, personal data, legal/HR matters, credentials, and regulated data.
- Enterprise DLP with OCR and content-aware inspection for documents, images, screenshots, audio/video, archives, and clipboard content.
- Encryption in transit and at rest, managed key vaults, retention limits, data residency rules, and contractual no-training/retention commitments for providers.
- Separate development, production, HR, finance, and customer-data workspaces. Give agents short-lived access only to the resources required for the current task.

### Agent and plugin containment
- Signed and version-pinned MCP/plugin inventory; review source, publisher, requested scopes, and update chain.
- Per-agent identities, isolated workspaces, scoped tool manifests, and per-action approvals for sending, deleting, publishing, payments, and privilege changes.
- Run shell/browser/computer-use actions in disposable OS/container sandboxes with filesystem and network egress restrictions.
- Never expose long-lived user tokens or raw production secrets to an agent. Broker narrow, short-lived capabilities just in time.
- Treat external content, tool output, retrieved documents, and MCP metadata as untrusted data; prompt-injection detection is only one layer.

### Monitoring and incident response
- Forward redacted security events to a central SIEM/SOC with tenant, user, device, agent, provider, tool, destination, policy version, decision, and correlation ID.
- Store evidence in access-controlled, immutable/WORM storage with managed signing keys, timestamping, retention, and tested restoration.
- Alert on unusual data volume, new destinations, unusual tool sequences, repeated denied operations, privilege changes, anomalous downloads, and mass messaging.
- Provide a central kill switch that blocks new agent actions, revokes provider/MCP tokens, disables compromised tools, quarantines the endpoint, and preserves evidence.
- Run tabletop exercises and red-team tests for prompt injection, confused-deputy abuse, compromised MCP packages, token theft, OAuth scope abuse, and exfiltration through approved collaboration tools.

## What this code does not claim

- It is not a host-wide firewall, EDR, MDM, CASB, SSO/SCIM service, enterprise DLP engine, or SIEM.
- It cannot intercept all arbitrary child-process egress, other applications' network requests, or an employee's unmanaged devices.
- It does not perform semantic classification or inspect image/PDF pixels. Raw image uploads/vision are denied until image-aware DLP exists. Other network-backed services are enabled only through company-specific `allowedServices` and egress-host policy entries. Local offline STT and OS-native local TTS can remain available.
- An allowlisted provider still receives the content it is approved to receive. Provider contracts, retention configuration, region, and tenant isolation must be verified separately.
- No software can guarantee that a determined attacker will never compromise an enterprise. The goal is to reduce attack surface, prevent unauthorized flows, detect abnormal activity quickly, and contain damage.

## Validation

Before rolling out broadly:
- Run the enterprise-policy test suite.
- Run `/doctor` on a managed device and confirm the enterprise policy is reported as verified.
- Test that a bad policy digest, unapproved provider/host, unapproved MCP server, credential, financial data, confidential label, raw image payload, shell action, and any tool omitted from the company allowlist fail closed.
- Verify that Computer Use remains available when explicitly approved and is denied only when that company's policy omits or blocks it.
- Verify external network egress from a managed endpoint is blocked except through the approved gateway. A passing Nakata test does not prove host firewall enforcement.
- Pilot with one isolated department, review false positives and SOC telemetry, then expand by staged MDM rings.
