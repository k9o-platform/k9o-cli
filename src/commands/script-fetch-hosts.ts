/**
 * `k9o ext-admin script-fetch-hosts list|set`: how an installed extension's scripts call each host its manifest declares.
 *
 *   list <slug>                     GET /@{project}/extensions-admin/{slug}/script-fetch-hosts
 *   set <slug> <host> --mode <m>    PUT /@{project}/extensions-admin/{slug}/script-fetch-hosts/{host}  { "mode": m }
 *
 * `<host>` is `host`, or `host:port` for a port other than the default. A local target (the person's own machine or
 * network) is listed and stopped here like any other, but allowed only in the Console, which shows its notice first.
 *
 * `proxied` and `unavailable` stop direct calls at once and are one plain PUT. `direct` lets users' devices call the host
 * themselves, so a person approves it first, in the Console with a security key (the hand-off of
 * `step-up-handoff.ts`, action `script_fetch_direct_grant`), and the PUT is then sent once with that approval. The CLI
 * never answers a step-up challenge for this grant: a gateway that asks for one, or that has no hand-off for it, ends the
 * command with a pointer to the Console. A strict project answers 202: a second admin decides, and nothing here polls.
 */

import { createHash } from "node:crypto";
import { KError, STEP_UP_HANDOFF_HEADER } from "@k9o/core";
import { request } from "@k9o/core/http";
import type { ParsedArgs } from "../args.ts";
import { clientFromProfile } from "./auth.ts";
import { handoffCancelled } from "./keys.ts";
import { positionalArg, usageError, valueFlag } from "./json-flag.ts";
import { StepUpApprovalUsed, StepUpHandoffCancelled, approvalUsed, collectHandoffProof, isWorkloadSession } from "../step-up-handoff.ts";
import { emitError, emitSuccess, resolveOutputFormat, type OutputFormat } from "../output.ts";
import { EXIT_SUCCESS, exitCodeForError } from "../exit-codes.ts";
import { SCRIPT_FETCH_HOSTS, SCRIPT_FETCH_HOST_CHANGE, fromGateway, type WireScriptFetchHost, type WireScriptFetchHosts, type WireScriptFetchPending } from "../wire.ts";

const MODES = ["proxied", "direct", "unavailable"] as const;
type Mode = (typeof MODES)[number];

type Client = ReturnType<typeof clientFromProfile>["client"];

const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const IPV4 = /^(?:0|[1-9][0-9]{0,2})(?:\.(?:0|[1-9][0-9]{0,2})){3}$/;
/** Top-level names reserved by RFC 2606 and RFC 6761; no extension can declare a host under them. */
const RESERVED_TLDS = new Set(["invalid", "test", "example"]);

function invalid(field: string, reason: string, message: string, recommendation: string | null = null): KError {
  return new KError({ code: "K9O_INVALID_FIELD_VALUE", message, context: { field, reason }, recommendation });
}

const TARGET_REFUSED: Record<string, string> = {
  malformed_fetch_host: "the host must be a DNS name or a private IPv4 address, with an optional :port and no scheme or path",
  wildcard_host_prohibited: "the host must be one host; a wildcard is not allowed",
  ipv6_literal_not_allowed: "the host can't be an IPv6 address; use a name or a private IPv4 address",
  port_out_of_range: "the port must be from 1 to 65535",
  default_port_written: "leave the default port out: give the host alone",
  link_local_refused: "the host can't be a link-local address (169.254.0.0/16)",
  reserved_host: "the host can't be under the reserved names invalid, test or example",
};

/** A private or loopback IPv4 address; null when it may be declared, or the reason it may not. */
function ipv4Refusal(host: string): string | null {
  const o = host.split(".").map(Number);
  if (!IPV4.test(host) || o.some((x) => x > 255)) return "malformed_fetch_host";
  const [a, b] = o as [number, number];
  if (a === 169 && b === 254) return "link_local_refused";
  const ok = a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  return ok ? null : "malformed_fetch_host";
}

/** Local by its form alone: an IPv4 address (only private ones are accepted), a name without a dot, or under localhost. */
function localByForm(host: string): boolean {
  return IPV4.test(host) || !host.includes(".") || host.endsWith(".localhost");
}

/**
 * The one spelling of a target that the approval and the request both name: `host`, or `host:port` for a port other than
 * the default. Lower case, IDNA A-labels, dotted-decimal IPv4, no trailing dot, as the gateway spells it. Anything more
 * (a scheme, path, sign-in, wildcard, IPv6 address or percent-escape) is refused, never trimmed.
 *
 * Which names are local depends on the list of top-level domains the gateway holds, so two refusals are left to the
 * gateway rather than guessed here: port 80 on a local name with a dot, and a single label that is a top-level domain.
 */
export function canonicalFetchTarget(input: string): string {
  const refuse = (reason: string): KError => invalid("host", reason, TARGET_REFUSED[reason]!, "k9o ext-admin script-fetch-hosts set <slug> api.example.com:8443 --mode direct");
  const malformed = "malformed_fetch_host";
  if (input === "" || input.length > 1024) throw refuse(malformed);
  if (input.includes("*")) throw refuse("wildcard_host_prohibited");
  const colon = input.indexOf(":");
  if (/[\s\u0000-\u001f\u007f/\\?#@%]/.test(input)) throw refuse(malformed);
  if (input.startsWith("[") || colon !== input.lastIndexOf(":")) throw refuse("ipv6_literal_not_allowed");
  if (/[[\]]/.test(input)) throw refuse(malformed);
  let port: number | null = null;
  if (colon !== -1) {
    const digits = input.slice(colon + 1);
    if (!/^(?:0|[1-9][0-9]*)$/.test(digits)) throw refuse(malformed);
    port = Number(digits);
    if (port < 1 || port > 65535) throw refuse("port_out_of_range");
  }
  const written = colon === -1 ? input : input.slice(0, colon);
  const bare = written.endsWith(".") ? written.slice(0, -1) : written;
  if (bare === "" || bare.startsWith(".") || bare.endsWith(".") || bare.includes("..")) throw refuse(malformed);
  let host: string;
  try {
    // The URL parser's own spelling: lower case, A-labels, and any way of writing an IPv4 address as dotted decimal.
    host = new URL(`http://${bare}/`).hostname;
  } catch {
    throw refuse(malformed);
  }
  if (/^[0-9.]+$/.test(host)) {
    const why = ipv4Refusal(host);
    if (why !== null) throw refuse(why);
  } else {
    const labels = host.split(".");
    const last = labels[labels.length - 1]!;
    if (host.length > 253 || !labels.every((l) => LABEL.test(l)) || /^[0-9]+$/.test(last)) throw refuse(malformed);
    if (RESERVED_TLDS.has(last)) throw refuse("reserved_host");
  }
  if (port === 443 || (port === 80 && localByForm(host))) throw refuse("default_port_written");
  return port === null ? host : `${host}:${port}`;
}

/**
 * What the approval names: `sfd1:` and the unpadded base64url SHA-256 of the project id, the install id, the canonical
 * target and `direct`, separated by NUL. The gateway computes it again from the request and refuses any difference. A
 * host that is local by its form has none: that grant is made in the Console.
 */
export function scriptFetchDirectTarget(input: { projectId: string; installId: string; host: string }): string {
  for (const id of [input.projectId, input.installId]) {
    if (typeof id !== "string" || id.length === 0 || id.includes("\0")) throw new TypeError("scriptFetchDirectTarget: the project and install ids must be non-empty ids");
  }
  const target = canonicalFetchTarget(input.host);
  if (localByForm(target.split(":")[0]!)) throw localConsoleOnly(target, null);
  const bytes = [input.projectId, input.installId, target, "direct"].join("\0");
  return `sfd1:${createHash("sha256").update(bytes, "utf8").digest("base64url")}`;
}

/** `k9o ext-admin script-fetch-hosts <list|set>`. */
export async function dispatchScriptFetchHosts(args: ParsedArgs): Promise<number> {
  const format = resolveOutputFormat(args.flags);
  const sub = args.positional[2];
  try {
    if (sub === "list") return await cmdHostsList(args, format);
    if (sub === "set") return await cmdHostsSet(args, format);
    return usageError(format, `unknown ext-admin script-fetch-hosts subcommand "${sub ?? "(none)"}"`, "Valid: list | set");
  } catch (e) {
    if (e instanceof StepUpHandoffCancelled) return handoffCancelled();
    emitError(format, e);
    return exitCodeForError(e);
  }
}

/** The extension slug, or null when it is missing or would change the path it is put in. */
function slugArg(args: ParsedArgs): string | null {
  const slug = positionalArg(args, 3);
  return slug === undefined || slug === "." || slug === ".." ? null : slug;
}

async function readHosts(client: Client, slug: string): Promise<{ data: WireScriptFetchHosts; meta: Record<string, unknown> }> {
  const project = client.config.projectSlug!;
  const env = await request<unknown>(client.config, { method: "GET", path: `/@${project}/extensions-admin/${encodeURIComponent(slug)}/script-fetch-hosts` });
  const data = fromGateway<WireScriptFetchHosts>(SCRIPT_FETCH_HOSTS, env.data);
  if (!Array.isArray(data?.hosts)) throw notUnderstood("the list of hosts");
  return { ...env, data };
}

function notUnderstood(what: string): KError {
  return new KError({ code: "K9O_UPSTREAM_UNAVAILABLE", message: `The gateway's answer was not understood (${what}).`, context: {}, recommendation: "Check --base-url, then run the command again." });
}

function describeHost(h: WireScriptFetchHost): string {
  const granted = h.mode === "direct" && h.grantedAt !== null ? `  allowed ${h.grantedAt} by ${h.grantedBy ?? "-"}` : "";
  const pending = h.pendingApprovalId !== null ? `  direct waits for approval ${h.pendingApprovalId}` : "";
  const local = h.local === true ? "  local address (direct calls are allowed in the Console)" : "";
  return `  ${h.host.padEnd(40)}  ${h.mode.padEnd(11)}  supports ${h.support}${local}${granted}${pending}`;
}

async function cmdHostsList(args: ParsedArgs, format: OutputFormat): Promise<number> {
  const slug = slugArg(args);
  if (slug === null) return usageError(format, "k9o ext-admin script-fetch-hosts list requires <slug>", "k9o ext-admin script-fetch-hosts list paperless");
  const { client } = clientFromProfile(args, { requireProject: true });
  emitSuccess(format, await readHosts(client, slug), (d) =>
    d.hosts.length === 0 ? `Extension "${slug}" declares no hosts for its scripts.` : [`Hosts the scripts of extension "${slug}" call:`, ...d.hosts.map(describeHost)].join("\n"));
  return EXIT_SUCCESS;
}

async function cmdHostsSet(args: ParsedArgs, format: OutputFormat): Promise<number> {
  const example = "k9o ext-admin script-fetch-hosts set paperless api.example.com --mode proxied";
  const slug = slugArg(args);
  const typed = positionalArg(args, 4);
  if (slug === null || typed === undefined) return usageError(format, "k9o ext-admin script-fetch-hosts set requires <slug> and <host>", example);
  if (args.positional.length > 5) return usageError(format, "k9o ext-admin script-fetch-hosts set takes one host at a time", example);
  const wanted = valueFlag(args, "mode");
  const mode = MODES.find((m) => m === wanted);
  if (mode === undefined) {
    return usageError(format, "k9o ext-admin script-fetch-hosts set requires --mode proxied, direct or unavailable", example);
  }
  const host = canonicalFetchTarget(typed);
  if (mode === "direct" && isWorkloadSession()) {
    return usageError(format, "allowing direct calls needs a person's own sign-in; a workload cannot approve it", "Sign in as yourself with `k9o login`, or allow direct calls in the Console.");
  }
  const { client } = clientFromProfile(args, { requireProject: true });
  if (mode === "direct") return grantDirect(args, format, client, slug, host);
  let answer;
  try {
    answer = await putMode(client, slug, host, mode);
  } catch (e) {
    throw manifestChanged(e, slug, "Then run the command again.") ?? delegatedToken(e) ?? e;
  }
  return report(format, answer, slug);
}

/** The one write. With a proof it carries `x-k9o-step-up-handoff` alone; a PUT is never retried by the client. */
async function putMode(client: Client, slug: string, host: string, mode: Mode, proof?: string): Promise<{ data: WireScriptFetchHost | WireScriptFetchPending; meta: Record<string, unknown> }> {
  const project = client.config.projectSlug!;
  const env = await request<unknown>(client.config, {
    method: "PUT",
    // `host` is canonical (a-z, 0-9, `.`, `-` and the port's `:`), so it goes into the path as it is.
    path: `/@${project}/extensions-admin/${encodeURIComponent(slug)}/script-fetch-hosts/${host}`,
    body: { mode },
    ...(proof !== undefined ? { headers: { [STEP_UP_HANDOFF_HEADER]: proof } } : {}),
  });
  return { ...env, data: fromGateway(SCRIPT_FETCH_HOST_CHANGE, env.data) };
}

async function grantDirect(args: ParsedArgs, format: OutputFormat, client: Client, slug: string, host: string): Promise<number> {
  // What the gateway would refuse whatever the approval says is refused here, before a person is asked to approve it.
  const current = await readHosts(client, slug);
  const entry = current.data.hosts.find((h) => h.host.toLowerCase() === host);
  if (entry === undefined) {
    throw invalid("host", "host_not_declared", `The installed version of "${slug}" does not declare the host ${host}.`, `See its hosts with \`k9o ext-admin script-fetch-hosts list ${slug}\`.`);
  }
  if (entry.support === "proxied_only") throw invalid("host", "direct_not_supported", `The extension marks ${host} as proxied only; direct calls can't be allowed.`);
  if (entry.mode === "direct") return report(format, { data: entry, meta: current.meta }, slug);
  // The gateway says which targets are local. No approval is asked for one: its notice is shown in the Console only.
  if (entry.local === true || localByForm(host.split(":")[0]!)) throw localConsoleOnly(host, entry.localConsentText ?? null);

  const { installId } = current.data;
  if (typeof installId !== "string" || installId.length === 0) throw consoleOnly(host, "install_id_missing");
  const projectId = await projectIdOf(client);
  const target = scriptFetchDirectTarget({ projectId, installId, host });
  try {
    const proof = await collectHandoffProof(client, {
      action: "script_fetch_direct_grant",
      target,
      // The gateway looks up what the approval binds from the target. This only checks that it found what is expected here,
      // before a person is asked; it is never sent and gives no authority.
      boundParams: { extension: slug, install_id: installId, host, mode: "direct" },
      projectId,
      what: `Allowing users' devices to call ${host} directly for extension "${slug}" in project ${client.config.projectSlug!}`,
      noBrowser: args.flags["no-browser"] === "true",
    });
    let answer;
    try {
      answer = await putMode(client, slug, host, "direct", proof);
    } catch (e) {
      throw manifestChanged(e, slug, "The approval you gave is not sent again; run the command again to ask for a new one.") ?? approvalUsed(e);
    }
    return report(format, answer, slug);
  } catch (e) {
    throw explainGrantRefusal(e, slug, host);
  }
}

/** The project's id, which the approval names with the install's. */
async function projectIdOf(client: Client): Promise<string> {
  const projectId: unknown = (await client.projects.get(client.config.projectSlug!)).data.id;
  if (typeof projectId !== "string" || projectId.length === 0) throw notUnderstood("the project's id");
  return projectId;
}

/** 409 `manifest_changed`: the hosts must be read again. Null for any other error. */
function manifestChanged(e: unknown, slug: string, after: string): KError | null {
  if (!(e instanceof KError) || e.code !== "K9O_STATE_CONFLICT" || e.context["reason"] !== "manifest_changed") return null;
  return new StepUpApprovalUsed({
    code: e.code,
    message: "The extension's installed version changed during this request, so nothing was changed.",
    context: { ...e.context },
    recommendation: `Read the hosts again with \`k9o ext-admin script-fetch-hosts list ${slug}\` before you decide. ${after}`,
    status: e.status,
    requestId: e.requestId,
  });
}

/** 403 for a token acting for someone else, which may change no host's mode. Null for any other error. */
function delegatedToken(e: unknown): KError | null {
  if (!(e instanceof KError) || e.code !== "K9O_RBAC_DENY" || e.context["reason"] !== "session_required") return null;
  return new KError({
    code: e.code,
    message: "Changing how an extension's scripts call a host needs a person's own sign-in; a delegated token cannot do it. Nothing was changed.",
    context: { reason: "session_required" },
    recommendation: "Sign in as yourself with `k9o login` and run the command again.",
    status: e.status,
    requestId: e.requestId,
  });
}

/** Say what a refusal of the grant means, and where the grant is made when the CLI cannot make it. */
function explainGrantRefusal(e: unknown, slug: string, host: string): unknown {
  if (!(e instanceof KError)) return e;
  const reason = e.context["reason"];
  const list = `\`k9o ext-admin script-fetch-hosts list ${slug}\``;
  const inConsole = `Allow direct calls to ${host} in the Console, on the extension's page`;
  const told = (o: { code?: string; message: string; context?: Record<string, unknown>; recommendation: string }): KError =>
    new KError({ code: e.code, context: {}, ...o, status: e.status, requestId: e.requestId });

  if (e instanceof StepUpApprovalUsed) {
    // The gateway's one answer for an approval it does not take, whatever the cause; the CLI never sends it again.
    if (e.code === "K9O_STEP_UP_PROOF_MALFORMED") {
      return told({
        message: "Direct calls were not allowed: the gateway refused the approval. It was already used, or it is not for this change.",
        recommendation: "Run the command again to ask for a new approval.",
      });
    }
    if (reason === "host_not_declared" || reason === "direct_not_supported") {
      return told({
        message: reason === "host_not_declared" ? `The installed version of "${slug}" no longer declares the host ${host}. Nothing was changed.` : `The extension marks ${host} as proxied only; direct calls can't be allowed. Nothing was changed.`,
        context: { field: "host", reason },
        recommendation: `See its hosts with ${list}.`,
      });
    }
  } else if (e.code === "K9O_NOT_FOUND" && reason === "target_not_found") {
    // The start: the install or its hosts are no longer what was read, so there is nothing to approve.
    return told({
      code: "CLI_SCRIPT_FETCH_HOSTS_CHANGED",
      message: `The hosts of "${slug}" changed since they were read, so no approval was requested and nothing was changed.`,
      context: { reason },
      recommendation: `Read the hosts again with ${list} before you decide.`,
    });
  } else if (e.code === "K9O_INVALID_REQUEST_SHAPE") {
    // The start's body is fixed but for the action's name, so this is a gateway whose list does not have the action.
    return consoleOnly(host, "handoff_not_supported", e);
  }
  if (e.code === "K9O_STEP_UP_REQUIRED") {
    // Any challenge the gateway sent is left out: this grant is never answered with a factor from the CLI.
    const { step_up: _challenge, ...context } = e.context;
    return reason === "session_required"
      ? told({ message: "Allowing direct calls needs a person's own sign-in; a token cannot do it.", context, recommendation: `Sign in as yourself with \`k9o login\` and run the command again, or: ${inConsole}.` })
      : told({ message: "Direct calls were not allowed: this gateway takes this grant in the Console, not from the CLI.", context, recommendation: `${inConsole}.` });
  }
  if (e.status === 403 && reason === "person_session_required") {
    return told({
      message: "Allowing direct calls needs a person's own sign-in; a token, a key or a workload cannot do it.",
      context: { reason },
      recommendation: `Sign in as yourself with \`k9o login\` and run the command again, or: ${inConsole}.`,
    });
  }
  return delegatedToken(e) ?? e;
}

/** A gateway without the hand-off for this grant: it is made in the Console. */
function consoleOnly(host: string, reason: string, e?: KError): KError {
  return new KError({
    code: "CLI_STEP_UP_CONSOLE_ONLY",
    message: "Direct calls were not allowed: this gateway cannot approve this grant for the CLI.",
    context: { reason },
    recommendation: `Allow direct calls to ${host} in the Console, on the extension's page.`,
    status: e?.status ?? null,
    requestId: e?.requestId ?? null,
  });
}

/** A local target's grant: made in the Console, after the gateway's notice about whose network it reaches. */
function localConsoleOnly(host: string, notice: string | null): KError {
  return new KError({
    code: "CLI_STEP_UP_CONSOLE_ONLY",
    message: `Direct calls were not allowed: ${host} is a local address, and that is approved in the Console, not from the CLI.${notice !== null ? ` ${notice}` : ""}`,
    context: { reason: "local_target" },
    recommendation: `Allow direct calls to ${host} in the Console, on the extension's page. Only your organization's own private extensions can be allowed to call a local address.`,
  });
}

function report(format: OutputFormat, answer: { data: WireScriptFetchHost | WireScriptFetchPending; meta: Record<string, unknown> }, slug: string): number {
  emitSuccess(format, answer, (d) => {
    if ("status" in d) {
      return [
        `Not applied yet: your approval is used up, and a second project admin must now decide (approval ${d.approvalId}).`,
        ...(d.summary ?? []).map((s) => `  ${s}`),
        `Direct calls stay off until then. \`k9o ext-admin script-fetch-hosts list ${slug}\` shows the mode in force.`,
      ].join("\n");
    }
    return `Extension "${slug}" calls ${d.host} in mode ${d.mode}.`;
  });
  return EXIT_SUCCESS;
}
