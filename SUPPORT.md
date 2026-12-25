# Support

Veriqo is a local command-line tool. This project is maintainer-led, and support is best effort. There is no paid support or service-level agreement.

## Before you open an issue

1. Read the [Quickstart](docs/quickstart.md) and the [documentation index](docs/index.md).
2. Check [Troubleshooting](docs/troubleshooting.md) for your error code or problem.
3. Run `veriqo doctor` and `veriqo integrations doctor` from the project directory. Remove secrets and private paths before you share output.
4. Search existing issues to see whether the problem is already reported.

## Where to get help

Use the [issue chooser](https://github.com/VroomShukla/veriqo/issues/new/choose) for bugs, feature requests, and questions:

- Choose the bug report form for incorrect behavior, crashes, or documentation errors.
- Choose the feature request form for new features or improvements.
- Choose the question form for help using Veriqo.

Do not open a public issue for a security problem. Read the [Security policy](SECURITY.md) and report it privately.

## What to include

- The Veriqo version from `veriqo --version`.
- The Node.js version from `node --version`.
- Your operating system and CPU architecture.
- How you ran Veriqo: global install, `npx veriqo`, source checkout, or local package archive.
- The agent integration, if one is involved.
- The command, expected result, actual result, and any error code.
- Redacted logs or evidence details. Never include API keys, secrets, real prompts, screenshots from private apps, or `.agent-qa/` state.

## Supported scope

Supported Node.js versions, platforms, and known limits are listed in [Contributing](CONTRIBUTING.md#supported-nodejs-and-platforms). Alpine Linux, musl libc, and architectures not used by the required CI runners are not tested or claimed as supported.

Veriqo 0.1.0 is not yet published on npm. Until the first release, use [Contributing](CONTRIBUTING.md#development-setup) to run Veriqo from a source checkout.
