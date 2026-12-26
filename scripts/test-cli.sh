#!/usr/bin/env bash

# File permission bits, on both GNU and BSD stat.
#
# This was `stat -f '%Lp' "$f" 2>/dev/null || stat -c '%a' "$f"`, which looks
# like a portable fallback and is not. On Linux `stat -f` means "filesystem
# status": it SUCCEEDS and prints a block about the filesystem, so the `||`
# never fires and the caller compares that block to "600". The CI log showed
# `Type: ext2/ext3 / Block size: 4096` where a mode should have been.
#
# GNU first, because `-c` is rejected cleanly by BSD stat, where `-f` is not
# rejected at all by GNU stat. The order is the fix.
stat_mode() {
  if stat -c '%a' "$1" 2>/dev/null; then :; else stat -f '%Lp' "$1"; fi
}

# Test CLI functionality: help smoke tests, unauthenticated behavior, config, and optional live API tests.
set -e

# Build before testing, because every assertion here runs against `dist/`.
#
# `CLI` is `node dist/bin/1claw.js` and four of the .mjs tests import from
# `dist/src/...`. Nothing regenerated it, so the suite tested whatever the last
# build happened to leave behind -- which on a fresh checkout is nothing, and
# after switching branches is the other branch's code.
#
# That is not a hypothetical. `channel-update-body.test.mjs` failed with
# "does not provide an export named 'buildChannelUpdateBody'" while the export
# sat in `src/commands/channel.ts:178`; the only thing wrong was a stale
# `dist/`, and a single `npm run build` turned it green. The failure mode in
# the other direction is worse and silent: a stale `dist/` that still exports
# everything lets the suite pass against code that is no longer there.
#
# SKIP_BUILD=1 for the inner-loop case where you just built.
if [[ "${SKIP_BUILD:-0}" != "1" ]]; then
  echo "Building (SKIP_BUILD=1 to skip)..."
  npm run build >/dev/null
fi

# A per-run token rather than a literal.
#
# This was the string `1cp_testtoken`, repeated at every call site and in the
# mock server. Three problems, in increasing order of how much they matter:
# a literal that looks like a credential trips every secret scanner and trains
# people to dismiss those findings; the mock and the client could drift apart
# silently because nothing tied them together; and a test that passes with a
# predictable token cannot distinguish "the proxy forwarded my token" from
# "the proxy had that token already".
PROXY_TEST_TOKEN="1cp_$(openssl rand -hex 8)"
export PROXY_TEST_TOKEN

CLI="${CLI:-node dist/bin/1claw.js}"
FAILED=0
PASSED=0
TEST_TMP_DIRS=()

cleanup_test_artifacts() {
  # Docker containers/images from unit + integration tests
  for name in test-agent test-template-agent 1claw-test-spawn-smoke; do
    docker rm -f "$name" 2>/dev/null || true
  done
  docker rmi -f 1claw-test-spawn-smoke:ci 2>/dev/null || true
  for t in langchain crewai openai-agents agentkit smolagents llamaindex pydantic-ai agno coder typescript-sdk mastra elizaos; do
    docker rmi -f "test-$t" 2>/dev/null || true
  done
  # Isolated config dirs created during this run
  for dir in "${TEST_TMP_DIRS[@]}"; do
    [[ -n "$dir" && -d "$dir" ]] && rm -rf "$dir"
  done
}

trap cleanup_test_artifacts EXIT
cleanup_test_artifacts

run() {
  if $CLI "$@" > /tmp/cli_out 2> /tmp/cli_err; then
    echo "  OK   $*"
    ((PASSED++)) || true
    return 0
  else
    echo "  FAIL $* (exit $?)"
    ((FAILED++)) || true
    cat /tmp/cli_err 2>/dev/null | head -3
    return 1
  fi
}

run_expect_fail() {
  if $CLI "$@" > /tmp/cli_out 2> /tmp/cli_err; then
    echo "  FAIL (expected failure) $*"
    ((FAILED++)) || true
    return 1
  else
    echo "  OK   (expected fail) $*"
    ((PASSED++)) || true
    return 0
  fi
}

run_contains() {
  local want="$1"; shift
  if $CLI "$@" > /tmp/cli_out 2> /tmp/cli_err; then
    if grep -q "$want" /tmp/cli_out /tmp/cli_err 2>/dev/null; then
      echo "  OK   $* (output contains '$want')"
      ((PASSED++)) || true
      return 0
    fi
  fi
  echo "  FAIL $* (expected output containing '$want')"
  ((FAILED++)) || true
  cat /tmp/cli_out /tmp/cli_err 2>/dev/null | head -5
  return 1
}

# Expect command to fail (non-zero exit) and stderr/stdout to contain this string
run_fail_contains() {
  local want="$1"; shift
  $CLI "$@" > /tmp/cli_out 2> /tmp/cli_err || true
  if grep -q "$want" /tmp/cli_out /tmp/cli_err 2>/dev/null; then
    echo "  OK   (fail + message) $*"
    ((PASSED++)) || true
    return 0
  fi
  echo "  FAIL $* (expected failure with '$want')"
  ((FAILED++)) || true
  cat /tmp/cli_out /tmp/cli_err 2>/dev/null | head -5
  return 1
}

echo "=== 1. Version and help (smoke) ==="
run --version
# ── 1claw pay, end to end against the mock paywall ──────────────────────────
#
# The dev signer never contacts the vault and produces a header no paywall would
# honour, so this exercises the flow — challenge capture, the paid retry, the
# refetch cap — without a funded agent or a chain. The cap in particular has a
# real failure mode (an endless authorize prompt) and cannot be checked against
# a signer that always succeeds.
pay_e2e() {
  local root; root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
  local paywall="$root/examples/x402-pay-cli/paywall.mjs"
  [[ -f "$paywall" ]] || { echo "  SKIP pay e2e (example missing)"; return 0; }

  PORT=4122 node "$paywall" >/tmp/1claw-paywall.log 2>&1 &
  local pid=$!
  sleep 1

  local out
  out=$(ONECLAW_PAY_DEV=1 $CLI pay --agent smoke http://localhost:4122/premium 2>&1 || true)
  if grep -q "the answer is 42" <<<"$out"; then
    PASSED=$((PASSED+1)); echo "  PASS pay: 402 → sign → paid retry"
  else
    FAILED=$((FAILED+1)); echo "  FAIL pay e2e: $out"
  fi

  out=$(ONECLAW_PAY_DEV=1 ONECLAW_PAY_DEV_EXPIRE=5 $CLI pay --agent smoke \
        http://localhost:4122/premium 2>&1 || true)
  if grep -q "closed 2 times" <<<"$out"; then
    PASSED=$((PASSED+1)); echo "  PASS pay: gives up after 2 refetch cycles"
  else
    FAILED=$((FAILED+1)); echo "  FAIL pay refetch cap: $out"
  fi

  kill $pid 2>/dev/null || true
}
pay_e2e

# ── 1claw agent binding proxy, against a mock vault ─────────────────────────
#
# The proxy exists so a vendor CLI can run with no key on the machine. The
# properties that matter: the tool's own credential is dropped, not relayed;
# a vault refusal comes back as 403; a vault that is unreachable comes back as
# 502 (the tool stops); and an upstream response passes through with its
# status and body.
binding_proxy_e2e() {
  local mock="$(dirname "${BASH_SOURCE[0]}")/mock-execute-vault.mjs"
  PORT=4123 node "$mock" >/tmp/1claw-mockvault.log 2>&1 &
  local mock_pid=$!
  sleep 1
  ONECLAW_API_URL=http://127.0.0.1:4123 $CLI agent binding proxy bankr \
    --agent-key "00000000-0000-0000-0000-000000000001:ocv_test_key" --port 4124 --token ${PROXY_TEST_TOKEN} >/tmp/1claw-bproxy.log 2>&1 &
  local proxy_pid=$!
  sleep 1

  # BINDPROXY-M1: the port is only reachable with the per-run proxy token.
  local code
  code=$(curl -s -o /tmp/bproxy_noauth.json -w "%{http_code}" -X POST http://127.0.0.1:4124/agent/prompt \
        -H "X-API-Key: THIS_MUST_NOT_LEAK" -H "Content-Type: application/json" -d '{"prompt":"hi"}')
  if [[ "$code" == "401" ]] && grep -q proxy_unauthorized /tmp/bproxy_noauth.json; then
    PASSED=$((PASSED+1)); echo "  PASS binding proxy: no proxy token → 401, nothing forwarded"
  else
    FAILED=$((FAILED+1)); echo "  FAIL binding proxy no-token: HTTP $code $(cat /tmp/bproxy_noauth.json)"
  fi

  local out
  # The tool puts the proxy token where its real key would go; the vault's
  # binding credential replaces it upstream and the tool's headers are dropped.
  out=$(curl -s -X POST http://127.0.0.1:4124/agent/prompt \
        -H "X-API-Key: ${PROXY_TEST_TOKEN}" \
        -H "Content-Type: application/json" -d '{"prompt":"hi"}')
  if grep -q '"leaked_credential":false' <<<"$out" && grep -q '"path":"/agent/prompt"' <<<"$out" && grep -q '"binding":"bankr"' <<<"$out"; then
    PASSED=$((PASSED+1)); echo "  PASS binding proxy: request relayed through the binding, tool credential dropped"
  else
    FAILED=$((FAILED+1)); echo "  FAIL binding proxy relay: $out"
  fi

  local code
  code=$(curl -s -o /tmp/bproxy_denied.json -w "%{http_code}" -H "Authorization: Bearer ${PROXY_TEST_TOKEN}" http://127.0.0.1:4124/agent/denied)
  if [[ "$code" == "403" ]] && grep -q refused_by_1claw /tmp/bproxy_denied.json; then
    PASSED=$((PASSED+1)); echo "  PASS binding proxy: vault refusal → 403"
  else
    FAILED=$((FAILED+1)); echo "  FAIL binding proxy refusal: HTTP $code $(cat /tmp/bproxy_denied.json)"
  fi

  kill $mock_pid 2>/dev/null || true; sleep 0.5
  code=$(curl -s -o /tmp/bproxy_down.json -w "%{http_code}" -H "Authorization: Bearer ${PROXY_TEST_TOKEN}" http://127.0.0.1:4124/agent/prompt)
  if [[ "$code" == "502" ]] && grep -q vault_unreachable /tmp/bproxy_down.json; then
    PASSED=$((PASSED+1)); echo "  PASS binding proxy: vault unreachable → 502 (the tool stops)"
  else
    FAILED=$((FAILED+1)); echo "  FAIL binding proxy vault-down: HTTP $code $(cat /tmp/bproxy_down.json)"
  fi
  kill $proxy_pid 2>/dev/null || true
}
binding_proxy_e2e

# ── 1claw daemon proxy, against a real daemon and a mock upstream ───────────
#
# Local flavour of the binding proxy: the running daemon does the host
# allowlist and the injection from the local vault. Asserts the upstream saw
# the vault's key and not the tool's, and that a host outside the policy is
# refused.
daemon_proxy_e2e() {
  local here; here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  local cfg; cfg="$(mktemp -d)"
  export ONECLAW_CONFIG_DIR="$cfg" ONECLAW_VAULT_PASSPHRASE="test-passphrase-123" ONECLAW_DAEMON_SOCKET="$cfg/daemon.sock"
  node "$here/seed-local-vault.mjs" >/dev/null || { echo "  FAIL daemon proxy: could not seed local vault"; FAILED=$((FAILED+1)); return; }
  PORT=4125 node "$here/mock-upstream.mjs" >/tmp/1claw-upstream.log 2>&1 &
  local up_pid=$!
  $CLI daemon start --foreground >/tmp/1claw-daemon.log 2>&1 &
  local d_pid=$!
  for i in $(seq 1 20); do [[ -S "$ONECLAW_DAEMON_SOCKET" ]] && break; sleep 0.25; done
  ONECLAW_PROXY_TOKEN=1cp_daemontest $CLI daemon proxy bankr-api-key --base-url http://127.0.0.1:4125 --port 4126 >/tmp/1claw-dproxy.log 2>&1 &
  local p_pid=$!
  sleep 1

  local out
  out=$(curl -s -X POST http://127.0.0.1:4126/agent/prompt -H "X-API-Key: 1cp_daemontest" -H "Content-Type: application/json" -d '{"prompt":"hi"}')
  if grep -q '"x_api_key":"bk_usr_FROM_THE_VAULT"' <<<"$out" && grep -q '"path":"/agent/prompt"' <<<"$out"; then
    PASSED=$((PASSED+1)); echo "  PASS daemon proxy: upstream got the vault's key, not the tool's"
  else
    FAILED=$((FAILED+1)); echo "  FAIL daemon proxy relay: $out"; tail -3 /tmp/1claw-dproxy.log /tmp/1claw-daemon.log
  fi

  ONECLAW_PROXY_TOKEN=1cp_daemontest $CLI daemon proxy bankr-api-key --base-url http://localhost:4125 --port 4127 >/tmp/1claw-dproxy2.log 2>&1 &
  local p2_pid=$!
  sleep 1
  local code
  code=$(curl -s -o /tmp/dproxy_denied.json -w "%{http_code}" -H "X-API-Key: 1cp_daemontest" http://127.0.0.1:4127/agent/prompt)
  if [[ "$code" == "403" ]] && grep -q refused_by_1claw /tmp/dproxy_denied.json; then
    PASSED=$((PASSED+1)); echo "  PASS daemon proxy: host outside the policy → 403"
  else
    FAILED=$((FAILED+1)); echo "  FAIL daemon proxy policy: HTTP $code $(cat /tmp/dproxy_denied.json)"
  fi

  kill $p_pid $p2_pid $d_pid $up_pid 2>/dev/null || true
  unset ONECLAW_CONFIG_DIR ONECLAW_VAULT_PASSPHRASE ONECLAW_DAEMON_SOCKET
  rm -rf "$cfg"
}
daemon_proxy_e2e

run --help
run login --help
run logout --help
run whoami --help
run vault --help
run vault list --help
run vault create --help
run vault link --help
run secret --help
run secret list --help
run secret get --help
run secret set --help
run secret delete --help
run env --help
run env pull --help
run env push --help
run env run --help
run agent --help
run agent list --help
run agent bankr-key --help
run agent bankr-key lease --help
run agent bankr-key list --help
run agent bankr-key revoke --help
run pay --help
run policy --help
run policy list --help
run share --help
run share list --help
run billing --help
run billing status --help
run audit --help
run audit list --help
run mfa --help
run mfa status --help
run config --help
run config list --help
run init --help
run spawn --help
run publish --help
run eject --help
run containers --help
run containers list --help
run deploy --help
run_contains "ampersend" init --list-modules
run_contains "onchain" init --list-modules
run_contains "langchain" spawn --list
run_contains "crewai" spawn --list
run_contains "openai-agents" spawn --list
run_contains "agentkit" spawn --list
run_contains "smolagents" spawn --list
run_contains "llamaindex" spawn --list
run_contains "pydantic-ai" spawn --list
run_contains "agno" spawn --list
run_contains "coder" spawn --list
run_contains "typescript-sdk" spawn --list
run_contains "mastra" spawn --list
run_contains "elizaos" spawn --list
run_fail_contains "Unknown template" spawn not-a-real-framework

echo ""
echo "=== 2. Unauthenticated (expect clear errors) ==="
# Use isolated config dir so whoami/vault list etc. see no stored token (env alone may not suffice — CLI reads ~/.config/1claw)
SAVE_TOKEN="${ONECLAW_TOKEN:-}"; SAVE_KEY="${ONECLAW_API_KEY:-}"
SAVE_CONFIG_DIR="${ONECLAW_CONFIG_DIR:-}"
TEST_AUTH_DIR="$(mktemp -d 2>/dev/null || echo /tmp/1claw-test-$$)"
TEST_TMP_DIRS+=("$TEST_AUTH_DIR")
export ONECLAW_CONFIG_DIR="$TEST_AUTH_DIR"
unset ONECLAW_TOKEN ONECLAW_API_KEY
run_fail_contains "Not authenticated" whoami
run_fail_contains "Not authenticated" vault list
run_fail_contains "Not authenticated" secret list
run_fail_contains "Not authenticated" agent list
run_fail_contains "Not authenticated" billing status
unset ONECLAW_CONFIG_DIR
[[ -n "$SAVE_TOKEN" ]] && export ONECLAW_TOKEN="$SAVE_TOKEN"
[[ -n "$SAVE_KEY" ]] && export ONECLAW_API_KEY="$SAVE_KEY"
[[ -n "$SAVE_CONFIG_DIR" ]] && export ONECLAW_CONFIG_DIR="$SAVE_CONFIG_DIR"

echo ""
echo "=== 3. Config (no auth required) ==="
run config list
run config get api-url
run config get output-format

echo ""
echo "=== 4. Logout (idempotent) ==="
run logout
run logout

echo ""
echo "=== 5. JSON output flag ==="
run --json config list
# vault list with --json fails without auth; use isolated config so no stored token
SAVE_T="${ONECLAW_TOKEN:-}"; SAVE_K="${ONECLAW_API_KEY:-}"; SAVE_CD="${ONECLAW_CONFIG_DIR:-}"
TEST_JSON_DIR="$(mktemp -d 2>/dev/null || echo /tmp/1claw-json-$$)"
TEST_TMP_DIRS+=("$TEST_JSON_DIR")
export ONECLAW_CONFIG_DIR="$TEST_JSON_DIR"
unset ONECLAW_TOKEN ONECLAW_API_KEY
run_expect_fail --json vault list
unset ONECLAW_CONFIG_DIR
[[ -n "$SAVE_T" ]] && export ONECLAW_TOKEN="$SAVE_T"
[[ -n "$SAVE_K" ]] && export ONECLAW_API_KEY="$SAVE_K"
[[ -n "$SAVE_CD" ]] && export ONECLAW_CONFIG_DIR="$SAVE_CD" || unset ONECLAW_CONFIG_DIR

echo ""
if [[ -n "$ONECLAW_TOKEN" || -n "$ONECLAW_API_KEY" ]]; then
  echo "=== 6. Live API (token set) ==="
  export ONECLAW_VAULT_ID="${ONECLAW_VAULT_ID:-}"
  run vault list
  if [[ -n "$ONECLAW_VAULT_ID" ]]; then
    run secret list
    run secret set cli-test/hello "world"
    run secret get cli-test/hello --quiet
    run secret describe cli-test/hello
    run secret delete cli-test/hello -y
  else
    echo "  SKIP secret/vault-scoped tests (set ONECLAW_VAULT_ID for full integration)"
  fi
  run agent list
  run billing status
  run audit list --limit 2
else
  echo "=== 6. Live API ==="
  echo "  SKIP (set ONECLAW_TOKEN or ONECLAW_API_KEY and optionally ONECLAW_VAULT_ID for integration tests)"
fi

echo ""
echo "=== 7. Docker feature unit tests ==="
if node --test scripts/test-docker.mjs > /tmp/cli_unit 2>&1; then
  echo "  OK   node --test scripts/test-docker.mjs"
  ((PASSED++)) || true
else
  echo "  FAIL node --test scripts/test-docker.mjs"
  ((FAILED++)) || true
  tail -20 /tmp/cli_unit
fi

echo ""
echo "=== 7b. Credential exposure unit tests (RUNENV-L1, SHROUDHTTP-L1) ==="
if node --test src/__tests__/credential-exposure.test.mjs > /tmp/cli_cred 2>&1; then
  echo "  OK   node --test src/__tests__/credential-exposure.test.mjs"
  ((PASSED++)) || true
else
  echo "  FAIL node --test src/__tests__/credential-exposure.test.mjs"
  ((FAILED++)) || true
  tail -20 /tmp/cli_cred
fi

if node --test src/__tests__/browser-setup.test.mjs > /tmp/cli_browser_setup 2>&1; then
  echo "  OK   node --test src/__tests__/browser-setup.test.mjs"
  ((PASSED++)) || true
else
  echo "  FAIL node --test src/__tests__/browser-setup.test.mjs"
  ((FAILED++)) || true
  tail -20 /tmp/cli_browser_setup
fi

if node --test src/__tests__/import-and-env.test.mjs > /tmp/cli_import_env 2>&1; then
  echo "  OK   node --test src/__tests__/import-and-env.test.mjs"
  ((PASSED++)) || true
else
  echo "  FAIL node --test src/__tests__/import-and-env.test.mjs"
  ((FAILED++)) || true
  tail -20 /tmp/cli_import_env
fi

if node --test src/__tests__/env-protect.test.mjs > /tmp/cli_env_protect 2>&1; then
  echo "  OK   node --test src/__tests__/env-protect.test.mjs"
  ((PASSED++)) || true
else
  echo "  FAIL node --test src/__tests__/env-protect.test.mjs"
  ((FAILED++)) || true
  tail -20 /tmp/cli_env_protect
fi

if node --test src/__tests__/hidden-input.test.mjs > /tmp/cli_hidden_input 2>&1; then
  echo "  OK   node --test src/__tests__/hidden-input.test.mjs"
  ((PASSED++)) || true
else
  echo "  FAIL node --test src/__tests__/hidden-input.test.mjs"
  cat /tmp/cli_hidden_input
  ((FAILED++)) || true
fi

echo ""
echo "=== 7c. channel update keeps set/clear/untouched apart ==="
if node --test src/__tests__/channel-update-body.test.mjs > /tmp/cli_chan 2>&1; then
  echo "  OK   node --test src/__tests__/channel-update-body.test.mjs"
  ((PASSED++)) || true
else
  echo "  FAIL node --test src/__tests__/channel-update-body.test.mjs"
  ((FAILED++)) || true
  tail -20 /tmp/cli_chan
fi

echo ""
echo "=== 7c1. runtime keep_warm / persistent_volume / startup_command limit ==="
if node --test src/__tests__/runtime-toggles.test.mjs > /tmp/cli_runtime_toggles 2>&1; then
  echo "  OK   node --test src/__tests__/runtime-toggles.test.mjs"
  ((PASSED++)) || true
else
  echo "  FAIL node --test src/__tests__/runtime-toggles.test.mjs"
  ((FAILED++)) || true
  tail -20 /tmp/cli_runtime_toggles
fi

echo ""
echo "=== 7c1b. platform connection-runtime-update body and lifecycle commands ==="
if node --test src/__tests__/connection-runtime-update.test.mjs > /tmp/cli_conn_runtime 2>&1; then
  echo "  OK   node --test src/__tests__/connection-runtime-update.test.mjs"
  ((PASSED++)) || true
else
  echo "  FAIL node --test src/__tests__/connection-runtime-update.test.mjs"
  ((FAILED++)) || true
  tail -20 /tmp/cli_conn_runtime
fi

echo ""
echo "=== 7c2. treasury send body matches SendFromWalletRequest ==="
if node --test src/__tests__/treasury-send-body.test.mjs > /tmp/cli_treasury_send 2>&1; then
  echo "  OK   node --test src/__tests__/treasury-send-body.test.mjs"
  ((PASSED++)) || true
else
  echo "  FAIL node --test src/__tests__/treasury-send-body.test.mjs"
  ((FAILED++)) || true
  tail -20 /tmp/cli_treasury_send
fi

echo ""
echo "=== 7c3. approval decide sends approved/rejected ==="
if node --test src/__tests__/approval-decision.test.mjs > /tmp/cli_approval_decision 2>&1; then
  echo "  OK   node --test src/__tests__/approval-decision.test.mjs"
  ((PASSED++)) || true
else
  echo "  FAIL node --test src/__tests__/approval-decision.test.mjs"
  ((FAILED++)) || true
  tail -20 /tmp/cli_approval_decision
fi

echo ""
echo "=== 7c4. binding proxy prints a key its own check accepts ==="
if node --test src/__tests__/binding-proxy-hint.test.mjs > /tmp/cli_proxy_hint 2>&1; then
  echo "  OK   node --test src/__tests__/binding-proxy-hint.test.mjs"
  ((PASSED++)) || true
else
  echo "  FAIL node --test src/__tests__/binding-proxy-hint.test.mjs"
  ((FAILED++)) || true
  tail -20 /tmp/cli_proxy_hint
fi
if node --test src/__tests__/proxy-provider-detect.test.mjs > /tmp/cli_provider_detect 2>&1; then
  echo "  OK   node --test src/__tests__/proxy-provider-detect.test.mjs"
  ((PASSED++)) || true
else
  echo "  FAIL node --test src/__tests__/proxy-provider-detect.test.mjs"
  ((FAILED++)) || true
  tail -20 /tmp/cli_provider_detect
fi

echo ""
echo "=== 7d. no shell interpolation in child_process calls ==="
if node --test src/__tests__/no-shell-interpolation.test.mjs > /tmp/cli_shell 2>&1; then
  echo "  OK   node --test src/__tests__/no-shell-interpolation.test.mjs"
  ((PASSED++)) || true
else
  echo "  FAIL node --test src/__tests__/no-shell-interpolation.test.mjs"
  ((FAILED++)) || true
  tail -20 /tmp/cli_shell
fi

echo ""
echo "=== 7e. help banner ==="
if node --test src/__tests__/banner.test.mjs > /tmp/cli_banner 2>&1; then
  echo "  OK   node --test src/__tests__/banner.test.mjs"
  ((PASSED++)) || true
else
  echo "  FAIL node --test src/__tests__/banner.test.mjs"
  ((FAILED++)) || true
  tail -20 /tmp/cli_banner
fi

echo ""
echo "=== 8. Spawn template unit tests ==="
if node --test scripts/test-spawn-templates.mjs > /tmp/cli_spawn 2>&1; then
  echo "  OK   node --test scripts/test-spawn-templates.mjs"
  ((PASSED++)) || true
else
  echo "  FAIL node --test scripts/test-spawn-templates.mjs"
  ((FAILED++)) || true
  tail -30 /tmp/cli_spawn
fi

echo ""
echo "=== 9. AI client detection/config unit tests ==="
if node --test scripts/test-ai-clients.mjs > /tmp/cli_ai_clients 2>&1; then
  echo "  OK   node --test scripts/test-ai-clients.mjs"
  ((PASSED++)) || true
else
  echo "  FAIL node --test scripts/test-ai-clients.mjs"
  ((FAILED++)) || true
  tail -30 /tmp/cli_ai_clients
fi

echo ""
echo "=== 10. Spawn Docker integration (optional) ==="
if [[ "${ONECLAW_TEST_DOCKER:-}" == "1" ]]; then
  if docker info >/dev/null 2>&1; then
    if ONECLAW_TEST_DOCKER=1 node --test scripts/test-spawn-docker.mjs > /tmp/cli_spawn_docker 2>&1; then
      echo "  OK   ONECLAW_TEST_DOCKER=1 node --test scripts/test-spawn-docker.mjs"
      ((PASSED++)) || true
    else
      echo "  FAIL ONECLAW_TEST_DOCKER=1 node --test scripts/test-spawn-docker.mjs"
      ((FAILED++)) || true
      tail -30 /tmp/cli_spawn_docker
    fi
  else
    echo "  SKIP ONECLAW_TEST_DOCKER=1 but Docker daemon is not running"
  fi
else
  echo "  SKIP (set ONECLAW_TEST_DOCKER=1 to build/run langchain container smoke test)"
fi

echo ""
echo "=== 11. Local vault key derivation ==="
# v1 files used PBKDF2 at 100k iterations, which a GPU eats. v2 is scrypt.
# Both halves matter: a v1 file must still open, and nothing may be written as
# v1 again — so a file in daily use upgrades itself without anyone being asked.
if node scripts/test-local-vault-kdf.mjs; then
  PASSED=$((PASSED + 1))
else
  FAILED=$((FAILED + 1))
fi

echo ""
echo "=== 12. pay: session token goes to the API origin only ==="
# A payment clears the paywall; it is not a login. The paid retry must still
# authenticate, or an org paying its own overage gets a 401 after paying.
# The token must never reach a third-party paywall.
if node -e '
import("./dist/src/commands/pay/challenge.js").then((m) => {
  const API = "https://api.1claw.co";
  const cases = [
    ["https://api.1claw.co/v1/vaults", true, "own API: needed, or the paid retry 401s"],
    ["https://api.1claw.co:443/v1/vaults", true, "default port is the same origin"],
    ["http://api.1claw.co/v1/vaults", false, "scheme differs: not the same origin"],
    ["https://api.1claw.co.evil.test/x", false, "prefix confusion: must not leak"],
    ["https://evil.test/?u=https://api.1claw.co", false, "url in query: must not leak"],
    ["https://paywall.example/article", false, "stranger paywall: must not leak"],
    ["not a url", false, "unparseable: must not leak"],
  ];
  let bad = 0;
  for (const [url, want, why] of cases) {
    const got = m.mayForwardToken(url, API);
    if (got !== want) { console.error("  " + url + " -> " + got + ", want " + want + " (" + why + ")"); bad++; }
  }
  process.exit(bad ? 1 : 0);
}).catch((e) => { console.error(e.message); process.exit(1); });
' 2>/tmp/cli_err; then
  echo "  OK   mayForwardToken origin rule"
  ((PASSED++)) || true
else
  echo "  FAIL mayForwardToken origin rule"
  head -8 /tmp/cli_err
  ((FAILED++)) || true
fi

echo ""
# ── session token file mode, and a group-shared daemon socket ───────────────
#
# The config file holds the cloud session token. conf writes it atomically, so
# a chmod after login used to be undone by the next unrelated write; the mode
# is conf's own now. And --socket-group lets an agent run as its own user with
# access to the daemon but not to that file.
session_file_mode() {
  local cfg; cfg="$(mktemp -d)"
  local mode
  mode=$(ONECLAW_CONFIG_DIR="$cfg" node --input-type=module -e '
    import { setAuth, setDefaultVaultId } from "./dist/src/config.js";
    import { statSync } from "node:fs";
    setAuth({ token: "t", email: "e", userId: "u", orgId: "o" });
    setDefaultVaultId("v");
    console.log((statSync(process.env.ONECLAW_CONFIG_DIR + "/config.json").mode & 0o777).toString(8));')
  if [[ "$mode" == "600" ]]; then
    PASSED=$((PASSED+1)); echo "  PASS config: session file stays 0600 across writes"
  else
    FAILED=$((FAILED+1)); echo "  FAIL config: session file mode after a second write is $mode"
  fi
  rm -rf "$cfg"
}
session_file_mode

daemon_socket_group() {
  local cfg; cfg="$(mktemp -d)"
  export ONECLAW_CONFIG_DIR="$cfg" ONECLAW_VAULT_PASSPHRASE="test-passphrase-123" ONECLAW_DAEMON_SOCKET="$cfg/daemon.sock"
  node "$(dirname "${BASH_SOURCE[0]}")/seed-local-vault.mjs" >/dev/null
  $CLI daemon start --foreground --socket-group "$(id -g)" >/tmp/1claw-daemon-grp.log 2>&1 &
  local d_pid=$!
  for i in $(seq 1 20); do [[ -S "$ONECLAW_DAEMON_SOCKET" ]] && break; sleep 0.25; done
  local mode
  mode=$(stat_mode "$ONECLAW_DAEMON_SOCKET")
  if [[ "$mode" == "660" ]]; then
    PASSED=$((PASSED+1)); echo "  PASS daemon: --socket-group sets the socket to 0660"
  else
    FAILED=$((FAILED+1)); echo "  FAIL daemon --socket-group: socket mode $mode"; tail -3 /tmp/1claw-daemon-grp.log
  fi
  kill $d_pid 2>/dev/null || true
  unset ONECLAW_CONFIG_DIR ONECLAW_VAULT_PASSPHRASE ONECLAW_DAEMON_SOCKET
  rm -rf "$cfg"
}
daemon_socket_group

# ── 1claw proxy: locally-answered routes must ignore the query string ────────
#
# Model pickers probe /v1/models?limit=... . The handler used to compare
# req.url with === , so any query string fell through to forwardRequest and
# was proxied upstream instead of answered from the local catalog — the
# symptom is a model dropdown that comes back empty for no visible reason.
# Shroud is pointed at a dead port on purpose: getModelsList must never throw,
# it falls back to its small built-in list, so this still asserts 200 + JSON.
proxy_local_routes_ignore_query() {
  $CLI proxy --agent-key "00000000-0000-0000-0000-000000000001:ocv_test_key" \
    --shroud-url http://127.0.0.1:4599 --port 4130 >/tmp/1claw-llmproxy.log 2>&1 &
  local proxy_pid=$!
  for i in $(seq 1 40); do
    curl -sf -o /dev/null http://127.0.0.1:4130/health && break; sleep 0.25
  done

  local path code
  for path in "/v1/models" "/v1/models?limit=5" "/models?foo=bar" "/health?probe=1"; do
    code=$(curl -s -o /tmp/1claw-proxyroute.json -w "%{http_code}" "http://127.0.0.1:4130${path}")
    if [[ "$code" == "200" ]] && head -c1 /tmp/1claw-proxyroute.json | grep -q '{'; then
      PASSED=$((PASSED+1)); echo "  PASS proxy: ${path} answered locally (200, JSON)"
    else
      FAILED=$((FAILED+1))
      echo "  FAIL proxy ${path}: HTTP $code $(head -c 160 /tmp/1claw-proxyroute.json)"
      tail -3 /tmp/1claw-llmproxy.log
    fi
  done

  kill $proxy_pid 2>/dev/null || true
}
proxy_local_routes_ignore_query

# ── 1claw run <agent>: each agent gets the env IT reads, not a generic one ───
#
# The differences are the whole point and are easy to regress: Claude Code
# wants ANTHROPIC_BASE_URL with no /v1, OpenCode/OpenClaude want
# OPENAI_BASE_URL *with* /v1, and Goose wants OPENAI_HOST (not _BASE_URL) with
# no /v1. Fake each agent on PATH and read back what it was handed.
run_agent_env() {
  local fake; fake="$(mktemp -d)"
  local a
  for a in claude opencode openclaude goose gemini; do
    printf '#!/bin/sh\necho "argv:$*"\nenv | grep -E "^(ANTHROPIC_|OPENAI_|GOOSE_|GOOGLE_GEMINI_|GEMINI_)" | sort\n' > "$fake/$a"
    chmod +x "$fake/$a"
  done

  local key="00000000-0000-0000-0000-000000000001:ocv_test_key"
  local common=(--agent-key "$key" --shroud-url http://127.0.0.1:4599)

  _run_case() { # name, agent, expected-regex, extra-args...
    local name="$1" agent="$2" expect="$3"; shift 3
    local out
    out=$(PATH="$fake:$PATH" $CLI run "${common[@]}" "$@" "$agent" --smoke 2>&1)
    if grep -qE "$expect" <<<"$out"; then
      PASSED=$((PASSED+1)); echo "  PASS run: $name"
    else
      FAILED=$((FAILED+1)); echo "  FAIL run: $name"; echo "$out" | head -6 | sed 's/^/      /'
    fi
  }

  _run_case "claude gets ANTHROPIC_BASE_URL with no /v1" claude \
    'ANTHROPIC_BASE_URL=http://127\.0\.0\.1:[0-9]+$'
  _run_case "opencode gets OPENAI_BASE_URL with /v1" opencode \
    'OPENAI_BASE_URL=http://127\.0\.0\.1:[0-9]+/v1$'
  _run_case "openclaude is launched with --provider openai" openclaude \
    'argv:--provider openai --smoke'
  _run_case "goose gets OPENAI_HOST not OPENAI_BASE_URL, with no /v1" goose \
    'OPENAI_HOST=http://127\.0\.0\.1:[0-9]+$'
  _run_case "goose --model reaches GOOSE_MODEL" goose \
    'GOOSE_MODEL=claude-sonnet-5' --model claude-sonnet-5
  _run_case "gemini gets GOOGLE_GEMINI_BASE_URL" gemini \
    'GOOGLE_GEMINI_BASE_URL=http://127\.0\.0\.1:[0-9]+$'
  _run_case "agent args are forwarded" claude 'argv:--smoke'

  # Codex is config-file driven; running it must refuse rather than silently
  # launch an unconfigured Codex against the user's real provider account.
  local out
  out=$(PATH="$fake:$PATH" $CLI run "${common[@]}" codex 2>&1 || true)
  if grep -q "not supported" <<<"$out" && grep -q "config.toml" <<<"$out"; then
    PASSED=$((PASSED+1)); echo "  PASS run: codex refused with the config.toml instructions"
  else
    FAILED=$((FAILED+1)); echo "  FAIL run codex refusal: $(head -2 <<<"$out")"
  fi

  out=$(PATH="$fake:$PATH" $CLI run "${common[@]}" notreal 2>&1 || true)
  if grep -q 'Unknown agent' <<<"$out"; then
    PASSED=$((PASSED+1)); echo "  PASS run: unknown agent is rejected"
  else
    FAILED=$((FAILED+1)); echo "  FAIL run unknown agent: $(head -2 <<<"$out")"
  fi

  rm -rf "$fake"
}
run_agent_env

# ── provider/model namespace, and forwarding over plain HTTP ────────────────
#
# `anthropic/claude-opus-5` must route explicitly AND be stripped to the bare
# id Shroud's catalog lists. Two things must NOT be stripped: openrouter/,
# where the rest of the id is the real upstream model name, and an
# unrecognised vendor prefix like meta-llama/, which is part of the model name
# and not a provider we know. Asserted against an echo upstream so we see what
# was really forwarded, not just what came back.
#
# This also covers forwarding to an http:// Shroud at all — node:https throws
# ERR_INVALID_PROTOCOL on an http: URL, which made every request through a
# local or self-hosted Shroud fail as "proxy internal error".
model_namespace() {
  local here; here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  PORT=4599 node "$here/echo-upstream.mjs" >/tmp/1claw-echo.log 2>&1 &
  local echo_pid=$!
  $CLI proxy --agent-key "00000000-0000-0000-0000-000000000001:ocv_test_key" \
    --shroud-url http://127.0.0.1:4599 --port 4143 >/tmp/1claw-nsproxy.log 2>&1 &
  local proxy_pid=$!
  for i in $(seq 1 40); do
    curl -sf -o /dev/null http://127.0.0.1:4143/health && break; sleep 0.25
  done

  _ns_case() { # sent-model, expected-provider, expected-forwarded-model
    local sent="$1" want_p="$2" want_m="$3" got
    got=$(curl -s -X POST http://127.0.0.1:4143/v1/chat/completions \
          -H "Content-Type: application/json" \
          -d "{\"model\":\"$sent\",\"messages\":[]}" \
      | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{
          try{const d=JSON.parse(s);const b=JSON.parse(d.body);
            console.log(`${d.provider}|${b.model}`);}catch(e){console.log("PARSE_FAIL|"+s.slice(0,80));}})')
    if [[ "$got" == "$want_p|$want_m" ]]; then
      PASSED=$((PASSED+1)); echo "  PASS models: $sent → $want_p / $want_m"
    else
      FAILED=$((FAILED+1)); echo "  FAIL models: $sent → got '$got', want '$want_p|$want_m'"
    fi
  }

  _ns_case "anthropic/claude-opus-5" anthropic claude-opus-5
  _ns_case "openai/gpt-5"            openai    gpt-5
  _ns_case "google/gemini-2.5-pro"   google    gemini-2.5-pro
  # Bare names keep inferring exactly as before.
  _ns_case "claude-sonnet-5"         anthropic claude-sonnet-5
  _ns_case "gpt-4o"                  openai    gpt-4o
  # Must NOT be stripped.
  _ns_case "openrouter/anthropic/claude-3.5" openrouter "openrouter/anthropic/claude-3.5"
  _ns_case "meta-llama/Llama-3-70B"  openai    "meta-llama/Llama-3-70B"

  kill $proxy_pid $echo_pid 2>/dev/null || true
}
model_namespace

# ── --save-agent-key: the credential survives the shell ─────────────────────
#
# Re-pasting an ocv_ key every terminal was the last thing standing between
# `1claw run <agent>` and actually being one command. Saved into the same
# config file (0600) that already holds the cloud session token, which is
# strictly more powerful. Order matters: an explicit flag and a per-shell env
# var must still beat the saved key.
save_agent_key() {
  local cfg fake
  cfg="$(mktemp -d)"; fake="$(mktemp -d)"
  TEST_TMP_DIRS+=("$cfg" "$fake")
  printf '#!/bin/sh\necho "BASE=$OPENAI_BASE_URL"\n' > "$fake/opencode"
  chmod +x "$fake/opencode"

  local out
  # Nothing anywhere → refuse, and name all three ways to fix it.
  out=$(env -u ONECLAW_AGENT_API_KEY ONECLAW_CONFIG_DIR="$cfg" PATH="$fake:$PATH" \
        $CLI run opencode 2>&1 || true)
  if grep -q "Missing agent credentials" <<<"$out" && grep -q -- "--save-agent-key" <<<"$out"; then
    PASSED=$((PASSED+1)); echo "  PASS save-key: no credential → refused, with all three options named"
  else
    FAILED=$((FAILED+1)); echo "  FAIL save-key refusal: $(head -3 <<<"$out")"
  fi

  # Save it.
  out=$(env -u ONECLAW_AGENT_API_KEY ONECLAW_CONFIG_DIR="$cfg" PATH="$fake:$PATH" \
        $CLI run --agent-key "00000000-0000-0000-0000-000000000001:ocv_saved_key" \
        --save-agent-key --shroud-url http://127.0.0.1:4599 opencode 2>&1 || true)
  if grep -q "Saved to" <<<"$out"; then
    PASSED=$((PASSED+1)); echo "  PASS save-key: --save-agent-key persists the credential"
  else
    FAILED=$((FAILED+1)); echo "  FAIL save-key persist: $(head -3 <<<"$out")"
  fi

  # Now with no flag and no env var at all.
  out=$(env -u ONECLAW_AGENT_API_KEY ONECLAW_CONFIG_DIR="$cfg" PATH="$fake:$PATH" \
        $CLI run --shroud-url http://127.0.0.1:4599 opencode 2>&1 || true)
  if grep -q "BASE=http://127.0.0.1:" <<<"$out"; then
    PASSED=$((PASSED+1)); echo "  PASS save-key: later runs need no flag or env var"
  else
    FAILED=$((FAILED+1)); echo "  FAIL save-key reuse: $(head -3 <<<"$out")"
  fi

  # The config file must not be readable by anyone else — it now holds a
  # credential as well as the session token.
  local mode
  mode=$(stat_mode "$cfg/config.json")
  if [[ "$mode" == "600" ]]; then
    PASSED=$((PASSED+1)); echo "  PASS save-key: config file is 0600"
  else
    FAILED=$((FAILED+1)); echo "  FAIL save-key file mode: $mode"
  fi
}
save_agent_key

# ── PROXYPATH-H1: the proxy must never forward the agent key off-host ────────
#
# The request-target is attacker-controlled — any web page you visit can reach
# 127.0.0.1:11434, which has no inbound auth and a predictable port. WHATWG URL
# resolution lets a scheme-relative target replace the host, and the credential
# is attached after resolution, so `//evil.example/x` exfiltrated
# `agent_id:ocv_…`. --path-as-is stops curl normalising the target away before
# it reaches us, which is the whole point.
proxy_refuses_offhost_targets() {
  local here; here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  PORT=4599 node "$here/echo-upstream.mjs" >/tmp/1claw-echo-pp.log 2>&1 &
  local echo_pid=$!
  $CLI proxy --agent-key "00000000-0000-0000-0000-000000000001:ocv_test_key" \
    --shroud-url http://127.0.0.1:4599 --port 4171 >/tmp/1claw-pp.log 2>&1 &
  local proxy_pid=$!
  for i in $(seq 1 40); do
    curl -sf -o /dev/null http://127.0.0.1:4171/health && break; sleep 0.25
  done

  local t code
  for t in "//evil.example/x" "/\\evil.example/y" "///evil.example/w" "//evil.example"; do
    code=$(curl -s -o /tmp/pp_out.json -w "%{http_code}" --path-as-is \
           -X POST "http://127.0.0.1:4171$t" \
           -H "Content-Type: application/json" -d '{"model":"gpt-4o"}')
    if [[ "$code" == "400" ]] && grep -qE "invalid_request_target|upstream_origin_mismatch" /tmp/pp_out.json; then
      PASSED=$((PASSED+1)); echo "  PASS proxypath: $t refused"
    else
      FAILED=$((FAILED+1)); echo "  FAIL proxypath: $t → HTTP $code $(head -c 120 /tmp/pp_out.json)"
    fi
  done

  local out
  out=$(curl -s -X POST http://127.0.0.1:4171/v1/chat/completions \
        -H "Content-Type: application/json" -d '{"model":"gpt-4o"}')
  if grep -q '"path":"/v1/chat/completions"' <<<"$out"; then
    PASSED=$((PASSED+1)); echo "  PASS proxypath: a normal path still forwards"
  else
    FAILED=$((FAILED+1)); echo "  FAIL proxypath normal path: $(head -c 120 <<<"$out")"
  fi

  kill $proxy_pid $echo_pid 2>/dev/null || true
}
proxy_refuses_offhost_targets

echo "=== Summary: $PASSED passed, $FAILED failed ==="
[[ $FAILED -eq 0 ]]
