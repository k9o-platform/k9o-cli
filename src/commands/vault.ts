/**
 * `k9o vault` subcommands: status / signing-keys, over `client.vault`.
 *
 * Read-only views of the project's key vault.
 */

import type { LedgerSigningKeySet, VaultStatus } from "@k9o/core";
import type { ParsedArgs } from "../args.ts";
import { clientFromProfile } from "./auth.ts";
import { emitSuccess, emitError, resolveOutputFormat } from "../output.ts";
import { EXIT_SUCCESS, EXIT_USAGE, exitCodeForError } from "../exit-codes.ts";
import { usageError } from "./json-flag.ts";
import { dispatchWrappedKeys } from "./wrapped-keys.ts";

function printHelp(): void {
  process.stdout.write(`
k9o vault — the project's key vault

USAGE
  k9o vault <subcommand> [--output json]

SUBCOMMANDS
  status                        Show the custody mode, the active key, when it last rotated and how
                                many events the signed audit ledger holds.
  signing-keys                  List the public keys that verify the signed audit ledger: the active
                                one and the retired ones. Download the ledger, read the key id from
                                its signature header, and check the signature with that key.

  wrapped-keys download --out <file> [--no-browser] [--step-up-proof-cmd '<command>']
                                Download every key of the project that your own key protects, as the
                                platform stores it, into a new file. Needs an organization admin or
                                owner and a fresh step-up. Keep reading: the download ends if nothing
                                is read for 60 seconds.
  wrapped-keys check <file> [--download-id <id>]
                                Say whether a saved file is complete; with --download-id, also compare
                                its digest with the audit record. The file is not signed.

EXAMPLES
  k9o vault status
  k9o vault signing-keys --output json
`.trim() + "\n");
}

function describeStatus(s: VaultStatus): string {
  const lines = [
    `Custody mode: ${s.custodyMode}`,
    `Active key: ${s.activeKeyId ?? "-"}`,
    `Active since: ${s.activeSince ?? "-"}`,
    `Last key rotation: ${s.lastKeyRotation ?? "-"}`,
    `Ledger events: ${s.ledgerEventCount}`,
  ];
  if (s.byokRef !== null) lines.push(`BYOK: provider ${s.byokRef.provider ?? "-"}  region ${s.byokRef.region ?? "-"}  fingerprint ${s.byokRef.externalKeyFingerprint ?? "-"}`);
  if (s.hyokRef !== null) lines.push(`HYOK: provider ${s.hyokRef.provider ?? "-"}  cluster ${s.hyokRef.clusterId ?? "-"}`);
  const job = s.lastCompletedJob;
  if (job !== null) lines.push(`Last completed job: ${job.jobId ?? "-"}  to ${job.toMode ?? "-"}  at ${job.completedAt ?? "-"}`);
  return lines.join("\n");
}

function describeKeys(set: LedgerSigningKeySet): string {
  if (set.keys.length === 0) return "No ledger signing keys.";
  return set.keys.map((k) => `${k.keyId}  ${k.algorithm}  from ${k.effectiveFrom}${k.effectiveTo !== null ? `  to ${k.effectiveTo}` : "  (active)"}`).join("\n");
}

export async function dispatchVault(args: ParsedArgs): Promise<number> {
  const sub = args.positional[1];
  const format = resolveOutputFormat(args.flags);
  if (sub === undefined || args.flags["help"] === "true") {
    printHelp();
    return sub === undefined ? EXIT_USAGE : EXIT_SUCCESS;
  }
  try {
    if (sub === "status") {
      const { client } = clientFromProfile(args, { requireProject: true });
      emitSuccess(format, await client.vault.status(), describeStatus);
      return EXIT_SUCCESS;
    }
    if (sub === "signing-keys") {
      const { client } = clientFromProfile(args, { requireProject: true });
      emitSuccess(format, await client.vault.ledgerSigningKeys(), describeKeys);
      return EXIT_SUCCESS;
    }
    if (sub === "wrapped-keys") return await dispatchWrappedKeys(args);
    return usageError(format, `unknown vault subcommand "${sub}"`, "Valid: status | signing-keys | wrapped-keys");
  } catch (e) {
    emitError(format, e);
    return exitCodeForError(e);
  }
}
