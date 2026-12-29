/**
 * Read the tenant's journal PRIVATE key (an X25519 key) from a local file for `k9o audit changes --key-file`.
 *
 * The key is never taken from a command-line argument or an environment variable, so it cannot land in shell history,
 * `ps` output or a process environment. The file must be a regular file that only its owner can read (no group or other
 * bits; chmod 600). An error never carries any part of the file, and names the path only when the file exists.
 *
 * Accepted contents: the 32 raw bytes; or text (surrounding whitespace ignored) that is 64 hex characters, base64 or base64url of the 32
 * bytes; or an unencrypted PKCS#8 PEM ("-----BEGIN PRIVATE KEY-----") of an X25519 key, as `openssl genpkey -algorithm X25519` writes it.
 */

import { KError } from "@k9o/core";
import { closeSync, fstatSync, openSync, readSync } from "node:fs";

const HINT = "Give the path of a file that holds your X25519 journal private key (32 raw bytes, hex, base64, or an unencrypted PKCS#8 PEM) and is readable by you only (chmod 600). The key is never accepted as an argument or an environment variable.";
const MAX_BYTES = 4096;
const PKCS8_X25519_PREFIX = "302e020100300506032b656e04220420";

function bad(message: string, flag: string, context: Record<string, unknown> = {}): KError {
  return new KError({ code: "K9O_INVALID_FIELD_VALUE", message, context: { flag, ...context }, recommendation: HINT });
}

/** The 32 key bytes in `content`, or null. */
function parseKey(content: Buffer): Buffer | null {
  if (content.length === 32) return Buffer.from(content);
  const text = content.toString("utf8").trim();
  if (/^-----BEGIN PRIVATE KEY-----/.test(text)) {
    const body = text.replace(/-----(BEGIN|END) PRIVATE KEY-----/g, "").replace(/\s+/g, "");
    const der = Buffer.from(body, "base64");
    return der.length === 48 && der.subarray(0, 16).toString("hex") === PKCS8_X25519_PREFIX ? Buffer.from(der.subarray(16)) : null;
  }
  if (/^[0-9a-fA-F]{64}$/.test(text)) return Buffer.from(text, "hex");
  if (/^[A-Za-z0-9_-]{43}$/.test(text)) return Buffer.from(text, "base64url");
  if (/^[A-Za-z0-9+/]{43}=?$/.test(text)) {
    const b = Buffer.from(text, "base64");
    return b.length === 32 ? b : null;
  }
  return null;
}

/**
 * Read the key file. Returns the 32 key bytes in a buffer the caller must zero (`fill(0)`) when done.
 * Throws `K9O_INVALID_FIELD_VALUE` (context `{ flag }`) for a missing value, an unreadable file, a file that is not regular, one that group
 * or others can read, or contents that are not a 32-byte X25519 key.
 */
export function readJournalKeyFile(path: string | undefined, flag = "key-file"): Uint8Array {
  if (path === undefined || path === "true" || path.length === 0) throw bad(`--${flag} needs a file path.`, flag);
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch (e) {
    // The path is not echoed: someone may have typed the key itself where the path goes.
    throw bad(`Cannot read the key file (${(e as NodeJS.ErrnoException).code ?? "read error"}).`, flag);
  }
  let raw: Buffer | null = null;
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw bad(`${path} is not a regular file.`, flag);
    if (process.platform !== "win32" && (st.mode & 0o077) !== 0) {
      throw bad(`The key file ${path} is readable by group or others (mode ${(st.mode & 0o777).toString(8).padStart(4, "0")}). Restrict it to the owner: chmod 600 ${path}`, flag, { mode: (st.mode & 0o777).toString(8) });
    }
    if (st.size === 0 || st.size > MAX_BYTES) throw bad(`The key file ${path} is empty or larger than ${MAX_BYTES} bytes.`, flag);
    raw = Buffer.alloc(st.size);
    let off = 0;
    while (off < raw.length) {
      const n = readSync(fd, raw, off, raw.length - off, off);
      if (n === 0) break;
      off += n;
    }
    const key = parseKey(raw.subarray(0, off));
    if (key === null) throw bad(`The key file ${path} does not hold a 32-byte X25519 private key.`, flag);
    return new Uint8Array(key.buffer, key.byteOffset, key.length);
  } finally {
    raw?.fill(0);
    closeSync(fd);
  }
}
