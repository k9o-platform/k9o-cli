/**
 * `k9o custody status | trust | rotate-credential`: how the active project's keys are held, over `client.custody.*`.
 *
 * `status` and `trust` are read-only. `rotate-credential` replaces the stored credential of the project's attached key
 * (`client.custody.rotateCredential()`), after a person approves the step-up in the browser.
 *
 * Secrets rule for `rotate-credential`: the key settings with the new credential come from a file or stdin
 * (`--file <path|->`), never from a flag value, a positional or the environment. The file must be a regular file that
 * only its owner can read (not checked on Windows). Its content is never printed: not in the summary, an error, `--output
 * json` or a URL. The credential is sent once, in the request body of the rotation, and nowhere else; the approval
 * binds the key settings without it. A gate token file follows the same rules.
 */

import { KError, custodyCredentialRotateHandoffParams, type CustodyCredentialRotation, type CustodyStatus, type CustodyTrust } from "@k9o/core";
import type { ParsedArgs } from "../args.ts";
import { clientFromProfile } from "./auth.ts";
import { resolveProjectContext } from "../config-store.ts";
import { emitSuccess, emitError, resolveOutputFormat, type OutputFormat } from "../output.ts";
import { EXIT_GENERIC, EXIT_SUCCESS, EXIT_USAGE, exitCodeForError } from "../exit-codes.ts";
import { usageError } from "./json-flag.ts";
import { handoffCancelled } from "./keys.ts";
import { promptLine } from "../prompt.ts";
import { readSecretFile, readSecretStdin, secretError, shownFlag } from "../secret-input.ts";
import { APPROVAL_USED, StepUpApprovalUsed, StepUpHandoffCancelled, collectHandoffProof, isWorkloadSession } from "../step-up-handoff.ts";

function printHelp(): void {
  process.stdout.write(`
k9o custody — how the project's keys are held, and replacing the credential of an attached key

USAGE
  k9o custody <status|trust> [--output json]
  k9o custody rotate-credential --file <path|-> [--gate-token-file <path>] [--yes] [--no-browser] [--output json]

SUBCOMMANDS
  status                        Show the custody mode, whether an external key source is attached,
                                its provider, the last custody job and, for an HSM, its vendor,
                                cluster and region. Needs the project-admin or project-auditor role.
  trust                         Show what your key service's trust must name before you attach your
                                own key: the external id, the tenant subject and, when the deployment
                                has one, the AWS principal or the token issuer. The first read creates
                                the project's external id. Needs the project-admin role and a
                                person's sign-in.
  rotate-credential --file <path|-> [--gate-token-file <path>] [--yes] [--no-browser]
                                Replace the stored credential of the project's attached key (an
                                expired or revoked HashiCorp Vault token, say). Needs the project-admin
                                role, a person's sign-in and a step-up approved in the browser.

ROTATE-CREDENTIAL
  --file <path|->               A JSON object: the key settings exactly as attached, with the new
                                credential in "auth" (for HashiCorp Vault: provider, vault_url,
                                transit_mount_path, key_name, and namespace and audience if set).
                                Every field but "auth" must equal the attachment's, audience
                                included, or the answer is no_matching_attachment. A Vault token is
                                "auth": {"method": "token", "token": "<token>"}. Use - to pipe it
                                on stdin. A file must be a regular file readable by you only: one
                                that group or others can read is refused (fix: chmod 600 <file>);
                                on Windows this check is skipped. The credential is never taken from
                                a flag, a positional or the environment.
  --gate-token-file <path>      An approved CUSTODY_CREDENTIAL_ROTATE gate's token, for a project in
                                strict governance. Same file rules as --file.
  --yes                         Go on without asking. Needed when the settings come from stdin, with
                                --output json, or when stdin is not a terminal.
  --no-browser                  Print the approval address and code without opening a browser.

  The command shows the project and the provider and asks before anything is sent. A person then
  approves in the browser; the approval binds the key settings but never the credential. The
  credential is then sent once, in the request body only. It is never printed, logged or put in a
  URL, and a value of it that an error repeats is shown as [redacted]. The key service checks that
  the new credential can encrypt and decrypt a fresh key before it stores it. Revoke the old
  credential at your provider afterwards.

EXAMPLES
  k9o custody status
  k9o custody trust
  k9o custody status --output json
  k9o custody rotate-credential --file ./vault-settings.json
  <your secret manager's read command> | k9o custody rotate-credential --file - --yes
`.trim() + "\n");
}

function describe(s: CustodyStatus): string {
  const lines = [
    `Custody mode: ${s.mode}`,
    `Attached: ${s.attached ? "yes" : "no"}`,
    `Provider: ${s.provider ?? "-"}`,
    `Last job: ${s.lastJob === null ? "-" : `${s.lastJob.kind} ${s.lastJob.status}${s.lastJob.completedAt !== null ? ` (completed ${s.lastJob.completedAt})` : ""}`}`,
  ];
  if (s.hsm !== null) {
    lines.push(
      `HSM vendor: ${s.hsm.vendor ?? "-"}`,
      `HSM cluster: ${s.hsm.clusterId}`,
      `HSM region: ${s.hsm.region}`,
      `HSM attestation: ${s.hsm.attestation.status ?? "-"}${s.hsm.attestation.verifiedAt !== null ? ` (verified ${s.hsm.attestation.verifiedAt})` : ""}`,
    );
  }
  return lines.join("\n");
}

function describeTrust(t: CustodyTrust): string {
  const lines = [`External id: ${t.externalId}`, `Tenant subject: ${t.tenantSubject}`];
  if (t.awsPrincipal !== undefined) lines.push(`AWS principal: ${t.awsPrincipal}`);
  if (t.tenantIssuer !== undefined) lines.push(`Tenant issuer: ${t.tenantIssuer}`);
  return lines.join("\n");
}

function describeRotation(r: CustodyCredentialRotation): string {
  return [
    "The new credential is stored and in use.",
    `Older stored versions disabled: ${r.oldVersionsDisabled ? "yes" : "not yet (the key service keeps retrying)"}`,
    ...(r.approvalId !== null ? [`Approval spent: ${r.approvalId}`] : []),
    "Revoke the old credential at your provider.",
  ].join("\n");
}

// ---------------------------------------------------------------------------
// rotate-credential
// ---------------------------------------------------------------------------

/** Test seams. Unset outside tests. */
export type RotateCredentialRuntime = {
  /** Read all of stdin. */
  readStdin?: (() => Buffer) | undefined;
  /** Whether stdin is a terminal. */
  stdinIsTTY?: boolean | undefined;
  /** Ask the person; true when they answered yes. */
  confirm?: ((question: string) => Promise<boolean>) | undefined;
};
export const rotateCredentialRuntime: RotateCredentialRuntime = {};

const GLOBAL_FLAGS = [
  "help", "output", "quiet", "verbose", "no-color", "profile", "project", "org", "base-url", "credentials-file",
  "workload-key", "workload-id", "workload-tag", "oidc-token-file", "oidc-audience",
];
const ROTATE_FLAGS = ["file", "gate-token-file", "yes", "no-browser"];

function localError(code: string, message: string, context: Record<string, unknown>, recommendation: string | null = null): KError {
  return secretError(code, message, context, recommendation);
}

function readStdin(): Buffer {
  return readSecretStdin("file", rotateCredentialRuntime.readStdin);
}

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

/** The key settings from the file's bytes. The bytes are zeroed; no error carries the content or the parser's text. */
function parseSettings(bytes: Buffer, source: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw localError("CLI_SECRET_FILE_INVALID", `the --file ${source} is not valid JSON (the content is not shown)`, { flag: "file", reason: "invalid_json" });
  } finally {
    bytes.fill(0);
  }
  if (!isRecord(parsed)) throw localError("CLI_SECRET_FILE_INVALID", `the --file ${source} must hold one JSON object: the key settings with the new credential in "auth"`, { flag: "file", reason: "not_object" });
  if (typeof parsed["provider"] !== "string" || parsed["provider"].length === 0 || parsed["provider"].length > 64) {
    throw localError("CLI_SECRET_FILE_INVALID", `the --file ${source} must name the key's "provider"`, { flag: "file", reason: "provider_missing" });
  }
  if (!isRecord(parsed["auth"])) {
    throw localError("CLI_SECRET_FILE_INVALID", `the --file ${source} must carry the new credential as an object in "auth"`, { flag: "file", reason: "credential_missing" });
  }
  return parsed;
}

/** A gate token from its file: one line, printable, no spaces. */
function readGateToken(path: string): string {
  const bytes = readSecretFile(path, "gate-token-file");
  const token = bytes.toString("utf8").trim();
  bytes.fill(0);
  if (!/^[\x21-\x7e]{1,4096}$/.test(token)) {
    throw localError("CLI_SECRET_FILE_INVALID", "the --gate-token-file must hold the gate token alone, on one line (the content is not shown)", { flag: "gate-token-file", reason: "invalid_token" });
  }
  return token;
}

/** What the person is asked to confirm: the project, the provider and the key settings the approval binds. Never `auth`. */
function summary(project: string, bound: Record<string, unknown>, source: string): string {
  const lines = [`Replacing the stored credential of an attached key of project ${project}:`];
  for (const [k, v] of Object.entries(bound)) lines.push(`  ${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`);
  lines.push(`The new credential, from ${source}, is sent once in the request body after you approve in the browser. It is not shown.`);
  return lines.join("\n") + "\n";
}

async function confirm(question: string): Promise<boolean> {
  const rt = rotateCredentialRuntime;
  if (rt.confirm !== undefined) return rt.confirm(question);
  return /^(y|yes)$/i.test(await promptLine(question));
}

function flagValue(args: ParsedArgs, name: string): string | undefined | { error: string } {
  const v = args.flags[name];
  if (v === undefined) return undefined;
  if (v === "true" || v === "") return { error: `--${name} needs a value` };
  return v;
}

async function cmdRotateCredential(args: ParsedArgs, format: OutputFormat): Promise<number> {
  const bad = Object.keys(args.flags).find((f) => !GLOBAL_FLAGS.includes(f) && !ROTATE_FLAGS.includes(f));
  if (bad !== undefined) {
    // Name only, never the value, and cut short so a pasted credential used as a flag name is not echoed whole.
    const shown = shownFlag(bad);
    return usageError(format, `--${shown} is not accepted by custody rotate-credential: the new credential is read from --file <path> or --file - (stdin), never from the command line`, "k9o custody --help");
  }
  if (args.positional.length > 2) {
    // A stray positional could be a pasted credential: refused unread.
    return usageError(format, "custody rotate-credential takes no positional arguments: the new credential is read from --file <path> or --file - (stdin)", "k9o custody rotate-credential --file ./vault-settings.json");
  }
  const file = flagValue(args, "file");
  if (file === undefined || typeof file === "object") {
    return usageError(format, file === undefined ? "k9o custody rotate-credential requires --file <path> (or --file - for stdin)" : file.error, "k9o custody rotate-credential --file ./vault-settings.json");
  }
  const gateFile = flagValue(args, "gate-token-file");
  if (typeof gateFile === "object") return usageError(format, gateFile.error, "--gate-token-file ./gate-token");
  if (args.flags["yes"] !== undefined && args.flags["yes"] !== "true") return usageError(format, "--yes takes no value");
  const yes = args.flags["yes"] === "true";
  const fromStdin = file === "-";
  const stdinIsTTY = rotateCredentialRuntime.stdinIsTTY ?? process.stdin.isTTY === true;
  if (fromStdin && stdinIsTTY) {
    return usageError(format, "--file - reads the settings from a pipe, not from the terminal (typing would show the credential)", "k9o custody rotate-credential --file ./vault-settings.json");
  }
  const canAsk = !fromStdin && stdinIsTTY && format !== "json";
  if (!yes && !canAsk) {
    return usageError(format, "custody rotate-credential needs --yes here: the settings come from stdin, the output is JSON, or stdin is not a terminal, so it cannot ask", "Add --yes once you have checked the file.");
  }
  if (isWorkloadSession()) {
    return usageError(format, "custody rotate-credential needs a person's own sign-in; a workload cannot replace a key's credential", "Sign in as yourself with `k9o login` and run the command again.");
  }

  const source = fromStdin ? "stdin" : file;
  let byokConfig: Record<string, unknown>;
  let gateToken: string | undefined;
  try {
    byokConfig = parseSettings(fromStdin ? readStdin() : readSecretFile(file, "file"), source);
    gateToken = gateFile !== undefined ? readGateToken(gateFile) : undefined;
  } catch (e) {
    emitError(format, e);
    return exitCodeForError(e);
  }

  try {
    const { client, profile } = clientFromProfile(args, { requireProject: true });
    const project = resolveProjectContext(args.flags, profile) ?? "-";
    const provider = byokConfig["provider"] as string;
    const params = custodyCredentialRotateHandoffParams(byokConfig);
    if (format !== "json") process.stderr.write(summary(project, params.byok_config, source));
    if (!yes && !(await confirm("Type yes to go on: "))) {
      process.stderr.write("Not confirmed. Nothing was sent.\n");
      return EXIT_GENERIC;
    }
    // The approval first, so the credential is sent once only, with its proof.
    const proof = await collectHandoffProof(client, {
      action: "custody.credential_rotate",
      target: provider,
      params,
      what: `Replacing the stored credential of the ${provider} key of project ${project}`,
      noBrowser: args.flags["no-browser"] === "true",
    });
    let result;
    try {
      result = await client.custody.rotateCredential({ byokConfig }, { stepUpHandoff: proof, ...(gateToken !== undefined ? { gateToken } : {}) });
    } catch (e) {
      if (!(e instanceof KError)) throw e;
      throw new StepUpApprovalUsed({
        code: e.code, message: e.message, context: { ...e.context },
        recommendation: e.recommendation !== null ? `${e.recommendation} ${APPROVAL_USED}` : APPROVAL_USED,
        retryAfterSec: e.retryAfterSec, status: e.status, requestId: e.requestId,
      });
    }
    emitSuccess(format, result, describeRotation);
    return EXIT_SUCCESS;
  } catch (e) {
    if (e instanceof StepUpHandoffCancelled) return handoffCancelled();
    emitError(format, e);
    return exitCodeForError(e);
  }
}

export async function dispatchCustody(args: ParsedArgs): Promise<number> {
  const sub = args.positional[1];
  const format = resolveOutputFormat(args.flags);
  if (sub === undefined || args.flags["help"] === "true") {
    printHelp();
    return sub === undefined ? EXIT_USAGE : EXIT_SUCCESS;
  }
  if (sub === "rotate-credential") return cmdRotateCredential(args, format);
  try {
    if (sub === "status") {
      const { client } = clientFromProfile(args, { requireProject: true });
      emitSuccess(format, await client.custody.status(), describe);
      return EXIT_SUCCESS;
    }
    if (sub === "trust") {
      const { client } = clientFromProfile(args, { requireProject: true });
      emitSuccess(format, await client.custody.trust(), describeTrust);
      return EXIT_SUCCESS;
    }
    return usageError(format, `unknown custody subcommand "${sub}"`, "Valid: status | trust | rotate-credential");
  } catch (e) {
    emitError(format, e);
    return exitCodeForError(e);
  }
}
