# Security policy

Veriqo runs locally and handles prompts, requirements, verification plans, evidence, and reports under `.agent-qa/`. The [Security and privacy](docs/security-and-privacy.md) guide describes data flows, safe storage, and limits.

Veriqo 0.1.0 is not yet published on npm or tagged. The supported-version policy below applies from the first public release.

## Supported versions

| Version | Supported |
| --- | --- |
| 0.1.x (latest public release) | Yes |
| Older versions | No |

Security fixes go to the latest published release. Before 1.0.0, only the latest minor version receives fixes.

## Reporting a vulnerability

Do not open a public issue for a vulnerability. Do not include real prompts, API keys, private keys, screenshots from private apps, or `.agent-qa/` files in a report.

Report suspected vulnerabilities privately through [GitHub Security Advisories](https://github.com/VroomShukla/veriqo/security/advisories/new).

Include:

- The affected Veriqo version and how it was installed.
- Operating system and Node.js version.
- A short description of the problem and its impact.
- Steps to reproduce, using synthetic data.
- Any suggested fix or mitigation.

If the advisory form is not available, do not open a public issue. Wait for the repository maintainer to enable private vulnerability reporting or provide another private channel.

## Scope

In scope:

- Veriqo CLI commands, argument handling, and local storage behavior.
- Prompt capture hooks and generated hook scripts.
- Safe-storage path, link, lock, and file checks.
- Permission checks for project tests, managed servers, and browser checks.
- Redaction of secrets in command output, evidence, and reports.
- Package contents and published npm artifacts.

Out of scope:

- Vulnerabilities in coding agents, AI providers, npm, Playwright, Chromium, or other third-party tools.
- Local attackers with the same operating-system user permissions. Safe storage uses a cooperative local-user model.
- Risks described under documented limits in [Security and privacy](docs/security-and-privacy.md#limits-of-safe-storage).
- Social engineering or denial-of-service against third-party services.

## Response expectations

This is a maintainer-led project. Reports are reviewed on a best-effort basis. There is no bug bounty and no guaranteed response or fix time. The maintainer will try to confirm the problem, agree on a disclosure plan, and credit reporters when requested and appropriate.
