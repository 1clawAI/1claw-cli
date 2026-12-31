/**
 * `1claw import`, `env import`, `env pull`, `env run` and `secret get`, run as
 * the real CLI against a mock vault.
 *
 * Runs against `dist/`, so `npm run build` first.
 * Run: node --test src/__tests__/import-and-env.test.mjs
 */
import test from "node:test";
import assert from "node:assert";
import http from "node:http";
import { execFile } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { parseEnv } from "../../dist/src/lib/env-file.js";
import { exportAsEnv } from "../../dist/src/local-vault.js";

const CLI = resolve("dist/bin/1claw.js");
const VAULT = "00000000-0000-4000-8000-000000000001";

/** `secrets` is path → value, of type `type`. `listStatus` and `putStatus` make those calls fail. */
async function mockVault({ secrets = {}, type = "api_key", listStatus = 200, putStatus = 200 } = {}) {
  const puts = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const url = new URL(req.url, "http://x");
      const send = (code, obj) => {
        res.writeHead(code, { "content-type": "application/json" });
        res.end(JSON.stringify(obj));
      };
      const one = url.pathname.match(/\/secrets\/(.+)$/);
      if (one && req.method === "PUT") {
        puts.push(decodeURIComponent(one[1]));
        return send(putStatus, putStatus < 300 ? {} : { detail: "no" });
      }
      if (one) {
        const path = decodeURIComponent(one[1]);
        return send(200, { path, type, version: 1, value: secrets[path] });
      }
      if (url.pathname.endsWith("/secrets")) {
        return send(listStatus, listStatus < 300 ? { secrets: Object.keys(secrets).map((path) => ({ path, type })) } : { detail: "down" });
      }
      if (url.pathname.endsWith("/env-vars/resolve")) return send(200, { vars: secrets });
      if (url.pathname.endsWith("/env-vars")) {
        if (req.method === "GET") return send(200, { env_vars: [] });
        return send(putStatus, putStatus < 300 ? {} : { detail: "no" });
      }
      send(404, { detail: "mock" });
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { server, puts, url: `http://127.0.0.1:${server.address().port}` };
}

/** Run the CLI in an empty folder that holds `files`. */
async function run(vault, args, files = {}) {
  const dir = mkdtempSync(join(tmpdir(), "cli-"));
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- a temp folder, names from this file
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  const env = {
    ...process.env,
    HOME: dir,
    ONECLAW_CONFIG_DIR: dir,
    ONECLAW_API_URL: vault.url,
    ONECLAW_TOKEN: "test-token",
    ONECLAW_VAULT_ID: VAULT,
    NO_COLOR: "1",
  };
  return new Promise((done) =>
    execFile(process.execPath, [CLI, ...args], { cwd: dir, env }, (err, stdout, stderr) =>
      done({ code: err ? err.code : 0, stdout, stderr }),
    ),
  );
}

async function withVault(options, fn) {
  const vault = await mockVault(options);
  try {
    await fn(vault);
  } finally {
    vault.server.close();
  }
}

test("import writes nothing when it cannot list the existing secrets", () =>
  withVault({ listStatus: 503 }, async (vault) => {
    const r = await run(vault, ["import", "a.env"], { "a.env": "KEEP=new\n" });
    assert.notStrictEqual(r.code, 0);
    assert.deepStrictEqual(vault.puts, []);
  }));

test("import --force does not need to list", () =>
  withVault({ listStatus: 503 }, async (vault) => {
    const r = await run(vault, ["import", "a.env", "--force"], { "a.env": "KEEP=new\n" });
    assert.strictEqual(r.code, 0, r.stderr);
    assert.deepStrictEqual(vault.puts, ["KEEP"]);
  }));

test("import and env import exit non-zero when a write fails", () =>
  withVault({ putStatus: 500 }, async (vault) => {
    for (const args of [["import", "a.env"], ["env", "import", "a.env"], ["env", "import", "a.env", "--json"]]) {
      const r = await run(vault, args, { "a.env": "A=1\n" });
      assert.strictEqual(r.code, 1, args.join(" "));
    }
  }));

test("env run leaves stdout to the wrapped command", () =>
  withVault({ secrets: { A: "1" } }, async (vault) => {
    const r = await run(vault, ["env", "run", "-e", "production", "--", process.execPath, "-e", "console.log('{}')"]);
    assert.strictEqual(r.stdout, "{}\n");
    assert.match(r.stderr, /Loaded 1 secrets/);
  }));

test("env run exits 127 for a command that does not exist", () =>
  withVault({ secrets: {} }, async (vault) => {
    const r = await run(vault, ["env", "run", "-e", "production", "--", "no-such-command-1claw"]);
    assert.strictEqual(r.code, 127, r.stderr);
    assert.doesNotMatch(r.stderr, /Unhandled/);
  }));

const AWKWARD = {
  PLAIN: "abc",
  PEM: "-----BEGIN-----\nabc\n-----END-----",
  JSON_VALUE: '{"a":"b c"}',
  HASH: "a #b",
  BOTH_QUOTES: `it's "quoted"`,
  BACKSLASH: "trailing\\",
  SPACES: "  padded  ",
  LEADING_QUOTE: '"half',
  CR: "a\r\nb",
  SPACE_BEFORE_NEWLINE: "a \nb",
  EMPTY: "",
};

test("env pull -f dotenv output parses back to the same values", () =>
  withVault({ secrets: AWKWARD }, async (vault) => {
    const r = await run(vault, ["env", "pull", "-e", "production"]);
    assert.strictEqual(r.code, 0, r.stderr);
    assert.deepStrictEqual(Object.fromEntries(parseEnv(r.stdout).map((e) => [e.key, e.value])), AWKWARD);
    // Values that already worked in other dotenv readers stay as they were.
    assert.match(r.stdout, /^PLAIN=abc$/m);
    assert.match(r.stdout, /^JSON_VALUE='\{"a":"b c"\}'$/m);
  }));

const BUNDLE = [
  'DB_URL="postgres://h/db"',
  "export API_KEY=abc",
  "NAME=bob # the builder",
  'PEM="-----BEGIN KEY-----',
  "AB==",
  '-----END KEY-----"',
].join("\n");
const BUNDLE_VALUES = {
  DB_URL: "postgres://h/db",
  API_KEY: "abc",
  NAME: "bob",
  PEM: "-----BEGIN KEY-----\nAB==\n-----END KEY-----",
};

test("env pull and env run read a bundle that env push stored", () =>
  withVault({ type: "env_bundle", secrets: { "config/env": BUNDLE } }, async (vault) => {
    const pull = await run(vault, ["env", "pull", "-f", "json"]);
    assert.deepStrictEqual(JSON.parse(pull.stdout), BUNDLE_VALUES, pull.stderr);
    const print = `console.log(JSON.stringify([${Object.keys(BUNDLE_VALUES).map((k) => `process.env.${k}`)}]))`;
    const ran = await run(vault, ["env", "run", "--", process.execPath, "-e", print]);
    assert.deepStrictEqual(JSON.parse(ran.stdout), Object.values(BUNDLE_VALUES), ran.stderr);
  }));

test("env pull names the bundle it cannot read, and prints no value", () =>
  withVault({ type: "env_bundle", secrets: { "config/env": "A='hunter2" } }, async (vault) => {
    const r = await run(vault, ["env", "pull"]);
    assert.strictEqual(r.code, 1);
    assert.match(r.stderr, /config\/env/);
    assert.doesNotMatch(r.stdout + r.stderr, /hunter2/);
  }));

test("local export output parses back to the same values", () => {
  const values = { ...AWKWARD, WINDOWS_PATH: "C:\\new dir" };
  const secrets = Object.fromEntries(Object.entries(values).map(([k, value]) => [k, { value }]));
  const parsed = parseEnv(exportAsEnv({ secrets }));
  assert.deepStrictEqual(Object.fromEntries(parsed.map((e) => [e.key, e.value])), values);
});

test("local import reads a quoted value over several lines as one variable", () =>
  withVault({}, async (vault) => {
    const r = await run(vault, ["local", "import", "a.env", "--dry-run"], { "a.env": "A='x\nB=1\nC=2'\nD=3\n" });
    assert.match(r.stdout + r.stderr, /Found 2 variables/);
  }));

test("--prefix with --environment is refused, not ignored", () =>
  withVault({ secrets: { A: "1" } }, async (vault) => {
    for (const args of [["env", "pull"], ["env", "run"]]) {
      const tail = args[1] === "run" ? ["--", process.execPath, "-e", ""] : [];
      const r = await run(vault, [...args, "-e", "production", "--prefix", "api/", ...tail]);
      assert.strictEqual(r.code, 1, args.join(" "));
      assert.match(r.stderr, /--prefix/);
    }
  }));

test("secret get --version takes a positive integer only", () =>
  withVault({ secrets: { A: "latest" } }, async (vault) => {
    for (const bad of ["abc", "0", "1.5", "2x"]) {
      const r = await run(vault, ["secret", "get", "A", "--version", bad, "--quiet"]);
      assert.strictEqual(r.code, 1, bad);
      assert.strictEqual(r.stdout, "", bad);
    }
  }));
