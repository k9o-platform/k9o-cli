/**
 * `k9o org ownership-transfer create|list|get|accept|cancel|decline` and `k9o me ownership-transfers`, over
 * `client.org.ownershipTransfers` and `client.me.ownershipTransfers`.
 *
 * Offering and accepting an organization's ownership need the person's own step-up: the CLI starts the browser hand-off
 * (`org_ownership.offer` on the recipient, `org_ownership.accept` on the offer) when the gateway asks, as `k9o keys rotate`
 * does, and `--step-up-proof-cmd` is the workload route. Declining, cancelling and the reads need none.
 */

import { KError, type FormerOwnerRole, type MyOwnershipTransfer, type OwnershipTransfer, type OwnershipTransferStatus } from "@k9o/core";
import type { ParsedArgs } from "../args.ts";
import { clientFromProfile } from "./auth.ts";
import { handoffCancelled, refuseProofCmdForPerson, runStepUpCommand, stepUpRequired } from "./keys.ts";
import { StepUpApprovalUsed, StepUpHandoffCancelled, withStepUpHandoff } from "../step-up-handoff.ts";
import { emitError, emitSuccess, resolveOutputFormat } from "../output.ts";
import { EXIT_SUCCESS, exitCodeForError } from "../exit-codes.ts";
import { intFlag, positionalArg, usageError, valueFlag } from "./json-flag.ts";

const STATUSES: ReadonlyArray<OwnershipTransferStatus> = ["pending", "accepted", "declined", "cancelled", "expired", "voided"];
const FORMER_ROLES: ReadonlyArray<FormerOwnerRole> = ["ORG_ADMIN", "ORG_BILLING_ADMIN", "ORG_MEMBER"];

export const OWNERSHIP_HELP = `
  ownership-transfer  create|list|get|accept|cancel|decline   Hand the organization's ownership to another member
                                 create: <userId> | --to <userId> [--former-role ORG_ADMIN|ORG_BILLING_ADMIN|ORG_MEMBER]
                                         the owner offers; needs the owner's step-up (approved in the browser)
                                 list: [--status pending,accepted,...] [--cursor <c>] [--limit 1-100]
                                 get|cancel|decline: <transferId>   cancel is the owner's, decline the recipient's
                                 accept: <transferId>   the recipient becomes the owner; needs their step-up
                                 create and accept take [--no-browser] [--step-up-proof-cmd '<command>'] as k9o keys rotate does
`.trimEnd();

function statusFlag(args: ParsedArgs, format: ReturnType<typeof resolveOutputFormat>): ReadonlyArray<OwnershipTransferStatus> | undefined | number {
  const raw = valueFlag(args, "status");
  if (raw === undefined) return undefined;
  if (typeof raw === "object") return usageError(format, raw.error, "--status pending,accepted");
  const parts = raw.split(",").map((s) => s.trim()).filter((s) => s.length > 0);
  const bad = parts.find((s) => !STATUSES.includes(s as OwnershipTransferStatus));
  if (parts.length === 0 || bad !== undefined) return usageError(format, `invalid --status "${bad ?? raw}"`, `Valid: ${STATUSES.join(" | ")} (comma-separated)`);
  return parts as OwnershipTransferStatus[];
}

function line(t: OwnershipTransfer): string {
  return `  ${t.id}  ${t.status.padEnd(9)}  ${t.fromUserId} -> ${t.toUserId}  expires ${t.expiresAt}`;
}

function describe(t: OwnershipTransfer): string {
  return [
    `Ownership transfer ${t.id}`,
    `  organization: ${t.orgId}  status: ${t.status}${t.voidReason !== null ? ` (${t.voidReason})` : ""}`,
    `  from: ${t.fromUserId}  to: ${t.toUserId}  former owner becomes: ${t.formerOwnerRole}`,
    `  offered: ${t.createdAt}  expires: ${t.expiresAt}  decided: ${t.decidedAt ?? "-"}`,
  ].join("\n");
}

/** `k9o org ownership-transfer <verb>`. */
export async function dispatchOrgOwnership(args: ParsedArgs): Promise<number> {
  const format = resolveOutputFormat(args.flags);
  const sub = args.positional[2];
  try {
    if (sub === "create") return await cmdCreate(args);
    if (sub === "list") return await cmdList(args);
    if (sub === "get" || sub === "accept" || sub === "cancel" || sub === "decline") return await cmdById(args, sub);
    return usageError(format, `unknown org ownership-transfer subcommand "${sub ?? "(none)"}"`, "Valid: create | list | get | accept | cancel | decline");
  } catch (e) {
    if (e instanceof StepUpHandoffCancelled) return handoffCancelled();
    if ((sub === "create" || sub === "accept") && e instanceof KError && e.code === "K9O_STEP_UP_REQUIRED" && !(e instanceof StepUpApprovalUsed)) {
      const what = sub === "create" ? "Offering the organization's ownership" : "Accepting the organization's ownership";
      return stepUpRequired(format, e, what, `k9o org ownership-transfer ${sub} ${args.positional[3] ?? "<id>"}`, args.flags["step-up-proof-cmd"] !== undefined);
    }
    emitError(format, e);
    return exitCodeForError(e);
  }
}

/** The proof hook for `--step-up-proof-cmd`, or a usage exit code, or undefined when the flag is not given. */
function proofHook(args: ParsedArgs, format: ReturnType<typeof resolveOutputFormat>): ReturnType<typeof runStepUpCommand> | undefined | number {
  const cmd = valueFlag(args, "step-up-proof-cmd");
  if (cmd === undefined) return undefined;
  if (typeof cmd === "object") return usageError(format, cmd.error, "--step-up-proof-cmd './sign-stepup.sh'");
  return refuseProofCmdForPerson(format) ?? runStepUpCommand(cmd);
}

async function cmdCreate(args: ParsedArgs): Promise<number> {
  const format = resolveOutputFormat(args.flags);
  const to = args.flags["to"] ?? positionalArg(args, 3);
  if (to === undefined || to === "true") return usageError(format, "k9o org ownership-transfer create requires the recipient: <userId> or --to <userId>", "k9o org ownership-transfer create usr_6d2f9b4k1m8r");
  const role = args.flags["former-role"];
  if (role !== undefined && !FORMER_ROLES.includes(role as FormerOwnerRole)) return usageError(format, `invalid --former-role "${role}"`, `Valid: ${FORMER_ROLES.join(" | ")}`);
  const hook = proofHook(args, format);
  if (typeof hook === "number") return hook;
  const { client } = clientFromProfile(args);
  const env = await withStepUpHandoff({
    noBrowser: args.flags["no-browser"] === "true",
    client,
    action: "org_ownership.offer",
    target: to,
    what: `Offering the organization's ownership to ${to}`,
    call: (proof) => client.org.ownershipTransfers.create({ toUserId: to, ...(role !== undefined ? { formerOwnerRole: role as FormerOwnerRole } : {}) }, hook !== undefined ? { stepUp: hook } : proof !== undefined ? { stepUpHandoff: proof } : {}),
  });
  emitSuccess(format, env, (d) => `Offered the organization's ownership to ${d.transfer.toUserId} (${d.transfer.id}); it expires ${d.transfer.expiresAt}.\n  email to the recipient: ${d.delivery.recipient}`);
  return EXIT_SUCCESS;
}

async function cmdList(args: ParsedArgs): Promise<number> {
  const format = resolveOutputFormat(args.flags);
  const status = statusFlag(args, format);
  if (typeof status === "number") return status;
  const limit = intFlag(args, "limit", 1, 100);
  if (typeof limit === "string") return usageError(format, limit);
  const cursor = valueFlag(args, "cursor");
  if (typeof cursor === "object") return usageError(format, cursor.error);
  const { client } = clientFromProfile(args);
  const env = await client.org.ownershipTransfers.list({
    ...(status !== undefined ? { status } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...(cursor !== undefined ? { cursor } : {}),
  });
  emitSuccess(format, env, (d) => (d.transfers.length === 0 ? "No ownership transfers." : ["Ownership transfers:", ...d.transfers.map(line)].join("\n")) + (typeof env.meta["nextCursor"] === "string" ? `\n  more: --cursor ${env.meta["nextCursor"]}` : ""));
  return EXIT_SUCCESS;
}

async function cmdById(args: ParsedArgs, sub: "get" | "accept" | "cancel" | "decline"): Promise<number> {
  const format = resolveOutputFormat(args.flags);
  const id = positionalArg(args, 3);
  if (id === undefined) return usageError(format, `k9o org ownership-transfer ${sub} requires <transferId> (positional)`, `k9o org ownership-transfer ${sub} otr_7k2m9q4x1z8w`);
  const done = { get: "", accept: "Accepted: you are now the organization's owner.\n", cancel: "Cancelled.\n", decline: "Declined.\n" }[sub];
  if (sub === "accept") {
    const hook = proofHook(args, format);
    if (typeof hook === "number") return hook;
    const { client } = clientFromProfile(args);
    const env = await withStepUpHandoff({
      noBrowser: args.flags["no-browser"] === "true",
      client,
      action: "org_ownership.accept",
      target: id,
      what: `Accepting the organization's ownership (offer ${id})`,
      call: (proof) => client.org.ownershipTransfers.accept(id, hook !== undefined ? { stepUp: hook } : proof !== undefined ? { stepUpHandoff: proof } : {}),
    });
    emitSuccess(format, env, (d) => done + describe(d.transfer));
    return EXIT_SUCCESS;
  }
  const { client } = clientFromProfile(args);
  const env = await client.org.ownershipTransfers[sub](id);
  emitSuccess(format, env, (d) => done + describe(d.transfer));
  return EXIT_SUCCESS;
}

/** `k9o me ownership-transfers [list]`. */
export async function dispatchMeOwnership(args: ParsedArgs): Promise<number> {
  const format = resolveOutputFormat(args.flags);
  const sub = args.positional[2];
  if (sub !== undefined && sub !== "list") return usageError(format, `unknown me ownership-transfers subcommand "${sub}"`, "k9o me ownership-transfers [--direction incoming|outgoing] [--status pending,...]");
  const direction = args.flags["direction"];
  if (direction !== undefined && direction !== "incoming" && direction !== "outgoing") return usageError(format, `invalid --direction "${direction}"`, "Valid: incoming | outgoing");
  const status = statusFlag(args, format);
  if (typeof status === "number") return status;
  const { client } = clientFromProfile(args);
  const env = await client.me.ownershipTransfers.list({
    ...(direction !== undefined ? { direction } : {}),
    ...(status !== undefined ? { status } : {}),
  });
  emitSuccess(format, env, (d) => (d.transfers.length === 0 ? "No ownership transfers." : ["Ownership transfers:", ...d.transfers.map((t: MyOwnershipTransfer) => `${line(t)}  ${t.org.slug} (${t.org.displayName})`)].join("\n")));
  return EXIT_SUCCESS;
}

