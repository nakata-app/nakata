# Nakata Enterprise Security Test Lab

## Purpose

This lab gives the optional Nakata Enterprise Security add-on a repeatable, offline verification path. A real company, customer tenant, paid identity provider, or production endpoint is not required.

## Run

From the repository root:

```bash
bun run test:enterprise-lab
```

The runner executes seven suites covering managed policy enforcement, persistent add-on activation, OIDC token validation, SCIM 2.0 provisioning, Intune/Defender posture checks, mandatory egress configuration, durable SIEM delivery/recovery, and optional-plugin activation/deactivation with MDM-required enforcement.

Each run creates a timestamped evidence directory under `artifacts/enterprise-test-lab/<run-id>/` containing:

- `junit.xml`: machine-readable test results.
- `test-output.log`: complete runner output.
- `evidence.json`: commit, branch, runtime, totals, explicit test scope and limitations.
- `SHA256SUMS`: SHA-256 hashes for the evidence files.

Evidence files are written with owner-only permissions. Keep the evidence directory with the release record; do not edit evidence after generation. Re-run the lab after any code change and retain both reports if comparing revisions.

## What is actually exercised

- Managed policy parsing, pinned SHA-256 integrity, owner-only file permissions, symlink rejection, egress allowlists, DLP classifications, and fail-closed authorization gates.
- Persistent per-user Enterprise Security activation outside settings.json, atomic writes, owner-only state permissions, explicit enable/disable precedence, corruption fail-closed behavior, and MDM override precedence.
- OIDC RS256 signature verification and claims validation using generated test keys/JWKS fixtures, including discovery and JWKS retrieval over a real local HTTP issuer.
- The actual local SCIM HTTP handler and private provisioning store, including authenticated CRUD/PATCH, filtering, ETags, deprovisioning, and persistence.
- Intune and Defender response handling against a real loopback OAuth/token and API HTTP fixture, plus negative stale/noncompliant device scenarios.
- SIEM durable outbox behavior, retry/lease recovery, mandatory-mode failure handling, and Splunk HEC protocol delivery/recovery over a real loopback HTTP receiver.
- Required proxy configuration and removal/restoration of inherited bypass environment variables, including a real Bun fetch routed through a loopback HTTP proxy. This is not a full host-firewall or TLS-inspecting gateway certification.

## Scope boundary: offline proof is not vendor certification

This is an offline integration/security regression lab. OIDC discovery/JWKS, Microsoft Entra client-credentials/token handling, Intune/Defender API response handling, and the Splunk HEC protocol are exercised against local loopback HTTP servers. The loopback-only HTTP test mode is explicitly enabled by tests and is disabled by default; production endpoints remain HTTPS. These fixtures validate HTTP wiring and protocol handling, not vendor interoperability. The tests do not prove live compatibility with a particular Keycloak/Entra tenant, Intune tenant, Defender deployment, Splunk instance, TLS reverse proxy, MDM agent, or EDR sensor.

The SCIM HTTP handler itself is exercised over loopback. The service intentionally binds to loopback; remote IdP exposure must be provided by a separately hardened TLS reverse proxy. Bulk operations, complex SCIM filters, and nested group semantics are not claimed as supported unless separately implemented and tested.

## Release gate

A run is acceptable only when:

1. The runner exits with code 0.
2. JUnit reports zero failures and errors.
3. The evidence result is `PASS`.
4. The evidence commit equals the release candidate commit.
5. SHA256SUMS verifies successfully.
6. Typecheck and lint pass for the changed source.

The report is evidence of the tested commit and test scope, not a claim of an independent third-party audit or a production security certification.
