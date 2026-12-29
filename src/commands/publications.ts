/**
 * `k9o ext-admin publications create|list|unpublish`: the public pages made from an installed extension's own rows.
 *
 *   create <slug> --file <publication.json>   POST /@{project}/extensions-admin/{slug}/publications  (202)
 *   list <slug>                               GET  /@{project}/extensions-admin/{slug}/publications
 *   unpublish <slug> <publication-id>         POST /@{project}/extensions-admin/{slug}/publications/{pub_id}/unpublish
 *
 * `create` only asks: the publication is `pending`, and nothing is public until its approval is granted. The file is the
 * gateway's request (`endpoint`, `source`, `snapshot_columns`, `collection`, `fields`), JSON or YAML, sent as written;
 * the gateway validates it.
 */

import { KError } from "@k9o/core";
import { request } from "@k9o/core/http";
import type { ParsedArgs } from "../args.ts";
import { clientFromProfile } from "./auth.ts";
import { readDocumentFile } from "../document-file.ts";
import { positionalArg, usageError } from "./json-flag.ts";
import { emitError, emitSuccess, resolveOutputFormat, type OutputFormat } from "../output.ts";
import { EXIT_SUCCESS, exitCodeForError } from "../exit-codes.ts";
import { PUBLICATION, PUBLICATION_REQUESTED, fromGateway, type WirePublication, type WirePublicationRequested } from "../wire.ts";

/** `k9o ext-admin publications <create|list|unpublish>`. */
export async function dispatchPublications(args: ParsedArgs): Promise<number> {
  const format = resolveOutputFormat(args.flags);
  const sub = args.positional[2];
  try {
    if (sub === "create") return await cmdPublicationsCreate(args, format);
    if (sub === "list") return await cmdPublicationsList(args, format);
    if (sub === "unpublish") return await cmdPublicationsUnpublish(args, format);
    return usageError(format, `unknown ext-admin publications subcommand "${sub ?? "(none)"}"`, "Valid: create | list | unpublish");
  } catch (e) {
    emitError(format, e);
    return exitCodeForError(e);
  }
}

/** A positional that goes into the path, or null when it is missing or would change the path it is put in. */
function pathArg(args: ParsedArgs, index: number): string | null {
  const value = positionalArg(args, index);
  return value === undefined || value === "." || value === ".." ? null : value;
}

function notUnderstood(what: string): KError {
  return new KError({ code: "K9O_UPSTREAM_UNAVAILABLE", message: `The gateway's answer was not understood (${what}).`, context: {}, recommendation: "Check --base-url, then run the command again." });
}

async function cmdPublicationsCreate(args: ParsedArgs, format: OutputFormat): Promise<number> {
  const example = "k9o ext-admin publications create contact-forms --file publication.json";
  const slug = pathArg(args, 3);
  if (slug === null) return usageError(format, "k9o ext-admin publications create requires <slug>", example);
  if (args.positional.length > 4) return usageError(format, "k9o ext-admin publications create takes <slug> and --file <publication.json> only", example);
  const file = args.flags["file"];
  if (file === undefined || file === "true") return usageError(format, "k9o ext-admin publications create requires --file <publication.json>", example);
  const body = readDocumentFile(file, "Pass a JSON or YAML file holding one object with endpoint, source { table, key_column, key }, snapshot_columns, collection and fields.");
  const { client } = clientFromProfile(args, { requireProject: true });
  const project = client.config.projectSlug!;
  const env = await request<unknown>(client.config, { method: "POST", path: `/@${project}/extensions-admin/${encodeURIComponent(slug)}/publications`, body });
  const data = fromGateway<WirePublicationRequested>(PUBLICATION_REQUESTED, env.data);
  if (typeof data?.publication?.id !== "string" || typeof data.approval?.id !== "string") throw notUnderstood("the new publication");
  emitSuccess(format, { ...env, data }, (d) =>
    [
      `NOT LIVE YET: the page is not public until approval ${d.approval.id} is granted.`,
      `  publication: ${d.publication.id} (${d.publication.status})`,
      `  approval:    ${d.approval.id} (${d.approval.status})`,
      ...(d.approval.summary ?? []).map((s) => `  ${s}`),
      "Every value in the snapshot columns becomes public. Check them before the approval is granted.",
      `A project admin grants it with \`k9o approvals approve ${d.approval.id}\`; where the project requires a second person, that is an admin other than you. It expires after 72 hours.`,
      `\`k9o ext-admin publications list ${slug}\` shows when it is live.`,
    ].join("\n"));
  return EXIT_SUCCESS;
}

function describePublication(p: WirePublication): string {
  const approval = p.status === "pending" && p.approvalId !== null ? `  approval ${p.approvalId}` : "";
  return `  ${p.id}  ${p.status.padEnd(11)}  ${p.endpoint}  into ${p.collection}  from ${p.source.table} ${p.source.keyColumn}=${p.source.key}${approval}`;
}

async function cmdPublicationsList(args: ParsedArgs, format: OutputFormat): Promise<number> {
  const example = "k9o ext-admin publications list contact-forms";
  const slug = pathArg(args, 3);
  if (slug === null) return usageError(format, "k9o ext-admin publications list requires <slug>", example);
  if (args.positional.length > 4) return usageError(format, "k9o ext-admin publications list takes <slug> only", example);
  const { client } = clientFromProfile(args, { requireProject: true });
  const project = client.config.projectSlug!;
  const env = await request<unknown>(client.config, { method: "GET", path: `/@${project}/extensions-admin/${encodeURIComponent(slug)}/publications` });
  const data = fromGateway<WirePublication[]>(PUBLICATION, env.data);
  if (!Array.isArray(data)) throw notUnderstood("the list of publications");
  emitSuccess(format, { ...env, data }, (d) =>
    d.length === 0 ? `Extension "${slug}" has no publications.` : [`Publications of extension "${slug}":`, ...d.map(describePublication), ...(d.some((p) => p.status === "pending") ? ["A pending publication is not public. `k9o approvals get <approval-id>` shows whether its approval is still open, or has expired or been rejected."] : [])].join("\n"));
  return EXIT_SUCCESS;
}

async function cmdPublicationsUnpublish(args: ParsedArgs, format: OutputFormat): Promise<number> {
  const example = "k9o ext-admin publications unpublish contact-forms pub_4Hq8Zt2LmX9pRw3KdN7vBc";
  const slug = pathArg(args, 3);
  // Named as the route names it, so the command manifest records the route the gateway documents.
  const pub_id = pathArg(args, 4);
  if (slug === null || pub_id === null) return usageError(format, "k9o ext-admin publications unpublish requires <slug> and <publication-id>", example);
  if (args.positional.length > 5) return usageError(format, "k9o ext-admin publications unpublish takes one publication at a time", example);
  const { client } = clientFromProfile(args, { requireProject: true });
  const project = client.config.projectSlug!;
  const env = await request<unknown>(client.config, { method: "POST", path: `/@${project}/extensions-admin/${encodeURIComponent(slug)}/publications/${encodeURIComponent(pub_id)}/unpublish` });
  const data = fromGateway<WirePublication>(PUBLICATION, env.data);
  if (typeof data?.id !== "string") throw notUnderstood("the publication");
  emitSuccess(format, { ...env, data }, (d) => `Publication ${d.id} of extension "${slug}" is ${d.status}.`);
  return EXIT_SUCCESS;
}
