/**
 * `k9o ledger verify` — offline audit-ledger integrity verification.
 *
 * THIN LAUNCHER, ZERO VERIFICATION LOGIC. The only verification implementation
 * in existence is the Rust `kibo-ledger-verify` crate's `[[bin]]`, built
 * strictly to the Code-Point Profile. This command maps its args to that
 * binary's invocation contract, spawns it, pipes stdout/stderr through
 * verbatim, and propagates its exit code.
 *
 * Reimplementing verification in TypeScript is forbidden: a second
 * first-party verifier is exactly the two-verifiers-can-disagree drift the
 * single-core discipline exists to prevent.
 *
 * Binary contract:
 *   kibo-ledger-verify (--file <ledger> | --stdin)
 *                      [--key-set <keyset>] [--signature <base64|@path>]
 *                      [--format json|ndjson]
 *   --key-set + --signature are OPTIONAL but MUST be supplied together:
 *     both     → Step-5 platform-signature verification runs (RSASSA-PKCS1
 *                over the raw input bytes); the verdict's `signature.checked`
 *                is true.
 *     neither  → chain integrity (Steps 1–4) still fully verified; the
 *                offline saved-file auditor case. `signature.checked` false.
 *   --format omitted → the binary auto-detects (leading `[` ⇒ JSON, else NDJSON).
 *   stdout = the JSON verdict (verbatim machine contract)
 *   stderr = human diagnostics only (never the machine result)
 *   exit 0 = verified | 1 = verification failed (tamper/mismatch/signature)
 *        2 = operational error before a verdict (bad args / IO / parse)
 *
 * Export mode (a gateway audit-log export checked against its anchors):
 *   kibo-ledger-verify --export <file> [--export <file> ...] --jwks <file>
 *                      [--anchors <file|dir>] [--issuer <url>] [--format json|ndjson]
 *   `--export` is repeated once per chunk of a large ledger; `--jwks` is the platform's ledger keys, saved by the
 *   auditor beforehand (never taken from the export, never fetched here); `--anchors` is optional when the export
 *   carries its anchors; `--issuer` pins the expected issuer. This launcher passes the paths through and reads none of
 *   the files: the binary opens them, so there is still one verifier. Same exit codes: 0 ok, 1 any failure, 2 operational.
 *
 * Compliance-bundle mode (a compliance export bundle checked offline against the ledger-signing keys):
 *   kibo-ledger-verify --bundle <file> --key-set <file> [--ledger <file> [--ledger-signature <base64|@path>]]
 *   The bundle is signed under the ledger-signing key; `--key-set` is the same set of public keys as in file mode. There is no
 *   `--domain` and no `--jwks`. `--bundle` cannot be combined with --export, --file, --stdin, --format or --signature. The verdict
 *   is JSON on stdout for exit 0 and 1; exit 2 prints a message on stderr. This launcher passes the paths through, reads none of
 *   the files and checks nothing itself.
 *
 * Binary resolution order:
 *   1. $K9O_LEDGER_VERIFY_BIN          explicit override (dev / CI)
 *   2. a prebuilt at                   <cli>/vendor/<platform>-<arch>/kibo-ledger-verify (not part of the npm package)
 *   3. `kibo-ledger-verify` on $PATH   standalone-install case
 */

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { KError } from "@k9o/core";
import type { ParsedArgs } from "../args.ts";
import { emitError, resolveOutputFormat } from "../output.ts";
import { EXIT_SUCCESS, EXIT_USAGE } from "../exit-codes.ts";

const BIN_NAME = "kibo-ledger-verify";

function printLedgerHelp(): void {
  process.stdout.write(`
k9o ledger — offline audit-ledger integrity verification

Needs the kibo-ledger-verify binary, which the npm package does not ship: put
it on PATH or set K9O_LEDGER_VERIFY_BIN.

USAGE
  k9o ledger verify (--file <ledger> | --stdin) [--key-set <keyset> --signature <sig>] [--format json|ndjson]
  k9o ledger verify --export <file> [--export <file> ...] --jwks <file> [--anchors <file|dir>] [--issuer <url>] [--format json|ndjson]
  k9o ledger verify --bundle <file> --key-set <file> [--ledger <file> [--ledger-signature <base64|@path>]]

  --key-set + --signature are optional but must be supplied together — when
  both are given, platform-signature verification also runs; otherwise only
  chain integrity is checked (the offline saved-file auditor case).

  Export mode checks a gateway audit-log export against its anchors, offline.
  --export is given once per chunk. --jwks is required: save the platform's
  keys (GET /.well-known/ledger-jwks) yourself, ahead of time; keys taken from
  the export, or fetched by this tool, prove nothing. --anchors is optional
  when the export carries its anchors. --issuer pins the expected issuer.
  Nothing is sent over the network. Exit 0 ok, 1 a check failed, 2 an error
  before a verdict.

  Bundle mode checks a compliance export bundle offline against the ledger-signing
  keys in --key-set (the same key set as file mode). Add --ledger to check the
  bundle against a ledger file you saved, and --ledger-signature for that
  ledger's signature. --bundle cannot be combined with --file, --stdin,
  --export, --signature or --format.
`.trim() + "\n");
}

export async function dispatchLedger(args: ParsedArgs): Promise<number> {
  const sub = args.positional[1];
  const format = resolveOutputFormat(args.flags);
  if (sub === undefined || args.flags["help"] === "true") {
    printLedgerHelp();
    return sub === undefined ? EXIT_USAGE : EXIT_SUCCESS;
  }
  if (sub === "verify") return cmdLedgerVerify(args);
  emitError(format, new KError({
    code: "K9O_INVALID_FIELD_VALUE",
    message: `unknown ledger subcommand "${sub}"`,
    context: { sub },
    recommendation: "Valid: verify",
  }));
  return EXIT_USAGE;
}

function cmdLedgerVerify(args: ParsedArgs): number {
  const format = resolveOutputFormat(args.flags);

  const file = args.flags["file"];
  const stdin = args.flags["stdin"] === "true";
  const keySet = args.flags["key-set"];
  const signature = args.flags["signature"];
  const fmt = args.flags["format"];
  const exports = args.lists?.["export"] ?? [];
  const exportGiven = args.flags["export"] !== undefined;
  const jwks = args.flags["jwks"];
  const anchors = args.flags["anchors"];
  const issuer = args.flags["issuer"];
  const bundle = args.flags["bundle"];
  const ledger = args.flags["ledger"];
  const ledgerSignature = args.flags["ledger-signature"];
  const bundleGiven = bundle !== undefined;

  if (!bundleGiven && (ledger !== undefined || ledgerSignature !== undefined)) {
    emitError(format, usageError("--ledger and --ledger-signature belong to bundle mode; add --bundle <file>"));
    return EXIT_USAGE;
  }

  if (!bundleGiven && fmt !== undefined && fmt !== "json" && fmt !== "ndjson") {
    emitError(format, usageError(`--format must be json | ndjson (got "${fmt}")`));
    return EXIT_USAGE;
  }

  if (bundleGiven) {
    // Bundle mode: the verifier checks the bundle under the ledger-signing key; the launcher only checks the flag shapes.
    for (const [name, v] of [["bundle", bundle], ["key-set", keySet], ["ledger", ledger], ["ledger-signature", ledgerSignature]] as const) {
      if (v === "true" || v === "") {
        emitError(format, usageError(`--${name} needs a value`));
        return EXIT_USAGE;
      }
    }
    if (exportGiven || file !== undefined || stdin || fmt !== undefined || signature !== undefined || jwks !== undefined || anchors !== undefined || issuer !== undefined) {
      emitError(format, usageError("--bundle cannot be combined with --export, --file, --stdin, --format, --signature, --jwks, --anchors or --issuer"));
      return EXIT_USAGE;
    }
    if (keySet === undefined) {
      emitError(format, usageError("--bundle requires --key-set <file>: the ledger-signing public keys, saved by you beforehand"));
      return EXIT_USAGE;
    }
    if (ledgerSignature !== undefined && ledger === undefined) {
      emitError(format, usageError("--ledger-signature needs --ledger <file>"));
      return EXIT_USAGE;
    }
  } else if (exportGiven) {
    // Export mode: --export, once per chunk. A bare --export (no value) parses as "true"; a file of that name is passed as ./true.
    if (exports.length === 0 || args.flags["export"] !== exports[exports.length - 1]) {
      emitError(format, usageError("--export needs a file; give one --export <file> per chunk"));
      return EXIT_USAGE;
    }
    if (file !== undefined || stdin) {
      emitError(format, usageError("--export cannot be combined with --file or --stdin"));
      return EXIT_USAGE;
    }
    if (keySet !== undefined || signature !== undefined) {
      emitError(format, usageError("--key-set and --signature belong to --file mode; export mode checks signatures against --jwks"));
      return EXIT_USAGE;
    }
    if (jwks === undefined || jwks === "true") {
      emitError(format, usageError("--export requires --jwks <file>: the platform's ledger keys, saved by you beforehand (GET /.well-known/ledger-jwks); keys from the export prove nothing"));
      return EXIT_USAGE;
    }
    for (const [name, v] of [["anchors", anchors], ["issuer", issuer]] as const) {
      if (v === "true" || v === "") {
        emitError(format, usageError(`--${name} needs a value`));
        return EXIT_USAGE;
      }
    }
  } else {
    for (const [name, v] of [["jwks", jwks], ["anchors", anchors], ["issuer", issuer]] as const) {
      if (v !== undefined) {
        emitError(format, usageError(`--${name} belongs to export mode; add --export <file>`));
        return EXIT_USAGE;
      }
    }
    // Source: --file XOR --stdin.
    if (file !== undefined && stdin) {
      emitError(format, usageError("pass either --file <ledger> or --stdin, not both"));
      return EXIT_USAGE;
    }
    if (file === undefined && !stdin) {
      emitError(format, usageError("k9o ledger verify requires --file <ledger>, --stdin or --export <file>"));
      return EXIT_USAGE;
    }
    // --key-set + --signature are optional, but must be supplied together:
    // with both, platform-signature verification (Step 5) runs; with neither,
    // chain integrity (Steps 1–4) is still fully verified — the offline
    // saved-file auditor case. One without the other is a usage error.
    if ((keySet === undefined) !== (signature === undefined)) {
      emitError(format, usageError("--key-set and --signature must be supplied together (both enable platform-signature verification; omit both for chain-integrity-only)"));
      return EXIT_USAGE;
    }
  }

  const bin = resolveBinary();
  if (bin === null) {
    emitError(format, new KError({
      code: "CLI_LEDGER_VERIFY_BIN_MISSING",
      message: `\`k9o ledger verify\` needs the ${BIN_NAME} binary, which the npm package does not ship; put it on PATH or set K9O_LEDGER_VERIFY_BIN.`,
      context: { searched: ["$K9O_LEDGER_VERIFY_BIN", "vendor/", "$PATH"], dependency: BIN_NAME },
    }));
    return EXIT_USAGE; // operational error before a verdict → exit 2
  }

  // Build the binary's argv per the binary's argument contract. Flag names mirror ours,
  // so this is a pure pass-through map.
  const binArgs: string[] = [];
  if (bundleGiven) {
    binArgs.push("--bundle", bundle!, "--key-set", keySet!);
    if (ledger !== undefined) binArgs.push("--ledger", ledger);
    if (ledgerSignature !== undefined) binArgs.push("--ledger-signature", ledgerSignature);
  } else if (exportGiven) {
    for (const e of exports) binArgs.push("--export", e);
    binArgs.push("--jwks", jwks!);
    if (anchors !== undefined) binArgs.push("--anchors", anchors);
    if (issuer !== undefined) binArgs.push("--issuer", issuer);
  } else {
    if (stdin) binArgs.push("--stdin");
    else binArgs.push("--file", file!);
    if (keySet !== undefined) binArgs.push("--key-set", keySet);
    if (signature !== undefined) binArgs.push("--signature", signature);
  }
  if (!bundleGiven && fmt !== undefined) binArgs.push("--format", fmt);

  // stdio: inherit all three so the stdout verdict and stderr diagnostics
  // pass through byte-for-byte (and --stdin reads the caller's stdin). No
  // re-encoding in the launcher.
  const result = spawnSync(bin, binArgs, { stdio: ["inherit", "inherit", "inherit"] });

  if (result.error !== undefined) {
    emitError(format, new KError({
      code: "CLI_LEDGER_VERIFY_SPAWN_FAILED",
      message: `failed to launch ${BIN_NAME}: ${result.error.message}`,
      context: { bin },
      recommendation: "Confirm the verifier binary is executable for this platform.",
    }));
    return EXIT_USAGE; // could not run → exit 2
  }

  // Propagate the verifier's exit code verbatim (0 verified / 1 failed /
  // 2 operational), per the binary's exit-code contract. Signal-terminated → 2.
  return result.status ?? EXIT_USAGE;
}

function usageError(message: string): KError {
  return new KError({
    code: "K9O_INVALID_FIELD_VALUE",
    message,
    context: {},
    recommendation: "k9o ledger verify (--file <ledger> | --stdin) [--key-set <keyset> --signature <base64|@path>] [--format json|ndjson]  |  k9o ledger verify --export <file> [--export <file> ...] --jwks <file> [--anchors <file|dir>] [--issuer <url>]  |  k9o ledger verify --bundle <file> --key-set <file> [--ledger <file> [--ledger-signature <base64|@path>]]",
  });
}

/**
 * Locate the self-contained verifier binary. Returns its path, or null if
 * no candidate exists on any of the three resolution channels.
 */
function resolveBinary(): string | null {
  const override = process.env["K9O_LEDGER_VERIFY_BIN"];
  if (override !== undefined && override.length > 0 && existsSync(override)) return override;

  const exe = process.platform === "win32" ? `${BIN_NAME}.exe` : BIN_NAME;
  const platformArch = `${process.platform}-${process.arch}`;
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    // dist layout: <cli>/dist/index.js → ../vendor; src layout: <cli>/src/commands → ../../vendor
    for (const rel of [
      join(here, "..", "vendor", platformArch, exe),
      join(here, "..", "..", "vendor", platformArch, exe),
    ]) {
      if (existsSync(rel)) return rel;
    }
  } catch {
    // import.meta.url not resolvable — fall through to PATH.
  }

  // PATH lookup (standalone-install case): probe with --version.
  const probe = spawnSync(exe, ["--version"], { stdio: "ignore" });
  if (probe.error === undefined && probe.status !== null) return exe;

  return null;
}
