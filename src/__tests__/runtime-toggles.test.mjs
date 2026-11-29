/**
 * `runtime create` / `runtime update` / `platform connection-runtime-create`
 * send keep_warm and persistent_volume only when a flag was given. On update
 * that is the difference between "turn it off" (`--no-keep-warm`, an explicit
 * false) and "leave it alone" (no flag, no key). The startup command is
 * checked against the vault's 8192-byte limit before any request.
 *
 * Runs against `dist/`, so `npm run build` first.
 * Run: node --test src/__tests__/runtime-toggles.test.mjs
 */
import test from "node:test";
import assert from "node:assert";

import { buildRuntimeToggles, MAX_STARTUP_COMMAND_BYTES, runtimeCommand } from "../../dist/src/commands/runtime.js";

test("no flags, no keys", () => {
  assert.deepStrictEqual(buildRuntimeToggles({}), {});
});

test("--keep-warm and --persistent-volume send true", () => {
  assert.deepStrictEqual(buildRuntimeToggles({ keepWarm: true, persistentVolume: true }), {
    keep_warm: true,
    persistent_volume: true,
  });
});

test("--no-keep-warm sends an explicit false", () => {
  const body = buildRuntimeToggles({ keepWarm: false });
  assert.ok("keep_warm" in body);
  assert.strictEqual(body.keep_warm, false);
  assert.ok(!("persistent_volume" in body));
});

test("the limit is the vault's 8192 bytes, counted in bytes", () => {
  assert.strictEqual(MAX_STARTUP_COMMAND_BYTES, 8192);
  assert.doesNotThrow(() => buildRuntimeToggles({ startupCommand: "x".repeat(8192) }));
  assert.throws(() => buildRuntimeToggles({ startupCommand: "x".repeat(8193) }), /8193 bytes; the limit is 8192/);
  // 3000 three-byte characters: 3000 chars but 9000 bytes.
  assert.throws(() => buildRuntimeToggles({ startupCommand: "€".repeat(3000) }), /9000 bytes/);
});

function parseUpdate(argv) {
  const update = runtimeCommand.commands.find((c) => c.name() === "update");
  // Parse options only; do not run the action (it would call the API).
  const parsed = update.parseOptions(argv);
  assert.deepStrictEqual(parsed.unknown, []);
  return update.opts();
}

test("runtime update: no toggle flag leaves both undefined", () => {
  const o = parseUpdate(["--name", "x"]);
  assert.strictEqual(o.keepWarm, undefined);
  assert.strictEqual(o.persistentVolume, undefined);
});

test("runtime update: --no-keep-warm parses to false, --persistent-volume to true", () => {
  const o = parseUpdate(["--no-keep-warm", "--persistent-volume"]);
  assert.strictEqual(o.keepWarm, false);
  assert.strictEqual(o.persistentVolume, true);
});
