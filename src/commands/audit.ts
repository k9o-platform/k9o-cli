/**
 * `k9o audit` subcommands.
 *
 * Wire to `client.audit.*` (GET /@{project}/audit-log). The route filters by
 * event type, actor and time window (after / before) and pages by cursor; it
 * cannot filter by target.
 *
 *   - `tail`   — follows the audit log live, one event per line, until interrupted
 *   - `replay` — one page of events after a known event or a position, from the audit log in order
 *   - `recent` — events from the last N minutes, fetched once
 *   - `query`  — historical events with the filter set
 *   - `export` — writes every matching event to an NDJSON file
 *   - `changes` — what one write changed, field by field (the change journal); sealed values open with a key file
 *   - `journal` — the change journal's settings: `settings`, `set-retention`, `register-key`
 */

import { KError, deriveJournalPublicKey, openAuditChanges, type AuditChanges, type AuditActorKind, type AuditEvent, type AuditOutcome, type AuditReplayPage, type AuditTailEvent, type OpenedAuditChanges, type OpenedSide } from "@k9o/core";
import { readFileSync, writeFileSync } from "node:fs";
import type { ParsedArgs } from "../args.ts";
import { clientFromProfile } from "./auth.ts";
import { emitSuccess, emitError, resolveOutputFormat as resolveFormat, type OutputFormat } from "../output.ts";
import { EXIT_GENERIC, EXIT_SUCCESS, EXIT_USAGE, exitCodeForError } from "../exit-codes.ts";
import { intFlag, usageError, valueFlag } from "./json-flag.ts";
import { readJournalKeyFile } from "../journal-key.ts";
import { loadInstalledAeadSiv, type AeadSivLoad } from "../aead-siv.ts";
import type { AeadSivOpen } from "@k9o/kibo";
import { refuseProofCmdForPerson, runStepUpCommand, stepUpRequired } from "./keys.ts";

function printAuditHelp(): void {
  process.stdout.write(`
k9o audit — query and export project audit events

USAGE
  k9o audit <subcommand> [args...] [flags...]

SUBCOMMANDS
  tail [--type <event type>]... [--json]
                                Follow the audit log live, one event per line, until interrupted
                                (Ctrl-C). Repeat --type (or comma-separate) to keep only those
                                event types. Each event has auditEventId, type, actorType,
                                occurredAt and outcome, plus eventId (the stream frame's id); read
                                the full row with query. Each event prints once. With --json
                                (or --output json) each line is one JSON object. Needs the
                                org-owner, org-admin, project-admin or project-auditor role; an
                                extension cannot tail.
  replay [--after-audit-event-id <evt_...> | --from-sequence <N>] [--limit <1-10000>]
                                Read one page of events in order, after a known event or from a
                                position in the audit log (warden.checkpoint events included).
                                Prints the page: events, nextCursor, hasMore. Page on with
                                --after-audit-event-id set to the last event while hasMore is true.
                                Needs the audit log's access.
  recent                        Events from the last N minutes, fetched once
                                 (--since-minutes, default 5; --limit). Run it again to see newer events.
  query                         Query historical events
                                 --event-type <type>  --actor <actorId>
                                 --actor-kind <kind>  --outcome <ok|fail|denied>
                                 --target-kind <kind> --target-id <id>
                                 --after <ISO time>   --before <ISO time>
                                 --limit <1-200>      --cursor <cursor>
  export <file>                 Write all matching events to an NDJSON file
                                 (same filters as query; pages through the results)
  changes <event-id> [--proof] [--record-id <id> [--collection <name>]] [--key-file <path>] [--json]
                                What one write changed, field by field: the old and new value of
                                each audited column (an event id from query, type
                                data.write.access.*). Needs a person's operator session with the
                                audit:read permission (project-admin, project-auditor, org-admin or
                                org-owner) and read access to the collection; extension, agent and
                                service tokens are refused. Every call is itself audited.
                                --record-id asks for one record of the event; with it, --collection names
                                its collection (for an event that wrote the same id in two collections).
                                --proof also asks for each side's audit path to the transaction root
                                (always asked for, and required, when --key-file is given).
                                A project that holds its own key (BYOK or HYOK) answers sealed: with no
                                key the values show as sealed. With --key-file <path> (your X25519
                                private key: 32 raw bytes, hex, base64 or an unencrypted PKCS#8 PEM,
                                readable by you only, chmod 600) the CLI opens each value on your
                                machine and checks it against its commitment and its path to the answer's
                                root (the root is not yet checked against the audit chain). A value that does not check shows as failed, never as the
                                value, and the command exits 1. The key is never accepted as an
                                argument or an environment variable, and is never sent or printed.
                                There is no OS keystore support: only --key-file.
  journal settings              Show the change journal's retention, custody and registered key
  journal set-retention <days|never> [--step-up-proof-cmd '<command>']
                                Keep journal values for 1 to 36500 days, or "never" (until deleted).
                                Lowering it needs a fresh MFA step-up (as keys rotate); raising it does not.
                                Needs project-admin.
  journal register-key (<public-key> | --public-key <public-key> | --key-file <path>) [--step-up-proof-cmd '<command>']
                                Register or replace the tenant journal key of a BYOK or HYOK project:
                                the 32-byte X25519 PUBLIC key as base64url, or --key-file to derive it
                                from your private key file (the private key is not sent). Always needs a
                                fresh MFA step-up. Needs project-admin.
                                A key that starts with "--" is read as a flag: give it as
                                --public-key=<key> (the = keeps the dashes), after a "--", or on stdin
                                (pass - as the key, or --public-key -).
`.trim() + "\n");
}

/** `--json` is the short form of `--output json`. */
function resolveOutputFormat(flags: Record<string, string>): OutputFormat {
  return flags["json"] === "true" ? "json" : resolveFormat(flags);
}

export async function dispatchAudit(args: ParsedArgs): Promise<number> {
  const sub = args.positional[1];
  const format = resolveOutputFormat(args.flags);
  if (sub === undefined || args.flags["help"] === "true") {
    printAuditHelp();
    return sub === undefined ? EXIT_USAGE : EXIT_SUCCESS;
  }
  try {
    if (sub === "tail") return await cmdAuditTail(args);
    if (sub === "replay") return await cmdAuditReplay(args);
    if (sub === "recent") return await cmdAuditRecent(args);
    if (sub === "query") return await cmdAuditQuery(args);
    if (sub === "export") return await cmdAuditExport(args);
    if (sub === "changes") return await cmdAuditChanges(args);
    if (sub === "journal") return await cmdAuditJournal(args);
    emitError(format, new KError({
      code: "K9O_INVALID_FIELD_VALUE",
      message: `unknown audit subcommand "${sub}"`,
      context: { sub },
      recommendation: "Valid: tail | replay | recent | query | export | changes | journal",
    }));
    return EXIT_USAGE;
  } catch (e) {
    if (sub === "journal" && e instanceof KError && e.code === "K9O_STEP_UP_REQUIRED") {
      const verb = args.positional[2];
      return stepUpRequired(format, e, verb === "register-key" ? "Registering the journal key" : "Lowering the journal retention", `k9o audit journal ${verb ?? ""}`.trim(), args.flags["step-up-proof-cmd"] !== undefined, false);
    }
    emitError(format, e);
    return exitCodeForError(e);
  }
}

function renderEvent(e: AuditEvent): string {
  return `  ${e.ts}  ${e.type.padEnd(40)}  actor=${e.actorId ?? "-"}  target=${e.targetKind ?? "-"}:${e.targetId ?? "-"}`;
}

function tailLine(format: OutputFormat, e: AuditTailEvent): string {
  if (format === "json") return JSON.stringify(e);
  return `${e.occurredAt}  ${e.type.padEnd(40)}  actor=${e.actorType || "-"}  outcome=${e.outcome || "-"}  ${e.auditEventId}${e.eventId !== undefined ? `  frame=${e.eventId}` : ""}`;
}

async function cmdAuditTail(args: ParsedArgs): Promise<number> {
  const format = resolveOutputFormat(args.flags);
  const rawTypes = args.flags["type"];
  if (rawTypes === "true") {
    emitError(format, new KError({ code: "K9O_INVALID_FIELD_VALUE", message: "--type needs a value", context: {}, recommendation: "e.g. --type data.write.access.insert" }));
    return EXIT_USAGE;
  }
  const types = rawTypes === undefined ? [] : rawTypes.split(",").map((t) => t.trim()).filter((t) => t.length > 0);
  for (const t of types) {
    if (t.includes("*") || /\s/.test(t)) {
      emitError(format, new KError({ code: "K9O_INVALID_FIELD_VALUE", message: `invalid --type "${t}"`, context: {}, recommendation: "Use an audit event type such as data.write.access.insert (no wildcards)" }));
      return EXIT_USAGE;
    }
  }
  const { client } = clientFromProfile(args, { requireProject: true });
  const stop = new AbortController();
  const onSignal = () => stop.abort();
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  const feed = client.audit.tail({ ...(types.length > 0 ? { types } : {}), signal: stop.signal });
  try {
    for await (const event of feed) process.stdout.write(tailLine(format, event) + "\n");
  } finally {
    feed.close();
    stop.abort();
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
  }
  return EXIT_SUCCESS;
}

async function cmdAuditReplay(args: ParsedArgs): Promise<number> {
  const format = resolveOutputFormat(args.flags);
  const after = valueFlag(args, "after-audit-event-id");
  if (typeof after === "object") return usageError(format, after.error);
  const seq = valueFlag(args, "from-sequence");
  if (typeof seq === "object") return usageError(format, seq.error);
  if (after === undefined && seq === undefined) {
    return usageError(format, "k9o audit replay needs --after-audit-event-id or --from-sequence", "k9o audit replay --from-sequence 0 --limit 50");
  }
  if (after !== undefined && seq !== undefined) return usageError(format, "use only one of --after-audit-event-id and --from-sequence");
  if (after !== undefined && !/^evt_[0-9A-Za-z]{1,40}$/.test(after)) return usageError(format, "--after-audit-event-id must look like evt_ followed by letters and digits");
  if (seq !== undefined && !/^\d+$/.test(seq)) return usageError(format, "--from-sequence must be a whole number, 0 or more");
  const limit = intFlag(args, "limit", 1, 10_000);
  if (typeof limit === "string") return usageError(format, limit);
  const { client } = clientFromProfile(args, { requireProject: true });
  const envelope = await client.audit.replay({
    ...(after !== undefined ? { afterAuditEventId: after } : {}),
    ...(seq !== undefined ? { fromSequence: seq } : {}),
    ...(limit !== undefined ? { limit } : {}),
  });
  emitSuccess(format, envelope, (p: AuditReplayPage) => {
    const head = `${p.events.length} event(s), hasMore=${p.hasMore}, nextCursor=${p.nextCursor === null ? "-" : String(p.nextCursor)}`;
    return [head, ...p.events.map((e) => `${e.sequence ?? "-"}  ${tailLine("human", e)}`)].join("\n");
  });
  return EXIT_SUCCESS;
}

async function cmdAuditRecent(args: ParsedArgs): Promise<number> {
  const format = resolveOutputFormat(args.flags);
  const { client } = clientFromProfile(args);
  const sinceMinutes = args.flags["since-minutes"] !== undefined ? parseInt(args.flags["since-minutes"]!, 10) : 5;
  const limit = args.flags["limit"] !== undefined ? parseInt(args.flags["limit"]!, 10) : 100;
  const after = new Date(Date.now() - sinceMinutes * 60_000).toISOString();
  const envelope = await client.audit.query({ after, limit });
  emitSuccess(format, envelope, (events) => {
    if (events.length === 0) return `No audit events in the last ${sinceMinutes} minute(s).`;
    return [`${events.length} event(s) in the last ${sinceMinutes} minute(s):`, ...events.map(renderEvent)].join("\n");
  });
  return EXIT_SUCCESS;
}

type AuditFlags = {
  type?: string | undefined; actorId?: string | undefined;
  actorKind?: AuditActorKind | undefined; outcome?: AuditOutcome | undefined;
  targetKind?: string | undefined; targetId?: string | undefined;
  after?: string | undefined; before?: string | undefined;
  limit?: number | undefined; cursor?: string | undefined;
};

/** Map flags to the route's filters. `--type`, `--since` and `--until` are older spellings of `--event-type`, `--after` and `--before`. */
function parseAuditQueryFlags(args: ParsedArgs): AuditFlags {
  return {
    type: args.flags["event-type"] ?? args.flags["type"],
    actorId: args.flags["actor"],
    actorKind: args.flags["actor-kind"] as AuditActorKind | undefined,
    outcome: args.flags["outcome"] as AuditOutcome | undefined,
    targetKind: args.flags["target-kind"],
    targetId: args.flags["target-id"],
    after: args.flags["after"] ?? args.flags["since"],
    before: args.flags["before"] ?? args.flags["until"],
    limit: args.flags["limit"] !== undefined ? parseInt(args.flags["limit"]!, 10) : undefined,
    cursor: args.flags["cursor"],
  };
}

async function cmdAuditQuery(args: ParsedArgs): Promise<number> {
  const format = resolveOutputFormat(args.flags);
  const { client } = clientFromProfile(args);
  const envelope = await client.audit.query(parseAuditQueryFlags(args));
  emitSuccess(format, envelope, (events) => {
    if (events.length === 0) return "No matching audit events.";
    return [`${events.length} event(s):`, ...events.map(renderEvent)].join("\n");
  });
  return EXIT_SUCCESS;
}

async function cmdAuditExport(args: ParsedArgs): Promise<number> {
  const format = resolveOutputFormat(args.flags);
  const outFile = args.flags["out"] ?? args.positional[2];
  if (outFile === undefined) {
    emitError(format, new KError({
      code: "K9O_INVALID_FIELD_VALUE",
      message: "k9o audit export requires --out <file> (or positional path)",
      context: {},
      recommendation: "k9o audit export events.ndjson --after 2026-01-01T00:00:00Z",
    }));
    return EXIT_USAGE;
  }
  const { client } = clientFromProfile(args);
  const filters = parseAuditQueryFlags(args);
  // Page through every matching event (the route returns at most 200 a page).
  // --limit, when given, caps the total written.
  const cap = filters.limit;
  const events: AuditEvent[] = [];
  let cursor = filters.cursor;
  for (;;) {
    const pageSize = cap !== undefined ? Math.min(200, cap - events.length) : 200;
    const envelope = await client.audit.query({ ...filters, limit: pageSize, cursor });
    events.push(...envelope.data);
    const next = (envelope.meta["cursor"] as { next?: string | null } | undefined)?.next ?? null;
    if (next === null || envelope.data.length === 0 || (cap !== undefined && events.length >= cap)) break;
    cursor = next;
  }
  // One event per line: NDJSON.
  const lines = events.map((e) => JSON.stringify(e)).join("\n") + (events.length > 0 ? "\n" : "");
  writeFileSync(outFile, lines, "utf8");
  emitSuccess(format, {
    data: { file: outFile, count: events.length },
    meta: {},
  }, (d) => `Wrote ${d.count} audit events to ${d.file} (NDJSON format).`);
  return EXIT_SUCCESS;
}

// --- change journal ---------------------------------------------------------------------------------------------------

/** Flags every command takes (output, profile and sign-in selection). */
const GLOBAL_FLAGS = [
  "help", "output", "quiet", "verbose", "no-color", "profile", "project", "org", "base-url", "credentials-file",
  "workload-key", "workload-id", "workload-tag", "oidc-token-file", "oidc-audience",
];

/**
 * A verb takes the global flags and its own, nothing else. A refused flag is named (cut short), never its value, so a key typed on
 * the command line is not echoed; a flag that looks like a key flag is told the key is read from --key-file only.
 */
/** Test seam for reading the public key from stdin. Unset outside tests. */
export const journalKeyRuntime: { readStdin?: (() => string) | undefined } = {};

/**
 * A 43-character base64url value that begins with "--" parses as a flag named by its other 41 characters. Name the
 * fix without echoing the value.
 */
function refuseKeyShapedFlag(format: OutputFormat, args: ParsedArgs): number | null {
  for (const f of Object.keys(args.flags)) {
    if (!/^[A-Za-z0-9_-]{41}$/.test(f)) continue;
    return usageError(
      format,
      "an argument that starts with -- was read as a flag, and it is the length of a public key (43 characters). If it is the public key, give it as --public-key=<key> (the = keeps the leading dashes), after a -- (k9o audit journal register-key -- <key>), or on stdin with -.",
      "k9o audit journal register-key --public-key=<key>",
    );
  }
  return null;
}

function refuseUnknownFlags(format: OutputFormat, args: ParsedArgs, own: string[]): number | null {
  for (const f of Object.keys(args.flags)) {
    if (GLOBAL_FLAGS.includes(f) || own.includes(f)) continue;
    const shown = f.length > 32 ? `${f.slice(0, 32)}...` : f;
    if (f === "keystore") return usageError(format, "--keystore is not available: this CLI has no keystore support. Read the key from a file with --key-file <path>.", "k9o audit changes <event-id> --key-file ./journal.key");
    if (/key|secret|private|seed/i.test(f)) {
      return usageError(format, `--${shown} is not accepted: a journal key is never taken from the command line or the environment. Put it in a file readable by you only (chmod 600) and pass --key-file <path>.`, "k9o audit changes <event-id> --key-file ./journal.key");
    }
    return usageError(format, `--${shown} is not accepted here`, "k9o audit --help");
  }
  return null;
}

type ShownSide = { state: string; value?: { kind: string; text: string | null }; verified?: boolean; inclusion?: string; reason?: string; leaf?: unknown; proof?: unknown };

/** A platform-custody value the gateway did not verify is a failure, never shown as the value. */
function plainSide(side: AuditChanges["fields"][number]["old"]): ShownSide | null {
  if (side === null || side === undefined) return null;
  if (side.state === "value" && (side.verified !== true || side.value === undefined)) {
    return { state: "failed", reason: "server_unverified", ...(side.leaf !== undefined ? { leaf: side.leaf } : {}) };
  }
  return side as ShownSide;
}

function countFailed(fields: Array<{ old: ShownSide | OpenedSide | null; new: ShownSide | OpenedSide | null }>): number {
  let n = 0;
  for (const f of fields) for (const s of [f.old, f.new]) if (s !== null && (s.state === "failed" || s.state === "unavailable")) n++;
  return n;
}

function showValue(v: { kind: string; text: string | null }): string {
  return v.text === null ? "NULL" : `${JSON.stringify(v.text)}${v.kind === "string" ? "" : ` (${v.kind})`}`;
}

/** The legend line for each tag that needs one, printed once under the values for the tags that appear. */
const LEGEND: Array<[string, string]> = [
  ["verified", "opened here and checked up to the root named in the answer; that root is not yet checked against the audit chain"],
  ["vouched", "the gateway checked it; this command did not"],
  ["sealed", "pass --key-file to open it"],
];
const TAG_WIDTH = "[verified]".length;

/** One side as a tag and the text that follows `old`/`new`. A value is never shown unless its tag is verified or vouched. */
function sideRow(s: ShownSide | OpenedSide): { tag: string; text: string } {
  const checked = s.inclusion === "answer_root" ? "verified" : "vouched";
  switch (s.state) {
    case "value": return { tag: checked, text: s.value !== undefined ? showValue(s.value) : "?" };
    case "committed": return { tag: checked, text: "hashed" };
    case "erased": return { tag: "erased", text: "" };
    case "unavailable": return { tag: "failed", text: "server_unavailable" };
    case "sealed": return { tag: "sealed", text: "" };
    case "failed": return { tag: "failed", text: s.reason ?? "" };
    default: return { tag: "failed", text: `unknown state ${String(s.state)}` };
  }
}

function renderChanges(d: { eventId: string; collection: string; recordId: string; op: string; captured: boolean; custody: string; root: { rootEventId: string; leafCount: number } | null; fields: Array<{ field: string; mode: string; subject: string | null; old: ShownSide | OpenedSide | null; new: ShownSide | OpenedSide | null }> }): string {
  const out = [`${d.eventId}: ${d.op} on ${d.collection}/${d.recordId}  (custody: ${d.custody})`];
  out.push(d.root === null ? "Root: none (no leaves)" : `Root: ${d.root.rootEventId}, ${d.root.leafCount} leaf(s)`);
  if (!d.captured) out.push("Written outside the gateway: only the changed column names are recorded.");
  if (d.fields.length === 0) out.push("No changed fields.");
  const used = new Set<string>();
  const width = Math.max(0, ...d.fields.map((f) => f.field.length));
  const side = (label: string, x: ShownSide | OpenedSide): string => {
    const r = sideRow(x);
    used.add(r.tag);
    return `  ${`[${r.tag}]`.padEnd(TAG_WIDTH)}  ${label}  ${r.text}`.trimEnd();
  };
  for (const f of d.fields) {
    out.push(`${f.field.padEnd(width)} (${f.mode})${f.subject !== null ? `  subject: ${f.subject}` : ""}`);
    if (f.old === null && f.new === null) out.push("  changed");
    if (f.old !== null) out.push(side("old", f.old));
    if (f.new !== null) out.push(side("new", f.new));
  }
  const legend = LEGEND.filter(([tag]) => used.has(tag)).map(([tag, text]) => `  ${tag}: ${text}`);
  if (legend.length > 0) out.push("Tags:", ...legend);
  return out.join("\n");
}

/** Why format 2 could not be opened in this run, for the note printed after the values. */
let aeadSivNote: string | null = null;
let aeadSivLoader: () => Promise<AeadSivLoad> = () => loadInstalledAeadSiv();
/** Test seam: replaces the lookup of the installed `@k9o/kibo`. */
export function setAeadSivLoaderForTest(fn: (() => Promise<AeadSivLoad>) | null): void {
  aeadSivLoader = fn ?? (() => loadInstalledAeadSiv());
}

async function cmdAuditChanges(args: ParsedArgs): Promise<number> {
  const format = resolveOutputFormat(args.flags);
  const refused = refuseUnknownFlags(format, args, ["proof", "key-file", "json", "record-id", "collection"]);
  if (refused !== null) return refused;
  if (args.positional.length > 3) return usageError(format, "k9o audit changes takes one event id; nothing else is accepted as an argument", "k9o audit changes evt_... --key-file ./journal.key");
  const eventId = args.positional[2];
  if (eventId === undefined) return usageError(format, "k9o audit changes needs an event id", "k9o audit changes evt_01HZX3 --proof");
  if (!/^evt_[0-9A-Za-z]{1,40}$/.test(eventId)) return usageError(format, "the event id must look like evt_ followed by letters and digits");
  const proof = args.flags["proof"] === "true";
  const recordId = args.flags["record-id"];
  const collection = args.flags["collection"];
  if (recordId === "true" || collection === "true") return usageError(format, "--record-id and --collection each take a value");
  if (collection !== undefined && recordId === undefined) return usageError(format, "--collection needs --record-id", "k9o audit changes evt_01HZX3 --record-id n1 --collection notes");
  // Read the key first: a refused key file stops here, before anything is sent.
  const key = args.flags["key-file"] !== undefined ? readJournalKeyFile(args.flags["key-file"]) : undefined;
  try {
    const { client } = clientFromProfile(args, { requireProject: true });
    // With a key the path is always asked for: an opened value with no path to a root proves nothing, and the opener requires it.
    const envelope = await client.audit.changes(eventId, { proof: proof || key !== undefined, ...(recordId !== undefined ? { recordId } : {}), ...(collection !== undefined ? { collection } : {}) });
    const d = envelope.data;
    if (d.eventId !== eventId) {
      throw new KError({ code: "K9O_INVALID_FIELD_VALUE", message: "the gateway answered for another event than the one asked for", context: {}, recommendation: null });
    }
    let shown: Parameters<typeof renderChanges>[0];
    let payload: unknown;
    if (d.custody === "customer_key" && key !== undefined) {
      // The cipher is looked up only when the answer holds a format-2 entry: format 1 and every other command never touch it.
      let aeadSivOpen: AeadSivOpen | undefined;
      aeadSivNote = null;
      if (d.sealed?.some((r) => r.format === 2) === true) {
        const loaded = await aeadSivLoader();
        if (loaded.ok) aeadSivOpen = loaded.open;
        else aeadSivNote = loaded.reason;
      }
      const opened: OpenedAuditChanges = await openAuditChanges(envelope, key, { expectedEventId: eventId, requireProof: true, ...(aeadSivOpen !== undefined ? { aeadSivOpen } : {}) });
      shown = opened;
      payload = opened;
    } else {
      const fields = d.fields.map((f) => ({ field: f.field, mode: f.mode as string, subject: f.subject, old: plainSide(f.old), new: plainSide(f.new) }));
      shown = { ...d, fields };
      payload = { ...d, fields };
      if (key !== undefined) process.stderr.write("note: this project's journal is not sealed to a tenant key; the key file was not used.\n");
    }
    emitSuccess(format, { data: payload, meta: envelope.meta }, () => renderChanges(shown));
    const failed = countFailed(shown.fields);
    if (JSON.stringify(shown.fields).includes('"aead_siv_unavailable"')) {
      process.stderr.write(`note: this answer is sealed in journal format 2 (AES-256-GCM-SIV) and those values could not be opened here: ${aeadSivNote ?? "the cipher is unavailable"}. Format-1 rows still open.\n`);
    }
    if (failed > 0) {
      process.stderr.write(`${failed} value(s) failed verification or could not be read and are not shown.\n`);
      return EXIT_GENERIC;
    }
    return EXIT_SUCCESS;
  } finally {
    key?.fill(0);
  }
}

async function cmdAuditJournal(args: ParsedArgs): Promise<number> {
  const format = resolveOutputFormat(args.flags);
  const verb = args.positional[2];
  if (verb === "settings") {
    const refused = refuseUnknownFlags(format, args, ["json"]);
    if (refused !== null) return refused;
    const { client } = clientFromProfile(args, { requireProject: true });
    const envelope = await client.audit.journalSettings();
    emitSuccess(format, envelope, (s) => [
      `Retention: ${s.retentionDays === null ? "kept until deleted" : `${s.retentionDays} day(s)`}`,
      `Custody: ${s.custody}`,
      `Customer key: ${s.customerKey === null ? "none" : `${s.customerKey.keyId} (registered ${s.customerKey.registeredAt})`}`,
    ].join("\n"));
    return EXIT_SUCCESS;
  }
  if (verb === "set-retention") {
    const refused = refuseUnknownFlags(format, args, ["json", "step-up-proof-cmd"]);
    if (refused !== null) return refused;
    const raw = args.positional[2 + 1];
    if (raw === undefined || args.positional.length > 4) return usageError(format, "k9o audit journal set-retention needs one value: a number of days (1 to 36500) or never", "k9o audit journal set-retention 365");
    let days: number | null;
    if (raw === "never") days = null;
    else if (/^\d+$/.test(raw) && Number(raw) >= 1 && Number(raw) <= 36500) days = Number(raw);
    else return usageError(format, "the retention must be a whole number of days from 1 to 36500, or never", "k9o audit journal set-retention 365");
    const cmd = args.flags["step-up-proof-cmd"];
    if (cmd !== undefined) {
      if (cmd === "true") return usageError(format, "--step-up-proof-cmd needs a command");
      const refusedCmd = refuseProofCmdForPerson(format);
      if (refusedCmd !== null) return refusedCmd;
    }
    const { client } = clientFromProfile(args, { requireProject: true });
    const envelope = await client.audit.setJournalRetention(days, cmd !== undefined ? { stepUp: runStepUpCommand(cmd) } : {});
    emitSuccess(format, envelope, (s) => `Retention is now ${s.retentionDays === null ? "kept until deleted" : `${s.retentionDays} day(s)`}.`);
    return EXIT_SUCCESS;
  }
  if (verb === "register-key") {
    const keyShaped = refuseKeyShapedFlag(format, args);
    if (keyShaped !== null) return keyShaped;
    const refused = refuseUnknownFlags(format, args, ["json", "key-file", "public-key", "step-up-proof-cmd"]);
    if (refused !== null) return refused;
    if (args.positional.length > 4) return usageError(format, "k9o audit journal register-key takes the public key only");
    const flagKey = args.flags["public-key"];
    if (flagKey === "true") return usageError(format, "--public-key needs a value: --public-key=<key>, or - for stdin", "k9o audit journal register-key --public-key=<key>");
    if (flagKey !== undefined && args.positional[3] !== undefined) return usageError(format, "give the public key once: as an argument or as --public-key, not both");
    let given = flagKey ?? args.positional[3];
    const file = args.flags["key-file"];
    if ((given === undefined) === (file === undefined)) return usageError(format, "give the PUBLIC key as an argument, as --public-key=<key>, or on stdin with -; or --key-file to derive it from your private key file; one of the two", "k9o audit journal register-key --key-file ./journal.key");
    if (given === "-") {
      let text: string;
      try {
        text = (journalKeyRuntime.readStdin ?? (() => readFileSync(0, "utf8")))();
      } catch {
        return usageError(format, "could not read the public key from stdin");
      }
      given = text.trim();
      if (given.length === 0) return usageError(format, "stdin held no public key");
    }
    const cmd = args.flags["step-up-proof-cmd"];
    if (cmd !== undefined) {
      if (cmd === "true") return usageError(format, "--step-up-proof-cmd needs a command");
      const refusedCmd = refuseProofCmdForPerson(format);
      if (refusedCmd !== null) return refusedCmd;
    }
    let publicKey: string;
    if (file !== undefined) {
      const sk = readJournalKeyFile(file);
      try {
        publicKey = Buffer.from((await deriveJournalPublicKey(sk)).publicKey).toString("base64url");
      } finally {
        sk.fill(0);
      }
    } else {
      publicKey = given!;
    }
    const { client } = clientFromProfile(args, { requireProject: true });
    const envelope = await client.audit.registerJournalKey(publicKey, cmd !== undefined ? { stepUp: runStepUpCommand(cmd) } : {});
    emitSuccess(format, envelope, (r) => `Registered journal key ${r.keyId} at ${r.registeredAt}.`);
    return EXIT_SUCCESS;
  }
  return usageError(format, verb === undefined ? "k9o audit journal needs a verb" : `unknown journal verb "${verb.length > 32 ? `${verb.slice(0, 32)}...` : verb}"`, "Valid: settings | set-retention | register-key");
}
