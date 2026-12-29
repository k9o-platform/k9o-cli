/**
 * Keyless workload-identity federation: exchange an external OIDC token (for example the one GitHub Actions
 * issues to a workflow) for a short-lived platform token.
 *
 *   POST <base>/@<project>/workloads/<swi_id>/token   { oidc_token, tag? }   + a DPoP proof header
 *     -> { data: { access_token, token_type, expires_in, cnf? }, meta }
 *
 * The exchange needs no platform credential: the external token is the credential. The proof is an RFC 9449
 * DPoP JWS signed with a P-256 key made for this one exchange and dropped afterwards. The platform token is
 * kept in memory for the run; nothing is written to disk.
 *
 * A key-bound workload (registered with a P-256 key, no federation trust) signs in the same way with no external
 * token: the DPoP proof is made with its registered key (`loadWorkloadKey`), the body carries no `oidc_token`, and the
 * same key proves every later request. The key file is read from a path, never from a flag value, and its contents are
 * never printed or put into an error message.
 *
 * Nothing here ever puts the external token, the platform token or a key into an error message.
 */

import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID, sign as cryptoSign, type KeyObject } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { KError, kerrorFromWire, isLoopbackHost, classifyBaseUrlTransport, fetchWithRedirectPolicy, parseApiHost, type KErrorWire, type RedirectRefusal } from "@k9o/core";
import { hasDotSegment } from "@k9o/core/url-grammar";

type FetchFn = typeof globalThis.fetch;

/** Federated workload identity ids look like `swi_<id>`. */
export const FEDERATED_WORKLOAD_ID_PATTERN = /^swi_[0-9A-Za-z_-]+$/;

export type DpopProofInput = {
  /** The exact request URL; the proof binds to its origin and path (no query, no fragment). */
  url: string;
  method?: string;
  /** Epoch seconds; defaults to now. */
  nowSec?: number;
  /** Defaults to a fresh random id. */
  jti?: string;
  /** The key to sign with. Omit for a fresh one-shot key that is discarded on return. */
  key?: DpopKey;
  /** When set, the proof carries `ath`: the SHA-256 of this access token, so the proof is bound to it. */
  accessToken?: string;
};

/** A P-256 signing key and its public JWK, held in memory for the life of the process. */
export type DpopKey = {
  privateKey: KeyObject;
  jwk: { kty: "EC"; crv: "P-256"; x: string | undefined; y: string | undefined };
};

export function createDpopKey(): DpopKey {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" });
  return { privateKey, jwk: { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y } };
}

/** RFC 7638 thumbprint of an EC P-256 public JWK: base64url(SHA-256 of the members in order). */
export function dpopKeyThumbprint(jwk: { crv?: unknown; kty?: unknown; x?: unknown; y?: unknown }): string {
  return createHash("sha256").update(`{"crv":"${jwk.crv}","kty":"${jwk.kty}","x":"${jwk.x}","y":"${jwk.y}"}`).digest("base64url");
}

const WORKLOAD_KEY_HINT =
  "Give the path of the workload's registered private key: a PEM file (PKCS#8 or SEC1) or a JWK JSON file, EC P-256. " +
  "The file is read, never printed.";

/**
 * Load the registered private key of a key-bound workload from a PEM or JWK file. Only EC P-256 is accepted: the
 * gateway checks ES256 proofs from P-256 keys and registers no other key type for a workload. A message here never
 * carries any part of the file.
 */
export function loadWorkloadKey(path: string, warn: (line: string) => void = (l) => void process.stderr.write(`${l}\n`)): DpopKey {
  if (path === "true" || path.length === 0) throw invalidField("--workload-key needs a file path.", "workload-key", WORKLOAD_KEY_HINT);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
    // One line, not a refusal: Kubernetes mounts secrets readable by group or others (0644) by default.
    if (process.platform !== "win32" && (statSync(path).mode & 0o077) !== 0) {
      warn(`warning: the workload key file ${path} is readable by group or others; restrict it (chmod 600) where you can.`);
    }
  } catch (e) {
    throw invalidField(`Cannot read the workload key file ${path}: ${(e as NodeJS.ErrnoException).code ?? "read error"}.`, "workload-key", WORKLOAD_KEY_HINT);
  }
  const bad = (why: string): KError => invalidField(`The workload key file ${path} ${why}.`, "workload-key", WORKLOAD_KEY_HINT);
  let privateKey: KeyObject;
  try {
    const trimmed = text.trim();
    if (trimmed.startsWith("{")) {
      const jwk = JSON.parse(trimmed) as { kty?: unknown; crv?: unknown; d?: unknown };
      if (jwk.kty !== "EC" || jwk.crv !== "P-256") throw bad("is not an EC P-256 key (a workload key is P-256 only)");
      if (typeof jwk.d !== "string") throw bad("holds no private key (the `d` member is missing)");
      privateKey = createPrivateKey({ key: jwk as object, format: "jwk" });
    } else {
      privateKey = createPrivateKey(trimmed);
    }
  } catch (e) {
    if (e instanceof KError) throw e;
    throw bad("is not a readable PEM or JWK private key");
  }
  const details = privateKey.asymmetricKeyDetails;
  if (privateKey.asymmetricKeyType !== "ec" || details?.namedCurve !== "prime256v1") {
    throw bad("is not an EC P-256 key (a workload key is P-256 only)");
  }
  const pub = createPublicKey(privateKey).export({ format: "jwk" });
  return { privateKey, jwk: { kty: "EC", crv: "P-256", x: pub.x, y: pub.y } };
}

/** The path of the workload key: `--workload-key`, then `K9O_WORKLOAD_KEY`. Undefined when neither is set. */
export function resolveWorkloadKeyPath(flags: Record<string, string>, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const fromEnv = env["K9O_WORKLOAD_KEY"];
  return flags["workload-key"] ?? (fromEnv !== undefined && fromEnv.length > 0 ? fromEnv : undefined);
}

/** True when an external-token source was named on purpose (a flag or a variable, not GitHub's ambient ones). */
export function explicitOidcSource(flags: Record<string, string>, env: NodeJS.ProcessEnv = process.env): boolean {
  const set = (v: string | undefined): boolean => v !== undefined && v.length > 0;
  return flags["oidc-token-file"] !== undefined || flags["oidc-audience"] !== undefined || set(env["K9O_OIDC_TOKEN"]) || set(env["K9O_OIDC_AUDIENCE"]);
}

function b64url(input: Buffer | string): string {
  return Buffer.from(input).toString("base64url");
}

/**
 * A workload signs in over https, or over http only to a loopback host (a local run, a test). Over plain http the
 * federated branch would send the external OIDC token in clear, and that token is not bound to any key: whoever sees
 * it can exchange it. The key branch sends only a proof, but the same rule keeps both branches alike. Call before a
 * token is read or a request is sent.
 *
 * This is the shared rule (`classifyBaseUrlTransport` in `@k9o/core`) with the opt-in fixed OFF: neither
 * `K9O_ALLOW_INSECURE_HTTP` nor any option reopens it.
 */
export function assertWorkloadBaseUrlSecure(baseUrl: string): void {
  if (classifyBaseUrlTransport(baseUrl, false) !== "refused") return;
  throw invalidField(
    "Workload sign-in needs an https base URL; plain http is allowed only for localhost.",
    "base-url",
    "Use an https:// base URL (an org host or the platform host). Nothing was read or sent.",
  );
}

/**
 * The `htu` the gateway compares a proof with (its `canonicalHtu`, auth/dpop-htu.ts): the target without query or
 * fragment. The gateway answers behind a TLS edge that forwards plain http, so it names `https` and drops a default
 * port (80, 443) whatever scheme the client addressed; only a loopback host (local runs, tests) keeps its own scheme
 * and port. Building `htu` the same way means a proof for `http://host/...` still passes at the gateway.
 */
export function canonicalHtu(url: string): string {
  const u = new URL(url);
  if (isLoopbackHost(u.hostname)) return `${u.origin}${u.pathname}`;
  const port = u.port === "" || u.port === "80" || u.port === "443" ? "" : `:${u.port}`;
  return `https://${u.hostname}${port}${u.pathname}`;
}

/**
 * Build a DPoP proof JWS for one request, signed with `input.key`, or with a fresh ES256 (P-256) key that is
 * discarded on return. Header `{ typ: "dpop+jwt", alg: "ES256", jwk }`, claims `{ htm, htu, iat, jti }` (plus `ath`
 * when an access token is given), signature as raw r||s.
 */
export function buildDpopProof(input: DpopProofInput): string {
  const key = input.key ?? createDpopKey();
  const header = { typ: "dpop+jwt", alg: "ES256", jwk: key.jwk };
  const claims = {
    htm: (input.method ?? "POST").toUpperCase(),
    htu: canonicalHtu(input.url),
    iat: input.nowSec ?? Math.floor(Date.now() / 1000),
    jti: input.jti ?? randomUUID(),
    ...(input.accessToken !== undefined ? { ath: createHash("sha256").update(input.accessToken).digest("base64url") } : {}),
  };
  const signingInput = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(claims))}`;
  const signature = cryptoSign("sha256", Buffer.from(signingInput), { key: key.privateKey, dsaEncoding: "ieee-p1363" });
  return `${signingInput}.${b64url(signature)}`;
}

export type OidcTokenSource = {
  oidcTokenFile?: string | undefined;
  oidcToken?: string | undefined;
  oidcAudience?: string | undefined;
  requestUrl?: string | undefined;
  requestToken?: string | undefined;
};

/** Read the token sources from flags and environment (flags win). */
export function oidcSourceFromEnv(flags: Record<string, string>, env: NodeJS.ProcessEnv = process.env): OidcTokenSource {
  const nonEmpty = (v: string | undefined): string | undefined => (v !== undefined && v.length > 0 ? v : undefined);
  return {
    oidcTokenFile: flags["oidc-token-file"],
    oidcToken: nonEmpty(env["K9O_OIDC_TOKEN"]),
    oidcAudience: flags["oidc-audience"] ?? nonEmpty(env["K9O_OIDC_AUDIENCE"]),
    requestUrl: nonEmpty(env["ACTIONS_ID_TOKEN_REQUEST_URL"]),
    requestToken: nonEmpty(env["ACTIONS_ID_TOKEN_REQUEST_TOKEN"]),
  };
}

function invalidField(message: string, field: string, recommendation: string | null): KError {
  return new KError({
    code: "K9O_INVALID_FIELD_VALUE",
    message,
    context: { field },
    recommendation,
  });
}

export function noOidcTokenError(): KError {
  return new KError({
    code: "K9O_MISSING_OIDC_TOKEN",
    message: "Workload federation needs an external OIDC token, and none was found.",
    context: {},
    recommendation:
      "Pass --oidc-token-file <path> or set K9O_OIDC_TOKEN. On GitHub Actions, add `permissions: id-token: write` " +
      "to the job so ACTIONS_ID_TOKEN_REQUEST_URL is set, and give --oidc-audience (or K9O_OIDC_AUDIENCE).",
  });
}

/**
 * The GitHub Actions OIDC token request goes over https, or over http only to a loopback host (a test). The request
 * carries the runner's request token as a bearer, and the answer is a token bound to no key, so plain http to any other
 * host is refused with no opt-in: this is the shared rule (`classifyBaseUrlTransport` in `@k9o/core`) with the opt-in
 * fixed OFF. A URL that does not parse is refused too. Names only the host.
 */
export function assertOidcRequestUrlSecure(requestUrl: string): void {
  if (classifyBaseUrlTransport(requestUrl, false) !== "refused") return;
  let host = "";
  try {
    host = new URL(requestUrl).host;
  } catch {
    host = "";
  }
  throw new KError({
    code: "K9O_INVALID_FIELD_VALUE",
    message:
      host === ""
        ? "ACTIONS_ID_TOKEN_REQUEST_URL is not an http(s) URL."
        : `The GitHub Actions OIDC token request to ${host} is refused: it is plain http to a host that is not loopback, and it carries the runner's request token.`,
    context: { field: "ACTIONS_ID_TOKEN_REQUEST_URL", host },
    recommendation: "ACTIONS_ID_TOKEN_REQUEST_URL must be https. K9O_ALLOW_INSECURE_HTTP does not apply to it.",
  });
}

/**
 * Find the external OIDC token. Order: `--oidc-token-file`, then `K9O_OIDC_TOKEN`, then the GitHub Actions
 * token endpoint (needs an audience). The token is returned, never logged.
 */
export async function resolveOidcToken(src: OidcTokenSource, deps: { fetch?: FetchFn | undefined } = {}): Promise<string> {
  if (src.oidcTokenFile !== undefined) {
    if (src.oidcTokenFile === "true" || src.oidcTokenFile.length === 0) {
      throw invalidField("--oidc-token-file needs a file path.", "oidc-token-file", null);
    }
    let text: string;
    try {
      text = readFileSync(src.oidcTokenFile, "utf8");
    } catch (e) {
      throw invalidField(
        `Cannot read the OIDC token file ${src.oidcTokenFile}: ${(e as NodeJS.ErrnoException).code ?? "read error"}.`,
        "oidc-token-file",
        null,
      );
    }
    const token = text.trim();
    if (token.length === 0) throw invalidField(`The OIDC token file ${src.oidcTokenFile} is empty.`, "oidc-token-file", null);
    return token;
  }
  if (src.oidcToken !== undefined && src.oidcToken.trim().length > 0) return src.oidcToken.trim();

  if (src.requestUrl !== undefined && src.requestToken !== undefined) {
    if (src.oidcAudience === undefined || src.oidcAudience.length === 0 || src.oidcAudience === "true") {
      throw new KError({
        code: "K9O_MISSING_OIDC_AUDIENCE",
        message: "GitHub Actions issues the OIDC token for an audience, and none was given.",
        context: {},
        recommendation: "Pass --oidc-audience <aud> or set K9O_OIDC_AUDIENCE to the audience the workload's trust config expects.",
      });
    }
    // Before the request token is put in a header and before anything is sent: plain http off loopback is refused,
    // whatever K9O_ALLOW_INSECURE_HTTP says.
    assertOidcRequestUrlSecure(src.requestUrl);
    const url = new URL(src.requestUrl);
    url.searchParams.set("audience", src.oidcAudience);
    const fetchImpl = deps.fetch ?? globalThis.fetch;
    let res: Response;
    try {
      // Redirects by hand under the shared policy, opt-in fixed off: the runner's bearer never goes to another origin,
      // and a hop never reaches plain http off loopback.
      res = await fetchWithRedirectPolicy(
        fetchImpl,
        url.toString(),
        { method: "GET", headers: { authorization: `Bearer ${src.requestToken}`, accept: "application/json" } },
        { allowInsecureHttp: false, makeError: redirectKError },
      );
    } catch (e) {
      if (e instanceof KError) throw e;
      throw new KError({
        code: "K9O_UPSTREAM_UNAVAILABLE",
        message: "Could not reach the GitHub Actions OIDC token endpoint.",
        context: { host: url.host },
        recommendation: "Retry the step. Check that the job has `permissions: id-token: write`.",
      });
    }
    if (!res.ok) {
      throw new KError({
        code: "K9O_MISSING_OIDC_TOKEN",
        message: `The GitHub Actions OIDC token endpoint refused the request (HTTP ${res.status}).`,
        context: { status: res.status },
        recommendation: "Check that the job has `permissions: id-token: write`.",
      });
    }
    let value: unknown;
    try {
      value = ((await res.json()) as { value?: unknown }).value;
    } catch {
      value = undefined;
    }
    if (typeof value !== "string" || value.length === 0) {
      throw new KError({
        code: "K9O_MISSING_OIDC_TOKEN",
        message: "The GitHub Actions OIDC token endpoint returned no token.",
        context: {},
        recommendation: null,
      });
    }
    return value;
  }
  throw noOidcTokenError();
}

export type ExchangeResult = {
  accessToken: string;
  tokenType: string;
  expiresIn: number;
  cnf: unknown;
  /** The exchange key, present when the token is bound to it (`cnf`): every later request needs a proof from it. */
  dpopKey: DpopKey | null;
};

const EXCHANGE_HINT =
  "The workload must be registered in this project, and its trust config must match the token's issuer, " +
  "audience and claims.";
const KEY_EXCHANGE_HINT =
  "The workload must be a key-bound workload registered in this project, and the key file must be its registered " +
  "P-256 key. The token request carries no external token.";

function redact(err: KError, secrets: string[]): KError {
  const scrub = (s: string): string =>
    secrets.reduce((acc, t) => (typeof acc === "string" && typeof t === "string" && t.length > 0 ? acc.split(t).join("[redacted]") : acc), s);
  let context: Record<string, unknown> = {};
  try {
    context = JSON.parse(scrub(JSON.stringify(err.context))) as Record<string, unknown>;
  } catch {
    context = {};
  }
  return new KError({
    code: err.code,
    message: scrub(err.message),
    context,
    recommendation: typeof err.recommendation === "string" ? scrub(err.recommendation) : null,
    retryAfterSec: err.retryAfterSec,
    status: err.status,
    requestId: err.requestId,
  });
}

/** Add the registration and trust-config hint to the gateway's refusal, keeping any recommendation it gave. */
function withHint(err: KError, hint: string = EXCHANGE_HINT): KError {
  const rec = err.recommendation === null ? hint : `${err.recommendation} ${hint}`;
  return new KError({
    code: err.code,
    message: err.message,
    context: err.context as Record<string, unknown>,
    recommendation: rec,
    retryAfterSec: err.retryAfterSec,
    status: err.status,
    requestId: err.requestId,
  });
}

export type ExchangeOptions = {
  baseUrl: string;
  projectSlug: string;
  /** The federated identity id, `swi_...`. */
  workloadId: string;
  /** The external OIDC token of a federated workload. Omit it for a key-bound workload, and pass `key`. */
  oidcToken?: string | undefined;
  /** The registered key of a key-bound workload: signs the sign-in proof and every later request proof. */
  key?: DpopKey | undefined;
  tag?: string | undefined;
  orgSlug?: string | undefined;
  fetch?: FetchFn | undefined;
  /** Test seam. */
  nowSec?: number | undefined;
};

/** Exchange the external OIDC token at the gateway. Returns the platform token; throws a KError on refusal. */
export async function exchangeWorkloadToken(opts: ExchangeOptions): Promise<ExchangeResult> {
  assertWorkloadBaseUrlSecure(opts.baseUrl);
  if ((opts.oidcToken === undefined) === (opts.key === undefined)) {
    throw invalidField("A workload signs in with an external OIDC token or with its registered key, not both and not neither.", "workload-key", null);
  }
  const keyBound = opts.key !== undefined;
  const hint = keyBound ? KEY_EXCHANGE_HINT : EXCHANGE_HINT;
  const path = `/@${opts.projectSlug}/workloads/${encodeURIComponent(opts.workloadId)}/token`;
  // Looked at before it is parsed: a URL parser resolves dot segments away.
  if (hasDotSegment(path)) throw invalidField("A request path cannot contain a dot segment.", "workload-id", null);
  const url = new URL(path, opts.baseUrl);
  const dpopKey = opts.key ?? createDpopKey();
  const proof = buildDpopProof({ url: url.toString(), method: "POST", key: dpopKey, ...(opts.nowSec !== undefined ? { nowSec: opts.nowSec } : {}) });
  const fetchImpl = opts.fetch ?? globalThis.fetch;
  const headers: Record<string, string> = {
    accept: "application/json",
    "content-type": "application/json",
    dpop: proof,
    ...(opts.orgSlug !== undefined ? { "x-k9o-org-slug": opts.orgSlug } : {}),
  };
  const body = JSON.stringify({ ...(opts.oidcToken !== undefined ? { oidc_token: opts.oidcToken } : {}), ...(opts.tag !== undefined ? { tag: opts.tag } : {}) });

  let res: Response;
  try {
    // Redirects by hand under the shared policy, opt-in fixed off: the body (an external token) never goes to another
    // origin, and a hop never reaches plain http off loopback.
    res = await fetchWithRedirectPolicy(fetchImpl, url.toString(), { method: "POST", headers, body }, { allowInsecureHttp: false, makeError: redirectKError });
  } catch (e) {
    if (e instanceof KError) throw e;
    throw new KError({
      code: "K9O_UPSTREAM_UNAVAILABLE",
      message: `Network error reaching ${url.origin} for the workload token exchange.`,
      context: { host: url.host },
      recommendation: "Check connectivity to the gateway.",
    });
  }

  let parsed: unknown;
  try {
    parsed = await res.json();
  } catch {
    throw new KError({
      code: "K9O_INTERNAL_ERROR",
      message: `The token exchange returned HTTP ${res.status} with a body that is not JSON.`,
      context: { status: res.status },
      status: res.status,
    });
  }

  if (!res.ok) {
    const wire = parsed as Partial<KErrorWire> | null;
    if (wire !== null && typeof wire === "object" && typeof wire.code === "string" && typeof wire.message === "string") {
      throw withHint(redact(kerrorFromWire(wire as KErrorWire, res.status), [...(opts.oidcToken !== undefined ? [opts.oidcToken] : []), proof]), hint);
    }
    throw new KError({
      code: "K9O_INTERNAL_ERROR",
      message: `The token exchange returned HTTP ${res.status} with an unrecognised body.`,
      context: { status: res.status },
      status: res.status,
      recommendation: hint,
    });
  }

  const data = (parsed as { data?: Record<string, unknown> } | null)?.data;
  const accessToken = data?.["access_token"];
  const expiresIn = data?.["expires_in"];
  if (typeof accessToken !== "string" || accessToken.length === 0 || typeof expiresIn !== "number") {
    throw new KError({
      code: "K9O_INTERNAL_ERROR",
      message: "The token exchange response is missing access_token or expires_in.",
      context: { status: res.status },
      status: res.status,
    });
  }
  if (keyBound) {
    // The token must be bound to the key we hold; anything else could never be used with it.
    const cnfJkt = (data?.["cnf"] as { jkt?: unknown } | null | undefined)?.jkt;
    if (cnfJkt !== dpopKeyThumbprint(dpopKey.jwk)) {
      throw new KError({
        code: "K9O_INTERNAL_ERROR",
        message: "The token the gateway issued is not bound to the workload key that signed in.",
        context: { status: res.status },
        status: res.status,
        recommendation: KEY_EXCHANGE_HINT,
      });
    }
  }
  return {
    accessToken,
    tokenType: typeof data?.["token_type"] === "string" ? (data["token_type"] as string) : "Bearer",
    expiresIn,
    cnf: data?.["cnf"] ?? null,
    dpopKey: data?.["cnf"] !== undefined && data?.["cnf"] !== null ? dpopKey : null,
  };
}

/**
 * Wrap a fetch so each request carries a fresh DPoP proof for the platform token: `htm` and `htu` from the request,
 * `ath` from the token, a new `jti` every call (a retry signs again). The key stays in memory.
 */
export function dpopFetch(base: FetchFn, accessToken: string, key: DpopKey, baseUrl: string): FetchFn {
  return ((input: Parameters<FetchFn>[0], init?: Parameters<FetchFn>[1]) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? (typeof input === "object" && "method" in input ? input.method : undefined) ?? "GET").toUpperCase();
    const headers = new Headers(init?.headers);
    // The core HTTP layer calls this once per redirect hop. The token and a proof go only to the session's own origin or
    // its regional sibling; a hop anywhere else gets neither (the core has already dropped the other credentials).
    if (isSessionOrigin(baseUrl, url)) {
      headers.set("authorization", `DPoP ${accessToken}`);
      headers.set("dpop", buildDpopProof({ url, method, key, accessToken }));
    } else {
      headers.delete("authorization");
      headers.delete("dpop");
    }
    return base(input, { ...init, headers });
  }) as FetchFn;
}

/**
 * True when `target` is the session's own origin, or the regional host of the same org on https (the host the core
 * client moves to after its region probe: same org, family and apex, a region code added). Pure; never throws.
 */
export function isSessionOrigin(baseUrl: string, target: string): boolean {
  try {
    const b = new URL(baseUrl);
    const t = new URL(target);
    if (b.origin === t.origin) return true;
    if (t.protocol !== "https:" || t.port !== "" || t.username !== "" || t.password !== "") return false;
    const from = parseApiHost(b.hostname);
    const to = parseApiHost(t.hostname);
    if (from === null || to === null || from.orgSlug === null || from.region !== null || to.region === null) return false;
    return to.orgSlug === from.orgSlug && to.family === from.family && to.apex === from.apex;
  } catch {
    return false;
  }
}

/** A refused redirect as a KError. */
function redirectKError(r: RedirectRefusal): KError {
  return new KError({ code: r.code, message: r.message, context: { ...r.context }, recommendation: r.recommendation, status: r.status === 0 ? null : r.status });
}

/** The platform token for this process: in memory only, set by one exchange per run. */
export type FederatedSession = {
  workloadId: string;
  orgSlug: string | null;
  projectSlug: string;
  baseUrl: string;
  accessToken: string;
  tokenType: string;
  expiresIn: number;
  /** Set when the token is bound to the exchange key; null for a bearer-mode workload. */
  dpopKey: DpopKey | null;
  /** True when the workload signed in with its registered key, not an external token. */
  keyBound?: boolean;
};

let session: FederatedSession | null = null;

export function getFederatedSession(): FederatedSession | null {
  return session;
}

export function setFederatedSession(s: FederatedSession | null): void {
  session = s;
}
