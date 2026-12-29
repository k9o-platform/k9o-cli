/**
 * `k9o auth-migration` — move end users from another auth vendor onto the project, over `client.authMigrations.*`.
 *
 *   create          POST /@{project}/auth-migrations                     (the migration extension's plugin token)
 *   get <run>       GET  /@{project}/auth-migrations/{runId}
 *   users <run>     POST /@{project}/auth-migrations/{runId}/users       (the migration extension's plugin token)
 *   hash-parameters PUT  /@{project}/auth-migrations/{runId}/hash-parameters
 *   secrets <run>   POST /@{project}/auth-migrations/{runId}/secrets     (multipart, fresh step-up)
 *   rollback <run>  POST /@{project}/auth-migrations/{runId}/rollback    (fresh step-up; approval first)
 *   finalize <run>  POST /@{project}/auth-migrations/{runId}/finalize
 *   end <run>       POST /@{project}/auth-migrations/{runId}/end
 *
 * Secrets rule: hash parameters and the vendor export come from a file or stdin (`--file <path|->`), never from a flag
 * value or a positional, so they never land in shell history. A flag that looks like it carries one is refused before
 * anything is read or sent, and the refusal names the flag, never its value. Nothing here is written to a profile, and
 * nothing read from the file is printed: the gateway answers with the run or with counts only. A parse error names the
 * problem, never the text. The client (and its plain-http refusal) is built before the file is read.
 */

import { readFileSync } from "node:fs";
import { KError, type AuthMigrationRun, type AuthMigrationRollbackResult } from "@k9o/core";
import type { ParsedArgs } from "../args.ts";
import { clientFromProfile } from "./auth.ts";
import { emitSuccess, emitError, resolveOutputFormat, type OutputFormat } from "../output.ts";
import { EXIT_SUCCESS, EXIT_USAGE, exitCodeForError } from "../exit-codes.ts";
import { usageError, intFlag, valueFlag } from "./json-flag.ts";
import { refuseProofCmdForPerson, runStepUpCommand, stepUpRequired, handoffCancelled } from "./keys.ts";
import { StepUpApprovalUsed, StepUpHandoffCancelled, withStepUpHandoff } from "../step-up-handoff.ts";
import { resolveProjectContext } from "../config-store.ts";

/**
 * Flags every command takes (output, profile and sign-in selection). A verb accepts these and its own flags and
 * nothing else: any other flag, however spelled (--salt_separator, --signerKeyRef, --key, --hash-parameters), is
 * refused by name only, so a secret someone typed on the command line is never silently ignored or echoed.
 */
const GLOBAL_FLAGS = [
  "help", "output", "quiet", "verbose", "no-color", "profile", "project", "org", "base-url", "credentials-file",
  "workload-key", "workload-tag", "oidc-token-file", "oidc-audience",
];
const VERB_FLAGS: Record<string, string[]> = {
  create: ["credential-role", "password-handling", "hash-expires-in-days", "rollback-retention-days"],
  get: [],
  users: ["file"],
  "hash-parameters": ["file"],
  secrets: ["file", "type", "no-browser", "step-up-proof-cmd"],
  rollback: ["no-browser", "step-up-proof-cmd"],
  finalize: [],
  end: [],
};

function printHelp(): void {
  process.stdout.write(`
k9o auth-migration — move end users from another auth vendor (Auth0, Clerk, Firebase, Supabase, Stytch)

USAGE
  k9o auth-migration <subcommand> [args...] [flags...]

SUBCOMMANDS
  create --credential-role <role> --password-handling <mode> [--hash-expires-in-days <n>] [--rollback-retention-days <n>]
                                Register a run (the migration extension's plugin token)
  get <run-id>                  Show a run
  users <run-id> --file <path|->
                                Create the run's end users from JSON (the migration extension's plugin token)
  hash-parameters <run-id> --file <path|->
                                Enter Firebase's hash parameters from a JSON file or stdin
  secrets <run-id> --file <path|-> [--type <csv|json>] [--no-browser] [--step-up-proof-cmd <command>]
                                Upload the vendor's export (counts only come back)
  rollback <run-id> [--no-browser] [--step-up-proof-cmd <command>]
                                Roll the run back to its source (asks for approval first; two browser
                                approvals, see below)
  finalize <run-id>             Delete the rollback snapshot
  end <run-id>                  End the migration: unused hashes, snapshot and signer key go

NOTES
  --password-handling is hash_import (users keep their passwords) or reset (users set a new one).
  users takes {"users":[{"sourceId","email"}]} or the array alone, 1 to 1000 per call.
  hash-parameters takes {"signerKeyRef":"kibo://...","saltSeparator","rounds","memCost"}; the signer key is
  given by its kibo:// reference, never the key.
  secrets reads Clerk CSV, firebase auth:export JSON, or Supabase auth.users rows; at most 50 MB. With a path
  the type comes from its extension (.csv or .json); with - (stdin) pass --type.

  Hash parameters and exports are taken from a file or stdin only, never as a flag value, and are never printed.
  secrets and rollback need a fresh step-up. As a person, it is approved in the browser: the CLI prints the
  Console address and a short code (and opens the address, not the code, when it can; --no-browser or
  K9O_NO_BROWSER=1 prints only), you type the code there and approve with your passkey, and the CLI then
  sends the call once with that approval. The code expires after 5 minutes; Ctrl-C cancels with nothing
  changed. An approval covers one run and one call, and is used up by it whatever the answer: if the call is
  refused or fails after it, run the command again for a new approval. Nothing goes to stdout while waiting.
  rollback takes two approvals, by design: the first call requests the rollback (it then waits for another
  admin's approval), and the call that pushes it, run again after that approval and possibly hours later,
  needs a new browser approval of its own.
  --step-up-proof-cmd is for workload sessions only (dpop proofs; see k9o keys --help), which have no
  browser; it is refused for a person's session before anything is sent. A workload without it gets the
  requirement and its challenge and the command exits 66.
`.trim() + "\n");
}

export async function dispatchAuthMigration(args: ParsedArgs): Promise<number> {
  const sub = args.positional[1];
  const format = resolveOutputFormat(args.flags);
  if (sub === undefined || args.flags["help"] === "true") {
    printHelp();
    return sub === undefined ? EXIT_USAGE : EXIT_SUCCESS;
  }
  const allowed = VERB_FLAGS[sub];
  if (allowed !== undefined) {
    const bad = Object.keys(args.flags).find((f) => !GLOBAL_FLAGS.includes(f) && !allowed.includes(f));
    if (bad !== undefined) {
      // Name only, never the value, and the name is cut short so a pasted secret used as a flag name is not echoed whole.
      const shown = bad.length > 32 ? `${bad.slice(0, 32)}...` : bad;
      return usageError(format, `--${shown} is not accepted by auth-migration ${sub}: hash parameters and exports are read from --file <path> or --file - (stdin), never from the command line`, "k9o auth-migration --help");
    }
  }
  try {
    if (sub === "create") return await cmdCreate(args);
    if (sub === "get") return await cmdGet(args);
    if (sub === "users") return await cmdUsers(args);
    if (sub === "hash-parameters") return await cmdHashParameters(args);
    if (sub === "secrets") return await cmdSecrets(args);
    if (sub === "rollback") return await cmdRollback(args);
    if (sub === "finalize") return await cmdFinalize(args);
    if (sub === "end") return await cmdEnd(args);
    return usageError(format, `unknown auth-migration subcommand "${sub}"`, "Valid: create | get | users | hash-parameters | secrets | rollback | finalize | end");
  } catch (e) {
    if (e instanceof StepUpHandoffCancelled) return handoffCancelled();
    if (e instanceof KError && e.code === "K9O_STEP_UP_REQUIRED" && !(e instanceof StepUpApprovalUsed) && (sub === "secrets" || sub === "rollback")) {
      const id = args.positional[2] ?? "<run-id>";
      return stepUpRequired(format, e, sub === "secrets" ? "Uploading the export" : "Rolling back", `k9o auth-migration ${sub} ${id}${sub === "secrets" ? " --file ..." : ""}`, args.flags["step-up-proof-cmd"] !== undefined);
    }
    emitError(format, e);
    return exitCodeForError(e);
  }
}

/** The run id at position 2, with nothing after it: a stray positional could be a pasted secret, so it is refused unread. */
function runIdArg(args: ParsedArgs, format: OutputFormat, verb: string): string | null {
  const id = args.positional[2];
  if (id === undefined || id === "") {
    usageError(format, `k9o auth-migration ${verb} requires <run-id>`, `k9o auth-migration ${verb} amr_...`);
    return null;
  }
  if (args.positional.length > 3) {
    usageError(format, `k9o auth-migration ${verb} takes one positional, <run-id>; extra arguments are refused and not shown`, "Pass hash parameters and exports with --file <path|->");
    return null;
  }
  return id;
}

/** `--file <path|->`, or a usage error. */
function fileFlag(args: ParsedArgs, format: OutputFormat, verb: string): string | null {
  const f = valueFlag(args, "file");
  if (f === undefined || typeof f === "object") {
    usageError(format, `k9o auth-migration ${verb} requires --file <path> (or --file - for stdin)`, `k9o auth-migration ${verb} amr_... --file ./${verb}.json`);
    return null;
  }
  return f;
}

/** Read `--file` as bytes. The error names the source, never the content. */
function readSource(path: string): Uint8Array {
  try {
    return new Uint8Array(readFileSync(path === "-" ? 0 : path));
  } catch (e) {
    const code = (e as { code?: string }).code;
    throw new KError({ code: "K9O_INVALID_FIELD_VALUE", message: `cannot read --file ${path === "-" ? "(stdin)" : path}${code ? ` (${code})` : ""}`, context: { field: "file" }, recommendation: null });
  }
}

/** Parse JSON from `--file`. A parse error is reported without the text: JSON.parse messages can quote it. */
function readJson(path: string): unknown {
  const text = new TextDecoder().decode(readSource(path));
  try {
    return JSON.parse(text);
  } catch {
    throw new KError({ code: "K9O_INVALID_FIELD_VALUE", message: `--file ${path === "-" ? "(stdin)" : path} is not valid JSON (the content is not shown)`, context: { field: "file", reason: "invalid_json" }, recommendation: null });
  }
}

function describeRun(r: AuthMigrationRun): string {
  return [
    `Auth migration ${r.id}: ${r.status}`,
    `  source: ${r.source}  account: ${r.sourceAccount}  extension: ${r.extensionSlug}  credential role: ${r.credentialRole}`,
    `  passwords: ${r.passwordHandling}  hash import: ${r.hashImport}  hash parameters set: ${r.hashParametersSet ? "yes" : "no"}`,
    `  hashes expire: ${r.hashExpiresAt}  cutover: ${r.cutoverAt ?? "-"}  snapshot: ${r.snapshotState} (until ${r.snapshotExpiresAt ?? "-"})`,
  ].join("\n");
}

async function cmdCreate(args: ParsedArgs): Promise<number> {
  const format = resolveOutputFormat(args.flags);
  const role = valueFlag(args, "credential-role");
  const handling = valueFlag(args, "password-handling");
  if (role === undefined || typeof role === "object") return usageError(format, "k9o auth-migration create requires --credential-role <role>", "k9o auth-migration create --credential-role source-api --password-handling reset");
  if (handling !== "hash_import" && handling !== "reset") return usageError(format, "--password-handling must be hash_import or reset", "k9o auth-migration create --credential-role source-api --password-handling reset");
  const hashDays = intFlag(args, "hash-expires-in-days", 1, 365);
  if (typeof hashDays === "string") return usageError(format, hashDays);
  const keepDays = intFlag(args, "rollback-retention-days", 1, 365);
  if (typeof keepDays === "string") return usageError(format, keepDays);
  const { client } = clientFromProfile(args, { requireProject: true });
  const env = await client.authMigrations.create({
    credentialRole: role,
    passwordHandling: handling,
    ...(hashDays !== undefined ? { hashExpiresInDays: hashDays } : {}),
    ...(keepDays !== undefined ? { rollbackRetentionDays: keepDays } : {}),
  });
  emitSuccess(format, env, describeRun);
  return EXIT_SUCCESS;
}

async function cmdGet(args: ParsedArgs): Promise<number> {
  const format = resolveOutputFormat(args.flags);
  const id = runIdArg(args, format, "get");
  if (id === null) return EXIT_USAGE;
  const { client } = clientFromProfile(args, { requireProject: true });
  emitSuccess(format, await client.authMigrations.get(id), describeRun);
  return EXIT_SUCCESS;
}

async function cmdUsers(args: ParsedArgs): Promise<number> {
  const format = resolveOutputFormat(args.flags);
  const id = runIdArg(args, format, "users");
  if (id === null) return EXIT_USAGE;
  const file = fileFlag(args, format, "users");
  if (file === null) return EXIT_USAGE;
  const { client } = clientFromProfile(args, { requireProject: true });
  const parsed = readJson(file);
  const users = Array.isArray(parsed) ? parsed : (parsed as { users?: unknown } | null)?.users;
  if (!Array.isArray(users)) return usageError(format, '--file must hold {"users":[{"sourceId","email"}]} or the array alone');
  const env = await client.authMigrations.createUsers(id, { users });
  emitSuccess(format, env, (d) => {
    const by = (s: string) => d.users.filter((u) => u.status === s).length;
    return `Users for ${id}: ${by("created")} created, ${by("already_created")} already created, ${by("email_exists")} refused (address already in use).`;
  });
  return EXIT_SUCCESS;
}

async function cmdHashParameters(args: ParsedArgs): Promise<number> {
  const format = resolveOutputFormat(args.flags);
  const id = runIdArg(args, format, "hash-parameters");
  if (id === null) return EXIT_USAGE;
  const file = fileFlag(args, format, "hash-parameters");
  if (file === null) return EXIT_USAGE;
  const { client } = clientFromProfile(args, { requireProject: true });
  const params = readJson(file);
  const env = await client.authMigrations.setHashParameters(id, params as never);
  emitSuccess(format, env, (r) => `Hash parameters set for ${r.id} (values not shown).`);
  return EXIT_SUCCESS;
}

async function cmdSecrets(args: ParsedArgs): Promise<number> {
  const format = resolveOutputFormat(args.flags);
  const id = runIdArg(args, format, "secrets");
  if (id === null) return EXIT_USAGE;
  const file = fileFlag(args, format, "secrets");
  if (file === null) return EXIT_USAGE;
  const type = valueFlag(args, "type");
  if (typeof type === "object" || (type !== undefined && type !== "csv" && type !== "json")) return usageError(format, "--type must be csv or json");
  const fromPath = file === "-" ? undefined : /\.(csv|json)$/i.exec(file)?.[1]?.toLowerCase();
  if (type !== undefined && fromPath !== undefined && type !== fromPath) return usageError(format, `--type ${type} does not match the file's .${fromPath} extension`);
  const ext = type ?? fromPath;
  if (ext === undefined) return usageError(format, "pass --type csv or --type json: the export's type is not known from a file without a .csv or .json extension, or from stdin");
  const cmd = valueFlag(args, "step-up-proof-cmd");
  if (typeof cmd === "object") return usageError(format, cmd.error, "--step-up-proof-cmd './sign-stepup.sh'");
  if (cmd !== undefined) {
    const refused = refuseProofCmdForPerson(format);
    if (refused !== null) return refused;
  }
  const { client, profile } = clientFromProfile(args, { requireProject: true });
  const project = resolveProjectContext(args.flags, profile);
  const bytes = readSource(file);
  try {
    const hook = cmd !== undefined ? runStepUpCommand(cmd) : undefined;
    const env = await withStepUpHandoff({
      noBrowser: args.flags["no-browser"] === "true",
      client,
      action: "auth_migration.secrets",
      target: id,
      what: `Uploading the export for ${id}${project !== null ? ` in project ${project}` : ""}`,
      call: (proof) => client.authMigrations.uploadSecrets(id, bytes, { filename: `export.${ext}`, ...(hook !== undefined ? { stepUp: hook } : proof !== undefined ? { stepUpHandoff: proof } : {}) }),
    });
    emitSuccess(format, env, (d) => {
      const refused = Object.values(d.refused ?? {}).reduce((a, b) => a + (typeof b === "number" ? b : 0), 0);
      return [
        `Secrets uploaded for ${id}: ${d.rows} rows read.`,
        `  imported: bcrypt ${d.imported.bcrypt}, firebase-scrypt ${d.imported["firebase-scrypt"]}, argon2id ${d.imported.argon2id}; authenticator seeds ${d.totpImported}`,
        `  refused ${refused}, unmapped ${d.unmapped}, ineligible ${d.ineligible}, no password ${d.noPassword}; snapshot parts ${d.snapshotParts}`,
      ].join("\n");
    });
    return EXIT_SUCCESS;
  } finally {
    bytes.fill(0);
  }
}

async function cmdRollback(args: ParsedArgs): Promise<number> {
  const format = resolveOutputFormat(args.flags);
  const id = runIdArg(args, format, "rollback");
  if (id === null) return EXIT_USAGE;
  const cmd = valueFlag(args, "step-up-proof-cmd");
  if (typeof cmd === "object") return usageError(format, cmd.error, "--step-up-proof-cmd './sign-stepup.sh'");
  if (cmd !== undefined) {
    const refused = refuseProofCmdForPerson(format);
    if (refused !== null) return refused;
  }
  const { client, profile } = clientFromProfile(args, { requireProject: true });
  const project = resolveProjectContext(args.flags, profile);
  const hook = cmd !== undefined ? runStepUpCommand(cmd) : undefined;
  const env = await withStepUpHandoff({
    noBrowser: args.flags["no-browser"] === "true",
    client,
    action: "auth_migration.rollback",
    target: id,
    what: `Rolling back ${id}${project !== null ? ` in project ${project}` : ""}`,
    notice: "A rollback takes two browser approvals, by design: this one covers this call (requesting the rollback, or pushing it once another admin has approved it). The other call needs its own.",
    call: (proof) => client.authMigrations.rollback(id, hook !== undefined ? { stepUp: hook } : proof !== undefined ? { stepUpHandoff: proof } : {}),
  });
  emitSuccess(format, env, (r: AuthMigrationRollbackResult) =>
    r.status === "pending_approval"
      ? [`Rollback of ${id} waits for approval ${r.approvalId}.`, ...r.summary.map((s) => `  ${s}`), `Once another admin approves it, run \`k9o auth-migration rollback ${id}\` again to push it; that call needs a new browser approval of its own.`].join("\n")
      : [`Rolled ${id} back to its source: restored ${r.counts.restored}, already there ${r.counts.alreadyAtSource}, not restorable ${r.counts.notRestorable}, failed ${r.counts.failed}.`, `  ${r.notice}`].join("\n"));
  return EXIT_SUCCESS;
}

async function cmdFinalize(args: ParsedArgs): Promise<number> {
  const format = resolveOutputFormat(args.flags);
  const id = runIdArg(args, format, "finalize");
  if (id === null) return EXIT_USAGE;
  const { client } = clientFromProfile(args, { requireProject: true });
  emitSuccess(format, await client.authMigrations.finalize(id), (r) => `Finalized ${r.id}: the rollback snapshot is deleted.`);
  return EXIT_SUCCESS;
}

async function cmdEnd(args: ParsedArgs): Promise<number> {
  const format = resolveOutputFormat(args.flags);
  const id = runIdArg(args, format, "end");
  if (id === null) return EXIT_USAGE;
  const { client } = clientFromProfile(args, { requireProject: true });
  emitSuccess(format, await client.authMigrations.end(id), (r) => `Ended ${r.id}: unused hashes, the snapshot and the signer key are deleted.`);
  return EXIT_SUCCESS;
}
