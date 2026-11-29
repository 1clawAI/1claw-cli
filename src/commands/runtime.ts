import { Command } from "commander";
import chalk from "chalk";
import { api } from "../client.js";
import { requireToken, handleError } from "../middleware.js";
import {
    printTable,
    printKeyValue,
    printSuccess,
    printJson,
    formatDate,
} from "../output.js";

interface Runtime {
    id: string;
    org_id: string;
    agent_id: string;
    name: string;
    template: string;
    preset: string;
    provider: string;
    status: string;
    image: string | null;
    env_public: Record<string, string> | null;
    idle_timeout_secs: number;
    monthly_hours_used?: number;
    egress_bytes_month?: number;
    last_activity_at: string | null;
    created_at: string;
}

// Mirrors the vault's VALID_PRESETS (handlers/runtimes.rs). The old list here
// ("micro", "xlarge", "cc_small"…) named presets the vault never accepted.
const VALID_PRESETS = ["small", "medium", "large", "small-cc", "medium-cc", "large-cc"];
const TEMPLATES = ["python", "node", "hermes", "openclaw", "openclaude", "opencode", "claude-code", "codex", "amp", "binary"];

/** The vault's MAX_STARTUP_COMMAND_BYTES (handlers/runtimes.rs). */
export const MAX_STARTUP_COMMAND_BYTES = 8192;

export const KEEP_WARM_HELP =
    "Keep one instance alive between requests so in-memory state and background work survive (needs a preset with at least 1 vCPU: medium or larger)";
export const PERSISTENT_VOLUME_HELP =
    "Mount a persistent folder at /data that survives restarts, redeploys and image updates (paid plan; preset with at least 1 vCPU). Object storage mounted as files, not a block device";

/**
 * keep_warm / persistent_volume / startup_command fields of a runtime
 * create or update body. A toggle is sent only when its flag was given, so
 * an update without `--keep-warm` / `--no-keep-warm` leaves the setting
 * alone (commander leaves the value undefined when both forms are defined
 * and neither is passed). An over-long startup command is refused here
 * with the same limit the vault enforces, before any request.
 */
export function buildRuntimeToggles(opts: {
    keepWarm?: boolean;
    persistentVolume?: boolean;
    startupCommand?: string;
}): Record<string, unknown> {
    const body: Record<string, unknown> = {};
    if (typeof opts.keepWarm === "boolean") body.keep_warm = opts.keepWarm;
    if (typeof opts.persistentVolume === "boolean") body.persistent_volume = opts.persistentVolume;
    if (opts.startupCommand !== undefined) {
        const n = Buffer.byteLength(opts.startupCommand, "utf8");
        if (n > MAX_STARTUP_COMMAND_BYTES) {
            throw new Error(
                `startup_command is ${n} bytes; the limit is ${MAX_STARTUP_COMMAND_BYTES}. ` +
                    "Put a longer script in the source repo or an env var and run it from a short command.",
            );
        }
    }
    return body;
}

export const runtimeCommand = new Command("runtime")
    .alias("rt")
    .description("Manage agent runtimes");

runtimeCommand
    .command("list")
    .alias("ls")
    .description("List all runtimes in your org")
    .option("--json", "Output as JSON")
    .action(async (opts) => {
        try {
            requireToken();
            const res = await api<{ runtimes: Runtime[] }>("/runtimes");
            const items = res.runtimes ?? [];

            if (opts.json) {
                printJson(items);
                return;
            }

            if (items.length === 0) {
                console.log(chalk.dim("No runtimes found."));
                return;
            }

            printTable(
                items.map((r) => ({
                    id: r.id,
                    name: r.name,
                    preset: r.preset,
                    status: statusColor(r.status),
                    agent: r.agent_id.slice(0, 8) + "…",
                    hours: `${(r.monthly_hours_used ?? 0).toFixed(1)}h`,
                    created: formatDate(r.created_at),
                })),
                [
                    { key: "id", header: "ID", width: 36 },
                    { key: "name", header: "Name", width: 24 },
                    { key: "preset", header: "Preset", width: 12 },
                    { key: "status", header: "Status", width: 12 },
                    { key: "agent", header: "Agent", width: 12 },
                    { key: "hours", header: "Hours", width: 10 },
                    { key: "created", header: "Created" },
                ],
            );
        } catch (err) {
            handleError(err);
        }
    });

runtimeCommand
    .command("slug-check <slug>")
    .description("Check whether a public runtime slug ({slug}.run.1claw.co) is available")
    .option("--json", "Output as JSON")
    .action(async (slug, opts) => {
        try {
            requireToken();
            const r = await api<{ slug: string; available: boolean; reason?: string }>(
                `/runtimes/slug-check/${encodeURIComponent(slug)}`,
            );
            if (opts.json) {
                printJson(r);
                return;
            }
            if (r.available) {
                printSuccess(`${chalk.bold(r.slug)} is available → https://${r.slug}.run.1claw.co`);
            } else {
                console.log(chalk.yellow(`${r.slug} is not available${r.reason ? `: ${r.reason}` : ""}`));
                process.exitCode = 1;
            }
        } catch (err) {
            handleError(err);
        }
    });

runtimeCommand
    .command("get <runtime-id>")
    .description("Get runtime details")
    .option("--json", "Output as JSON")
    .action(async (runtimeId, opts) => {
        try {
            requireToken();
            const r = await api<Runtime>(`/runtimes/${runtimeId}`);

            if (opts.json) {
                printJson(r);
                return;
            }

            printKeyValue([
                ["ID", r.id],
                ["Name", r.name],
                ["Template", r.template],
                ["Preset", r.preset],
                ["Provider", r.provider],
                ["Status", statusColor(r.status)],
                ["Agent ID", r.agent_id],
                ["Image", r.image ?? "—"],
                ["Idle Timeout", `${r.idle_timeout_secs}s`],
                ["Monthly Hours", `${(r.monthly_hours_used ?? 0).toFixed(1)}h`],
                ["Egress (bytes)", (r.egress_bytes_month ?? 0).toString()],
                ["Last Activity", r.last_activity_at ? formatDate(r.last_activity_at) : "—"],
                ["Created", formatDate(r.created_at)],
            ]);

            if (r.env_public && Object.keys(r.env_public).length > 0) {
                console.log(chalk.bold("\nEnvironment:"));
                for (const [k, v] of Object.entries(r.env_public)) {
                    console.log(`  ${chalk.cyan(k)}=${v}`);
                }
            }
        } catch (err) {
            handleError(err);
        }
    });

runtimeCommand
    .command("create <name>")
    .description("Create a new runtime")
    .requiredOption("--agent-id <id>", "Agent ID")
    .option("--template <tpl>", `Runtime template: ${TEMPLATES.join(", ")} (omit with --image)`)
    .option("--preset <preset>", `Preset: ${VALID_PRESETS.join(", ")}. Pro+ plans include one small/medium runtime free`, "small")
    .option("--image <image>", "Custom Docker image (instead of a template)")
    .option("--idle-timeout <secs>", "Idle timeout in seconds", "1800")
    .option("--env <key=value...>", "Environment variables (repeatable). binary template: BINARY_URL, BINARY_SHA256")
    .option("--source-repo <url>", "Git repository to clone at start")
    .option("--source-branch <branch>", "Branch of --source-repo")
    .option("--startup-command <cmd>", `Command to run after clone/setup (at most ${MAX_STARTUP_COMMAND_BYTES} bytes)`)
    .option("--keep-warm", KEEP_WARM_HELP)
    .option("--persistent-volume", PERSISTENT_VOLUME_HELP)
    .option("--json", "Output as JSON")
    .action(async (name, opts) => {
        try {
            requireToken();

            let envPublic: Record<string, string> | undefined;
            if (opts.env) {
                envPublic = {};
                const envArgs = Array.isArray(opts.env) ? opts.env : [opts.env];
                for (const pair of envArgs) {
                    const idx = pair.indexOf("=");
                    if (idx > 0) {
                        envPublic[pair.slice(0, idx)] = pair.slice(idx + 1);
                    }
                }
            }

            const body: Record<string, unknown> = {
                name,
                agent_id: opts.agentId,
                preset: opts.preset,
                idle_timeout_secs: parseInt(opts.idleTimeout, 10),
            };
            if (opts.template) body.template = opts.template;
            if (opts.image) body.image = opts.image;
            if (envPublic) body.env_public = envPublic;
            if (opts.sourceRepo) body.source_repo = opts.sourceRepo;
            if (opts.sourceBranch) body.source_branch = opts.sourceBranch;
            if (opts.startupCommand) body.startup_command = opts.startupCommand;
            Object.assign(body, buildRuntimeToggles(opts));

            const r = await api<Runtime>("/runtimes", {
                method: "POST",
                body,
            });

            if (opts.json) {
                printJson(r);
                return;
            }

            printSuccess(`Runtime created: ${chalk.bold(r.name)} (${r.id}) — ${statusColor(r.status)}`);
        } catch (err) {
            handleError(err);
        }
    });

runtimeCommand
    .command("update <runtime-id>")
    .description("Update a runtime")
    .option("--name <name>", "New name")
    .option("--preset <preset>", "Not supported: the API cannot change a runtime's preset; recreate the runtime instead")
    .option("--idle-timeout <secs>", "New idle timeout")
    .option("--schedule-cron <expr>", "Scheduled start (5-field cron); pair with --schedule-tz / --stop-after")
    .option("--schedule-tz <tz>", "IANA timezone for the schedule", "UTC")
    .option("--stop-after <secs>", "Stop this many seconds after a scheduled start (60–86400)")
    .option("--clear-schedule", "Remove the schedule")
    .option("--startup-command <cmd>", `New startup command (at most ${MAX_STARTUP_COMMAND_BYTES} bytes)`)
    .option("--keep-warm", `${KEEP_WARM_HELP}. Takes effect at the next start`)
    .option("--no-keep-warm", "Let the runtime scale to zero between requests again (next start)")
    .option("--persistent-volume", `${PERSISTENT_VOLUME_HELP}. Takes effect at the next start`)
    .option("--no-persistent-volume", "Stop mounting /data at the next start; the files are kept until the runtime is deleted")
    .option("--json", "Output as JSON")
    .action(async (runtimeId, opts) => {
        try {
            requireToken();
            const body: Record<string, unknown> = buildRuntimeToggles(opts);
            if (opts.startupCommand) body.startup_command = opts.startupCommand;
            if (opts.name) body.name = opts.name;
            if (opts.preset) {
                throw new Error("The API cannot change a runtime's preset (UpdateRuntimeRequest has no preset). Delete and recreate the runtime with --preset.");
            }
            if (opts.idleTimeout) body.idle_timeout_secs = parseInt(opts.idleTimeout, 10);
            if (opts.clearSchedule) body.schedule = null;
            else if (opts.scheduleCron) {
                body.schedule = {
                    start_cron: opts.scheduleCron,
                    timezone: opts.scheduleTz,
                    stop_after_secs: opts.stopAfter ? parseInt(opts.stopAfter, 10) : null,
                };
            }

            const r = await api<Runtime>(`/runtimes/${runtimeId}`, {
                method: "PATCH",
                body,
            });

            if (opts.json) {
                printJson(r);
                return;
            }

            printSuccess(`Runtime updated: ${chalk.bold(r.name)}`);
        } catch (err) {
            handleError(err);
        }
    });

runtimeCommand
    .command("provision <name>")
    .description("Agent (new or existing) + keys + default-vault grant + runtime + start, in one call")
    .option("--agent <id-or-name>", "Existing agent UUID, or a name to create a new agent")
    .option("--template <template>", "Runtime template (python, node, binary, …)")
    .option("--preset <preset>", "Runtime preset", "small")
    .option("--env <key=value...>", "Public env vars", (v: string, acc: string[]) => acc.concat(v), [])
    .option("--source-repo <url>", "Git repository to clone at start")
    .option("--startup-command <cmd>", "Startup command")
    .option("--no-start", "Create without starting")
    .option("--json", "Output as JSON")
    .action(async (name, opts) => {
        try {
            requireToken();
            if (!opts.agent) throw new Error("--agent <id-or-name> is required");
            const isUuid = /^[0-9a-f-]{36}$/i.test(opts.agent);
            const env: Record<string, string> = {};
            for (const kv of opts.env as string[]) {
                const i = kv.indexOf("=");
                if (i > 0) env[kv.slice(0, i)] = kv.slice(i + 1);
            }
            const r = await api<{ runtime: Runtime; agent_id: string; agent_api_key?: string; vault_id?: string; started: boolean }>(
                "/runtimes/provision",
                {
                    method: "POST",
                    body: {
                        name,
                        agent: isUuid ? { id: opts.agent } : { name: opts.agent },
                        template: opts.template,
                        preset: opts.preset,
                        env_public: Object.keys(env).length ? env : undefined,
                        source_repo: opts.sourceRepo,
                        startup_command: opts.startupCommand,
                        start: opts.start !== false,
                    },
                },
            );
            if (opts.json) {
                printJson(r);
                return;
            }
            printSuccess(`Runtime ${chalk.bold(r.runtime.name)} (${r.runtime.id}) — ${statusColor(r.runtime.status)}; agent ${r.agent_id}${r.started ? ", started" : ""}`);
            if (r.agent_api_key) {
                console.log(`\nAgent API key (shown once): ${chalk.bold(r.agent_api_key)}`);
            }
        } catch (err) {
            handleError(err);
        }
    });

runtimeCommand
    .command("env <runtime-id>")
    .description("Every env var the container is started with, by source (secrets masked)")
    .option("--json", "Output as JSON")
    .action(async (runtimeId, opts) => {
        try {
            requireToken();
            const r = await api<{ environment: string; entries: Array<{ key: string; source: string; value?: string; masked: boolean; overrides?: string | null }> }>(
                `/runtimes/${runtimeId}/env/resolved`,
            );
            if (opts.json) {
                printJson(r);
                return;
            }
            printTable(
                r.entries.map((e) => ({ key: e.key, source: e.source + (e.overrides ? ` (overrides ${e.overrides})` : ""), value: e.masked ? "••••••" : (e.value ?? "") })),
                [
                    { key: "key", header: "Key", width: 34 },
                    { key: "source", header: "Source", width: 26 },
                    { key: "value", header: "Value", width: 50 },
                ],
            );
        } catch (err) {
            handleError(err);
        }
    });

runtimeCommand
    .command("rollback <runtime-id>")
    .description("Restart on the previous resolved image")
    .option("--json", "Output as JSON")
    .action(async (runtimeId, opts) => {
        try {
            requireToken();
            const r = await api<Runtime>(`/runtimes/${runtimeId}/rollback`, { method: "POST" });
            if (opts.json) {
                printJson(r);
                return;
            }
            printSuccess(`Rolling back ${chalk.bold(r.name)} — ${statusColor(r.status)}`);
        } catch (err) {
            handleError(err);
        }
    });

runtimeCommand
    .command("start <runtime-id>")
    .description("Start a runtime")
    .action(async (runtimeId) => {
        try {
            requireToken();
            const r = await api<Runtime>(`/runtimes/${runtimeId}/start`, { method: "POST" });
            printSuccess(`Runtime starting: ${chalk.bold(r.name)} — ${statusColor(r.status)}`);
        } catch (err) {
            handleError(err);
        }
    });

runtimeCommand
    .command("stop <runtime-id>")
    .description("Stop a runtime")
    .action(async (runtimeId) => {
        try {
            requireToken();
            const r = await api<Runtime>(`/runtimes/${runtimeId}/stop`, { method: "POST" });
            printSuccess(`Runtime stopping: ${chalk.bold(r.name)} — ${statusColor(r.status)}`);
        } catch (err) {
            handleError(err);
        }
    });

runtimeCommand
    .command("logs <runtime-id>")
    .description("Fetch recent container logs")
    .option("--tail <n>", "Number of recent lines", "100")
    .option("--json", "Output as JSON")
    .action(async (runtimeId, opts) => {
        try {
            requireToken();
            const tail = parseInt(opts.tail, 10);
            const res = await api<{
                entries: Array<{ timestamp?: string; message: string; level?: string }>;
            }>(`/runtimes/${runtimeId}/logs`, {
                query: { tail },
            });
            const entries = res.entries ?? [];

            if (opts.json) {
                printJson(entries);
                return;
            }

            if (entries.length === 0) {
                console.log(chalk.dim("No logs available."));
                return;
            }

            for (const entry of entries) {
                const parts: string[] = [];
                if (entry.timestamp) parts.push(chalk.dim(entry.timestamp));
                if (entry.level) parts.push(chalk.cyan(String(entry.level).toUpperCase()));
                parts.push(entry.message ?? "");
                console.log(parts.join(" "));
            }
        } catch (err) {
            handleError(err);
        }
    });

runtimeCommand
    .command("delete <runtime-id>")
    .alias("rm")
    .description("Delete a runtime")
    .action(async (runtimeId) => {
        try {
            requireToken();
            await api(`/runtimes/${runtimeId}`, { method: "DELETE" });
            printSuccess("Runtime deleted.");
        } catch (err) {
            handleError(err);
        }
    });

function statusColor(status: string): string {
    switch (status) {
        case "running":
            return chalk.green(status);
        case "starting":
        case "stopping":
            return chalk.yellow(status);
        case "stopped":
        case "created":
            return chalk.dim(status);
        case "error":
            return chalk.red(status);
        default:
            return status;
    }
}
