/**
 * `k9o vault wrapped-keys download | check`: the wrapped-keys download.
 *
 * `download` starts the download (org admin or owner, fresh step-up), writes the bytes to `--out` as they arrive
 * (a new file; an existing one is never overwritten), checks the same bytes, then asks for the download's status to
 * compare its digest with the audit record. `check` reads a saved file and says whether it is complete.
 *
 * The file is not signed. This command says "complete" from the file alone and "matches the audit record" only after the
 * comparison; it never says "verified" or "authentic". A file that is not complete is kept, with its name, so it can be
 * looked at; start a new download. When no download started (not signed in, refused, not approved), the empty file is
 * removed, so the same command can be run again.
 */

import { closeSync, createReadStream, fstatSync, lstatSync, openSync, unlinkSync, writeSync } from "node:fs";
import { KError, WrappedKeysFileChecker, type StepUpHandoffAction, checkWrappedKeysFile, compareWrappedKeysStatus, type WrappedKeysCompare, type WrappedKeysDownloadStatus, type WrappedKeysFileCheck } from "@k9o/core";
import type { ParsedArgs } from "../args.ts";
import { clientFromProfile } from "./auth.ts";
import { resolveProjectContext } from "../config-store.ts";
import { emitError, emitSuccess, resolveOutputFormat } from "../output.ts";
import { EXIT_GENERIC, EXIT_SUCCESS, EXIT_USAGE, exitCodeForError } from "../exit-codes.ts";
import { positionalArg, usageError, valueFlag } from "./json-flag.ts";
import { runStepUpCommand, refuseProofCmdForPerson, stepUpRequired } from "./keys.ts";
import { PROTECTED_VALUES_ARE } from "../dek-export-open.ts";
import { StepUpApprovalUsed, withStepUpHandoff } from "../step-up-handoff.ts";

export const WRAPPED_KEYS_HELP = `
k9o vault wrapped-keys — every key of the project that your own key protects, as the platform stores it

USAGE
  k9o vault wrapped-keys download --out <file> [--no-browser] [--step-up-proof-cmd '<command>'] [--output json]
  k9o vault wrapped-keys check <file> [--download-id <id>] [--output json]

  download   Needs an organization admin or owner and a fresh step-up. A person approves in the browser; a workload
             answers with --step-up-proof-cmd. The file is written to --out as it arrives (a new file; an existing
             file is not overwritten; none is left if no download starts). Keep reading: the platform ends the download if nothing is read for 60 seconds.
  check      Reads a saved file: complete only if its end line and one newline are the last bytes and the digest
             matches the bytes. With --download-id it also compares the digest with the audit record.

  The file is not signed. "Complete" is a statement about the file alone; "matches the audit record" is said only
  after the comparison. The file is not enough to open a key: keep your KMS key and its settings.
  Exit 0 complete, 1 not complete or not the same as the audit record, 2 usage.
`.trim() + "\n";

type Report = {
  file: string;
  state: WrappedKeysFileCheck["state"];
  reason: string | null;
  message: string;
  downloadId: string | null;
  itemCount: number;
  noKeys: boolean;
  sha256: string | null;
  audit: WrappedKeysCompare["result"] | null;
  auditMessage: string | null;
  /** What the gateway reported about the download, as a claim; the file alone decides whether it is complete. */
  gatewayReport: string | null;
  /** What the platform counted as left out of the file. null: it did not say, or it was not asked; never 0 for a number that is not known. */
  excludedProtectedValues: number | null;
  excludedBusSeeds: number | null;
};

function render(r: Report): string {
  const lines = [`${r.file}: ${r.message}`];
  if (r.downloadId !== null) lines.push(`  download: ${r.downloadId}`);
  if (r.sha256 !== null) lines.push(`  sha256: ${r.sha256}`);
  if (r.auditMessage !== null) lines.push(`  audit record: ${r.auditMessage}`);
  if (r.gatewayReport !== null) lines.push(`  ${r.gatewayReport}`);
  if (r.excludedProtectedValues !== null) {
    lines.push(`  protected values not in this file: ${r.excludedProtectedValues}. ${PROTECTED_VALUES_ARE}`);
  } else if (r.audit !== null) {
    lines.push("  The platform does not say how many protected values are not in this file.");
  }
  return lines.join("\n");
}

/** The comparison with the audit record, and what the platform planned for the file. */
type Audited = { cmp: WrappedKeysCompare; planned: WrappedKeysDownloadStatus["planned"] };

function report(file: string, check: WrappedKeysFileCheck, audited: Audited | null): Report {
  const cmp = audited?.cmp;
  return {
    file, state: check.state, reason: check.reason, message: check.message, downloadId: check.downloadId, itemCount: check.itemCount,
    noKeys: check.noKeys, sha256: check.computedSha256, audit: cmp?.result ?? null, auditMessage: cmp?.message ?? null, gatewayReport: cmp?.gatewayReport ?? null,
    excludedProtectedValues: audited?.planned?.excludedProtectedValues ?? null, excludedBusSeeds: audited?.planned?.excludedBusSeeds ?? null,
  };
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Ask for the status; while it still reads `running` on a complete file, ask again a few times. */
async function compareWithAudit(client: ReturnType<typeof clientFromProfile>["client"], check: WrappedKeysFileCheck, downloadId: string): Promise<Audited> {
  let audited: Audited | null = null;
  for (let i = 0; i < 4; i++) {
    const status = await client.vault.wrappedKeys.status(downloadId);
    audited = { cmp: compareWrappedKeysStatus(check, status.data), planned: status.data.planned ?? null };
    if (audited.cmp.result !== "not_generated_yet") return audited;
    await sleep(2000);
  }
  return audited!;
}

function verdictCode(check: WrappedKeysFileCheck, cmp: WrappedKeysCompare | null): number {
  if (check.state !== "complete") return EXIT_GENERIC;
  if (cmp !== null && cmp.result !== "matches_audit_record") return EXIT_GENERIC;
  return EXIT_SUCCESS;
}

async function cmdDownload(args: ParsedArgs): Promise<number> {
  const format = resolveOutputFormat(args.flags);
  const out = valueFlag(args, "out");
  if (out === undefined || typeof out === "object") return usageError(format, out === undefined ? "k9o vault wrapped-keys download requires --out <file>" : out.error, "k9o vault wrapped-keys download --out wrapped-keys.ndjson");
  const cmd = valueFlag(args, "step-up-proof-cmd");
  if (typeof cmd === "object") return usageError(format, cmd.error, "--step-up-proof-cmd './sign-stepup.sh'");
  if (cmd !== undefined) {
    const refused = refuseProofCmdForPerson(format);
    if (refused !== null) return refused;
  }
  // The file is opened before anything is sent, and never over an existing one.
  let fd: number;
  try {
    fd = openSync(out, "wx", 0o600);
  } catch (e) {
    return usageError(format, `cannot create ${out}: ${(e as NodeJS.ErrnoException).code === "EEXIST" ? "the file exists; choose a new name" : (e as Error).message}`, "k9o vault wrapped-keys download --out wrapped-keys.ndjson");
  }
  let closed = false;
  const close = () => { if (!closed) { closed = true; closeSync(fd); } };
  // Only the empty file this command made: not one that has bytes, or that something else has put under the name since.
  const removeUnused = () => {
    try {
      const mine = fstatSync(fd);
      const there = lstatSync(out);
      if (mine.size === 0 && there.ino === mine.ino && there.dev === mine.dev) unlinkSync(out);
    } catch {
      // Best effort: the failure that ended the command is the one to report.
    }
  };
  try {
    const { client, profile } = clientFromProfile(args, { requireProject: true });
    const hook = cmd !== undefined ? runStepUpCommand(cmd) : undefined;
    const project = resolveProjectContext(args.flags, profile);
    const download = await withStepUpHandoff({
      noBrowser: args.flags["no-browser"] === "true",
      client,
      // The gateway lists this action when its half of the download lands; the list test then fails until it is added to the SDK list.
      action: "key_export.zk_download" as StepUpHandoffAction,
      // The whole target is the project, which the hand-off sends as `project`: the target is an explicit null.
      target: null,
      what: `Downloading the wrapped keys of project ${project ?? "-"}`,
      call: (proof) => client.vault.wrappedKeys.download(hook !== undefined ? { stepUp: hook } : proof !== undefined ? { stepUpHandoff: proof } : {}),
    });
    const checker = new WrappedKeysFileChecker();
    const reader = download.body.getReader();
    let readError: unknown = null;
    try {
      for (;;) {
        const r = await reader.read();
        if (r.done) break;
        checker.update(r.value);
        let at = 0;
        while (at < r.value.length) at += writeSync(fd, r.value, at);
      }
    } catch (e) {
      // The stream broke: the file so far is kept and reads as incomplete.
      readError = e;
    }
    close();
    const check = checker.finish();
    const id = download.downloadId ?? check.downloadId;
    let audited: Audited | null = null;
    if (check.state === "complete" && id !== null) audited = await compareWithAudit(client, check, id).catch(() => null);
    const rep = report(out, check, audited);
    emitSuccess(format, { data: rep }, render);
    if (readError !== null && format !== "json") process.stderr.write(`The connection ended before the end of the file (${(readError as Error).message ?? "read error"}). The file so far is kept; start a new download.\n`);
    return readError !== null ? EXIT_GENERIC : verdictCode(check, audited?.cmp ?? null);
  } catch (e) {
    removeUnused();
    close();
    if (e instanceof KError && e.code === "K9O_STEP_UP_REQUIRED" && !(e instanceof StepUpApprovalUsed)) {
      return stepUpRequired(format, e, "Downloading the wrapped keys", "k9o vault wrapped-keys download --out <file>", cmd !== undefined);
    }
    emitError(format, e);
    return exitCodeForError(e);
  }
}

async function cmdCheck(args: ParsedArgs): Promise<number> {
  const format = resolveOutputFormat(args.flags);
  const file = positionalArg(args, 3);
  if (file === undefined) return usageError(format, "k9o vault wrapped-keys check requires <file> (positional)", "k9o vault wrapped-keys check wrapped-keys.ndjson");
  const id = valueFlag(args, "download-id");
  if (typeof id === "object") return usageError(format, id.error, "--download-id dl_...");
  try {
    const check = await checkWrappedKeysFile(createReadStream(file) as unknown as AsyncIterable<Uint8Array>);
    let audited: Audited | null = null;
    if (id !== undefined) {
      const { client } = clientFromProfile(args, { requireProject: true });
      audited = await compareWithAudit(client, check, id);
    }
    emitSuccess(format, { data: report(file, check, audited) }, render);
    return verdictCode(check, audited?.cmp ?? null);
  } catch (e) {
    emitError(format, e);
    return exitCodeForError(e);
  }
}

export async function dispatchWrappedKeys(args: ParsedArgs): Promise<number> {
  const sub = args.positional[2];
  if (sub === undefined || args.flags["help"] === "true") {
    process.stdout.write(WRAPPED_KEYS_HELP);
    return sub === undefined ? EXIT_USAGE : EXIT_SUCCESS;
  }
  if (sub === "download") return cmdDownload(args);
  if (sub === "check") return cmdCheck(args);
  return usageError(resolveOutputFormat(args.flags), `unknown wrapped-keys subcommand "${sub}"`, "Valid: download | check");
}
