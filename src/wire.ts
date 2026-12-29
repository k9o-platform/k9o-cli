/**
 * Response shapes the gateway returns, for the commands that render them.
 *
 * Where `@k9o/core` declares a different shape for the same route, the CLI reads
 * the gateway's (the OpenAPI and the route handlers are the source of truth).
 * Only the fields the CLI prints are listed. Cast with `wire<T>()`.
 *
 * The names here are camelCase: `@k9o/core` converts the gateway's snake_case JSON for the calls it types. The
 * extensions-admin routes have no SDK method, so the CLI converts their answers itself (`fromGateway`).
 */

import type { Envelope } from "@k9o/core";

/** Re-type an SDK envelope as the shape the gateway returns on the wire. */
export function wire<T>(env: Envelope<unknown>): Envelope<T> {
  return env as unknown as Envelope<T>;
}

/** GET /projects, GET /projects/{slug}, POST /projects. */
export type WireProject = {
  id: string;
  slug: string;
  orgId: string;
  displayName: string;
  description: string | null;
  region: string;
  custodyMode: string;
  status: string;
  role: string | null;
  createdAt: string;
};

/** GET /@{project}/policies and friends. A bundle has no name or version. */
export type WirePolicyBundle = {
  id: string;
  status: string;
  createdBy: string;
  createdAt: string;
  publishedAt: string | null;
  supersededAt: string | null;
  editorMode: string;
  pendingChangeId?: string | null;
};

/** POST /@{project}/policies/{id}/publish: a bundle, or a queued approval. */
export type WirePublishResult = Partial<WirePolicyBundle> & {
  pendingChangeId?: string;
  bundleId?: string;
  status?: string;
};

/** GET /members, PATCH /members/{id}. */
export type WireMember = {
  userId: string;
  orgId: string;
  role: string;
  email: string;
  displayName: string;
  invitedAt: string;
  acceptedAt: string | null;
  /** Raw membership status: active | suspended. */
  status: string;
  /** Derived state: invited | active | suspended. */
  state: string;
};

/** POST /members: a member (201, existing user) or a pending invitation (202). */
export type WireInviteResult = Partial<WireMember> & {
  invitation?: { id: string; email: string; role: string; expiresAt: string };
  delivery?: unknown;
};

/** GET /org. */
export type WireOrg = {
  id: string;
  slug: string | null;
  displayName: string;
  customDomain: string | null;
  billingTier: string | null;
  role: string | null;
  createdAt: string;
};

/** GET /audit-log (org plane): the envelope event, `ts` is when it happened. */
export type WireOrgAuditEvent = {
  id: string;
  ts: string;
  type: string;
  actorId: string | null;
  targetKind: string | null;
  targetId: string | null;
};

/** GET /me/sessions. */
export type WireSession = {
  id: string;
  issuedAt: string;
  expiresAt: string;
  device: { name: string | null; kind: string | null };
  ipAddress: string | null;
  location: { city: string | null; subdivision: string | null; country: string | null } | null;
  lastActiveAt: string;
  isCurrentSession: boolean;
};

/**
 * The fields of an answer, each by its camelCase name; a nested entry names the fields of an object or of each item of
 * a list. A field's wire name is its snake_case spelling. A field that is not listed is handed on as it arrived.
 */
export type Fields = { readonly [name: string]: Fields | null };

const fields = (names: string, nested: Readonly<Record<string, Fields>> = {}): Fields => ({
  ...Object.fromEntries(names.split(" ").map((n) => [n, null])),
  ...nested,
});

const wireName = (name: string): string => name.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);

/** A gateway answer under the CLI's names. */
export function fromGateway<T>(shape: Fields, value: unknown): T {
  if (Array.isArray(value)) return value.map((v) => fromGateway(shape, v)) as T;
  if (value === null || typeof value !== "object") return value as T;
  const byWire = new Map(Object.entries(shape).map(([name, nested]) => [wireName(name), [name, nested] as const]));
  return Object.fromEntries(
    Object.entries(value).map(([key, v]) => {
      const field = byWire.get(key);
      if (field === undefined) return [key, v];
      return [field[0], field[1] === null ? v : fromGateway(field[1], v)];
    }),
  ) as T;
}

/** One row of GET /@{project}/extensions-admin. `cli` is the manifest's own list, whose names are the same both ways. */
export const INSTALLED_EXTENSION = fields(
  "installId extensionId extensionSlug manifestVersion status enabledAt disabledAt cli updateAvailable latestVersion updateBumpType deployment",
  { deletion: fields("requestId approvalId state requestedAt runsAfter cancellable cancelPath") },
);

/** POST /@{project}/extensions-admin/{slug}/enable. */
export const ENABLED_EXTENSION = fields("installId extensionSlug projectId manifestVersion status extensionSchema warnings hookSecret", {
  functions: fields("inserted reactivated"),
  mcpTools: fields("inserted reactivated"),
  iframe: fields("published route keyPrefix iframeEntryPath errorCode successCount failureCount"),
  webhookSecrets: fields("path secret"),
  webhookVerifyTokens: fields("path verifyToken"),
});

/** DELETE /@{project}/extensions-admin/{slug}/disable. */
export const DISABLED_EXTENSION = fields("installId extensionSlug projectId status functionsRetired mcpToolsRemoved");

const SCRIPT_FETCH_HOST = "host port local localConsentText support mode grantedAt grantedBy pendingApprovalId";

/** GET …/extensions-admin/{slug}/publications and POST …/publications/{pub_id}/unpublish. `snapshot` keeps its own names. */
export const PUBLICATION = fields("id extensionSlug endpoint collection fields snapshot status approvalId requestedBy createdAt publishedAt unpublishedAt unpublishedBy", {
  source: fields("table keyColumn key"),
});

/** POST /@{project}/extensions-admin/{slug}/publications (202): the pending publication and its approval. */
export const PUBLICATION_REQUESTED = fields("", { publication: PUBLICATION, approval: fields("id status kind summary requiredApproval") });

export type WirePublication = {
  id: string;
  extensionSlug: string;
  endpoint: string;
  collection: string;
  fields: string[];
  source: { table: string; keyColumn: string; key: string };
  snapshot: Record<string, unknown>;
  /** pending | live | unpublished. */
  status: string;
  approvalId: string | null;
  requestedBy: string | null;
  createdAt: string;
  publishedAt: string | null;
  unpublishedAt: string | null;
  unpublishedBy: string | null;
};

export type WirePublicationRequested = {
  publication: WirePublication;
  approval: { id: string; status: string; kind?: string; summary?: string[]; requiredApproval?: Record<string, unknown> };
};

/** GET /@{project}/extensions-admin/{slug}/script-fetch-hosts. */
export const SCRIPT_FETCH_HOSTS = fields("installId", { hosts: fields(SCRIPT_FETCH_HOST) });

/** PUT /@{project}/extensions-admin/{slug}/script-fetch-hosts/{host}: the host (200), or a strict project's approval (202). */
export const SCRIPT_FETCH_HOST_CHANGE = fields(`${SCRIPT_FETCH_HOST} status approvalId actionType kind summary`);

export type WireScriptFetchHosts = {
  /** The install the hosts belong to; a direct grant's approval names it. Absent from a gateway without the hand-off. */
  installId?: string;
  hosts: WireScriptFetchHost[];
};

export type WireScriptFetchHost = {
  /** `host`, or `host:port` for a port other than the default. */
  host: string;
  /** Null: the default port. This and the next two are absent from a gateway without ported and local targets. */
  port?: number | null;
  /** Loopback, a private address or a private name: reached on the network of whoever opens the page. */
  local?: boolean;
  /** The notice shown before a local target is allowed; null for any other target. */
  localConsentText?: string | null;
  /** proxied_only | either | direct_only. */
  support: string;
  /** proxied | direct | unavailable. */
  mode: string;
  grantedAt: string | null;
  grantedBy: string | null;
  pendingApprovalId: string | null;
};

export type WireScriptFetchPending = {
  status: "pending_approval";
  approvalId: string;
  actionType: string;
  kind: string;
  summary: string[];
};

/** GET /@{project}/extensions-admin (list and detail). */
export type WireInstalledExtension = {
  installId: string;
  extensionId: string;
  extensionSlug: string;
  manifestVersion: string;
  /** enabled | disabled. */
  status: string;
  enabledAt: string;
  disabledAt: string | null;
  config?: Record<string, unknown>;
  updateAvailable: boolean;
  latestVersion: string | null;
};

/** GET /@{project}/functions. Runtime and tier are as deployed. */
export type WireFunction = {
  id: string;
  name: string;
  runtime?: string;
  tier?: string;
  status?: string;
  createdAt?: string;
  errorDetail?: string | null;
};
