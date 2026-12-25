# Veriqo examples

This folder contains a small runnable project for documentation examples.

## Demo login app

The [`demo-login-app`](demo-login-app/README.md) project uses Node.js built-in modules only. It has a login page, a password reset page, a Node test file, and browser recipes.

Run the app:

```sh
cd examples/demo-login-app
npm start
```

Open `http://127.0.0.1:4173/` in a browser. Press `Ctrl+C` to stop the server.

Run its tests:

```sh
npm test
```

Use the recipes in `examples/demo-login-app/recipes/` with `veriqo verify browser map`. The recipes expect `browser.baseUrl` to be `http://127.0.0.1:4173/`.

## Guides that use the demo

- [End-to-end verification workflow](../docs/workflows/end-to-end.md)
- [Browser verification](../docs/workflows/browser-verification.md)
- [Project tests](../docs/workflows/project-tests.md)

## State files

Do not commit `.agent-qa/` state from a disposable copy. Veriqo creates `.agent-qa/.gitignore` to keep local state untracked.
