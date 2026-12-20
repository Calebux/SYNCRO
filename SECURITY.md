# Security Policy

## Overview

This document defines the security bug bounty scope, safe-harbour terms, severity guidelines, response SLA, and reward structure for **v3** of the project. It is intended for security researchers and applies to the v3 contracts, gateway, and SDK.

Before mainnet launch, we want to make it easy and safe for researchers to report vulnerabilities. Please read this document in full before testing.

## Scope

The following components are **in scope** for v3:

### Smart Contracts
- All Solidity contracts deployed as part of the v3 release (core protocol, token, governance, and peripheral contracts).
- Deployment scripts and upgrade/initialization logic for v3 contracts.
- Access-control, upgradeability, and pause/emergency mechanisms.

### Gateway
- The v3 gateway service (HTTP/REST and WebSocket APIs), including authentication, authorization, rate limiting, input validation, and request handling.
- The `/.well-known/security.txt` endpoint and related well-known metadata.
- Gateway configuration and deployment manifests shipped in this repository.

### SDK
- The v3 SDK packages (client libraries, contract bindings, signing/encoding helpers, and type definitions).
- Cryptographic and serialization logic used by the SDK to construct and sign transactions.

### Threat Model Cross-Check (#1508)
The scope above has been reviewed against the threat model tracked in **#1508**. The following threat-model categories are explicitly covered by this policy:

- Key management and signing (SDK + contracts)
- Access control and privilege escalation (contracts + gateway)
- Reentrancy and state-consistency issues (contracts)
- Input validation, injection, and request smuggling (gateway)
- Denial of service and resource exhaustion (gateway + contracts)
- Upgrade and initialization safety (contracts)
- Dependency and supply-chain risks in shipped SDK packages

Any threat-model item not listed above should be reported through the same channel and will be triaged under this policy.

## Out of Scope

The following are **out of scope** and will generally not be eligible for rewards:

- Vulnerabilities in third-party services, infrastructure, or dependencies not maintained by this project (report upstream instead).
- Issues requiring physical access to a device or compromised end-user credentials.
- Social engineering, phishing, or spam against team members or users.
- Denial-of-service via volumetric traffic or resource exhaustion against hosted infrastructure (unless it demonstrates a logic flaw in the gateway).
- Best-practice or informational findings without a demonstrable security impact (e.g., missing security headers, verbose error messages, outdated TLS configs).
- Self-XSS, clickjacking on pages without sensitive actions, or issues only affecting unsupported browsers.
- Automated scanner output without a proof-of-concept demonstrating impact.
- Vulnerabilities in testnets, staging environments, or non-production deployments.
- Publicly disclosed issues or issues already known to the team.
- Reports that only affect documentation, comments, or example code.

## Severity Guidelines

We use a CVSS-aligned severity model. Final severity is determined by the security team based on demonstrated impact.

| Severity | Description | Examples |
| --- | --- | --- |
| **Critical** | Direct loss of funds, permanent protocol compromise, or unauthenticated remote code execution. | Theft of user funds, unauthorized minting, bypass of core access control, arbitrary contract takeover. |
| **High** | Significant impact requiring limited preconditions, or partial loss of funds/integrity. | Privilege escalation, signature replay enabling unauthorized actions, gateway auth bypass, SDK signing flaw. |
| **Medium** | Meaningful security impact with notable preconditions or limited scope. | Targeted DoS of a gateway endpoint, information disclosure of sensitive non-public data, logic flaw with bounded impact. |
| **Low** | Minor security impact or defense-in-depth weakness. | Limited information leakage, weak validation with low exploitability. |
| **Informational** | No direct security impact; hardening suggestions. | Code quality, documentation, minor best-practice deviations. |

## Safe Harbour

We support safe-harbour for good-faith security research conducted in accordance with this policy:

- We will not pursue legal action or report you to law enforcement for accidental or good-faith violations of this policy.
- We will work with you to understand and resolve the issue promptly.
- We consider your research authorized under this policy provided you:
  - Act in good faith and avoid privacy violations, data destruction, or service disruption.
  - Only test against accounts and assets you own or have explicit permission to test.
  - Do not exploit a vulnerability beyond what is necessary to demonstrate it.
  - Do not access, modify, or exfiltrate data belonging to other users.
  - Report vulnerabilities promptly and do not publicly disclose them before coordinated disclosure.
  - Comply with all applicable laws.

This safe-harbour does not extend to third-party systems or to activities outside the scope defined above.

## Reporting a Vulnerability

Please report vulnerabilities privately. **Do not open public issues or pull requests for security reports.**

- **Preferred channel:** our bug bounty platform (see below).
- **Alternative:** email the security team at the address published in `/.well-known/security.txt`.
- Include: a description of the issue, affected component(s), reproduction steps or proof-of-concept, potential impact, and any suggested remediation.

## Response SLA

We aim to meet the following service-level targets for reports submitted through the official channel:

| Stage | Target |
| --- | --- |
| Acknowledgement of report | Within **2 business days** |
| Initial triage and severity assessment | Within **5 business days** |
| Status update cadence | At least every **7 business days** until resolution |
| Fix or mitigation for Critical/High | Target within **30 days** of triage (may vary by complexity) |
| Fix or mitigation for Medium/Low | Target within **90 days** of triage |
| Coordinated disclosure | By mutual agreement, typically after a fix is deployed |

## Bounty Platform and Rewards

**Platform:** We use a managed bug bounty platform to handle submissions, triage, and payouts. The platform link and submission instructions are published in `/.well-known/security.txt`. Reports submitted through the platform are tracked under this policy.

**Reward table** (indicative; final amounts are at the security team's discretion based on impact, exploitability, and report quality):

| Severity | Reward Range (USD) |
| --- | --- |
| Critical | $10,000 – $50,000 |
| High | $3,000 – $10,000 |
| Medium | $500 – $3,000 |
| Low | $100 – $500 |
| Informational | Recognition / swag (no cash reward) |

Rewards are subject to the platform's terms and the following conditions:

- The report must be the first to describe the issue and must not be publicly disclosed before coordinated disclosure.
- The issue must be reproducible and within scope.
- Rewards are paid in the platform's supported payout method.
- The security team reserves the right to adjust severity and reward amounts.

## Changes to This Policy

This policy may be updated as the v3 scope evolves. Material changes will be reflected in this file and in `/.well-known/security.txt`.