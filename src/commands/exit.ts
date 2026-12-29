/**
 * `k9o exit attestations` subcommands: list / get, over `client.exit.attestations`.
 *
 * Read-only: the signed deletion receipts of the project (the `KEY_PURGED` ledger events).
 */

import type { LedgerEvent } from "@k9o/core";
import type { ParsedArgs } from "../args.ts";
import { clientFromProfile } from "./auth.ts";
import { emitSuccess, emitError, resolveOutputFormat } from "../output.ts";
import { EXIT_SUCCESS, EXIT_USAGE, exitCodeForError } from "../exit-codes.ts";
import { positionalArg, usageError } from "./json-flag.ts";

function printHelp(): void {
  process.stdout.write(`
k9o exit — leaving the platform (read-only)

USAGE
  k9o exit attestations <list|get> [args...] [--output json]

SUBCOMMANDS
  attestations list             List the project's exit attestations: the signed receipts that the
                                project's key was destroyed. Needs the project-auditor role or higher.
  attestations get <id>         Show one attestation.

EXAMPLES
  k9o exit attestations list
  k9o exit attestations get 5b0e8f3a-2c1d-4e7b-9a6f-0d1c2b3a4e5f --output json
`.trim() + "\n");
}

function line(e: LedgerEvent): string {
  return `#${e.sequenceNumber}  ${e.eventType}  ${e.timestamp}  ${e.eventId}`;
}

function describeEvent(e: LedgerEvent): string {
  return [
    `Event: ${e.eventId}`,
    `Type: ${e.eventType}`,
    `Sequence: ${e.sequenceNumber}`,
    `Time: ${e.timestamp}`,
    `Actor: ${e.actorId}`,
    `Hash: ${e.hash}`,
    `Previous hash: ${e.previousHash ?? "-"}`,
    `Payload: ${e.canonicalPayloadBytes}`,
  ].join("\n");
}

export async function dispatchExit(args: ParsedArgs): Promise<number> {
  const group = args.positional[1];
  const sub = args.positional[2];
  const format = resolveOutputFormat(args.flags);
  if (group === undefined || args.flags["help"] === "true") {
    printHelp();
    return group === undefined ? EXIT_USAGE : EXIT_SUCCESS;
  }
  try {
    if (group !== "attestations") return usageError(format, `unknown exit subcommand "${group}"`, "Valid: attestations");
    if (sub === "list") {
      const { client } = clientFromProfile(args, { requireProject: true });
      emitSuccess(format, await client.exit.attestations.list(), (rows) => (rows.length === 0 ? "No exit attestations." : rows.map(line).join("\n")));
      return EXIT_SUCCESS;
    }
    if (sub === "get") {
      const id = positionalArg(args, 3);
      if (id === undefined) return usageError(format, "exit attestations get needs an attestation id", "k9o exit attestations get <id>");
      const { client } = clientFromProfile(args, { requireProject: true });
      emitSuccess(format, await client.exit.attestations.get(id), describeEvent);
      return EXIT_SUCCESS;
    }
    return usageError(format, `unknown exit attestations subcommand "${sub ?? ""}"`, "Valid: list | get");
  } catch (e) {
    emitError(format, e);
    return exitCodeForError(e);
  }
}
