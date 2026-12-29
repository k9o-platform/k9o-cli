/**
 * Developer bundle mode for `k9o function deploy`: one JavaScript file the Bun guest runs.
 *
 * `buildBundle` runs `bun build --target=bun --outfile <tmp>/bundle.js <entry>` into a fresh temp directory, reads the
 * one file back, and removes the directory whatever happens. Nothing is written anywhere else. `checkBundleBytes` is
 * the client-side form of the gateway's rule for a bundle: non-empty, UTF-8 text, at most 32 MiB.
 */

import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";

/** The gateway's cap for a bundle (`MAX_BUNDLE_BYTES`): 32 MiB. */
export const BUNDLE_MAX_BYTES = 32 * 1024 * 1024;

/** Entries `bun build` takes as source; the result is one bundle. */
export const BUNDLE_SOURCE_EXTENSIONS: ReadonlySet<string> = new Set([".ts", ".mts", ".cts", ".tsx", ".jsx"]);
/** Files that are already a bundle: uploaded as they are. */
export const BUNDLE_PREBUILT_EXTENSIONS: ReadonlySet<string> = new Set([".js", ".mjs", ".cjs"]);

export const BUNDLE_TMP_PREFIX = "k9o-bundle-";

export function extensionOf(file: string): string {
  const name = basename(file).toLowerCase();
  const i = name.lastIndexOf(".");
  return i <= 0 ? "" : name.slice(i);
}

/** A reason the bytes cannot be a bundle, or null when they can. */
export function checkBundleBytes(bytes: Uint8Array): string | null {
  if (bytes.byteLength === 0) return "the bundle is empty";
  if (bytes.byteLength > BUNDLE_MAX_BYTES) return `the bundle is ${bytes.byteLength} bytes; the limit is ${BUNDLE_MAX_BYTES} (32 MiB)`;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return "the bundle is not UTF-8 text";
  }
  return null;
}

export type BuildResult = { ok: true; bytes: Uint8Array } | { ok: false; reason: string };

/** `bun` itself when the CLI runs under Bun; otherwise (a standalone binary, node) `bun` from PATH. */
function bunBinary(): string {
  const exe = basename(process.execPath).toLowerCase();
  return exe === "bun" || exe === "bun.exe" ? process.execPath : "bun";
}

export function buildBundle(entry: string): BuildResult {
  const dir = mkdtempSync(join(tmpdir(), BUNDLE_TMP_PREFIX));
  try {
    const out = join(dir, "bundle.js");
    const r = spawnSync(bunBinary(), ["build", "--target=bun", "--outfile", out, resolve(entry)], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    if (r.error !== undefined) {
      const missing = (r.error as NodeJS.ErrnoException).code === "ENOENT";
      return { ok: false, reason: missing ? "Bun is not installed or not on PATH, and building a bundle needs `bun build`" : `could not run bun build: ${r.error.message}` };
    }
    if (r.status !== 0) {
      const detail = `${r.stderr ?? ""}${r.stdout ?? ""}`.trim();
      return { ok: false, reason: `bun build failed (exit ${r.status ?? "?"})${detail.length > 0 ? `:\n${detail}` : ""}` };
    }
    const files = readdirSync(dir);
    if (files.length !== 1 || files[0] !== "bundle.js") {
      return { ok: false, reason: `bun build wrote ${files.length} files; a bundle is ONE file (assets and native modules cannot ride in it; use --packaging image)` };
    }
    return { ok: true, bytes: readFileSync(out) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
