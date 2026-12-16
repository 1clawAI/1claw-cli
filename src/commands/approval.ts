import { Command } from "commander";
import chalk from "chalk";
import { api } from "../client.js";
import { requireToken, handleError } from "../middleware.js";
import {
    printTable,
    printKeyValue,
    printSuccess,
    printInfo,
    printJson,
} from "../output.js";

interface Approval {
    id: string;
    action: string;
    target_type: string;
    target_id: string;
    /**
     * A number, 1-3. Typed as a string here for a long time, which made
     * `riskBadge` call `.toLowerCase()` on it and throw as soon as any approval
     * existed — and made it compare against "t1"/"t2"/"t3", which the API has
     * never sent.
     */
    risk_tier: number;
    declared_risk_tier?: number | null;
    declared_below_floor?: boolean;
    status: string;
    agent_id?: string | null;
    summary?: Record<string, unknown>;
    human_summary?: string | null;
    payload?: Record<string, unknown>;
    reason?: string | null;
    decision_reason?: string | null;
    created_at: string;
    expires_at: string | null;
}

export const approvalCommand = new Command("approval").description(
    "Manage mobile companion approvals",
);

approvalCommand
    .command("list")
    .alias("ls")
    .description("List pending approvals")
    .option("--status <status>", "Filter by status (e.g. pending, approved, rejected)")
    .option("--json", "Output as JSON")
    .action(async (opts) => {
        try {
            requireToken();
            const params = new URLSearchParams();
            if (opts.status) params.set("status", opts.status);
            const qs = params.toString();
            const result = await api<{ approvals: Approval[] }>(
                `/approvals${qs ? `?${qs}` : ""}`,
            );
            if (opts.json) {
                printJson(result);
                return;
            }
            if (result.approvals.length === 0) {
                printInfo("No approvals found.");
                return;
            }
            printTable(
                result.approvals.map((a) => ({
                    id: a.id,
                    action: a.action,
                    // The sentence if there is one; the raw target otherwise.
                    target: a.human_summary
                        ? truncate(a.human_summary, 40)
                        : `${a.target_type}/${a.target_id.slice(0, 8)}`,
                    risk: riskBadge(a.risk_tier),
                    status: statusBadge(a.status),
                    agent: a.agent_id ? a.agent_id.slice(0, 8) : "—",
                    created: new Date(a.created_at).toLocaleDateString(),
                    expires: a.expires_at
                        ? new Date(a.expires_at).toLocaleDateString()
                        : chalk.dim("—"),
                })),
                [
                    { key: "id", header: "ID", width: 38 },
                    { key: "action", header: "Action", width: 18 },
                    { key: "target", header: "Summary", width: 42 },
                    { key: "risk", header: "Risk" },
                    { key: "status", header: "Status" },
                    { key: "agent", header: "Agent" },
                    { key: "created", header: "Created" },
                    { key: "expires", header: "Expires" },
                ],
            );
        } catch (e) {
            handleError(e);
        }
    });

approvalCommand
    .command("status <id>")
    .description("Approval status (agent token only); includes the signed receipt once decided")
    .option("--wait <seconds>", "Wait up to this many seconds (max 30) for a decision")
    .option("--json", "Output as JSON")
    .action(async (id: string, opts) => {
        try {
            requireToken();
            const wait = opts.wait ? Math.min(30, Math.max(0, parseInt(opts.wait, 10) || 0)) : 0;
            const result = await api<{
                status: string;
                expires_at?: string | null;
                risk_tier?: number;
                decided_by?: string | null;
                decided_at?: string | null;
                auth_method?: string | null;
                receipt?: string | null;
                receipt_kid?: string | null;
            }>(`/approvals/${id}/status${wait ? `?wait=${wait}` : ""}`);
            if (opts.json) {
                printJson(result);
                return;
            }
            printKeyValue([
                ["Status", statusBadge(result.status)],
                [
                    "Expires",
                    result.expires_at
                        ? new Date(result.expires_at).toLocaleString()
                        : "—",
                ],
                ...(result.decided_at
                    ? ([
                          ["Decided", new Date(result.decided_at).toLocaleString()],
                          ["Checked by", result.auth_method ?? "—"],
                          ["Receipt key", result.receipt_kid ?? "—"],
                      ] as [string, string][])
                    : []),
            ]);
            if (result.receipt) console.log(`\nReceipt (verify offline; --json for scripts):\n${result.receipt}`);
        } catch (e) {
            handleError(e);
        }
    });

approvalCommand
    .command("get <id>")
    .description("Get approval details")
    .option("--json", "Output as JSON")
    .action(async (id: string, opts) => {
        try {
            requireToken();
            const a = await api<Approval>(`/approvals/${id}`);
            if (opts.json) {
                printJson(a);
                return;
            }
            const rows: [string, string][] = [
                ["ID", a.id],
                ["Action", a.action],
            ];
            if (a.human_summary) rows.push(["Summary", a.human_summary]);
            rows.push(
                ["Target Type", a.target_type],
                ["Target ID", a.target_id],
                ["Risk Tier", riskBadge(a.risk_tier)],
            );
            // Only worth a line when the two disagree — otherwise it is noise.
            if (a.declared_below_floor) {
                rows.push([
                    "Requested Tier",
                    chalk.yellow(
                        `${a.declared_risk_tier} (raised to ${a.risk_tier} by policy)`,
                    ),
                ]);
            }
            rows.push(["Status", statusBadge(a.status)], ["Agent ID", a.agent_id ?? "—"]);
            if (a.payload && Object.keys(a.payload).length > 0) {
                rows.push(["Payload", JSON.stringify(a.payload)]);
            }
            if (a.reason) rows.push(["Reason", a.reason]);
            if (a.decision_reason) rows.push(["Decision Reason", a.decision_reason]);
            rows.push(
                ["Created", new Date(a.created_at).toLocaleDateString()],
                ["Expires", a.expires_at ? new Date(a.expires_at).toLocaleDateString() : "—"],
            );
            printKeyValue(rows);
        } catch (e) {
            handleError(e);
        }
    });

approvalCommand
    .command("decide <id> <decision>")
    .description(
        "Approve or reject a pending approval (decision: approve|approved or reject|rejected). " +
            "Approving a risk tier 2+ request needs a re-auth token (tier 3: from TOTP or passkey).",
    )
    .option("--reason <text>", "Reason for the decision")
    .option(
        "--reauth-token <token>",
        "Re-auth token for purpose approval.decide, sent as X-Auth-Confirm (needed to approve risk tier 2+)",
    )
    .action(async (id: string, decision: string, opts) => {
        try {
            requireToken();
            const normalized = normalizeApprovalDecision(decision);
            if (!normalized) {
                console.error(
                    chalk.red('Decision must be "approve" or "reject".'),
                );
                process.exit(1);
            }
            await api(`/approvals/${id}/decide`, {
                method: "POST",
                body: { decision: normalized, reason: opts.reason },
                headers: opts.reauthToken
                    ? { "X-Auth-Confirm": opts.reauthToken }
                    : undefined,
            });
            printSuccess(`Approval ${id} ${normalized}`);
        } catch (e) {
            handleError(e);
        }
    });

/**
 * The vault's `ApprovalDecideRequest.decision` accepts only "approved" or
 * "rejected" (vault/src/api/handlers/approvals.rs). People type the verb, so
 * both spellings are accepted here and the server's is sent.
 */
export function normalizeApprovalDecision(
    input: string,
): "approved" | "rejected" | undefined {
    switch (input.trim().toLowerCase()) {
        case "approve":
        case "approved":
            return "approved";
        case "reject":
        case "rejected":
            return "rejected";
        default:
            return undefined;
    }
}

function truncate(s: string, max: number): string {
    return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}

function riskBadge(tier: number): string {
    switch (tier) {
        case 1:
            return chalk.green("T1");
        case 2:
            return chalk.yellow("T2");
        case 3:
            return chalk.red("T3");
        default:
            return String(tier);
    }
}

function statusBadge(status: string): string {
    switch (status.toLowerCase()) {
        case "pending":
            return chalk.yellow("pending");
        case "approved":
            return chalk.green("approved");
        case "rejected":
            return chalk.red("rejected");
        default:
            return status;
    }
}
