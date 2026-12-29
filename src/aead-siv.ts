/**
 * AES-256-GCM-SIV for `k9o audit changes`, from an installed `@k9o/kibo`.
 *
 * The CLI bundles `@k9o/core` (and with it the TypeScript of `@k9o/kibo`) into one file, but the Kibo core's WASM is vendored
 * only into the published `@k9o/kibo` package, so a journal in format 2 needs that package installed beside the CLI. It is an
 * optional dependency pinned to ONE exact version (`KIBO_EXACT_VERSION`, equal to the CLI's `optionalDependencies` entry
 * and checked by a test). It is found at run time, only when an answer holds a format-2 entry and a key file was given, and
 * it is refused unless its version equals the pin and its core exports `aead_siv_open` (Kibo core 2.16.7 or later). A refusal
 * says why; nothing falls back to another cipher. `openAuditChanges` still runs the RFC 8452 self-test on whatever function it
 * is given, so a core that answers wrongly is refused before it touches a row.
 */

import { loadAeadSivOpenFromPackage, type AeadSivOpen } from "@k9o/kibo";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

/** The one `@k9o/kibo` version the CLI accepts. Moves with the release commit, together with `optionalDependencies`. */
export const KIBO_EXACT_VERSION = "1.6.0";

export type AeadSivLoad = { ok: true; open: AeadSivOpen } | { ok: false; reason: string };

export interface AeadSivDeps {
  /** The directory of the installed `@k9o/kibo`, or null when it is not installed. */
  findKiboDir(): string | null;
  /** `version` from `<dir>/package.json`, or null when unreadable. */
  readVersion(dir: string): string | null;
  load(dir: string): Promise<AeadSivOpen>;
}

export function defaultDeps(fromUrl: string = import.meta.url): AeadSivDeps {
  return {
    findKiboDir() {
      try {
        // The specifier is a variable so a bundler leaves it to run time: the CLI must not inline this lookup.
        const spec = "@k9o/kibo";
        const entry = createRequire(fromUrl).resolve(spec);
        let dir = dirname(entry);
        for (let i = 0; i < 6; i++) {
          try {
            if ((JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { name?: unknown }).name === spec) return dir;
          } catch { /* keep walking up */ }
          dir = dirname(dir);
        }
        return null;
      } catch {
        return null;
      }
    },
    readVersion(dir) {
      try {
        const v = (JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { version?: unknown }).version;
        return typeof v === "string" ? v : null;
      } catch {
        return null;
      }
    },
    load: (dir) => loadAeadSivOpenFromPackage(dir),
  };
}

export async function loadInstalledAeadSiv(deps: AeadSivDeps = defaultDeps()): Promise<AeadSivLoad> {
  const dir = deps.findKiboDir();
  if (dir === null) return { ok: false, reason: `@k9o/kibo ${KIBO_EXACT_VERSION} is not installed beside the CLI. Install it with: npm install -g @k9o/kibo@${KIBO_EXACT_VERSION}` };
  const version = deps.readVersion(dir);
  if (version !== KIBO_EXACT_VERSION) {
    return { ok: false, reason: `the installed @k9o/kibo is ${version ?? "of unknown version"}; this CLI accepts only ${KIBO_EXACT_VERSION}. Install it with: npm install -g @k9o/kibo@${KIBO_EXACT_VERSION}` };
  }
  try {
    return { ok: true, open: await deps.load(dir) };
  } catch (e) {
    // The refusals of the loader are fixed texts (a missing core, an older core); nothing here can carry a key.
    return { ok: false, reason: e instanceof Error ? e.message : "the Kibo core could not be loaded" };
  }
}
