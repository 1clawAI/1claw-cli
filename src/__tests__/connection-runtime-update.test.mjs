/**
 * `platform connection-runtime-update` PATCHes only what the app may change
 * (UpdateConnectionRuntimeRequest) and only the flags that were given: an
 * absent key leaves the setting alone, a --no- form sends an explicit false.
 * The start/stop/restart/logs commands exist with the route names the vault
 * serves.
 *
 * Runs against `dist/`, so `npm run build` first.
 * Run: node --test src/__tests__/connection-runtime-update.test.mjs
 */
import test from "node:test";
import assert from "node:assert";

import { buildConnectionRuntimeUpdateBody, platformCommand } from "../../dist/src/commands/platform.js";

function cmd(name) {
  const c = platformCommand.commands.find((x) => x.name() === name);
  assert.ok(c, `missing command ${name}`);
  return c;
}

test("no flags, empty body", () => {
  assert.deepStrictEqual(buildConnectionRuntimeUpdateBody({}), {});
});

test("every app-changeable field maps to its API key", () => {
  const body = buildConnectionRuntimeUpdateBody({
    name: "bot",
    env: ["A=1", "B=x=y"],
    idleTimeout: "600",
    startupCommand: "node server.js",
    exposeHttp: true,
    slug: "my-bot",
    inboundAuth: "jwt",
    keepWarm: true,
    persistentVolume: true,
  });
  assert.deepStrictEqual(body, {
    name: "bot",
    env_public: { A: "1", B: "x=y" },
    idle_timeout_secs: 600,
    startup_command: "node server.js",
    expose_http: true,
    slug: "my-bot",
    inbound_auth: "jwt",
    keep_warm: true,
    persistent_volume: true,
  });
});

test("--no- forms send explicit false", () => {
  const body = buildConnectionRuntimeUpdateBody({ keepWarm: false, persistentVolume: false, exposeHttp: false });
  assert.deepStrictEqual(body, { keep_warm: false, persistent_volume: false, expose_http: false });
});

test("bad input is refused before any request", () => {
  assert.throws(() => buildConnectionRuntimeUpdateBody({ inboundAuth: "none" }), /api_key, jwt, public/);
  assert.throws(() => buildConnectionRuntimeUpdateBody({ env: ["NOEQUALS"] }), /KEY=VALUE/);
  assert.throws(() => buildConnectionRuntimeUpdateBody({ idleTimeout: "abc" }), /whole number/);
  assert.throws(() => buildConnectionRuntimeUpdateBody({ startupCommand: "x".repeat(8193) }), /limit is 8192/);
});

test("update offers no image, template, preset, source repo or shell flags", () => {
  const longs = cmd("connection-runtime-update").options.map((o) => o.long);
  for (const f of ["--image", "--template", "--preset", "--source-repo", "--source-branch", "--shell"]) {
    assert.ok(!longs.includes(f), `${f} must not be offered`);
  }
});

test("update: no toggle flag leaves them undefined; --no-keep-warm parses to false", () => {
  const c = cmd("connection-runtime-update");
  c.parseOptions(["--name", "x"]);
  assert.strictEqual(c.opts().keepWarm, undefined);
  assert.strictEqual(c.opts().persistentVolume, undefined);
  assert.strictEqual(c.opts().exposeHttp, undefined);
  c.parseOptions(["--no-keep-warm"]);
  assert.strictEqual(c.opts().keepWarm, false);
});

test("start, stop, restart and logs commands exist; logs takes --tail", () => {
  for (const a of ["start", "stop", "restart"]) cmd(`connection-runtime-${a}`);
  const logs = cmd("connection-runtime-logs");
  assert.ok(logs.options.some((o) => o.long === "--tail"));
});
