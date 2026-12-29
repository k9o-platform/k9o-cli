/**
 * `k9o ext-admin` — extension management tree. The `k9o` binary owns this tree; two verb
 * sources merge into one surface:
 *
 *   - Native "Use" verbs: list | enable | disable | config, and the extension's own reads
 *     own-config | erasure-matches (with its plugin token), script-fetch-hosts list | set,
 *     and publications create | list | unpublish
 *   - Registered "Publish & operate" verbs (extension toolchain): publish | install |
 *     deprecate | metrics | status | logs — `@k9o/extension-cli` exports them as
 *     `EXT_ADMIN_VERBS: ExtAdminVerb[]` (built against `ext-admin-contract.ts`),
 *     merged here through an `ExtAdminCtx` so they behave identically to natives.
 *
 * Alias `extension-admin` → `ext-admin` (index.ts). The dynamic per-extension
 * surface is the sibling `k9o ext <slug> <verb>` (commands/ext.ts).
 */

import { KError, fetchWithRedirectPolicy, resolveInsecureHttpOptIn, type RedirectRefusal } from "@k9o/core";
import { hasDotSegment } from "@k9o/core/url-grammar";
import { isSessionOrigin } from "../federation.ts";
import type { ParsedArgs } from "../args.ts";
import { EXTENSION_CLI_PACKAGE, extensionCliInstalled } from "../bun-rerun.ts";
import { clientFromProfile } from "./auth.ts";
import { emitSuccess, emitError, resolveOutputFormat, type OutputFormat } from "../output.ts";
import { EXIT_SUCCESS, EXIT_USAGE, exitCodeForError } from "../exit-codes.ts";
import { cmdExtensionList, cmdExtensionEnable, cmdExtensionDisable, cmdExtensionConfig, cmdExtensionOwnConfig, cmdExtensionErasureMatches } from "./extension.ts";
import { dispatchScriptFetchHosts } from "./script-fetch-hosts.ts";
import { dispatchPublications } from "./publications.ts";
import type { ExtAdminVerb, ExtAdminCtx } from "../ext-admin-contract.ts";

/** True for a verb the publisher toolchain provides, which runs under Bun (see `bun-rerun.ts`). */
export function isToolchainVerb(verb: string | undefined): boolean {
  return verb !== undefined && !(NATIVE_VERBS as ReadonlyArray<string>).includes(verb);
}

const NATIVE_VERBS = ["list", "enable", "disable", "config", "own-config", "erasure-matches", "script-fetch-hosts", "publications"] as const;
/** Verbs the optional publisher toolchain registers. */
const PUBLISH_VERBS = ["publish", "install", "deprecate", "metrics", "status", "logs"] as const;

/**
 * The `@k9o/extension-cli` toolchain is an OPTIONAL runtime dependency — present only
 * when the publisher toolchain is installed. The specifier is assembled at
 * runtime so the bundler does not hard-resolve it; absence → native verbs only.
 */
async function loadRegisteredVerbs(): Promise<ExtAdminVerb[]> {
  if (!extensionCliInstalled()) return [];
  try {
    const mod = (await import(EXTENSION_CLI_PACKAGE)) as { EXT_ADMIN_VERBS?: ExtAdminVerb[] };
    return Array.isArray(mod.EXT_ADMIN_VERBS) ? mod.EXT_ADMIN_VERBS : [];
  } catch (e) {
    // Installed but broken is not "not installed": say which, with the reason.
    throw new KError({
      code: "CLI_EXT_TOOLCHAIN_BROKEN",
      message: `${EXTENSION_CLI_PACKAGE} is installed but did not load: ${e instanceof Error ? e.message : String(e)}`,
      context: { package: EXTENSION_CLI_PACKAGE },
      recommendation: `Reinstall ${EXTENSION_CLI_PACKAGE}.`,
    });
  }
}

export async function dispatchExtAdmin(args: ParsedArgs): Promise<number> {
  const verb = args.positional[1];
  const format = resolveOutputFormat(args.flags);

  if (verb === undefined || args.flags["help"] === "true") {
    printExtAdminHelp();
    return verb === undefined ? EXIT_USAGE : EXIT_SUCCESS;
  }

  try {
    // Native "Use" verbs. Positionals align with the old
    // `extension <verb> <slug>` form, so the proven implementations are reused.
    if (verb === "list") return await cmdExtensionList(args);
    if (verb === "enable") return await cmdExtensionEnable(args);
    if (verb === "disable") return await cmdExtensionDisable(args);
    if (verb === "config") return await cmdExtensionConfig(args);
    if (verb === "own-config") return await cmdExtensionOwnConfig(args);
    if (verb === "erasure-matches") return await cmdExtensionErasureMatches(args);
    if (verb === "script-fetch-hosts") return await dispatchScriptFetchHosts(args);
    if (verb === "publications") return await dispatchPublications(args);

    // Registered "Publish & operate" verbs (extension toolchain), if the toolchain is present.
    const registered = await loadRegisteredVerbs();
    const match = registered.find((v) => v.verb === verb);
    if (match) return await runRegisteredVerb(match, args, format);

    if ((PUBLISH_VERBS as ReadonlyArray<string>).includes(verb)) {
      emitError(format, new KError({
        code: "CLI_EXT_TOOLCHAIN_MISSING",
        message: `\`k9o ext-admin ${verb}\` needs the @k9o/extension-cli publisher toolchain, which is not installed.`,
        context: { verb },
        recommendation: "Install @k9o/extension-cli alongside the CLI; the list, enable, disable, config, own-config, erasure-matches, script-fetch-hosts and publications verbs work without it.",
      }));
      return EXIT_USAGE;
    }
    const known = [...NATIVE_VERBS, ...registered.map((v) => v.verb)];
    emitError(format, new KError({
      code: "K9O_INVALID_FIELD_VALUE",
      message: `unknown ext-admin verb "${verb}"`,
      context: { verb, known },
      recommendation: `Valid verbs: ${known.join(" | ")}`,
    }));
    return EXIT_USAGE;
  } catch (e) {
    emitError(format, e);
    return e instanceof KError && e.code === "CLI_EXT_TOOLCHAIN_BROKEN" ? EXIT_USAGE : exitCodeForError(e);
  }
}

/** Build the `ExtAdminCtx` and run a toolchain-registered verb. */
async function runRegisteredVerb(verb: ExtAdminVerb, args: ParsedArgs, format: OutputFormat): Promise<number> {
  const { client, bearerToken: token, sessionFetch } = clientFromProfile(args);
  const config = client.config;

  // The bearer goes only to the client's own origin (or its regional host), and redirects are followed by hand under the
  // shared policy: never to plain http off loopback, never to another origin.
  const authFetch = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (hasDotSegment(url)) {
      return Promise.reject(new KError({ code: "K9O_INVALID_FIELD_VALUE", message: "A request path cannot contain a dot segment.", context: { field: "path", reason: "dot_segment" }, recommendation: null }));
    }
    const method = init?.method ?? (input instanceof Request ? input.method : "GET");
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    if (token && !headers.has("Authorization") && isSessionOrigin(config.baseUrl, url)) headers.set("Authorization", `Bearer ${token}`);
    const plain: Record<string, string> = {};
    headers.forEach((v, k) => { plain[k] = v; });
    return fetchWithRedirectPolicy(sessionFetch ?? globalThis.fetch, url, { ...init, method, headers: plain }, {
      allowInsecureHttp: resolveInsecureHttpOptIn(config.allowInsecureHttp),
      makeError: (r: RedirectRefusal) => new KError({ code: r.code, message: r.message, context: { ...r.context }, recommendation: r.recommendation, status: r.status === 0 ? null : r.status }),
    });
  };

  const ctx: ExtAdminCtx = {
    args,
    positionals: args.positional.slice(2),
    context: { baseUrl: config.baseUrl, orgSlug: config.orgSlug, projectSlug: config.projectSlug },
    fetchFn: authFetch as typeof fetch,
    format,
    emitSuccess: (envelope, render) => emitSuccess(format, envelope, render),
    emitError: (error) => emitError(format, error),
    exitCodeForError,
  };
  return verb.run(ctx);
}

function printExtAdminHelp(): void {
  process.stdout.write(`
k9o ext-admin — manage extensions on the active project

USAGE
  k9o ext-admin <verb> [args...] [flags...]

USE
  list                                  List extensions installed on the active project
  enable <slug>                         Enable an installed extension
  disable <slug>                        Disable an installed extension
  config <slug> [<key>] [--set <json>] [--value <json>] [--expected-revision <n>]
                                        Show an extension's settings or one of them, or set some
                                        (--set) or one (<key> --value); the write sends the revision
                                        it read unless --expected-revision names one
  own-config <slug>                     As the extension (its plugin token): its effective settings
  erasure-matches <slug> <delivery-id>  As the extension (the delivery's plugin token): what an open
                                        erasure delivery matches in its declared data
  script-fetch-hosts list <slug>        List the hosts the extension's scripts call, and each one's mode
  script-fetch-hosts set <slug> <host> --mode <proxied|direct|unavailable> [--no-browser]
                                        Set how the scripts call one host: proxied (through Kilimanjaro),
                                        direct (from users' devices) or unavailable. direct needs a
                                        person's approval in the Console with a security key (the CLI
                                        prints the address and a code; --no-browser keeps it from
                                        opening a browser), and in a strict project a second admin's.
                                        <host> may carry a port (api.example.com:8443). For a local
                                        address, or on a gateway without this hand-off, allow direct
                                        calls in the Console
  publications create <slug> --file <publication.json>
                                        Ask to make one of the extension's rows a public page, from a
                                        JSON or YAML file with endpoint, source, snapshot_columns,
                                        collection and fields. Everything in the
                                        snapshot columns becomes public. The page is not live until its
                                        approval is granted
  publications list <slug>              List the extension's publications and their status. For a
                                        pending one, \`k9o approvals get <approval-id>\` shows whether
                                        the approval is still open
  publications unpublish <slug> <publication-id>
                                        Withdraw a pending or live publication at once

PUBLISH & OPERATE  (requires the @k9o/extension-cli publisher toolchain)
  publish | install | deprecate | metrics | status | logs

  Alias: \`k9o extension-admin\` is an alias for \`k9o ext-admin\`.
  Per-extension commands live under \`k9o ext <slug> <verb>\`.
`.trim() + "\n");
}
