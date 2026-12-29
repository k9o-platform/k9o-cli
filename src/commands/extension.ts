/**
 * Extension lifecycle on a project: list / enable / disable / config, and the extension's own reads.
 *
 * list, enable and disable call the gateway's per-project `extensions-admin` routes through `@k9o/core`'s request
 * layer (the SDK has no typed methods for them):
 *
 *   list     GET    /@{project}/extensions-admin
 *   enable   POST   /@{project}/extensions-admin/{slug}/enable
 *   disable  DELETE /@{project}/extensions-admin/{slug}/disable
 *
 * The install settings and the extension's own reads go through `client.extensions.*`:
 *
 *   config <slug>                  installConfig.list            (each declared setting's effective value)
 *   config <slug> --set <json>     installConfig.list + .set     (`{ expected_revision, values }`, all or nothing)
 *   config <slug> <key>            installConfig.get
 *   config <slug> <key> --value <json>  installConfig.get + .setKey (`{ expected_revision, value }`)
 *   own-config <slug>              readConfig                    (the extension's own plugin token)
 *   erasure-matches <slug> <id>    erasure.matches               (the plugin token sent with the delivery)
 *
 * A write names the revision it read: by default the command reads it first; `--expected-revision <n>` sends the
 * revision you name instead. A concurrent change gets 409 `K9O_STATE_CONFLICT` and nothing is written.
 */

import { KError, type InstallSettings } from "@k9o/core";
import { request } from "@k9o/core/http";
import type { ParsedArgs } from "../args.ts";
import { clientFromProfile } from "./auth.ts";
import { emitSuccess, emitError, resolveOutputFormat } from "../output.ts";
import { EXIT_SUCCESS, EXIT_USAGE, exitCodeForError } from "../exit-codes.ts";
import { DISABLED_EXTENSION, ENABLED_EXTENSION, INSTALLED_EXTENSION, fromGateway, type Fields, type WireInstalledExtension } from "../wire.ts";

export async function dispatchExtension(args: ParsedArgs): Promise<number> {
  const sub = args.positional[1];
  const format = resolveOutputFormat(args.flags);
  if (sub === undefined) {
    emitError(format, new KError({
      code: "K9O_INVALID_FIELD_VALUE",
      message: "k9o extension requires a subcommand: list | enable | disable | config | own-config | erasure-matches",
      context: {},
      recommendation: "k9o extension list",
    }));
    return EXIT_USAGE;
  }
  try {
    if (sub === "list") return await cmdExtensionList(args);
    if (sub === "enable") return await cmdExtensionEnable(args);
    if (sub === "disable") return await cmdExtensionDisable(args);
    if (sub === "config") return await cmdExtensionConfig(args);
    if (sub === "own-config") return await cmdExtensionOwnConfig(args);
    if (sub === "erasure-matches") return await cmdExtensionErasureMatches(args);
    emitError(format, new KError({ code: "K9O_INVALID_FIELD_VALUE", message: `unknown extension subcommand "${sub}"`, context: { sub }, recommendation: "Valid: list | enable | disable | config | own-config | erasure-matches" }));
    return EXIT_USAGE;
  } catch (e) {
    emitError(format, e);
    return exitCodeForError(e);
  }
}

/**
 * The bound client config. The gateway extensions-admin endpoints are
 * member-plane (`/@<projectSlug>/extensions-admin/...`).
 */
function getBoundConfig(args: ParsedArgs) {
  const { client } = clientFromProfile(args);
  return client.config;
}

/** An extensions-admin call; the answer's snake_case names become the CLI's. */
async function rawRequest<T>(args: ParsedArgs, method: "GET" | "POST" | "DELETE", path: string, shape: Fields): Promise<{ data: T; meta: Record<string, unknown> }> {
  const env = await request<unknown>(getBoundConfig(args), { method, path });
  return { ...env, data: fromGateway<T>(shape, env.data) };
}

function needProject(format: ReturnType<typeof resolveOutputFormat>, projectSlug: string | undefined, verb: string): string | null {
  if (projectSlug !== undefined) return projectSlug;
  emitError(format, new KError({
    code: "K9O_MISSING_PROJECT_CONTEXT",
    message: `k9o ext-admin ${verb} requires an active project`,
    context: {},
    recommendation: "k9o project set-active <slug>   (or pass --project <slug>)",
  }));
  return null;
}

export async function cmdExtensionList(args: ParsedArgs): Promise<number> {
  const format = resolveOutputFormat(args.flags);
  const project = needProject(format, getBoundConfig(args).projectSlug, "list");
  if (project === null) return EXIT_USAGE;
  const env = await rawRequest<ReadonlyArray<WireInstalledExtension>>(args, "GET", `/@${project}/extensions-admin`, INSTALLED_EXTENSION);
  emitSuccess(format, env, (rows) => {
    if (rows.length === 0) return "No extensions installed on this project.";
    return ["Installed extensions:", ...rows.map((e) =>
      `  ${e.extensionSlug.padEnd(30)}  ${e.status.padEnd(9)}  v${e.manifestVersion}${e.updateAvailable ? `  (update available: v${e.latestVersion})` : ""}`,
    )].join("\n");
  });
  return EXIT_SUCCESS;
}

export async function cmdExtensionEnable(args: ParsedArgs): Promise<number> {
  const format = resolveOutputFormat(args.flags);
  const slug = args.positional[2];
  if (slug === undefined) {
    emitError(format, new KError({ code: "K9O_INVALID_FIELD_VALUE", message: "k9o ext-admin enable requires <slug>", context: {}, recommendation: "k9o ext-admin enable paperless" }));
    return EXIT_USAGE;
  }
  const project = needProject(format, getBoundConfig(args).projectSlug, "enable");
  if (project === null) return EXIT_USAGE;
  const env = await rawRequest<{ hookSecret?: string | null }>(args, "POST", `/@${project}/extensions-admin/${encodeURIComponent(slug)}/enable`, ENABLED_EXTENSION);
  emitSuccess(format, env, (d) =>
    `Enabled extension "${slug}" on project ${project}.` +
    (d?.hookSecret ? "\n  The extension's hook secret is shown once; run again with --output json to capture it." : ""),
  );
  return EXIT_SUCCESS;
}

export async function cmdExtensionDisable(args: ParsedArgs): Promise<number> {
  const format = resolveOutputFormat(args.flags);
  const slug = args.positional[2];
  if (slug === undefined) {
    emitError(format, new KError({ code: "K9O_INVALID_FIELD_VALUE", message: "k9o ext-admin disable requires <slug>", context: {} }));
    return EXIT_USAGE;
  }
  const project = needProject(format, getBoundConfig(args).projectSlug, "disable");
  if (project === null) return EXIT_USAGE;
  const env = await rawRequest(args, "DELETE", `/@${project}/extensions-admin/${encodeURIComponent(slug)}/disable`, DISABLED_EXTENSION);
  emitSuccess(format, env, () => `Disabled extension "${slug}" on project ${project}.`);
  return EXIT_SUCCESS;
}

/** `--expected-revision <n>`: the revision to send, undefined to read it first, or an error message. */
function expectedRevisionFlag(args: ParsedArgs): number | undefined | string {
  const raw = args.flags["expected-revision"];
  if (raw === undefined) return undefined;
  if (!/^\d+$/.test(raw)) return "--expected-revision must be the whole-number revision you read (0 or more)";
  return Number(raw);
}

/** A JSON flag's value. The parse error does not quote the text. */
function jsonFlag(args: ParsedArgs, name: string): { value: unknown } | undefined | string {
  const raw = args.flags[name];
  if (raw === undefined) return undefined;
  if (raw === "true") return `--${name} needs a JSON value`;
  try {
    return { value: JSON.parse(raw) };
  } catch {
    return `--${name} value is not valid JSON`;
  }
}

export async function cmdExtensionConfig(args: ParsedArgs): Promise<number> {
  const format = resolveOutputFormat(args.flags);
  const slug = args.positional[2];
  const key = args.positional[3];
  if (slug === undefined) {
    emitError(format, new KError({ code: "K9O_INVALID_FIELD_VALUE", message: "k9o ext-admin config requires <slug> [<key>] + optional --set '<json>' or --value '<json>' (omit to read)", context: {} }));
    return EXIT_USAGE;
  }
  const usage = (message: string): number => {
    emitError(format, new KError({ code: "K9O_INVALID_FIELD_VALUE", message, context: {} }));
    return EXIT_USAGE;
  };
  const set = jsonFlag(args, "set");
  const value = jsonFlag(args, "value");
  const expected = expectedRevisionFlag(args);
  if (typeof set === "string") return usage(set);
  if (typeof value === "string") return usage(value);
  if (typeof expected === "string") return usage(expected);
  if (key === undefined && value !== undefined) return usage("--value sets one setting: k9o ext-admin config <slug> <key> --value '<json>'");
  if (key !== undefined && set !== undefined) return usage("--set takes several settings: k9o ext-admin config <slug> --set '{\"<key>\":<value>}'");
  if (set !== undefined && (typeof set.value !== "object" || set.value === null || Array.isArray(set.value))) {
    return usage("--set must be a JSON object of setting to value (each a setting the extension declares)");
  }
  const project = needProject(format, getBoundConfig(args).projectSlug, "config");
  if (project === null) return EXIT_USAGE;
  const { client } = clientFromProfile(args);
  const ic = client.extensions.installConfig;
  const asValues = (d: InstallSettings) => Object.fromEntries(d.items.map((i) => [i.key, i.effective]));

  if (key !== undefined) {
    if (value !== undefined) {
      const revision = expected ?? (await ic.get(slug, key)).data.revision;
      const env = await ic.setKey(slug, key, { expectedRevision: revision, value: value.value });
      emitSuccess(format, { data: { [env.data.item.key]: env.data.item.effective }, meta: env.meta }, () => `Updated setting "${key}" for extension "${slug}".`);
      return EXIT_SUCCESS;
    }
    const env = await ic.get(slug, key);
    emitSuccess(format, { data: { [env.data.item.key]: env.data.item.effective }, meta: env.meta }, (cfg) => JSON.stringify(cfg, null, 2));
    return EXIT_SUCCESS;
  }

  if (set !== undefined) {
    const revision = expected ?? (await ic.list(slug)).data.revision;
    const env = await ic.set(slug, { expectedRevision: revision, values: set.value as Record<string, unknown> });
    emitSuccess(format, { data: asValues(env.data), meta: env.meta }, () => `Updated settings for extension "${slug}".`);
    return EXIT_SUCCESS;
  }

  // Default: each declared setting's effective value (stored, else the default).
  const env = await ic.list(slug);
  emitSuccess(format, { data: asValues(env.data), meta: env.meta }, (cfg) => JSON.stringify(cfg, null, 2));
  return EXIT_SUCCESS;
}

/** `k9o ext-admin own-config <slug>`: the extension's own effective settings, with its plugin token. */
export async function cmdExtensionOwnConfig(args: ParsedArgs): Promise<number> {
  const format = resolveOutputFormat(args.flags);
  const slug = args.positional[2];
  if (slug === undefined) {
    emitError(format, new KError({ code: "K9O_INVALID_FIELD_VALUE", message: "k9o ext-admin own-config requires <slug>", context: {}, recommendation: "K9O_SERVICE_TOKEN=<plugin token> k9o ext-admin own-config paperless" }));
    return EXIT_USAGE;
  }
  const project = needProject(format, getBoundConfig(args).projectSlug, "own-config");
  if (project === null) return EXIT_USAGE;
  const { client } = clientFromProfile(args);
  const env = await client.extensions.readConfig(slug);
  emitSuccess(format, env, (d) =>
    [JSON.stringify(d.values, null, 2), `revision ${d.revision}, manifest ${d.manifestVersion}${d.needsReview.length > 0 ? `; needs review: ${d.needsReview.join(", ")}` : ""}`].join("\n"));
  return EXIT_SUCCESS;
}

/** `k9o ext-admin erasure-matches <slug> <delivery-id>`: what an open erasure delivery matches, with the delivery's plugin token. */
export async function cmdExtensionErasureMatches(args: ParsedArgs): Promise<number> {
  const format = resolveOutputFormat(args.flags);
  const slug = args.positional[2];
  const deliveryId = args.positional[3];
  if (slug === undefined || deliveryId === undefined) {
    emitError(format, new KError({ code: "K9O_INVALID_FIELD_VALUE", message: "k9o ext-admin erasure-matches requires <slug> <delivery-id>", context: {}, recommendation: "K9O_SERVICE_TOKEN=<plugin token> k9o ext-admin erasure-matches paperless exd_..." }));
    return EXIT_USAGE;
  }
  const project = needProject(format, getBoundConfig(args).projectSlug, "erasure-matches");
  if (project === null) return EXIT_USAGE;
  const { client } = clientFromProfile(args);
  const env = await client.extensions.erasure.matches(slug, deliveryId);
  emitSuccess(format, env, (d) => {
    if (d.matches.length === 0) return `Erasure delivery ${d.deliveryId}: no declared table or collection.`;
    return [`Erasure delivery ${d.deliveryId}:`, ...d.matches.map((m) =>
      `  ${m.kind.padEnd(10)}  ${m.name.padEnd(30)}  ${String(m.count).padStart(6)} rows${m.keyColumn !== null ? `  keys (${m.keyColumn}): ${m.keys.length}${m.truncated ? " (first 1000)" : ""}` : ""}`)].join("\n");
  });
  return EXIT_SUCCESS;
}
