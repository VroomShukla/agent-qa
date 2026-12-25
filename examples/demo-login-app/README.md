# Demo login app

This is a small local web app for Veriqo examples. It uses only Node.js built-in modules. It has no runtime dependencies and no install step.

## Run

From this folder:

```sh
npm start
```

The app listens at `http://127.0.0.1:4173/`. To use another port, pass `--port <number>` or set `PORT` before you start it. Stop the server with `Ctrl+C`.

## Pages

- `/` shows the login form. It has an email field, a password field, a remember-me checkbox, a sign-in button, and a status region.
- `/forgot-password` shows a password reset page with a link back to the login page.
- `/health` returns `{ "ok": true }`.

The sign-in form does not authenticate users. After a valid submit, the page shows: `Authentication is not configured in this demo.`

## Test

```sh
npm test
```

The test uses `node:test`, `node:assert/strict`, and `fetch`. It starts the server on a free local port and closes it after each test. It does not need the internet.

## Browser recipes

The `recipes/` folder contains Veriqo browser recipes:

- `login-page.json`: the heading and root URL.
- `email-field.json`: the email field and sign-in button.
- `password-field.json`: the password field.
- `forgot-password-link.json`: the password reset link.
- `login-submit.json`: fills synthetic data, submits the form, and checks the status message.

Playwright and Chromium are optional. Veriqo does not install them. See [Browser verification](../../docs/workflows/browser-verification.md) for setup steps.
