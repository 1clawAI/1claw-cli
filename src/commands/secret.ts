import { Command } from "commander";
import chalk from "chalk";
import { api } from "../client.js";
import { requireToken, resolveVaultId, handleError } from "../middleware.js";
import {
    printTable,
    printKeyValue,
    printSuccess,
    printJson,
    printWarning,
    formatDate,
} from "../output.js";
import { promptHiddenValue } from "../lib/hidden-input.js";

/** SecretMetadataResponse: the type is serialized as `type`, and there is no `updated_at`. */
interface Secret {
    id: string;
    path: string;
    type: string;
    version: number;
    created_at: string;
    expires_at?: string;
    is_disabled?: boolean;
}

/** Metadata for one path from the list route, so no value is read (or audited as a read). */
async function secretMetadata(vaultId: string, path: string): Promise<Secret | undefined> {
    const res = await api<{ secrets: Secret[] }>(`/vaults/${vaultId}/secrets`, {
        query: { prefix: path },
    });
    return (res.secrets ?? []).find((s) => s.path === path);
}

interface SecretValue extends Secret {
    value: string;
}

/**
 * Read a secret value that was not given as an argument.
 *
 * `--stdin` always reads the stream to EOF, even on a terminal. That is the
 * only way to enter a multi-line value interactively — a PEM private key, a
 * service-account JSON — and a password prompt ends at the first newline, so
 * routing `--stdin` through it would store `-----BEGIN PRIVATE KEY-----` and
 * nothing else, without an error. Only the implicit case (no value, no flag,
 * a terminal) gets the hidden single-line prompt.
 */
async function readSecretValue(explicitStdin: boolean): Promise<string> {
    if (process.stdin.isTTY && !explicitStdin) {
        return promptHiddenValue("Secret value:");
    }
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) {
        chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString().trim();
}

export const secretCommand = new Command("secret").description(
    "Manage secrets",
);

secretCommand
    .command("list")
    .alias("ls")
    .description("List secrets in a vault")
    .option("-v, --vault <id>", "Vault ID")
    .option("--prefix <prefix>", "Filter by path prefix")
    .option("--json", "Output as JSON")
    .action(async (opts) => {
        try {
            requireToken();
            const vaultId = resolveVaultId(opts);
            const query: Record<string, string> = {};
            if (opts.prefix) query.prefix = opts.prefix;

            const res = await api<{ secrets: Secret[] }>(`/vaults/${vaultId}/secrets`, {
                query,
            });
            const secrets = res.secrets ?? [];

            if (opts.json) {
                printJson(secrets);
                return;
            }

            printTable(
                secrets.map((s) => ({
                    ...s,
                    created: formatDate(s.created_at),
                    expires: formatDate(s.expires_at),
                })),
                [
                    { key: "path", header: "Path", width: 35 },
                    { key: "type", header: "Type", width: 14 },
                    { key: "version", header: "Ver" },
                    { key: "created", header: "Version created" },
                    { key: "expires", header: "Expires" },
                ],
            );
        } catch (err) {
            handleError(err);
        }
    });

secretCommand
    .command("get <path>")
    .description("Fetch a decrypted secret value")
    .option("-v, --vault <id>", "Vault ID")
    .option("--version <n>", "Retrieve a specific version number")
    .option("--json", "Output as JSON")
    .option("--quiet", "Print only the raw value (for piping)")
    .action(async (path, opts) => {
        try {
            requireToken();
            const vaultId = resolveVaultId(opts);

            if (opts.version !== undefined && !/^[1-9]\d*$/.test(opts.version)) {
                throw new Error(`--version takes a positive whole number, not "${opts.version}"`);
            }
            const ver = opts.version ? Number(opts.version) : undefined;
            const url = ver
                ? `/vaults/${vaultId}/secret-version/${encodeURIComponent(path)}/${ver}`
                : `/vaults/${vaultId}/secrets/${encodeURIComponent(path)}`;
            const secret = await api<SecretValue>(url);

            if (opts.quiet) {
                process.stdout.write(secret.value);
                return;
            }

            if (opts.json) {
                printJson(secret);
                return;
            }

            printKeyValue([
                ["Path", secret.path],
                ["Type", secret.type],
                ["Version", String(secret.version)],
                ["Value", secret.value],
                ["Version created", formatDate(secret.created_at, "long")],
            ]);
        } catch (err) {
            handleError(err);
        }
    });

secretCommand
    .command("set <path> [value]")
    .description("Create or update a secret")
    .option("-v, --vault <id>", "Vault ID")
    .option("-t, --type <type>", "Secret type", "api_key")
    .option("-e, --expires <date>", "Expiration date (ISO 8601)")
    .option("--value <val>", "Secret value (alternative to positional argument)")
    .option("--stdin", "Read value from stdin")
    .action(async (path, value, opts) => {
        try {
            requireToken();
            const vaultId = resolveVaultId(opts);

            let secretValue = value ?? opts.value;
            if (opts.stdin || !secretValue) {
                secretValue = await readSecretValue(Boolean(opts.stdin));
            }

            if (!secretValue) {
                printWarning(
                    "No value provided. Use a value argument or --stdin.",
                );
                process.exit(1);
            }

            const body: Record<string, unknown> = {
                type: opts.type ?? "api_key",
                value: secretValue,
            };
            if (opts.expires) body.expires_at = opts.expires;

            await api(
                `/vaults/${vaultId}/secrets/${encodeURIComponent(path)}`,
                {
                    method: "PUT",
                    body,
                },
            );

            printSuccess(`Secret ${chalk.bold(path)} saved.`);
        } catch (err) {
            handleError(err);
        }
    });

secretCommand
    .command("delete <path>")
    .description("Soft-delete a secret")
    .option("-v, --vault <id>", "Vault ID")
    .option("-y, --yes", "Skip confirmation")
    .action(async (path, opts) => {
        try {
            requireToken();
            const vaultId = resolveVaultId(opts);

            if (!opts.yes) {
                const inquirer = await import("inquirer");
                const { confirm } = await inquirer.default.prompt([
                    {
                        type: "confirm",
                        name: "confirm",
                        message: `Delete secret "${path}"?`,
                        default: false,
                    },
                ]);
                if (!confirm) return;
            }

            await api(
                `/vaults/${vaultId}/secrets/${encodeURIComponent(path)}`,
                {
                    method: "DELETE",
                },
            );
            printSuccess(`Secret ${chalk.bold(path)} deleted.`);
        } catch (err) {
            handleError(err);
        }
    });

secretCommand
    .command("restore <path>")
    .description("Put back a secret deleted in the last 7 days")
    .option("-v, --vault <id>", "Vault ID")
    .action(async (path, opts) => {
        try {
            requireToken();
            const vaultId = resolveVaultId(opts);
            const res = await api<{ versions_restored: number }>(
                `/vaults/${vaultId}/secret-restore/${encodeURIComponent(path)}`,
                { method: "POST" },
            );
            const n = res?.versions_restored ?? 0;
            printSuccess(
                `Secret ${chalk.bold(path)} restored (${n} version${n === 1 ? "" : "s"}).`,
            );
        } catch (err) {
            handleError(err);
        }
    });

secretCommand
    .command("deleted")
    .description("List deletes from the last 7 days that can still be restored")
    .option("-v, --vault <id>", "Vault ID")
    .option("--json", "Output as JSON")
    .action(async (opts) => {
        try {
            requireToken();
            const vaultId = resolveVaultId(opts);
            const res = await api<{
                deletes: Array<{
                    path: string;
                    deleted_at: string;
                    restorable_until: string;
                    versions: number;
                    deleted_by: { type: string; id: string } | null;
                }>;
            }>(`/vaults/${vaultId}/secret-deletes`);
            const deletes = res.deletes ?? [];
            if (opts.json) {
                printJson(deletes);
                return;
            }
            printTable(
                deletes.map((d) => ({
                    ...d,
                    deleted: formatDate(d.deleted_at),
                    until: formatDate(d.restorable_until),
                    by: d.deleted_by ? `${d.deleted_by.type} ${d.deleted_by.id.slice(0, 8)}` : "",
                })),
                [
                    { key: "path", header: "Path", width: 35 },
                    { key: "deleted", header: "Deleted" },
                    { key: "by", header: "By" },
                    { key: "versions", header: "Versions" },
                    { key: "until", header: "Restorable until" },
                ],
            );
        } catch (err) {
            handleError(err);
        }
    });

secretCommand
    .command("rotate <path> [value]")
    .description("Rotate a secret. With --generate, the server creates a random value.")
    .option("-v, --vault <id>", "Vault ID")
    .option("--stdin", "Read value from stdin")
    .option("-g, --generate", "Server-side generation (no value needed)")
    .option("-l, --length <n>", "Generated value length (default 32)")
    .option("-c, --charset <charset>", "hex|base64|alphanumeric|ascii (default hex)")
    .option("-t, --type <type>", "Secret type for the new version (default: the current type)")
    .action(async (path, value, opts) => {
        try {
            requireToken();
            const vaultId = resolveVaultId(opts);

            if (opts.generate) {
                const body: Record<string, unknown> = {};
                if (opts.length) body.length = parseInt(opts.length, 10);
                if (opts.charset) body.charset = opts.charset;

                const result = await api<{ version: number }>(
                    `/vaults/${vaultId}/secret-rotate/${encodeURIComponent(path)}`,
                    { method: "POST", body },
                );
                printSuccess(
                    `Secret ${chalk.bold(path)} rotated (server-generated). Version: ${result.version}`,
                );
                return;
            }

            let secretValue = value;
            if (opts.stdin || !value) {
                secretValue = await readSecretValue(Boolean(opts.stdin));
            }

            if (!secretValue) {
                printWarning("No value provided. Use --generate for server-side rotation, or pass a value.");
                process.exit(1);
            }

            // PutSecretRequest requires `type`; keep the existing one.
            let secretType: string | undefined = opts.type;
            if (!secretType) {
                const existing = await secretMetadata(vaultId, path);
                if (!existing) {
                    printWarning(`No secret at ${path} to rotate. Use "1claw secret set" to create it.`);
                    process.exit(1);
                }
                secretType = existing.type;
            }

            await api(
                `/vaults/${vaultId}/secrets/${encodeURIComponent(path)}`,
                {
                    method: "PUT",
                    body: { type: secretType, value: secretValue },
                },
            );

            printSuccess(`Secret ${chalk.bold(path)} rotated.`);
        } catch (err) {
            handleError(err);
        }
    });

secretCommand
    .command("versions <path>")
    .description("List all versions of a secret")
    .option("-v, --vault <id>", "Vault ID")
    .option("--json", "Output as JSON")
    .action(async (path, opts) => {
        try {
            requireToken();
            const vaultId = resolveVaultId(opts);
            const res = await api<{ versions: Secret[] }>(
                `/vaults/${vaultId}/secret-versions/${encodeURIComponent(path)}`,
            );
            const versions = res.versions ?? [];

            if (opts.json) {
                printJson(versions);
                return;
            }

            if (versions.length === 0) {
                printWarning("No versions found.");
                return;
            }

            printTable(
                versions.map((v) => ({
                    ...v,
                    created: formatDate(v.created_at),
                    disabled: v.is_disabled ? chalk.red("yes") : chalk.dim("no"),
                })),
                [
                    { key: "version", header: "Ver" },
                    { key: "type", header: "Type", width: 14 },
                    { key: "created", header: "Created" },
                    { key: "disabled", header: "Disabled" },
                ],
            );
        } catch (err) {
            handleError(err);
        }
    });

secretCommand
    .command("describe <path>")
    .description("Get secret metadata (no value)")
    .option("-v, --vault <id>", "Vault ID")
    .option("--json", "Output as JSON")
    .action(async (path, opts) => {
        try {
            requireToken();
            const vaultId = resolveVaultId(opts);
            const secret = await secretMetadata(vaultId, path);
            if (!secret) {
                printWarning(`No secret at ${path}.`);
                process.exit(1);
            }

            if (opts.json) {
                printJson(secret);
                return;
            }

            const secretType = secret.type ?? "—";
            printKeyValue([
                ["Path", secret.path],
                ["Type", secretType],
                ["Version", String(secret.version)],
                ["Created", formatDate(secret.created_at, "long")],
                ["Expires", secret.expires_at ? formatDate(secret.expires_at, "long") : "never"],
            ]);
        } catch (err) {
            handleError(err);
        }
    });
