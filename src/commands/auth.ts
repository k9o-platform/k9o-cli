/**
 * `k9o login` / `k9o logout` / `k9o whoami`, plus the client factory every
 * other command uses.
 *
 * Auth flow:
 *   - `login` signs in as the OPERATOR and persists the tokens into the
 *     credentials file at `~/.k9o/credentials` (mode 0600). By default it is a
 *     browser device login (`device-login.ts`): the operator types a code in the
 *     Console. `--method password` (or `K9O_LOGIN_METHOD=password`) is the explicit
 *     alternative: `POST /auth/sign-in` with email and password, then the MFA
 *     challenge when the org requires one (`operator-auth.ts`). Both store the
 *     session the same way.
 *   - `logout` clears the active profile from the credentials file.
 *   - `whoami` prints the active profile's user + org + active project.
 *
 * For CI / automation use a service token: set `K9O_SERVICE_TOKEN` (sent as
 * the Bearer token, no login needed) and give the org and project through
 * flags or environment (`--org`/`K9O_ORG`, `--project`/`K9O_PROJECT`,
 * `--base-url`/`K9O_BASE_URL`).
 *
 * Workload sign-in: `--workload-id swi_...` (or `K9O_WORKLOAD_ID`) gets a
 * short-lived platform token, held in memory for the run (see `federation.ts`).
 * A federated workload exchanges an external OIDC token. A key-bound workload
 * signs in with a DPoP proof of its registered P-256 key, read from the file
 * named by `--workload-key` (or `K9O_WORKLOAD_KEY`); the key's presence picks
 * that branch. A `wl_...` id (a tenant workload) is not operable: it fails
 * fast with a clear error rather than falling through to "run k9o login".
 */

import { createClient, resolveBaseUrl, assertSecureBaseUrl, validateSlug, parseApiHost, KError } from "@k9o/core";
import { promptLine, promptSecret } from "../prompt.ts";
import type { ParsedArgs } from "../args.ts";
import {
  readCredentials,
  writeCredentials,
  resolveActiveProfile,
  resolveProjectContext,
  resolveOrgContext,
  type Profile,
} from "../config-store.ts";
import { emitSuccess, emitError, resolveOutputFormat } from "../output.ts";
import { EXIT_SUCCESS, EXIT_AUTH, EXIT_USAGE, exitCodeForError } from "../exit-codes.ts";
import { refreshOn401Fetch } from "../session-refresh.ts";
import { operatorSignIn, operatorRefresh, epochSecondsToIso, type OperatorSession } from "../operator-auth.ts";
import { deviceSignIn, shouldOpenBrowser, DeviceLoginCancelled, type DeviceLoginOptions } from "../device-login.ts";
import {
  FEDERATED_WORKLOAD_ID_PATTERN,
  exchangeWorkloadToken,
  assertWorkloadBaseUrlSecure,
  explicitOidcSource,
  getFederatedSession,
  loadWorkloadKey,
  oidcSourceFromEnv,
  resolveWorkloadKeyPath,
  resolveOidcToken,
  setFederatedSession,
  dpopFetch,
  type FederatedSession,
} from "../federation.ts";

/** Strict ASCII identifier, at most 63 chars. Used for `--workload-tag` / `K9O_WORKLOAD_TAG`: a self-asserted, correlation-only string, never a security discriminator. */
const IDENTIFIER_PROFILE_PATTERN = /^[a-z0-9]([a-z0-9._-]*[a-z0-9])?$/;
const IDENTIFIER_PROFILE_MAX_LENGTH = 63;

/** `wl_<base62>` workload id shape. */
const WORKLOAD_ID_PATTERN = /^wl_[0-9A-Za-z]+$/;

/** Refresh the cached access token when it expires within this many milliseconds. */
const REFRESH_SKEW_MS = 30_000;

/**
 * Validate a `--workload-tag` / `K9O_WORKLOAD_TAG` value. Reject, never
 * sanitize: an invalid tag is a hard error, never silently truncated or
 * stripped.
 */
export function validateWorkloadTag(tag: string): void {
  if (tag.length === 0 || tag.length > IDENTIFIER_PROFILE_MAX_LENGTH || !IDENTIFIER_PROFILE_PATTERN.test(tag)) {
    throw new KError({
      code: "K9O_INVALID_CHARACTER",
      message: `--workload-tag / K9O_WORKLOAD_TAG must be lowercase ASCII letters, digits, '.', '_', '-' only, 1-${IDENTIFIER_PROFILE_MAX_LENGTH} chars, no leading/trailing separator.`,
      context: { field: "workload-tag", value: tag },
      recommendation: "Example: --workload-tag prod  or  --workload-tag host-01",
    });
  }
}

/**
 * Resolve `--workload-id` / `K9O_WORKLOAD_ID`. Returns `undefined` when
 * workload-identity mode is not selected. Validates the `wl_<base62>` format
 * and (if present) the tag eagerly, so a malformed selector fails at parse
 * time rather than deep in a command.
 */
export function resolveWorkloadId(flags: ParsedArgs["flags"]): string | undefined {
  const fromEnv = process.env["K9O_WORKLOAD_ID"];
  const workloadId = flags["workload-id"] ?? (fromEnv !== undefined && fromEnv.length > 0 ? fromEnv : undefined);
  if (workloadId === undefined) return undefined;
  if (!WORKLOAD_ID_PATTERN.test(workloadId) && !FEDERATED_WORKLOAD_ID_PATTERN.test(workloadId)) {
    throw new KError({
      code: "K9O_INVALID_FIELD_VALUE",
      message: `--workload-id / K9O_WORKLOAD_ID must start with swi_ (keyless federation) or wl_ (bound key), got: ${workloadId}`,
      context: { field: "workload-id", value: workloadId },
      recommendation: null,
    });
  }
  const tag = flags["workload-tag"] ?? process.env["K9O_WORKLOAD_TAG"];
  if (tag !== undefined) validateWorkloadTag(tag);
  return workloadId;
}

/** True when the workload id selects keyless federation (`swi_...`). */
export function isFederatedWorkloadId(workloadId: string | undefined): workloadId is string {
  return workloadId !== undefined && workloadId.startsWith("swi_");
}

/**
 * Federation mode: exchange the external OIDC token for a platform token, once per run, and keep it in memory.
 * Call before the first authenticated request. A no-op outside federation mode or when already exchanged.
 */
export async function prepareFederation(
  args: ParsedArgs,
  deps: { fetch?: typeof globalThis.fetch | undefined } = {},
): Promise<FederatedSession | null> {
  const workloadId = resolveWorkloadId(args.flags);
  if (!isFederatedWorkloadId(workloadId)) return null;
  const existing = getFederatedSession();
  if (existing !== null && existing.workloadId === workloadId) return existing;

  const baseUrlInput = args.flags["base-url"] ?? process.env["K9O_BASE_URL"];
  const orgSlug = resolveOrgContext(args.flags, undefined);
  const projectSlug = resolveProjectContext(args.flags, undefined);
  if (projectSlug === null) throw missingProjectContextError();
  if (baseUrlInput === undefined && orgSlug === null) throw missingOrgContextError();
  validateSlug(projectSlug, "project");
  if (orgSlug !== null) validateSlug(orgSlug, "org");
  const baseUrl = resolveBaseUrl(baseUrlInput, orgSlug ?? undefined);
  // Before the key is loaded or an OIDC token is read: over plain http the token would travel in clear.
  assertWorkloadBaseUrlSecure(baseUrl);
  const tag = args.flags["workload-tag"] ?? process.env["K9O_WORKLOAD_TAG"];

  // The branch is chosen by what the caller supplies: a key file means a key-bound workload (the gateway refuses an
  // external token on that branch), anything else is the federated exchange. Naming both is a mistake, not a choice.
  const keyPath = resolveWorkloadKeyPath(args.flags);
  if (keyPath !== undefined && explicitOidcSource(args.flags)) {
    throw new KError({
      code: "K9O_INVALID_FIELD_VALUE",
      message: "A workload signs in with its key (--workload-key) or with an external OIDC token, not both.",
      context: { field: "workload-key" },
      recommendation: "Drop the OIDC token source (--oidc-token-file, --oidc-audience, K9O_OIDC_TOKEN, K9O_OIDC_AUDIENCE), or drop the key.",
    });
  }
  const key = keyPath !== undefined ? loadWorkloadKey(keyPath) : undefined;
  const oidcToken = key === undefined ? await resolveOidcToken(oidcSourceFromEnv(args.flags), { fetch: deps.fetch }) : undefined;
  const res = await exchangeWorkloadToken({
    baseUrl,
    projectSlug,
    workloadId,
    ...(oidcToken !== undefined ? { oidcToken } : {}),
    ...(key !== undefined ? { key } : {}),
    ...(tag !== undefined ? { tag } : {}),
    ...(orgSlug !== null ? { orgSlug } : {}),
    fetch: deps.fetch,
  });
  const session: FederatedSession = {
    keyBound: key !== undefined,
    workloadId,
    orgSlug,
    projectSlug,
    baseUrl,
    accessToken: res.accessToken,
    tokenType: res.tokenType,
    expiresIn: res.expiresIn,
    dpopKey: res.dpopKey,
  };
  setFederatedSession(session);
  return session;
}

/**
 * Workload-identity mode is recognised but its token mint is not built yet.
 * Selecting it fails fast and honestly rather than falling through to a
 * misleading "no credentials, run k9o login" error.
 */
export function cwiModeNotYetOperableError(workloadId: string): KError {
  return new KError({
    code: "K9O_INVALID_FIELD_VALUE",
    message:
      `Workload-identity mode is selected (workload ${workloadId}) but not yet operable — the underlying ` +
      "token exchange isn't built yet.",
    context: { workloadId },
    recommendation: "Use k9o login or K9O_SERVICE_TOKEN until workload-identity mode lands.",
  });
}

const PROJECT_CONTEXT_PRECEDENCE_HINT =
  "Resolve project context via one of (highest precedence first): " +
  "1. --project <slug> flag; " +
  "2. K9O_PROJECT env var; " +
  "3. active project from config (`k9o project set-active <slug>`).";

const ORG_CONTEXT_PRECEDENCE_HINT =
  "Resolve org context via one of (highest precedence first): " +
  "1. --org <slug> flag; " +
  "2. K9O_ORG env var; " +
  "3. the org bound to the active profile at login.";

/** The error for a command that needs a project but none could be resolved. Exit 65. */
export function missingProjectContextError(): KError {
  return new KError({
    code: "K9O_MISSING_PROJECT_CONTEXT",
    message:
      "This command requires a project context, but none could be resolved.",
    context: { canonicalCode: "MISSING_PROJECT_CONTEXT" },
    recommendation: PROJECT_CONTEXT_PRECEDENCE_HINT,
  });
}

/** The org-symmetric twin of `missingProjectContextError`. Exit 65. */
export function missingOrgContextError(): KError {
  return new KError({
    code: "K9O_MISSING_ORG_CONTEXT",
    message: "This command requires an org context, but none could be resolved.",
    context: { canonicalCode: "MISSING_ORG_CONTEXT" },
    recommendation: ORG_CONTEXT_PRECEDENCE_HINT,
  });
}

/** The service token from `K9O_SERVICE_TOKEN`, or undefined when unset/empty. */
export function serviceTokenFromEnv(): string | undefined {
  const t = process.env["K9O_SERVICE_TOKEN"];
  return typeof t === "string" && t.length > 0 ? t : undefined;
}


export type LoginDeps = {
  fetch?: typeof globalThis.fetch | undefined;
  /** Test seams for the device login: clock, sleep, browser opener. */
  device?: Pick<DeviceLoginOptions, "sleep" | "now" | "openBrowser" | "signal" | "print"> | undefined;
};

export type LoginMethod = "device" | "password";

/** Exit status for a login ended with Ctrl-C (128 + SIGINT). */
const EXIT_INTERRUPTED = 130;

/**
 * Pick the login method. `--method` (or `K9O_LOGIN_METHOD`) wins. With neither, the flags and variable that only mean
 * something for a password sign-in select it, so a script that sets `K9O_PASSWORD` (or passes `--email` or
 * `--mfa-code`) keeps working unchanged instead of switching to a flow it cannot complete. Everything else is the
 * device login.
 */
export function resolveLoginMethod(flags: ParsedArgs["flags"]): { method: LoginMethod; explicit: boolean } {
  const raw = flags["method"] ?? process.env["K9O_LOGIN_METHOD"];
  if (raw !== undefined && raw !== "") {
    if (raw !== "device" && raw !== "password") {
      throw new KError({
        code: "K9O_INVALID_FIELD_VALUE",
        message: `--method / K9O_LOGIN_METHOD must be "device" or "password", got: ${raw}`,
        context: { field: "method" },
        recommendation: "k9o login --method device   or   k9o login --method password",
      });
    }
    return { method: raw, explicit: true };
  }
  const pw = process.env["K9O_PASSWORD"];
  if ((pw !== undefined && pw.length > 0) || flags["email"] !== undefined || flags["mfa-code"] !== undefined) {
    return { method: "password", explicit: false };
  }
  return { method: "device", explicit: false };
}

export async function cmdLogin(args: ParsedArgs, deps: LoginDeps = {}): Promise<number> {
  const format = resolveOutputFormat(args.flags);
  if (args.flags["help"] === "true") {
    process.stdout.write(`
k9o login — sign in as an operator

USAGE
  k9o login [--org <slug>] [--base-url <url>] [--project <slug>]
            [--method device|password] [--no-browser]
  k9o login --method password [--email <email>] [--mfa-code -] ...

  Signs you in as an operator (not as a project end user). Two methods:

  --method device (the default)  Browser sign-in. The CLI prints a short code and
      the Console address, and opens the address in your browser when it can
      (not in CI, with no terminal, or with --no-browser / K9O_NO_BROWSER=1).
      Type the code in the Console and approve; the CLI collects the session.
      Your Console login and its multi-factor step do the approval, so the CLI
      asks for no password and no code. The code expires after a few minutes;
      Ctrl-C cancels without saving anything.
  --method password  Your operator email and password. If your organisation
      requires multi-factor authentication you are asked for an
      authenticator-app code: type it at the prompt, pipe it in with --mfa-code -
      (stdin), or set K9O_MFA_CODE in scripts. The code is never accepted as a
      command-line value.
      If you have no authenticator enrolled yet, enroll one in the Console first.

  --method (env K9O_LOGIN_METHOD) picks the method. Without it, --email,
  --mfa-code or K9O_PASSWORD select password sign-in, so existing scripts keep
  working; otherwise it is the device login. --email and --mfa-code are refused
  with --method device. A script that cannot approve in a browser uses
  --method password with K9O_PASSWORD, or K9O_SERVICE_TOKEN (below).

  --base-url defaults to the public cloud and derives the org host from --org.
  Give --base-url explicitly for a self-hosted or internal host, or pass an
  org host that already includes the org (e.g. https://acme.api.example.com).
  The base URL must be https:// unless its host is loopback (localhost,
  127.0.0.1, [::1], *.localhost); a plain http:// host is refused before you
  are asked for anything. An internal install that serves only http sets
  K9O_ALLOW_INSECURE_HTTP=1 for each run (it is never saved to the profile);
  your password and tokens then travel unencrypted. Workload sign-in refuses
  plain http whatever K9O_ALLOW_INSECURE_HTTP says.
  --project sets the default project for later commands (optional).
  base-url / org / project / email / password / mfa-code also read from
  K9O_BASE_URL / K9O_ORG / K9O_PROJECT / K9O_EMAIL / K9O_PASSWORD / K9O_MFA_CODE.
  Password sign-in prompts for email and password if omitted. There is no --password flag: a password on the
  command line shows in shell history and the process list. Scripts set K9O_PASSWORD.

  For CI use K9O_SERVICE_TOKEN instead of logging in (see \`k9o --help\`).

  Workload sign-in from CI or a service (instead of a login or a stored secret):
    --workload-id <swi_...>      The workload id (env K9O_WORKLOAD_ID). Needs --org (or --base-url)
                                 and --project.
    --workload-key <path>        A key-bound workload: the file holding its registered P-256 private key
                                 (PEM or JWK; env K9O_WORKLOAD_KEY). The CLI signs in with a DPoP proof
                                 of that key, and proves it again on every request. The key is read from
                                 the file, never printed. Do not combine it with an OIDC token source.
    --workload-tag <label>       Optional label for the run (env K9O_WORKLOAD_TAG)
  A federated workload (no key) uses an external OIDC token:
    --oidc-token-file <path>     Read the external OIDC token from a file
    K9O_OIDC_TOKEN               ...or from this variable
    --oidc-audience <aud>        On GitHub Actions, the audience to request (env K9O_OIDC_AUDIENCE)
  On GitHub Actions the job needs \`permissions: id-token: write\`. The CLI exchanges the token once per
  run and keeps the result in memory; nothing is written to disk.
  Today that token carries no project grants, so commands after the exchange are refused. The exchange
  itself works (check it with \`k9o whoami\`). Use K9O_SERVICE_TOKEN to run commands in CI until then.

Examples:
  k9o login --org acme
  k9o login --org acme --project member-portal
  k9o login --org acme --method password --email me@acme.com
  k9o login --base-url https://platform.example.com --org acme
`.trim() + "\n");
    return EXIT_SUCCESS;
  }
  const baseUrlInput = args.flags["base-url"] ?? process.env["K9O_BASE_URL"];
  const orgFlag = args.flags["org"] ?? process.env["K9O_ORG"];
  const projectSlug = args.flags["project"] ?? process.env["K9O_PROJECT"];

  let baseUrl: string;
  let orgSlug = orgFlag;
  try {
    if (orgSlug !== undefined) validateSlug(orgSlug, "org");
    if (projectSlug !== undefined) validateSlug(projectSlug, "project");
    // --base-url is optional and defaults to the platform host; --org derives
    // the org host from it. An org host, self-hosted or dev host passes
    // through unchanged.
    baseUrl = resolveBaseUrl(baseUrlInput, orgSlug);
    // An org host (`<org>.<api host>`) already names the org: sign in to it without a separate --org, so a user in
    // several orgs is not asked to repeat what the URL says. A different --org is a mistake, not a choice.
    const hostOrg = parseApiHost(new URL(baseUrl).hostname)?.orgSlug ?? null;
    if (hostOrg !== null) {
      if (orgSlug !== undefined && orgSlug !== hostOrg) {
        throw new KError({
          code: "K9O_INVALID_FIELD_VALUE",
          message: `--org ${orgSlug} does not match the org in --base-url (${hostOrg})`,
          context: { org: orgSlug, baseUrlOrg: hostOrg },
          recommendation: "Drop --org, or use the platform base URL so --org picks the host",
          status: null,
        });
      }
      orgSlug = hostOrg;
    }
    // Plain http off loopback is refused before the email or password is read, unless K9O_ALLOW_INSECURE_HTTP opts in.
    // The opt-in is never written to the profile: every later run decides again from its own environment.
    assertSecureBaseUrl(baseUrl);
  } catch (e) {
    emitError(format, e);
    return exitCodeForError(e);
  }

  if (args.flags["password"] !== undefined) {
    emitError(format, new KError({
      code: "K9O_INVALID_FIELD_VALUE",
      message: "login takes no --password flag: a password on the command line shows in shell history and the process list",
      context: {},
      recommendation: "Type it at the prompt, or set K9O_PASSWORD for a script",
    }));
    return EXIT_USAGE;
  }

  // The MFA code is read from stdin (`--mfa-code -`), the prompt or K9O_MFA_CODE; a code given as the flag's value is
  // refused (the value is never echoed).
  const mfaFlag = args.flags["mfa-code"];
  if (mfaFlag !== undefined && mfaFlag !== "-") {
    emitError(format, new KError({
      code: "K9O_INVALID_FIELD_VALUE",
      message: "login takes no --mfa-code value: a code on the command line shows in shell history and the process list",
      context: {},
      recommendation: "Pass --mfa-code - and pipe the code in, type it at the prompt, or set K9O_MFA_CODE for a script",
    }));
    return EXIT_USAGE;
  }
  if (mfaFlag === "-" && (process.env["K9O_MFA_CODE"] ?? "").length > 0) {
    emitError(format, new KError({
      code: "K9O_INVALID_FIELD_VALUE",
      message: "give the MFA code once: --mfa-code - and K9O_MFA_CODE are both set",
      context: {},
      recommendation: "Drop one of them",
    }));
    return EXIT_USAGE;
  }

  let method: LoginMethod;
  try {
    const picked = resolveLoginMethod(args.flags);
    method = picked.method;
    if (method === "device") {
      const stray = ["email", "mfa-code"].find((f) => args.flags[f] !== undefined);
      if (stray !== undefined) {
        throw new KError({
          code: "K9O_INVALID_FIELD_VALUE",
          message: `--${stray} belongs to password sign-in and does nothing with --method device`,
          context: { field: stray },
          recommendation: "Add --method password, or drop the flag to sign in through the browser",
        });
      }
    }
  } catch (e) {
    emitError(format, e);
    return exitCodeForError(e);
  }

  try {
    let session: OperatorSession;
    if (method === "device") {
      const controller = new AbortController();
      // First Ctrl-C ends the wait cleanly (nothing is saved); a second one, while a request hangs, exits at once.
      const onSigint = (): void => {
        if (controller.signal.aborted) process.exit(EXIT_INTERRUPTED);
        controller.abort();
      };
      process.on("SIGINT", onSigint);
      try {
        session = await deviceSignIn({
          baseUrl,
          ...(orgSlug !== undefined ? { orgSlug } : {}),
          fetch: deps.fetch,
          openBrowser: shouldOpenBrowser(process.env, args.flags["no-browser"] === "true") ? undefined : false,
          signal: controller.signal,
          ...deps.device,
        });
      } finally {
        process.removeListener("SIGINT", onSigint);
      }
    } else {
      const email = args.flags["email"] ?? process.env["K9O_EMAIL"]
        ?? await promptLine("email: ");
      const password = process.env["K9O_PASSWORD"]
        ?? await promptSecret("password: ");
      const mfaCode = process.env["K9O_MFA_CODE"];
      session = await operatorSignIn({
        baseUrl,
        ...(orgSlug !== undefined ? { orgSlug } : {}),
        email,
        password,
        mfaCode,
        // `--mfa-code -` reads the code from stdin whatever it is (no echo on a terminal); otherwise only a terminal is asked.
        promptMfaCode: mfaFlag === "-" ? () => promptSecret("MFA code: ") : process.stdin.isTTY === true ? () => promptLine("MFA code: ") : undefined,
        fetch: deps.fetch,
      });
    }

    // Persist under the resolved profile name. The profile's base URL is the
    // org's host, derived from the org the gateway signed us into. Both methods
    // store the session identically.
    const profileBaseUrl = resolveBaseUrl(baseUrlInput, session.org.slug);
    const creds = readCredentials(args.flags["credentials-file"]);
    const profileName = resolveActiveProfile(args.flags, creds);
    const activeProject = projectSlug ?? session.project?.slug ?? null;
    creds.profiles[profileName] = {
      refreshToken: session.refreshToken ?? "",
      accessToken: session.accessToken,
      expiresAt: epochSecondsToIso(session.accessTokenExp),
      refreshTokenExpiresAt: session.refreshTokenExp !== null ? epochSecondsToIso(session.refreshTokenExp) : null,
      baseUrl: profileBaseUrl,
      orgSlug: session.org.slug,
      userId: session.user.id,
      userEmail: session.user.email,
      activeProjectSlug: activeProject,
    };
    creds.current = profileName;
    writeCredentials(creds, args.flags["credentials-file"]);

    emitSuccess(format, {
      data: {
        profile: profileName,
        userId: session.user.id,
        email: session.user.email,
        orgSlug: session.org.slug,
        activeProjectSlug: activeProject,
        mfaVerified: session.mfaVerified,
      },
      meta: {},
    }, (d) =>
      `Signed in as ${d.email} (${d.userId}) on org=${d.orgSlug}` +
      `${d.activeProjectSlug !== null ? ` project=${d.activeProjectSlug}` : " (no active project; run `k9o project set-active <slug>`)"}` +
      ` (profile=${d.profile})`,
    );

    return EXIT_SUCCESS;
  } catch (e) {
    if (e instanceof DeviceLoginCancelled) {
      process.stderr.write("Sign-in cancelled. Nothing was saved.\n");
      return EXIT_INTERRUPTED;
    }
    emitError(format, e);
    return exitCodeForError(e);
  }
}

export async function cmdLogout(args: ParsedArgs): Promise<number> {
  const format = resolveOutputFormat(args.flags);
  if (args.flags["help"] === "true") {
    process.stdout.write("k9o logout — clear local credentials for the active (or --profile) profile\n\nUSAGE\n  k9o logout [--profile <name>]\n");
    return EXIT_SUCCESS;
  }
  try {
    const creds = readCredentials(args.flags["credentials-file"]);
    const profileName = resolveActiveProfile(args.flags, creds);
    if (creds.profiles[profileName] === undefined) {
      emitSuccess(format, { data: { profile: profileName, alreadyClearedOrAbsent: true }, meta: {} },
        (d) => `Profile "${d.profile}" was already absent — nothing to clear.`);
      return EXIT_SUCCESS;
    }
    delete creds.profiles[profileName];
    writeCredentials(creds, args.flags["credentials-file"]);
    emitSuccess(format, { data: { profile: profileName, cleared: true }, meta: {} },
      (d) => `Cleared credentials for profile "${d.profile}".`);
    return EXIT_SUCCESS;
  } catch (e) {
    emitError(format, e);
    return exitCodeForError(e);
  }
}

export async function cmdWhoami(args: ParsedArgs, deps: { fetch?: typeof globalThis.fetch | undefined } = {}): Promise<number> {
  const format = resolveOutputFormat(args.flags);
  if (args.flags["help"] === "true") {
    process.stdout.write("k9o whoami — print the active identity\n\nUSAGE\n  k9o whoami [--profile <name>]\n\n  With K9O_SERVICE_TOKEN set, reports service-token mode instead of a profile.\n  With --workload-id swi_... (keyless federation, or --workload-key for a key-bound workload) it performs\n  the token exchange and reports the workload, org, project and how long the token lasts. Tokens are never printed.\n");
    return EXIT_SUCCESS;
  }
  try {
    if (isFederatedWorkloadId(resolveWorkloadId(args.flags))) {
      const fed = await prepareFederation(args, deps);
      if (fed === null) throw new Error("unreachable");
      emitSuccess(format, {
        data: {
          mode: fed.keyBound === true ? "key-bound-workload" : "federated-workload",
          workloadId: fed.workloadId,
          orgSlug: fed.orgSlug,
          activeProjectSlug: fed.projectSlug,
          expiresIn: fed.expiresIn,
        },
        meta: {},
      }, (d) =>
        `${d.mode === "key-bound-workload" ? "key-bound" : "federated"} workload ${d.workloadId} on org=${d.orgSlug ?? "(unset)"} project=${d.activeProjectSlug}, token valid for ${d.expiresIn}s`,
      );
      return EXIT_SUCCESS;
    }
    if (serviceTokenFromEnv() !== undefined) {
      emitSuccess(format, {
        data: {
          mode: "service-token",
          orgSlug: args.flags["org"] ?? process.env["K9O_ORG"] ?? null,
          activeProjectSlug: args.flags["project"] ?? process.env["K9O_PROJECT"] ?? null,
        },
        meta: {},
      }, (d) =>
        `service token (K9O_SERVICE_TOKEN) on org=${d.orgSlug ?? "(unset)"} project=${d.activeProjectSlug ?? "(unset)"}`,
      );
      return EXIT_SUCCESS;
    }
    const creds = readCredentials(args.flags["credentials-file"]);
    const profileName = resolveActiveProfile(args.flags, creds);
    const profile = creds.profiles[profileName];
    if (profile === undefined) {
      emitError(format, new KError({
        code: "UNAUTHENTICATED",
        message: `No credentials for profile "${profileName}". Run \`k9o login\` first.`,
        context: { profile: profileName },
        recommendation: "k9o login --org <slug>   (or set K9O_SERVICE_TOKEN for CI)",
      }));
      return EXIT_AUTH;
    }
    emitSuccess(format, {
      data: {
        profile: profileName,
        userId: profile.userId,
        email: profile.userEmail,
        orgSlug: profile.orgSlug,
        activeProjectSlug: profile.activeProjectSlug,
        baseUrl: profile.baseUrl,
      },
      meta: {},
    }, (d) => `${d.email} (${d.userId}) on org=${d.orgSlug}${d.activeProjectSlug !== null ? ` project=${d.activeProjectSlug}` : " (no active project)"} (profile=${d.profile})`);
    return EXIT_SUCCESS;
  } catch (e) {
    emitError(format, e);
    return exitCodeForError(e);
  }
}

/**
 * Refresh the active profile's access token when it has expired (or is about
 * to), using `POST /auth/refresh`. The refresh token is single-use, so the new
 * pair is written back to the credentials file immediately. A no-op in
 * service-token mode, workload-identity mode, with no stored profile, or when
 * the cached token is still valid. Called once by the dispatcher before an
 * authenticated command runs.
 */
export async function refreshSessionIfNeeded(
  args: ParsedArgs,
  deps: { fetch?: typeof globalThis.fetch | undefined; now?: () => number } = {},
): Promise<void> {
  if (serviceTokenFromEnv() !== undefined) return;
  if (resolveWorkloadId(args.flags) !== undefined) return;
  const credsPath = args.flags["credentials-file"];
  const creds = readCredentials(credsPath);
  const profileName = resolveActiveProfile(args.flags, creds);
  const profile = creds.profiles[profileName];
  if (profile === undefined || profile.expiresAt === null || profile.refreshToken.length === 0) return;
  const now = deps.now?.() ?? Date.now();
  const expiresMs = Date.parse(profile.expiresAt);
  if (!Number.isFinite(expiresMs) || expiresMs - now > REFRESH_SKEW_MS) return;

  await rotateStoredSession(creds, profile, profileName, credsPath, deps.fetch);
}

/** Spend the profile's refresh token for a new pair and save it to the credentials file straight away. */
async function rotateStoredSession(
  creds: ReturnType<typeof readCredentials>,
  profile: Profile,
  profileName: string,
  credsPath: string | undefined,
  fetchImpl: typeof globalThis.fetch | undefined,
): Promise<void> {
  try {
    const next = await operatorRefresh({ baseUrl: profile.baseUrl, refreshToken: profile.refreshToken, fetch: fetchImpl });
    profile.accessToken = next.accessToken;
    profile.expiresAt = epochSecondsToIso(next.accessTokenExp);
    profile.refreshToken = next.refreshToken;
    profile.refreshTokenExpiresAt = epochSecondsToIso(next.refreshTokenExp);
    writeCredentials(creds, credsPath);
  } catch (e) {
    if (e instanceof KError && (e.status === 401 || e.status === 403)) {
      throw new KError({
        code: "UNAUTHENTICATED",
        message: "Your session has expired and could not be refreshed.",
        context: { profile: profileName },
        recommendation: "Run `k9o login` to sign in again.",
      });
    }
    throw e;
  }
}

/**
 * Refresh after the gateway refused `failedToken` in the middle of a command. Reads the credentials file again first:
 * when it already holds a different access token (another process rotated the session) that token is used and no
 * refresh token is spent. Otherwise the same rotation and save as at command start.
 */
async function refreshAfterRejection(
  credsPath: string | undefined,
  profileName: string,
  failedToken: string,
  fetchImpl: typeof globalThis.fetch | undefined,
): Promise<string> {
  const creds = readCredentials(credsPath);
  const profile = creds.profiles[profileName];
  if (profile === undefined || profile.refreshToken.length === 0) {
    throw new KError({
      code: "UNAUTHENTICATED",
      message: "Your session has expired and could not be refreshed.",
      context: { profile: profileName },
      recommendation: "Run `k9o login` to sign in again.",
    });
  }
  if (profile.accessToken !== null && profile.accessToken !== undefined && profile.accessToken.length > 0 && profile.accessToken !== failedToken) {
    return profile.accessToken;
  }
  await rotateStoredSession(creds, profile, profileName, credsPath, fetchImpl);
  return profile.accessToken ?? "";
}

/**
 * Construct an authenticated K9oClient.
 *
 * Auth source, in order:
 *   0. Workload federation (`--workload-id swi_...`): the token `prepareFederation` exchanged.
 *   1. `K9O_SERVICE_TOKEN` (Bearer; no login). Org, project and base URL come
 *      from flags or environment only.
 *   2. The active profile from the credentials file (`k9o login`).
 * Throws `UNAUTHENTICATED` when neither is present.
 *
 * Project and org context resolve flag > env > active profile. When
 * `opts.requireProject` is set, a command that cannot resolve a project fails
 * fast with a missing-project-context error (exit 65), printing the
 * resolution order as the recommendation. Org-scoped callers leave it unset.
 *
 * Used by all other commands that need API access.
 */
export function clientFromProfile(
  args: ParsedArgs,
  opts?: { requireProject?: boolean; requireOrg?: boolean },
): { client: ReturnType<typeof createClient>; profile: Profile; profileName: string; bearerToken: string; sessionFetch?: typeof globalThis.fetch } {
  // Workload-identity mode is checked first: a caller who deliberately
  // selected it gets its own path (or an honest "not yet operable" error for
  // a wl_ id), not a misleading "run k9o login" fallback.
  const workloadId = resolveWorkloadId(args.flags);
  if (workloadId !== undefined && !isFederatedWorkloadId(workloadId)) throw cwiModeNotYetOperableError(workloadId);
  if (isFederatedWorkloadId(workloadId)) {
    const fed = getFederatedSession();
    if (fed === null) {
      throw new KError({
        code: "K9O_INTERNAL_ERROR",
        message: "Workload federation is selected but the token exchange has not run.",
        context: { workloadId },
        recommendation: null,
      });
    }
    if (opts?.requireProject === true && fed.projectSlug.length === 0) throw missingProjectContextError();
    const client = createClient({
      baseUrl: fed.baseUrl,
      apiKey: fed.accessToken,
      orgSlug: fed.orgSlug ?? undefined,
      projectSlug: fed.projectSlug,
      ...(fed.dpopKey !== null ? { fetch: dpopFetch(globalThis.fetch, fed.accessToken, fed.dpopKey, fed.baseUrl) } : {}),
    });
    const profile: Profile = {
      refreshToken: "",
      accessToken: fed.accessToken,
      expiresAt: new Date(Date.now() + fed.expiresIn * 1000).toISOString(),
      baseUrl: fed.baseUrl,
      orgSlug: fed.orgSlug ?? "",
      userId: fed.workloadId,
      userEmail: fed.workloadId,
      activeProjectSlug: fed.projectSlug,
    };
    return { client, profile, profileName: "federated-workload", bearerToken: fed.accessToken };
  }

  const serviceToken = serviceTokenFromEnv();
  if (serviceToken !== undefined) {
    const baseUrlInput = args.flags["base-url"] ?? process.env["K9O_BASE_URL"];
    const orgSlug = resolveOrgContext(args.flags, undefined);
    const projectSlug = resolveProjectContext(args.flags, undefined);
    if (baseUrlInput === undefined && orgSlug === null) throw missingOrgContextError();
    if (opts?.requireProject === true && projectSlug === null) throw missingProjectContextError();
    const baseUrl = resolveBaseUrl(baseUrlInput, orgSlug ?? undefined);
    const client = createClient({
      baseUrl,
      apiKey: serviceToken,
      orgSlug: orgSlug ?? undefined,
      projectSlug: projectSlug ?? undefined,
    });
    const profile: Profile = {
      refreshToken: "",
      accessToken: serviceToken,
      expiresAt: null,
      baseUrl,
      orgSlug: orgSlug ?? "",
      userId: "service-token",
      userEmail: "service-token",
      activeProjectSlug: projectSlug,
    };
    return { client, profile, profileName: "service-token", bearerToken: serviceToken };
  }

  const creds = readCredentials(args.flags["credentials-file"]);
  const profileName = resolveActiveProfile(args.flags, creds);
  const profile = creds.profiles[profileName];
  if (profile === undefined) {
    throw new KError({
      code: "UNAUTHENTICATED",
      message: `No credentials for profile "${profileName}". Run \`k9o login\` first.`,
      context: { profile: profileName },
      recommendation: "k9o login --org <slug>   (or set K9O_SERVICE_TOKEN for CI)",
    });
  }

  const projectSlug = resolveProjectContext(args.flags, profile);
  const orgSlug = resolveOrgContext(args.flags, profile);

  if (opts?.requireProject === true && projectSlug === null) {
    throw missingProjectContextError();
  }
  if (opts?.requireOrg === true && orgSlug === null) {
    throw missingOrgContextError();
  }

  const bearerToken = profile.accessToken ?? profile.refreshToken;
  // A request that the gateway refuses for an expired access token mid-command refreshes the session once and is sent
  // again once (see session-refresh.ts). Only with a stored access token and refresh token to refresh with.
  const credsPath = args.flags["credentials-file"];
  const sessionFetch =
    profile.accessToken !== null && profile.accessToken.length > 0 && profile.refreshToken.length > 0
      ? refreshOn401Fetch({ token: profile.accessToken, refresh: (failed) => refreshAfterRejection(credsPath, profileName, failed, undefined) })
      : undefined;
  const client = createClient({
    baseUrl: profile.baseUrl,
    apiKey: bearerToken,
    orgSlug: orgSlug ?? undefined,
    projectSlug: projectSlug ?? undefined,
    ...(sessionFetch !== undefined ? { fetch: sessionFetch } : {}),
  });
  return { client, profile, profileName, bearerToken, ...(sessionFetch !== undefined ? { sessionFetch } : {}) };
}
