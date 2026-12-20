# Agent QA

Agent QA is an independent QA system for AI coding agents. This repository is the lightweight starting point for its npm-installable command line interface.

## Requirements

- Node.js 20 or newer
- npm

## Run locally

```sh
npm install
npm start -- --help
npm start -- --version
```

The CLI can also be invoked through the npm script:

```sh
npm run agent-qa -- --help
```

## Development

```sh
npm run build
npm test
```

The project uses native JavaScript modules and Node's built-in test runner, so there are no third-party dependencies. The build script checks JavaScript syntax; the CLI runs directly from source.

## Project layout

- `bin/` contains the executable npm exposes as `agent-qa`.
- `src/` contains the CLI implementation. Future initialization and verification modules can be added here as separate modules.
- `test/` contains the built-in Node test suite.

## Available commands

- `agent-qa --help` prints command usage.
- `agent-qa --version` prints the package version.

The initialization and verification systems are not implemented yet.
