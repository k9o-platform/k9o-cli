/**
 * The one reader for a secret the CLI takes from the person: a file, stdin (`-`), the secret's environment variable or
 * the prompt. Never a command-line value: a secret on the command line shows in shell history and in the process list,
 * so the value of a secret flag is refused (`refusedSecretFlag`), with no override.
 *
 * The rules, for every secret:
 *   - a file is a regular file, owner-only on POSIX, 1 byte to MAX_SECRET_FILE_BYTES, read through one descriptor;
 *   - stdin (`-`) is read to its end, up to the same cap, and a terminal is refused (typing would show the secret);
 *   - the bytes are zeroed once decoded;
 *   - an error names the flag only: never the content and never the path (someone may have typed the secret where the
 *     path goes);
 *   - a secret is never put on a child process's argv. This module starts no child process.
 */

import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { KError } from "@k9o/core";
import type { ParsedArgs } from "./args.ts";
import { promptSecret } from "./prompt.ts";

/** The largest secret read from a file or stdin. */
export const MAX_SECRET_FILE_BYTES = 64 * 1024;

/** Test seams. Unset outside tests. */
export type SecretInputRuntime = {
  /** Read all of stdin. */
  readStdin?: (() => Buffer) | undefined;
  /** Whether stdin is a terminal. */
  stdinIsTTY?: boolean | undefined;
};
export const secretInputRuntime: SecretInputRuntime = {};

/** The permission rule `k9o export open` applies to its key file: on POSIX, refused when group or others have any bit. */
export function secretFileModeRefused(mode: number, platform: NodeJS.Platform = process.platform): boolean {
  return platform !== "win32" && (mode & 0o077) !== 0;
}

/** A flag name cut to 32 characters, so a pasted secret used as a flag name is not echoed whole. */
export function shownFlag(name: string): string {
  return name.length > 32 ? `${name.slice(0, 32)}...` : name;
}

export function secretError(code: string, message: string, context: Record<string, unknown>, recommendation: string | null = null): KError {
  return new KError({ code, message, context, recommendation: recommendation ?? "Nothing was sent." });
}

/**
 * Read a secret file through one descriptor. `flag` names the flag in errors (without the leading dashes). The caller
 * zeroes the returned buffer.
 */
export function readSecretFile(path: string, flag: string): Buffer {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch (e) {
    throw secretError("CLI_SECRET_FILE_READ_FAILED", `could not read the --${flag} file: ${(e as NodeJS.ErrnoException).code ?? "error"}`, { flag });
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw secretError("CLI_SECRET_FILE_READ_FAILED", `the --${flag} file is not a regular file`, { flag });
    if (secretFileModeRefused(st.mode)) {
      const mode = (st.mode & 0o777).toString(8).padStart(4, "0");
      throw secretError("CLI_SECRET_FILE_PERMISSIONS", `the --${flag} file is readable by group or others (mode ${mode}). Restrict it to the owner: chmod 600 <the file>`, { flag, mode });
    }
    if (st.size === 0 || st.size > MAX_SECRET_FILE_BYTES) {
      throw secretError("CLI_SECRET_FILE_READ_FAILED", `the --${flag} file is empty or larger than ${MAX_SECRET_FILE_BYTES} bytes`, { flag });
    }
    const buf = Buffer.alloc(st.size);
    let off = 0;
    while (off < buf.length) {
      const n = readSync(fd, buf, off, buf.length - off, off);
      if (n === 0) break;
      off += n;
    }
    return off === buf.length ? buf : buf.subarray(0, off);
  } finally {
    closeSync(fd);
  }
}

/** Read all of stdin, up to the cap. A terminal is refused. The caller zeroes the returned buffer. */
export function readSecretStdin(flag: string, override?: (() => Buffer) | undefined): Buffer {
  const rt = secretInputRuntime;
  const reader = override ?? rt.readStdin;
  if ((rt.stdinIsTTY ?? process.stdin.isTTY === true) && reader === undefined) {
    throw new KError({
      code: "K9O_INVALID_FIELD_VALUE",
      message: `--${flag} - reads the secret from a pipe, not from the terminal (typing would show it)`,
      context: { flag },
      recommendation: "Pipe the secret in, or give a file path.",
    });
  }
  if (reader !== undefined) return reader();
  // fd 0, read to its end. Not echoed: a terminal is refused above.
  const chunks: Buffer[] = [];
  let total = 0;
  const chunk = Buffer.alloc(16 * 1024);
  for (;;) {
    let n: number;
    try {
      n = readSync(0, chunk, 0, chunk.length, null);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EAGAIN") continue;
      if ((e as NodeJS.ErrnoException).code === "EOF") break;
      chunk.fill(0);
      for (const c of chunks) c.fill(0);
      throw secretError("CLI_SECRET_FILE_READ_FAILED", `could not read the --${flag} from stdin: ${(e as NodeJS.ErrnoException).code ?? "error"}`, { flag });
    }
    if (n === 0) break;
    total += n;
    if (total > MAX_SECRET_FILE_BYTES) {
      for (const c of chunks) c.fill(0);
      chunk.fill(0);
      throw secretError("CLI_SECRET_FILE_READ_FAILED", `the --${flag} on stdin is larger than ${MAX_SECRET_FILE_BYTES} bytes`, { flag });
    }
    chunks.push(Buffer.from(chunk.subarray(0, n)));
  }
  chunk.fill(0);
  const out = Buffer.concat(chunks);
  for (const c of chunks) c.fill(0);
  return out;
}

/** The secret's bytes from a path, or from stdin when the path is `-`. */
export function readSecretSource(source: string, flag: string): Buffer {
  return source === "-" ? readSecretStdin(flag) : readSecretFile(source, flag);
}

/** What a secret flag is called, where its file form and its environment variable are, and how the prompt asks. */
export type SecretSpec = {
  /** The secret's flag without dashes, for example "secret-access-key". Its file form is `<flag>-file`. */
  flag: string;
  /** The environment variable that may hold the secret. Absent: none. */
  env?: string | undefined;
  /** The prompt, when no other source is given. Absent: there is no prompt, and the secret is optional. */
  prompt?: string | undefined;
};

export function secretUsageError(message: string, recommendation: string): KError {
  return new KError({ code: "K9O_INVALID_FIELD_VALUE", message, context: {}, recommendation });
}

/** Where the person gets a secret in: the sentence every refusal and hint uses. */
export function secretSources(spec: SecretSpec): string {
  const parts = [`--${spec.flag}-file <path|->`];
  if (spec.env !== undefined) parts.push(spec.env);
  if (spec.prompt !== undefined) parts.push("the prompt");
  return parts.join(", ");
}

/**
 * The refusal of a secret given as a command-line value. The value is never in the message; the flag name is cut to 32
 * characters. Returns undefined when the flag is absent.
 */
export function refusedSecretFlag(args: ParsedArgs, flag: string, allowed: SecretSpec): KError | undefined {
  if (args.flags[flag] === undefined) return undefined;
  return secretUsageError(
    `--${shownFlag(flag)} is not accepted: a secret on the command line shows in shell history and the process list. Give it with ${secretSources(allowed)}, not as a command-line value`,
    `Use --${allowed.flag}-file <path> (or - for stdin)${allowed.env !== undefined ? `, or set ${allowed.env}` : ""}.`,
  );
}

/** One trailing line ending is stripped; nothing else is trimmed, so a PEM or a JSON value survives. */
export function secretText(bytes: Buffer): string {
  const text = bytes.toString("utf8");
  bytes.fill(0);
  return text.replace(/\r?\n$/, "");
}

/**
 * The secret from exactly one source: its file (or stdin, `-`), its environment variable or the prompt. The command-line
 * value is refused. Returns undefined when no source is given and the spec has no prompt. An empty secret is refused.
 */
export async function resolveSecret(args: ParsedArgs, spec: SecretSpec): Promise<string | undefined> {
  const refused = refusedSecretFlag(args, spec.flag, spec);
  if (refused !== undefined) throw refused;
  const fileFlag = `${spec.flag}-file`;
  const file = args.flags[fileFlag];
  const envValue = spec.env !== undefined ? process.env[spec.env] : undefined;
  const envGiven = envValue !== undefined && envValue.length > 0;
  if (file !== undefined) {
    if (file === "true" || file === "") throw secretUsageError(`--${fileFlag} needs a path, or - for stdin`, `--${fileFlag} ./secret`);
    if (envGiven) throw secretUsageError(`give the secret once: --${fileFlag} and ${spec.env} are both set`, `Drop one of them.`);
    const text = secretText(readSecretSource(file, fileFlag));
    if (text.length === 0) throw secretError("CLI_SECRET_FILE_READ_FAILED", `the --${fileFlag} holds an empty secret`, { flag: fileFlag });
    return text;
  }
  if (envGiven) return envValue;
  if (spec.prompt !== undefined) return promptSecret(spec.prompt);
  return undefined;
}
