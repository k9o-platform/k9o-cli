/**
 * Argument parser for the `k9o` CLI.
 *
 * Common flags + per-command flag conventions. Long-form
 * flags are canonical (`--project`, `--output`); short-form is permitted
 * for `-q` / `-v` / `-h` and for `-O` (`--org`), `-P` (`--project`) and `-p` (`--profile`).
 *
 * Returns:
 *   - `positional`: ordered list of non-flag arguments
 *   - `flags`: map of flag name → value (string for `--key value`; "true" for boolean flags)
 *   - `subcommand`: convenience accessor for `positional[0]` (the command verb)
 */

export type ParsedArgs = {
  positional: string[];
  flags: Record<string, string>;
  /** Every value of a LIST flag, in order, each kept whole (a value may contain a comma). Absent when no list flag was given. */
  lists?: Record<string, string[]>;
};

const SHORT_FLAGS: Record<string, string> = {
  q: "quiet",
  v: "verbose",
  h: "help",
  O: "org",
  P: "project",
  p: "profile",
};

/**
 * Boolean flags — those that take no value. If the next argument is
 * present, it's parsed as a positional, not consumed as the flag value.
 */
const BOOLEAN_FLAGS = new Set([
  "help",
  "quiet",
  "verbose",
  "no-color",
  "draft",
  "watch",
  "tail",
  // storage buckets and objects: switches that never take a value
  "upsert",
  "download",
  "stdin",
  // switches that never take a value
  "enable",
  "disable",
  "disabled",
  "yes",
  // writes and triggers: switches that never take a value
  "require-approval",
  "log-ok-invocations",
  "no-log-ok-invocations",
  "clear-filter",
  // datasets and rollups: switches that never take a value
  "dry-run",
  "non-personal",
  "no-header",
  "all",
  "json",
  // ext-dev run: a switch that takes no value
  "stub",
  // audit changes: also ask for each side's audit path
  "proof",
  // login: skip opening the browser
  "no-browser",
]);

/** Flags that may be given more than once; the values are joined with a comma. */
const REPEATABLE_FLAGS = new Set(["type"]);

/** Flags that may be given more than once and whose values are kept apart in `lists` (file paths can hold a comma). */
const LIST_FLAGS = new Set(["export"]);

export function parseArgs(argv: string[]): ParsedArgs {
  const positional: string[] = [];
  const flags: Record<string, string> = {};
  const lists: Record<string, string[]> = {};
  const addList = (k: string, v: string): void => {
    (lists[k] ??= []).push(v);
    flags[k] = v;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    // `--` ends the options: everything after it is positional, so a value that starts with "-" (a base64url key,
    // 1 in 64 of them) can still be given.
    if (a === "--") {
      positional.push(...argv.slice(i + 1));
      break;
    }
    let key: string | null = null;

    if (a.startsWith("--")) {
      key = a.slice(2);
    } else if (a.startsWith("-") && a.length === 2) {
      const short = a.slice(1);
      key = SHORT_FLAGS[short] ?? short;
    }

    if (key !== null) {
      // Handle `--key=value` form
      const eqIdx = key.indexOf("=");
      if (eqIdx !== -1) {
        const k = key.slice(0, eqIdx);
        const v = key.slice(eqIdx + 1);
        if (LIST_FLAGS.has(k)) addList(k, v);
        else flags[k] = v;
        continue;
      }
      // Boolean flag — don't consume next arg
      if (BOOLEAN_FLAGS.has(key)) {
        flags[key] = "true";
        continue;
      }
      const next = argv[i + 1];
      // A lone "-" is a value (stdin), not a flag.
      if (next !== undefined && (!next.startsWith("-") || next === "-")) {
        if (LIST_FLAGS.has(key)) addList(key, next);
        else flags[key] = REPEATABLE_FLAGS.has(key) && flags[key] !== undefined ? `${flags[key]},${next}` : next;
        i++;
      } else {
        flags[key] = "true";
      }
    } else {
      positional.push(a);
    }
  }
  return Object.keys(lists).length > 0 ? { positional, flags, lists } : { positional, flags };
}

/**
 * Validate that all required flags are present. Returns the missing ones
 * (empty array if all present).
 */
export function requireFlags(args: ParsedArgs, required: string[]): string[] {
  return required.filter((f) => args.flags[f] === undefined);
}
