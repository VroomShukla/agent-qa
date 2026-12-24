import assert from "node:assert/strict";
import { test } from "node:test";
import { startDemoServer } from "../server.js";

async function withDemoServer(run) {
  const running = await startDemoServer({ port: 0 });
  try {
    await run(running.baseUrl);
  } finally {
    await running.close();
  }
}

test("login page has the expected heading, fields, and status region", async () => {
  await withDemoServer(async (baseUrl) => {
    const response = await fetch(baseUrl);
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.match(html, /Sign in to your account/);
    assert.match(html, /Email address/);
    assert.match(html, /Password/);
    assert.match(html, /Forgot password\?/);
    assert.match(html, /role="status"/);
    assert.match(html, /src="\/login\.js"/);
  });
});

test("login script shows the demo authentication message", async () => {
  await withDemoServer(async (baseUrl) => {
    const response = await fetch(new URL("/login.js", baseUrl));
    assert.equal(response.status, 200);
    const script = await response.text();
    assert.match(script, /Authentication is not configured in this demo\./);
    assert.match(script, /preventDefault\(\)/);
  });
});

test("password reset page links back to the login page", async () => {
  await withDemoServer(async (baseUrl) => {
    const response = await fetch(new URL("/forgot-password", baseUrl));
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.match(html, /Reset your password/);
    assert.match(html, /Back to sign in/);
  });
});

test("unknown paths return 404", async () => {
  await withDemoServer(async (baseUrl) => {
    const response = await fetch(new URL("/missing-page", baseUrl));
    assert.equal(response.status, 404);
  });
});
