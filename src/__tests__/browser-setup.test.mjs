/**
 * `1claw browser setup` is the no-key path: it must never send the user's
 * token, must poll with the poll secret, and must print the one-time
 * credentials it receives. The binding flags must reach the request body.
 *
 * Runs against `dist/`, so `npm run build` first.
 * Run: node --test src/__tests__/browser-setup.test.mjs
 */
import test from "node:test";
import assert from "node:assert";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

process.env.ONECLAW_CONFIG_DIR = mkdtempSync(join(tmpdir(), "1claw-cli-setup-"));
process.env.ONECLAW_API_URL = "https://api.example.test";
// A token is configured, so the test proves the command chooses not to send it.
process.env.ONECLAW_TOKEN = "1ck_should_never_be_sent";

const { browserCommand, selectorsFrom } = await import("../../dist/src/commands/browser.js");

test("selectorsFrom maps the three flags and omits an empty set", () => {
  assert.deepStrictEqual(selectorsFrom({}), undefined);
  assert.deepStrictEqual(selectorsFrom({ passwordSelector: "#pw" }), { password: "#pw" });
  assert.deepStrictEqual(
    selectorsFrom({ usernameSelector: "#u", passwordSelector: "#p", submitSelector: "button" }),
    { username: "#u", password: "#p", submit: "button" },
  );
});

test("setup creates a request and polls without any Authorization header", async () => {
  const calls = [];
  const realFetch = globalThis.fetch;
  let polls = 0;
  globalThis.fetch = async (url, init = {}) => {
    const headers = Object.fromEntries(new Headers(init.headers ?? {}).entries());
    calls.push({ url: String(url), headers, body: init.body ? JSON.parse(init.body) : null });
    const json = (o) => new Response(JSON.stringify(o), { status: 200, headers: { "content-type": "application/json" } });
    if (String(url).endsWith("/v1/browser/setup-requests")) {
      return json({
        request_id: "11111111-1111-1111-1111-111111111111",
        user_code: "BCDF-GHJK",
        approve_url: "https://1claw.co/browser-setup/111",
        poll_secret: "bsp_secret",
        interval: 0,
        expires_in: 30,
      });
    }
    polls += 1;
    if (polls === 1) return json({ status: "pending", interval: 0 });
    return json({
      status: "approved",
      binding: { id: "b1" },
      device_id: "d1",
      bridge_credential: "bb_once",
      agent_id: "a1",
      agent_api_key: "ocv_once",
      vault_id: "v1",
    });
  };
  const out = [];
  const realLog = console.log;
  console.log = (...a) => out.push(a.join(" "));
  try {
    await browserCommand.parseAsync(
      [
        "setup", "https://app.example.com/login",
        "--public-key", "pk1",
        "--username", "me@example.com",
        "--password-selector", "#pw",
        "--no-open",
      ],
      { from: "user" },
    );
  } finally {
    globalThis.fetch = realFetch;
    console.log = realLog;
  }

  assert.ok(calls.length >= 3, `expected create + 2 polls, saw ${calls.length}`);
  for (const c of calls) {
    assert.strictEqual(c.headers.authorization, undefined, `${c.url} sent a bearer`);
  }
  const [create, ...pollCalls] = calls;
  assert.deepStrictEqual(create.body.site.allowed_hosts, ["app.example.com"]);
  assert.strictEqual(create.body.site.username, "me@example.com");
  assert.deepStrictEqual(create.body.site.selectors, { password: "#pw" });
  assert.strictEqual(create.body.device.public_key_pin, "pk1");
  for (const p of pollCalls) {
    assert.match(p.url, /\/v1\/browser\/setup-requests\/11111111-1111-1111-1111-111111111111\/poll$/);
    assert.deepStrictEqual(p.body, { poll_secret: "bsp_secret" });
  }
  const text = out.join("\n");
  assert.match(text, /BCDF-GHJK/);
  assert.match(text, /bb_once/);
  assert.match(text, /ocv_once/);
});
