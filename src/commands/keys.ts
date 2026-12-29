/**
 * `k9o keys` subcommands: list / get / rotate, over `client.keys`.
 *
 * Metadata only: no key material is ever shown. Reading needs the project-admin or project-auditor role; rotating
 * needs project-admin, a person's credential and a fresh MFA step-up. A person's step-up is approved in the browser
 * (`step-up-handoff.ts`): the CLI prints a code, waits for the approval and sends the rotation once more with the proof.
 * With `--step-up-proof-cmd` (workload sessions only) the SDK sends it once more with the dpop proof the command produced.
 * Neither proof is ever used twice: a rotation is sent with one proof, once.
 */

import { KError, isStepUpUnsatisfiable, stepUpChallengeOf, type StepUpCall, type StepUpChallenge, type StepUpProof, type VaultKey } from "@k9o/core";
import { spawn } from "node:child_process";
import type { ParsedArgs } from "../args.ts";
import { clientFromProfile } from "./auth.ts";
import { isWorkloadSession, StepUpApprovalUsed, StepUpHandoffCancelled, EXIT_HANDOFF_INTERRUPTED, withStepUpHandoff } from "../step-up-handoff.ts";
import { resolveProjectContext } from "../config-store.ts";
import { emitSuccess, emitError, resolveOutputFormat } from "../output.ts";
import { EXIT_SUCCESS, EXIT_USAGE, exitCodeForError } from "../exit-codes.ts";
import { positionalArg, usageError, valueFlag } from "./json-flag.ts";

function printHelp(): void {
  process.stdout.write(`
k9o keys — the project's encryption keys (metadata only, never key material)

USAGE
  k9o keys <subcommand> [args...] [flags...]

SUBCOMMANDS
  list [--all]                  List the keys (not paged). By default only the active key; --all
                                adds the rotating and revoked versions. Needs the project-admin or
                                project-auditor role and a person's sign-in.
  get <key-id>                  Show one key (vkey_...)
  rotate <key-id> [--no-browser] [--step-up-proof-cmd '<command>']
                                Rotate the active key: a new version is created, every data key is
                                re-wrapped under it and the old version is revoked. Writes to the
                                project's encrypted data wait while it runs.
                                Needs project-admin, a person's sign-in and a fresh MFA step-up.
                                As a person, the step-up is approved in the browser: when the gateway
                                asks for it, the CLI prints the Console address and a short code (and
                                opens the address, not the code, when it can), you type the code there
                                and approve with your passkey, and the CLI then sends the rotation once
                                with that approval. The code expires after 5 minutes; Ctrl-C cancels
                                with nothing changed. The approval covers this one key and is used up
                                by the rotation, whatever the answer: if the rotation is refused or
                                fails, run the command again for a new approval. Nothing is printed to
                                stdout while waiting, so --output json stays machine-readable.
                                --no-browser (or K9O_NO_BROWSER=1; also CI and runs with no terminal)
                                prints the address and code without opening a browser.
                                --step-up-proof-cmd is for workload sessions only (--workload-id), which
                                have no browser; it is refused for a person's session before anything is
                                sent, and a workload never starts the browser approval. Your command
                                answers the challenge: it gets the challenge as JSON on stdin and the
                                HTTP method and URL in K9O_STEPUP_METHOD and K9O_STEPUP_URL, and prints
                                {"method":"dpop","proof":{"jws":"..."}} on stdout. A webauthn answer is
                                refused. The request is then sent once more with the proof; nothing
                                else is retried. A workload without it gets the requirement and its
                                challenge, and the command exits 66.
                                The command runs with a minimal environment: PATH, HOME, USER, LOGNAME,
                                SHELL, LANG, LC_*, TMPDIR, TERM, TZ (SystemRoot, ComSpec, PATHEXT on
                                Windows) and the two K9O_STEPUP_ variables. Your tokens and secrets are
                                not passed on; put any variable it needs inline in the command string.
                                At most 3 rotations in 24 hours.

EXAMPLES
  k9o keys list --all
  k9o keys get vkey_0b9e5c1a-3f6d-4c11-9a52-7d1f2c3e4a90
  k9o keys rotate vkey_0b9e5c1a-3f6d-4c11-9a52-7d1f2c3e4a90
  k9o keys rotate vkey_0b9e5c1a-3f6d-4c11-9a52-7d1f2c3e4a90 --step-up-proof-cmd './sign-stepup.sh'
`.trim() + "\n");
}

export async function dispatchKeys(args: ParsedArgs): Promise<number> {
  const sub = args.positional[1];
  const format = resolveOutputFormat(args.flags);
  if (sub === undefined || args.flags["help"] === "true") {
    printHelp();
    return sub === undefined ? EXIT_USAGE : EXIT_SUCCESS;
  }
  try {
    if (sub === "list") return await cmdList(args);
    if (sub === "get") return await cmdGet(args);
    if (sub === "rotate") return await cmdRotate(args);
    return usageError(format, `unknown keys subcommand "${sub}"`, "Valid: list | get | rotate");
  } catch (e) {
    if (e instanceof StepUpHandoffCancelled) return handoffCancelled();
    if (sub === "rotate" && e instanceof KError && e.code === "K9O_STEP_UP_REQUIRED" && !(e instanceof StepUpApprovalUsed)) return stepUpRequired(format, e, "Rotating a key", `k9o keys rotate ${args.positional[2] ?? "<key-id>"}`, args.flags["step-up-proof-cmd"] !== undefined);
    emitError(format, e);
    return exitCodeForError(e);
  }
}

const WORKLOAD_PROOF = "A workload answers a step-up with --step-up-proof-cmd, a command that prints a dpop proof (see `k9o keys --help`).";

/** Ctrl-C while the browser approval was pending: nothing was sent with it, nothing changed. */
export function handoffCancelled(): number {
  process.stderr.write("Cancelled. Nothing was changed.\n");
  return EXIT_HANDOFF_INTERRUPTED;
}

/**
 * `--step-up-proof-cmd` is for workload sessions. Returns the exit code when the flag must be refused (call it before
 * the client is built, so nothing is sent), or null when it may go on.
 */
export function refuseProofCmdForPerson(format: ReturnType<typeof resolveOutputFormat>): number | null {
  if (isWorkloadSession()) return null;
  return usageError(format, "--step-up-proof-cmd is accepted only when the CLI is signed in as a workload. A person's step-up is approved in the browser.", "Leave the flag off: the CLI then prints a code, you approve it in the Console, and the command goes on. To use the flag, run it as a workload (--workload-id).");
}

const PERSON_HANDOFF = "A person's step-up is approved in the browser, not with --step-up-proof-cmd: the CLI prints the Console address and a code to enter there (--no-browser keeps it from opening a browser).";
const PERSON_NO_HANDOFF = "A person's step-up is approved in the browser, but this command does not start that approval from the CLI, and --step-up-proof-cmd is for workload sessions only. Run it as a workload (--workload-id) with --step-up-proof-cmd (see `k9o keys --help`).";

/**
 * The step-up requirement, said plainly. A workload is told to answer with --step-up-proof-cmd; a person is told about
 * the browser hand-off (`handoff` false for a command that does not start one). The request is not retried; exit 66.
 * An answer no step-up can meet is shown as the gateway gave it, with no advice to answer it from the CLI.
 */
export function stepUpRequired(format: ReturnType<typeof resolveOutputFormat>, e: KError, what: string, rerun: string, answered: boolean, handoff = true): number {
  if (isStepUpUnsatisfiable(e)) {
    const recommendation = e.recommendation ?? (e.context["reason"] === "session_required" ? "This needs a Console session: sign in to the Console and do it there." : null);
    emitError(format, new KError({ code: e.code, message: e.message, context: e.context, recommendation, status: e.status, requestId: e.requestId }));
    return exitCodeForError(e);
  }
  const hint = isWorkloadSession() ? WORKLOAD_PROOF : handoff ? PERSON_HANDOFF : PERSON_NO_HANDOFF;
  if (answered) {
    emitError(format, e);
  } else if (format === "json") {
    emitError(format, new KError({ code: e.code, message: e.message, context: e.context, status: e.status, recommendation: hint }));
  } else {
    const challenge = stepUpChallengeOf(e);
    process.stderr.write(
      `[${e.code}] ${what} needs a fresh MFA step-up, and none was presented.\n` +
        `  The gateway said: ${e.message}\n` +
        (challenge !== null ? `  Challenge: ${challengeJson(challenge)}\n` : "") +
        `→ ${hint} Then run \`${rerun}\` again. The CLI does not retry.\n`,
    );
  }
  return exitCodeForError(e);
}

/** The challenge as the CLI prints it and hands it to a proof command: the same snake_case keys the gateway sends. */
function challengeJson(c: StepUpChallenge): string {
  return JSON.stringify({
    scope_set_root: c.scopeSetRoot,
    nonce: c.nonce,
    methods: c.methods,
    max_age_sec: c.maxAgeSec,
    min_tier: c.minTier,
    single_use: c.singleUse,
    rp_id: c.rpId,
  });
}

/** The only method a proof command may answer with. A person's webauthn step-up is completed in the browser. */
const PROOF_METHODS = new Set(["dpop"]);

/** The variables a proof command inherits; everything else (tokens, keys, secrets) stays with the CLI. */
const PROOF_COMMAND_ENV = new Set(["PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "TMPDIR", "TERM", "TZ", "SystemRoot", "ComSpec", "PATHEXT"]);

/** A minimal environment for the proof command: the allow-listed variables, any `LC_*`, and the call. */
export function stepUpCommandEnv(parent: NodeJS.ProcessEnv, call: StepUpCall): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(parent)) {
    if (v !== undefined && (PROOF_COMMAND_ENV.has(k) || k.startsWith("LC_"))) env[k] = v;
  }
  env["K9O_STEPUP_METHOD"] = call.method;
  env["K9O_STEPUP_URL"] = call.url;
  return env;
}

/**
 * Run the user's command to answer a step-up challenge: the challenge is JSON on stdin, the call is in
 * K9O_STEPUP_METHOD and K9O_STEPUP_URL, and stdout must be `{"method":"dpop","proof":{"jws":"..."}}`. A `webauthn` answer is refused. Only a workload session may use it (`refuseProofCmdForPerson`).
 * It is stopped when the challenge expires (`max_age_sec`). The command's stderr is passed through; its stdout (the proof) is never printed or put in an error.
 * It runs with a minimal environment (`stepUpCommandEnv`): the CLI's tokens and other secrets are not passed on.
 */
export function runStepUpCommand(cmd: string): (challenge: StepUpChallenge, call: StepUpCall) => Promise<StepUpProof> {
  const fail = (message: string): KError => new KError({ code: "K9O_STEP_UP_PROOF_COMMAND_FAILED", message, context: {}, recommendation: "Check --step-up-proof-cmd: it must print {\"method\":\"dpop\",\"proof\":{\"jws\":\"...\"}} as JSON on stdout; webauthn is not accepted." });
  return (challenge, call) =>
    new Promise<StepUpProof>((resolve, reject) => {
      const timeoutMs = Math.max(1, challenge.maxAgeSec) * 1000;
      const child = spawn(cmd, { shell: true, stdio: ["pipe", "pipe", "pipe"], env: stepUpCommandEnv(process.env, call) });
      const out: Buffer[] = [];
      let done = false;
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        child.kill("SIGKILL");
        reject(fail(`the step-up proof command did not finish within ${Math.round(timeoutMs / 1000)} seconds`));
      }, timeoutMs);
      child.stdout.on("data", (d: Buffer) => out.push(d));
      child.stderr.on("data", (d: Buffer) => process.stderr.write(d));
      child.stdin.on("error", () => undefined);
      child.on("error", (err) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        reject(fail(`could not run the step-up proof command: ${err.message}`));
      });
      child.on("close", (code) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (code !== 0) return reject(fail(`the step-up proof command exited with status ${code}`));
        let parsed: unknown;
        try {
          parsed = JSON.parse(Buffer.concat(out).toString("utf8"));
        } catch {
          return reject(fail("the step-up proof command did not print JSON on stdout"));
        }
        const o = parsed as Record<string, unknown> | null;
        if (typeof o === "object" && o !== null && o["method"] === "webauthn") {
          return reject(fail("the step-up proof command answered with webauthn, which is not accepted: only dpop, for a workload; a person's step-up is completed in the browser"));
        }
        if (typeof o !== "object" || o === null || typeof o["method"] !== "string" || !PROOF_METHODS.has(o["method"]) || typeof o["proof"] !== "object" || o["proof"] === null || Array.isArray(o["proof"])) {
          return reject(fail('the step-up proof command must print {"method":"dpop","proof":{"jws":"..."}}: proof is an object, not a string'));
        }
        resolve({ method: o["method"], proof: o["proof"] as StepUpProof["proof"] });
      });
      child.stdin.end(challengeJson(challenge));
    });
}

function describe(k: VaultKey): string {
  const lines = [
    `Key ${k.id}`,
    `  version: ${k.version ?? "-"}  status: ${k.status ?? "-"}  custody: ${k.custodyMode ?? "-"}`,
    `  created: ${k.createdAt ?? "-"}  rotated: ${k.rotatedAt ?? "-"}`,
  ];
  if (k.byokRef !== null) lines.push(`  BYOK: provider ${k.byokRef.provider ?? "-"}  region ${k.byokRef.region ?? "-"}  fingerprint ${k.byokRef.externalKeyFingerprint ?? "-"}`);
  if (k.hyokRef !== null) lines.push(`  HYOK: cluster ${k.hyokRef.clusterName ?? k.hyokRef.clusterId ?? "-"}  fingerprint ${k.hyokRef.externalKeyFingerprint ?? "-"}`);
  return lines.join("\n");
}

async function cmdList(args: ParsedArgs): Promise<number> {
  const format = resolveOutputFormat(args.flags);
  const { client } = clientFromProfile(args, { requireProject: true });
  const envelope = await client.keys.list(args.flags["all"] === "true" ? { status: "all" } : {});
  emitSuccess(format, envelope, (r) => {
    if (r.items.length === 0) return "No keys.";
    const lines = r.items.map((k) => `  ${k.id}  v${String(k.version ?? "-").padEnd(4)}  ${String(k.status ?? "-").padEnd(9)}  ${String(k.custodyMode ?? "-").padEnd(20)}  ${k.createdAt ?? "-"}`);
    return ["Keys:", ...lines].join("\n");
  });
  return EXIT_SUCCESS;
}

async function cmdGet(args: ParsedArgs): Promise<number> {
  const format = resolveOutputFormat(args.flags);
  const id = positionalArg(args, 2);
  if (id === undefined) return usageError(format, "k9o keys get requires <key-id> (positional)", "k9o keys get vkey_0b9e5c1a-3f6d-4c11-9a52-7d1f2c3e4a90");
  const { client } = clientFromProfile(args, { requireProject: true });
  emitSuccess(format, await client.keys.get(id), describe);
  return EXIT_SUCCESS;
}

async function cmdRotate(args: ParsedArgs): Promise<number> {
  const format = resolveOutputFormat(args.flags);
  const id = positionalArg(args, 2);
  if (id === undefined) return usageError(format, "k9o keys rotate requires <key-id> (positional)", "k9o keys rotate vkey_0b9e5c1a-3f6d-4c11-9a52-7d1f2c3e4a90");
  const cmd = valueFlag(args, "step-up-proof-cmd");
  if (typeof cmd === "object") return usageError(format, cmd.error, "--step-up-proof-cmd './sign-stepup.sh'");
  if (cmd !== undefined) {
    const refused = refuseProofCmdForPerson(format);
    if (refused !== null) return refused;
  }
  const { client, profile } = clientFromProfile(args, { requireProject: true });
  const hook = cmd !== undefined ? runStepUpCommand(cmd) : undefined;
  const project = resolveProjectContext(args.flags, profile);
  const envelope = await withStepUpHandoff({
    noBrowser: args.flags["no-browser"] === "true",
    client,
    action: "keys.rotate",
    target: id,
    what: `Rotating key ${id}${project !== null ? ` in project ${project}` : ""}`,
    call: (proof) => client.keys.rotate(id, hook !== undefined ? { stepUp: hook } : proof !== undefined ? { stepUpHandoff: proof } : {}),
  });
  emitSuccess(format, envelope, (r) => `Rotated ${r.keyId}: version ${r.previousVersion ?? "-"} -> ${r.newVersion ?? "-"} (${r.status ?? "rotated"}).`);
  return EXIT_SUCCESS;
}
