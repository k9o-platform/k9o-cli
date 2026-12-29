/**
 * `k9o export open` — open a secure DEK export archive on the tenant's own machine.
 *
 * Offline: no sign-in, no network. The archive is checked against the `manifest_sha256` the tenant gives (from the
 * export receipt), every blob against its manifest digest, and the private key against the manifest's destination
 * key; only then is each DEK decrypted (see `../dek-export-open.ts`). The DEKs go to a new file (created with `wx`,
 * mode 0600, never overwritten), one JSON line each; nothing secret is printed.
 *
 * Exit 0 when every DEK opened and the file was written; 1 on any refusal (nothing written); 2 on a usage error.
 */

import { closeSync, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, readSync, unlinkSync, writeSync } from "node:fs";
import { KError } from "@k9o/core";
import type { ParsedArgs } from "../args.ts";
import { emitError, emitSuccess, resolveOutputFormat, type OutputFormat } from "../output.ts";
import { EXIT_GENERIC, EXIT_SUCCESS, EXIT_USAGE } from "../exit-codes.ts";
import { usageError } from "./json-flag.ts";
import { ArchiveRefusal, PROTECTED_VALUES_ARE, openArchive, parseKeyInput, wipe, type KeyInput, type OpenedArchive, type RefusalReason } from "../dek-export-open.ts";

function printHelp(): void {
  process.stdout.write(`
k9o export — open a secure DEK export on your own machine (offline, no sign-in)

USAGE
  k9o export open --archive <file> --key <file> --manifest-sha256 <hex> --out <file>

SUBCOMMANDS
  open --archive <file> --key <file> --manifest-sha256 <hex> --out <file>
                                Decrypt the DEKs in an export archive with the tenant's export private key.
                                The archive's first line (the manifest) must hash to --manifest-sha256, the
                                value on the export receipt; each sealed DEK must match its manifest digest;
                                the key must be the manifest's destination key. Only then is anything
                                decrypted. The DEKs are written to --out, a new file (mode 0600, never
                                overwritten), one JSON line per DEK: {dek_kind, region, dek_id, dek} with dek
                                in base64, in manifest order. Nothing secret is printed.

FLAGS
  --archive <file>              The export archive as downloaded.
  --key <file>                  The export private key: PKCS#8 PEM ("PRIVATE KEY") or DER for all three key
                                types; for hpke-x25519 and hpke-p256 also the raw 32-byte private scalar as
                                hex or base64. The key type comes from the manifest. The file must be a
                                regular file readable by you only: a key file that group or others can read
                                is refused (fix: chmod 600 <file>), with no flag to override. On Windows this
                                permission check is skipped.
  --manifest-sha256 <hex>       Required. The manifest_sha256 from the export receipt, 64 lowercase hex
                                characters. The archive is checked against this value only: get it from the
                                receipt, not from the archive.
  --out <file>                  Where to write the DEKs. Must not exist, and must not be a symbolic link.

KEYS IN MEMORY
  The key file's bytes, the private scalars and the DEK buffers are overwritten with zeros after use. Some
  copies cannot be wiped: the key objects of the Node/Bun crypto library and the JavaScript strings the
  output line is built from stay in memory until the process exits and the runtime frees them. Run this on
  a machine you trust.

EXIT CODES
  0  every DEK opened and the file was written
  1  refused: the archive, the digest or the key did not pass a check, or the file could not be written.
     Nothing is written on a refusal.
  2  usage error

EXAMPLES
  k9o export open --archive dexp_4f7G.archive --key export-key.pem \\
    --manifest-sha256 44c650c7f719b8f36ed25b869ec8be39600897debea440c7720fe624a3c9fe46 --out deks.jsonl
`.trim() + "\n");
}

const REFUSAL_MESSAGES: Record<RefusalReason, (i: number | null, detail: string | null) => string> = {
  malformed: (_i, d) => `the archive is malformed${d !== null ? ` (${d})` : ""}`,
  manifest_digest_mismatch: () => "the archive's manifest does not hash to the --manifest-sha256 you gave",
  unsupported_format: () => "the manifest names a format or binding version this CLI does not open",
  wrong_recipient_key: () => "this key is not the export's destination key: its fingerprint or key type differs from the manifest's",
  missing_blob: (i) => `sealed DEK ${i} listed in the manifest is missing from the archive`,
  extra_blob: (i) => `archive line ${i} after the manifest has no manifest entry`,
  entry_mismatch: (i) => `sealed DEK ${i} does not match its manifest entry`,
  digest_mismatch: (i) => `sealed DEK ${i} does not match its digest in the manifest`,
  open_failed: (i) => `sealed DEK ${i} did not open with this key`,
  invalid_key: (_i, d) => `the key file is not usable${d !== null ? `: ${d}` : ""}`,
};

function refusal(format: OutputFormat, reason: RefusalReason, blobIndex: number | null, detail: string | null): number {
  emitError(format, new KError({
    code: "CLI_EXPORT_ARCHIVE_REFUSED",
    message: REFUSAL_MESSAGES[reason](blobIndex, detail),
    context: { reason, ...(blobIndex !== null ? { blob_index: blobIndex } : {}), ...(detail !== null ? { detail } : {}) },
    recommendation: "No file was written.",
  }));
  return EXIT_GENERIC;
}

function localError(format: OutputFormat, code: string, message: string, context: Record<string, unknown>): number {
  emitError(format, new KError({ code, message, context, recommendation: "No file was written." }));
  return EXIT_GENERIC;
}

/** The largest key file read (a 4096-bit RSA PKCS#8 PEM is about 3.3 KiB). */
const MAX_KEY_FILE_BYTES = 64 * 1024;

/**
 * The permission rule for the key file, as `audit changes --key-file` applies it
 * (`src/journal-key.ts`): on POSIX, refused when group or others have any bit; on Windows not checked.
 */
export function keyFileModeRefused(mode: number, platform: NodeJS.Platform = process.platform): boolean {
  return platform !== "win32" && (mode & 0o077) !== 0;
}

type KeyFileRead = { ok: true; bytes: Buffer } | { ok: false; code: string; message: string; context: Record<string, unknown> };

/** Read the key file through one descriptor: a regular file, owner-only on POSIX, at most MAX_KEY_FILE_BYTES. */
function readKeyFile(path: string): KeyFileRead {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch (e) {
    // The path is not echoed: someone may have typed the key itself where the path goes.
    return { ok: false, code: "CLI_EXPORT_READ_FAILED", message: `could not read the key file: ${(e as NodeJS.ErrnoException).code ?? "error"}`, context: { flag: "key" } };
  }
  let raw: Buffer | null = null;
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return { ok: false, code: "CLI_EXPORT_READ_FAILED", message: `${path} is not a regular file`, context: { flag: "key" } };
    if (keyFileModeRefused(st.mode)) {
      const mode = (st.mode & 0o777).toString(8).padStart(4, "0");
      return {
        ok: false,
        code: "CLI_EXPORT_KEY_FILE_PERMISSIONS",
        message: `the key file ${path} is readable by group or others (mode ${mode}). Restrict it to the owner: chmod 600 ${path}`,
        context: { flag: "key", mode },
      };
    }
    if (st.size === 0 || st.size > MAX_KEY_FILE_BYTES) {
      return { ok: false, code: "CLI_EXPORT_READ_FAILED", message: `the key file ${path} is empty or larger than ${MAX_KEY_FILE_BYTES} bytes`, context: { flag: "key" } };
    }
    raw = Buffer.alloc(st.size);
    let off = 0;
    while (off < raw.length) {
      const n = readSync(fd, raw, off, raw.length - off, off);
      if (n === 0) break;
      off += n;
    }
    const bytes = Buffer.from(raw.subarray(0, off));
    return { ok: true, bytes };
  } finally {
    raw?.fill(0);
    closeSync(fd);
  }
}

/** Why `--out` cannot be used, or null. lstat, so a symbolic link (even a dangling one) is never followed. */
function outProblem(path: string): { code: string; message: string } | null {
  try {
    const st = lstatSync(path);
    if (st.isSymbolicLink()) return { code: "CLI_EXPORT_OUT_IS_SYMLINK", message: `${path} is a symbolic link; the DEKs are never written through a link` };
    return { code: "CLI_EXPORT_OUT_EXISTS", message: `${path} already exists; it is not overwritten` };
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    return { code: "CLI_EXPORT_WRITE_FAILED", message: `cannot use ${path}: ${(e as NodeJS.ErrnoException).code ?? "error"}` };
  }
}

function flagValue(args: ParsedArgs, name: string): string | undefined {
  const v = args.flags[name];
  return v === undefined || v === "true" ? undefined : v;
}

/** The output lines, as bytes, in manifest order. */
function outputBytes(opened: OpenedArchive): Buffer {
  const lines = opened.deks.map((d) => JSON.stringify({ dek_kind: d.dek_kind, region: d.region, dek_id: d.dek_id, dek: d.dek.toString("base64") }) + "\n");
  return Buffer.from(lines.join(""), "utf8");
}

/** Create `path` (never overwriting) with mode 0600 and write `bytes`; on any failure remove what was created. */
function writeNew(path: string, bytes: Buffer): void {
  const fd = openSync(path, "wx", 0o600);
  try {
    let off = 0;
    while (off < bytes.length) off += writeSync(fd, bytes, off, bytes.length - off);
    fsyncSync(fd);
    closeSync(fd);
  } catch (e) {
    try {
      closeSync(fd);
    } catch {
      // already closed
    }
    try {
      unlinkSync(path);
    } catch {
      // nothing to remove
    }
    throw e;
  }
}

async function cmdOpen(args: ParsedArgs, format: OutputFormat): Promise<number> {
  const archivePath = flagValue(args, "archive");
  const keyPath = flagValue(args, "key");
  const digest = flagValue(args, "manifest-sha256");
  const out = flagValue(args, "out");
  const missing = [
    ...(archivePath === undefined ? ["--archive"] : []),
    ...(keyPath === undefined ? ["--key"] : []),
    ...(digest === undefined ? ["--manifest-sha256"] : []),
    ...(out === undefined ? ["--out"] : []),
  ];
  if (missing.length > 0) {
    return usageError(format, `export open needs ${missing.join(", ")}`, "k9o export open --archive <file> --key <file> --manifest-sha256 <hex> --out <file>");
  }
  if (!/^[0-9a-f]{64}$/.test(digest!)) {
    return usageError(format, "--manifest-sha256 must be 64 lowercase hex characters", "Copy manifest_sha256 from the export receipt.");
  }
  if (out === "-") return usageError(format, "--out must be a file: the DEKs are never written to the terminal");
  const problem = outProblem(out!);
  if (problem !== null) return localError(format, problem.code, problem.message, { out });

  let archive: Buffer;
  try {
    archive = readFileSync(archivePath!);
  } catch (e) {
    return localError(format, "CLI_EXPORT_READ_FAILED", `could not read the archive: ${(e as NodeJS.ErrnoException).code ?? "error"}`, { file: archivePath });
  }
  const keyRead = readKeyFile(keyPath!);
  if (!keyRead.ok) return localError(format, keyRead.code, keyRead.message, keyRead.context);
  const keyBytes = keyRead.bytes;

  let keyInput: KeyInput | null = null;
  let opened: OpenedArchive | null = null;
  let bytes: Buffer | null = null;
  try {
    keyInput = parseKeyInput(keyBytes);
    wipe(keyBytes);
    opened = openArchive(archive, digest!, keyInput);
    bytes = outputBytes(opened);
    try {
      writeNew(out!, bytes);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code ?? "error";
      if (code === "EEXIST") return localError(format, "CLI_EXPORT_OUT_EXISTS", `${out} already exists; it is not overwritten`, { out });
      return localError(format, "CLI_EXPORT_WRITE_FAILED", `could not write ${out}: ${code}`, { out });
    }
  } catch (e) {
    if (e instanceof ArchiveRefusal) return refusal(format, e.reason, e.blobIndex, e.detail);
    throw e;
  } finally {
    wipe(keyBytes);
    if (keyInput !== null) wipe(keyInput.kind === "raw" ? keyInput.scalar : keyInput.der);
    if (opened !== null) for (const d of opened.deks) wipe(d.dek);
    wipe(bytes);
  }

  if (opened === null) return EXIT_GENERIC;
  const m = opened.manifest;
  const byKind: Record<string, number> = {};
  for (const d of opened.deks) byKind[d.dek_kind] = (byKind[d.dek_kind] ?? 0) + 1;
  const data = {
    export_id: m.export_id,
    project_id: m.project_id,
    destination_key_type: m.destination_key_type,
    destination_key_fingerprint: m.destination_key_fingerprint,
    manifest_sha256: digest!,
    dek_count: m.dek_count,
    opened: opened.deks.length,
    opened_by_kind: byKind,
    dek_gone: m.dek_gone,
    excluded_for_erasure: m.excluded_for_erasure,
    excluded_telemetry_day_keys: m.excluded_telemetry_day_keys,
    // null: the archive's format (v1) does not say. Never 0 for a number that is not known.
    excluded_protected_values: m.excluded_protected_values ?? null,
    excluded_bus_seeds: m.excluded_bus_seeds ?? null,
    out: out!,
  };
  emitSuccess(format, { data }, (d) =>
    [
      `Opened ${d.opened} of ${d.dek_count} DEKs from export ${d.export_id} (project ${d.project_id}) into ${d.out}.`,
      `The manifest hashed to the manifest_sha256 you gave, and every sealed DEK matched its manifest digest.`,
      `By kind: ${Object.entries(d.opened_by_kind).map(([k, n]) => `${k} ${n}`).join(", ") || "none"}.`,
      `Not in this archive: dek_gone ${d.dek_gone}, excluded_for_erasure ${d.excluded_for_erasure}, excluded_telemetry_day_keys ${d.excluded_telemetry_day_keys}.`,
      ...(d.excluded_protected_values === null
        ? ["This archive is in an older format. It does not say how many protected values were left out."]
        : [
            `Also not in this archive: excluded_protected_values ${d.excluded_protected_values}, excluded_bus_seeds ${d.excluded_bus_seeds} (credentials of the platform's own message bus).`,
            PROTECTED_VALUES_ARE,
          ]),
      `Key: ${d.destination_key_type} ${d.destination_key_fingerprint}.`,
    ].join("\n"),
  );
  return EXIT_SUCCESS;
}

export async function dispatchExport(args: ParsedArgs): Promise<number> {
  const sub = args.positional[1];
  const format = resolveOutputFormat(args.flags);
  if (sub === undefined || args.flags["help"] === "true") {
    printHelp();
    return sub === undefined ? EXIT_USAGE : EXIT_SUCCESS;
  }
  if (sub === "open") return cmdOpen(args, format);
  return usageError(format, `unknown export subcommand "${sub}"`, "Valid: open");
}
