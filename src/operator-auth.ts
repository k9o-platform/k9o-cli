/**
 * Operator sign-in for the CLI.
 *
 * `k9o login` signs in as the OPERATOR (the person who administers an org),
 * through the gateway's `/auth/sign-in`, not as a project end user through
 * Gate. Sign-in is by password.
 *
 *   1. POST /auth/sign-in   { method: "EMAIL_PASSWORD", email, password, org_slug? }
 *        -> { access_token, access_token_exp, refresh_token, refresh_token_exp,
 *             user, org, project, mfa: { required, methods_available, enrollment_required? } }
 *   2. If mfa.required: POST /auth/mfa/challenge { method: "totp", code }
 *      with the access token as Bearer
 *        -> { access_token, access_token_exp, mfa: { verified: true } }
 *      The returned access token replaces the first one.
 *   3. If mfa.enrollment_required: no session exists yet; the operator
 *      enrolls an authenticator in the Console and signs in again.
 *
 * Token refresh: POST /auth/refresh { refresh_token } -> a new access token and
 * a new (single-use) refresh token.
 *
 * Everything goes through `@k9o/core`'s request layer, so region routing,
 * envelope unwrapping and KError mapping are the SDK's.
 */

import { KError } from "@k9o/core";
import { request, type HttpClientConfig } from "@k9o/core/http";

export type OperatorSession = {
  accessToken: string;
  /** Epoch seconds. */
  accessTokenExp: number;
  refreshToken: string | null;
  /** Epoch seconds. */
  refreshTokenExp: number | null;
  user: { id: string; email: string; displayName: string | null };
  org: { id: string; slug: string; displayName: string };
  project: { id: string; slug: string; displayName: string } | null;
  /** True when an MFA challenge was cleared during this sign-in. */
  mfaVerified: boolean;
};

/** The org and project of a sign-in answer, on the wire. */
export type WireSignInOrg = { id: string; slug: string; display_name: string };

type SignInData = {
  access_token: string | null;
  access_token_exp: number | null;
  refresh_token: string | null;
  refresh_token_exp: number | null;
  user: { id: string; email: string; display_name?: string | null };
  org: WireSignInOrg;
  project: WireSignInOrg | null;
  mfa: { required: boolean; methods_available: string[]; enrollment_required?: boolean };
};

type MfaChallengeData = {
  access_token: string;
  access_token_exp: number;
  mfa: { verified: boolean };
};

type RefreshData = {
  access_token: string;
  access_token_exp: number;
  refresh_token: string;
  refresh_token_exp: number;
};

export type RefreshedSession = {
  accessToken: string;
  accessTokenExp: number;
  refreshToken: string;
  refreshTokenExp: number;
};

export function signInOrgFromWire(o: WireSignInOrg): { id: string; slug: string; displayName: string } {
  return { id: o.id, slug: o.slug, displayName: o.display_name };
}

export type OperatorSignInOptions = {
  baseUrl: string;
  orgSlug?: string | undefined;
  email: string;
  password: string;
  /** A TOTP code supplied up front (`K9O_MFA_CODE`). */
  mfaCode?: string | undefined;
  /** Called to obtain a TOTP code when MFA is required and none was supplied. */
  promptMfaCode?: (() => Promise<string>) | undefined;
  /** Test seam: a fake fetch. */
  fetch?: typeof globalThis.fetch | undefined;
};

function httpConfig(baseUrl: string, fetchImpl: typeof globalThis.fetch | undefined): HttpClientConfig {
  return { baseUrl, ...(fetchImpl !== undefined ? { fetch: fetchImpl } : {}) };
}

export async function operatorSignIn(opts: OperatorSignInOptions): Promise<OperatorSession> {
  const cfg = httpConfig(opts.baseUrl, opts.fetch);
  const first = await request<SignInData>(cfg, {
    method: "POST",
    path: "/auth/sign-in",
    body: {
      method: "EMAIL_PASSWORD",
      email: opts.email,
      password: opts.password,
      ...(opts.orgSlug !== undefined ? { org_slug: opts.orgSlug } : {}),
    },
  });
  const d = first.data;

  if (d.mfa?.enrollment_required === true) {
    throw new KError({
      code: "CLI_MFA_ENROLLMENT_REQUIRED",
      message: "Your organisation requires multi-factor authentication and you have no authenticator enrolled.",
      context: { org: d.org?.slug ?? null },
      recommendation: "Enroll an authenticator app in the Console (Account, Security), then run `k9o login` again.",
    });
  }
  if (d.access_token === null || d.access_token === undefined || d.access_token_exp === null || d.access_token_exp === undefined) {
    throw new KError({
      code: "CLI_SIGN_IN_NO_SESSION",
      message: "Sign-in did not return a session (this org signs in through its own domain).",
      context: { org: d.org?.slug ?? null },
      recommendation: "Pass the org's API host as --base-url, or sign in through the Console.",
    });
  }

  let accessToken = d.access_token;
  let accessTokenExp = d.access_token_exp;
  let mfaVerified = false;

  if (d.mfa?.required === true) {
    const methods = d.mfa.methods_available;
    if (!methods.includes("totp")) {
      throw new KError({
        code: "CLI_MFA_METHOD_UNSUPPORTED",
        message: `Your enrolled MFA methods (${methods.join(", ") || "none"}) are not supported by the CLI; it can verify an authenticator-app code (TOTP) only.`,
        context: { methodsAvailable: methods },
        recommendation: "Enroll an authenticator app in the Console, or use the Console for this operation.",
      });
    }
    let code = opts.mfaCode;
    if (code === undefined || code.length === 0) {
      if (opts.promptMfaCode === undefined) {
        throw new KError({
          code: "CLI_MFA_CODE_REQUIRED",
          message: "A multi-factor code is required to finish signing in.",
          context: {},
          recommendation: "Pass --mfa-code - and pipe the 6-digit code in, or set K9O_MFA_CODE.",
        });
      }
      code = await opts.promptMfaCode();
    }
    code = code.trim();
    if (code.length === 0) {
      throw new KError({
        code: "CLI_MFA_CODE_REQUIRED",
        message: "A multi-factor code is required to finish signing in.",
        context: {},
        recommendation: "Pass --mfa-code - and pipe the 6-digit code in, or set K9O_MFA_CODE.",
      });
    }
    const verified = await request<MfaChallengeData>(cfg, {
      method: "POST",
      path: "/auth/mfa/challenge",
      body: { method: "totp", code },
      bearerToken: accessToken,
    });
    accessToken = verified.data.access_token;
    accessTokenExp = verified.data.access_token_exp;
    mfaVerified = verified.data.mfa.verified === true;
  }

  return {
    accessToken,
    accessTokenExp,
    refreshToken: d.refresh_token,
    refreshTokenExp: d.refresh_token_exp,
    user: { id: d.user.id, email: d.user.email, displayName: d.user.display_name ?? null },
    org: signInOrgFromWire(d.org),
    project: d.project ? signInOrgFromWire(d.project) : null,
    mfaVerified,
  };
}

/** Exchange a refresh token for a new access token and a new refresh token (the old one is spent). */
export async function operatorRefresh(opts: {
  baseUrl: string;
  refreshToken: string;
  fetch?: typeof globalThis.fetch | undefined;
}): Promise<RefreshedSession> {
  const env = await request<RefreshData>(httpConfig(opts.baseUrl, opts.fetch), {
    method: "POST",
    path: "/auth/refresh",
    body: { refresh_token: opts.refreshToken },
  });
  const d = env.data;
  return { accessToken: d.access_token, accessTokenExp: d.access_token_exp, refreshToken: d.refresh_token, refreshTokenExp: d.refresh_token_exp };
}

/** Epoch seconds to an ISO 8601 instant. */
export function epochSecondsToIso(seconds: number): string {
  return new Date(seconds * 1000).toISOString();
}
