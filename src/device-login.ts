/**
 * Browser device login for the CLI (RFC 8628 shape; the gateway side is `routes/auth-device.ts`).
 *
 *   1. POST /auth/device/authorize { client: "k9o-cli", device_name? }
 *        -> { device_code, user_code, verification_uri, expires_in, interval }
 *      The user code and the verification address are shown to the operator, who types the code on that Console
 *      page and approves. There is no "complete" address that carries the code: the operator types it.
 *   2. POST /auth/device/token { client: "k9o-cli", device_code }, every `interval` seconds.
 *        400 K9O_DEVICE_AUTHORIZATION, context.error:
 *          authorization_pending  keep polling
 *          slow_down              poll at context.interval from now on
 *          access_denied          stop
 *          expired_token          stop
 *        200 -> the same body as POST /auth/sign-in (MFA already verified by the approval).
 *
 * The device code is a secret: it is held in memory, sent only to the token route, and appears in no output or error.
 * The loop is bounded three ways: the request's own lifetime (`expires_in`), a cap on consecutive transient failures,
 * and Ctrl-C. Time and sleep are injectable so tests run without waiting.
 */

import { hostname } from "node:os";
import { spawn } from "node:child_process";
import { KError, assertSecureBaseUrl } from "@k9o/core";
import { request, type HttpClientConfig } from "@k9o/core/http";
import { signInOrgFromWire, type OperatorSession, type WireSignInOrg } from "./operator-auth.ts";

export const DEVICE_CLIENT = "k9o-cli";

/** Poll interval bounds in seconds: a gateway answer outside them is clamped, never trusted blindly. */
const MIN_INTERVAL_SEC = 1;
const MAX_INTERVAL_SEC = 60;
/** What `slow_down` adds when the gateway gives no usable interval. */
const SLOW_DOWN_STEP_SEC = 5;
/** The longest a request may live locally, whatever the gateway says. */
const MAX_EXPIRES_IN_SEC = 3600;
/** Consecutive transient failures (network, 5xx, 429) before the login gives up. */
export const MAX_CONSECUTIVE_FAILURES = 5;
/** The gateway's limit on `device_name`. */
const DEVICE_NAME_MAX = 64;

export type DeviceLoginOptions = {
  baseUrl: string;
  orgSlug?: string | undefined;
  fetch?: typeof globalThis.fetch | undefined;
  /** Where the instructions go. Default: stderr, so `--output json` keeps stdout for the result. */
  print?: ((text: string) => void) | undefined;
  /** Try to open the verification page. Never throws into the login. Default: the platform opener, or nothing when `openBrowser` is false. */
  openBrowser?: ((url: string) => void) | false | undefined;
  /** Test seam: sleep that rejects when the signal aborts. */
  sleep?: ((ms: number, signal: AbortSignal) => Promise<void>) | undefined;
  /** Test seam: the clock, in epoch milliseconds. */
  now?: (() => number) | undefined;
  /** Ends the wait (Ctrl-C). */
  signal?: AbortSignal | undefined;
};

type AuthorizeData = { deviceCode: string; userCode: string; verificationUri: string; expiresIn: number; interval: number };

type TokenData = {
  access_token: string;
  access_token_exp: number;
  refresh_token: string | null;
  refresh_token_exp: number | null;
  user: { id: string; email: string; display_name?: string | null };
  org: WireSignInOrg;
  project: WireSignInOrg | null;
};

/** A name for this machine that the gateway accepts: printable, 1 to 64 characters. Undefined when nothing usable is left. */
export function deviceNameFromHost(raw: string = hostname()): string | undefined {
  const cleaned = raw.replace(/[^A-Za-z0-9._ -]+/g, "-").replace(/^[\s-]+|[\s-]+$/g, "").slice(0, DEVICE_NAME_MAX);
  return cleaned.length > 0 ? cleaned : undefined;
}

/** The gateway's own sentence from an answer that carries no device code, printable and short; undefined when there is none. */
function gatewaySentence(o: Record<string, unknown>): string | undefined {
  const err = typeof o.error === "object" && o.error !== null ? (o.error as Record<string, unknown>) : undefined;
  const raw = typeof o.message === "string" ? o.message : typeof err?.message === "string" ? err.message : undefined;
  if (raw === undefined) return undefined;
  const clean = raw.replace(/[^\x20-\x7E]+/g, " ").trim().slice(0, 200);
  return clean.length > 0 ? clean : undefined;
}

function malformed(what: string, gateway?: string): KError {
  return new KError({
    code: "CLI_DEVICE_LOGIN_MALFORMED",
    message: gateway !== undefined
      ? `The gateway answered: "${gateway}" (${what}).`
      : `The gateway's device sign-in answer was not understood (${what}).`,
    context: {},
    recommendation: "Check --base-url, or sign in with `k9o login --method password`.",
  });
}

function isPositiveNumber(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && v > 0;
}

/** Validate the authorize answer; the user code and address are printed, so both are checked for shape. */
function parseAuthorize(d: unknown): AuthorizeData {
  if (typeof d !== "object" || d === null) throw malformed("no body");
  const o = d as Record<string, unknown>;
  const { device_code: deviceCode, user_code: userCode, verification_uri: verificationUri, expires_in: expiresIn, interval } = o;
  if (typeof deviceCode !== "string" || deviceCode.length === 0) throw malformed("no device code", gatewaySentence(o));
  if (typeof userCode !== "string" || !/^[A-Za-z0-9-]{4,32}$/.test(userCode)) throw malformed("bad user code");
  if (typeof verificationUri !== "string") throw malformed("no verification address");
  let url: URL;
  try {
    url = new URL(verificationUri);
  } catch {
    throw malformed("bad verification address");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw malformed("bad verification address");
  // Plain http off loopback is refused here as everywhere else (K9O_ALLOW_INSECURE_HTTP is the one opt-in).
  assertSecureBaseUrl(url.href);
  if (!isPositiveNumber(expiresIn)) throw malformed("bad expiry");
  const intervalSec = isPositiveNumber(interval) ? interval : 5;
  return {
    deviceCode,
    userCode,
    verificationUri: url.href,
    expiresIn: Math.min(expiresIn, MAX_EXPIRES_IN_SEC),
    interval: clampInterval(intervalSec),
  };
}

function clampInterval(sec: number): number {
  return Math.min(MAX_INTERVAL_SEC, Math.max(MIN_INTERVAL_SEC, sec));
}

function parseSession(d: unknown): OperatorSession {
  if (typeof d !== "object" || d === null) throw malformed("no session");
  const s = d as Partial<TokenData>;
  if (typeof s.access_token !== "string" || s.access_token.length === 0 || typeof s.access_token_exp !== "number") throw malformed("no access token");
  if (typeof s.user?.id !== "string" || typeof s.user.email !== "string") throw malformed("no user");
  if (typeof s.org?.slug !== "string" || typeof s.org.id !== "string") throw malformed("no org");
  return {
    accessToken: s.access_token,
    accessTokenExp: s.access_token_exp,
    refreshToken: typeof s.refresh_token === "string" ? s.refresh_token : null,
    refreshTokenExp: typeof s.refresh_token_exp === "number" ? s.refresh_token_exp : null,
    user: { id: s.user.id, email: s.user.email, displayName: s.user.display_name ?? null },
    org: signInOrgFromWire(s.org),
    project: s.project ? signInOrgFromWire(s.project) : null,
    // The approval carried a fresh MFA step-up: the gateway issues the session as MFA-verified.
    mfaVerified: true,
  };
}

/**
 * An address is opened only when it is a plain http(s) address with no whitespace, control character or shell
 * metacharacter. The address comes from the gateway, and `&` is legal in a URL path, so on a shell-based opener
 * `https://host/a&calc` would run a second command. A refused address is not opened: it is already printed.
 */
export function isSafeToOpen(url: string): boolean {
  if (url.length === 0 || url.length > 2048) return false;
  if (/[\s\u0000-\u001f\u007f&|;<>^"'`$(){}\\!*]/.test(url)) return false;
  try {
    const u = new URL(url);
    return u.protocol === "https:" || u.protocol === "http:";
  } catch {
    return false;
  }
}

/** The program and arguments that open `url` on `platform`. No shell on any platform: the address is one argument. */
export function browserOpenCommand(platform: string, url: string): [string, string[]] {
  if (platform === "darwin") return ["open", [url]];
  if (platform === "win32") return ["rundll32.exe", ["url.dll,FileProtocolHandler", url]];
  return ["xdg-open", [url]];
}

/** Best-effort browser opener. Detached, output ignored, every failure swallowed: the printed address is the fallback. Returns whether an opener was started. */
export function openInBrowser(url: string): boolean {
  try {
    if (!isSafeToOpen(url)) return false;
    const [cmd, args] = browserOpenCommand(process.platform, url);
    const child = spawn(cmd, args, { stdio: "ignore", detached: true });
    child.on("error", () => {});
    child.unref();
    return true;
  } catch {
    // Nothing to do: the operator has the address on screen.
    return false;
  }
}

/** True when the CLI should try to open a browser: a person at a terminal, no CI, no opt-out. */
export function shouldOpenBrowser(env: Record<string, string | undefined>, noBrowserFlag: boolean): boolean {
  if (noBrowserFlag) return false;
  const off = (v: string | undefined): boolean => v !== undefined && v !== "" && v !== "0" && v !== "false";
  if (off(env["K9O_NO_BROWSER"]) || off(env["CI"])) return false;
  return process.stdin.isTTY === true && process.stdout.isTTY === true;
}

const defaultSleep = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new Error("aborted"));
    const t = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(t);
      reject(new Error("aborted"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });

export class DeviceLoginCancelled extends Error {
  constructor() {
    super("Sign-in cancelled.");
    this.name = "DeviceLoginCancelled";
  }
}

function deviceError(code: string, message: string, recommendation: string): KError {
  return new KError({ code, message, context: {}, recommendation });
}

/** The reason a poll was refused as the gateway states it, or null when the failure is not a device-authorization answer. */
function pollReason(e: KError): { error: string; interval: unknown } | null {
  if (e.code !== "K9O_DEVICE_AUTHORIZATION") return null;
  const ctx = e.context as Record<string, unknown>;
  return typeof ctx["error"] === "string" ? { error: ctx["error"], interval: ctx["interval"] } : null;
}

function isTransient(e: KError): boolean {
  if (e.code === "K9O_UPSTREAM_UNAVAILABLE") return true;
  return e.status !== null && (e.status === 429 || e.status >= 500);
}

/** Run the device login to the end: the session, or a thrown KError / DeviceLoginCancelled. Nothing is written to disk here. */
export async function deviceSignIn(opts: DeviceLoginOptions): Promise<OperatorSession> {
  const cfg: HttpClientConfig = { baseUrl: opts.baseUrl, ...(opts.fetch !== undefined ? { fetch: opts.fetch } : {}) };
  const print = opts.print ?? ((t: string) => void process.stderr.write(t));
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? defaultSleep;
  const controller = new AbortController();
  const external = opts.signal;
  const onExternalAbort = (): void => controller.abort();
  if (external !== undefined) {
    if (external.aborted) controller.abort();
    else external.addEventListener("abort", onExternalAbort, { once: true });
  }

  try {
    const deviceName = deviceNameFromHost();
    let started: AuthorizeData;
    try {
      const res = await request<unknown>(cfg, {
        method: "POST",
        path: "/auth/device/authorize",
        body: { client: DEVICE_CLIENT, ...(deviceName !== undefined ? { device_name: deviceName } : {}) },
      });
      started = parseAuthorize(res.data);
    } catch (e) {
      if (e instanceof KError && e.code === "K9O_DEVICE_LOGIN_UNAVAILABLE") {
        throw new KError({
          code: e.code,
          message: e.message,
          context: {},
          recommendation: "Sign in with email and password instead: k9o login --method password",
          status: e.status,
        });
      }
      throw e;
    }

    const deadline = now() + started.expiresIn * 1000;
    const minutes = Math.max(1, Math.round(started.expiresIn / 60));
    print(
      `To sign in, open ${started.verificationUri}\nand enter this code:\n\n    ${started.userCode}\n\n` +
        `Waiting for approval (the code expires in ${minutes} minute${minutes === 1 ? "" : "s"}). Press Ctrl-C to cancel.\n`,
    );
    if (opts.openBrowser !== false) {
      try {
        (opts.openBrowser ?? openInBrowser)(started.verificationUri);
      } catch {
        // Best effort only.
      }
    }

    let interval = started.interval;
    let failures = 0;
    for (;;) {
      if (controller.signal.aborted) throw new DeviceLoginCancelled();
      const remainingMs = deadline - now();
      if (remainingMs <= 0) throw expiredLocally();
      try {
        await sleep(Math.min(interval * 1000, remainingMs), controller.signal);
      } catch {
        throw new DeviceLoginCancelled();
      }
      if (now() >= deadline) throw expiredLocally();

      try {
        const res = await request<unknown>(cfg, {
          method: "POST",
          path: "/auth/device/token",
          body: { client: DEVICE_CLIENT, device_code: started.deviceCode },
        });
        return parseSession(res.data);
      } catch (e) {
        if (!(e instanceof KError)) throw e;
        const reason = pollReason(e);
        if (reason !== null) {
          failures = 0;
          switch (reason.error) {
            case "authorization_pending":
              continue;
            case "slow_down":
              interval = isPositiveNumber(reason.interval) ? clampInterval(reason.interval) : clampInterval(interval + SLOW_DOWN_STEP_SEC);
              continue;
            case "access_denied":
              throw deviceError("CLI_DEVICE_LOGIN_DENIED", "The sign-in was denied in the Console.", "Run `k9o login` again and approve the request, or sign in with `k9o login --method password`.");
            case "expired_token":
              throw deviceError("CLI_DEVICE_LOGIN_EXPIRED", "The sign-in code expired or was already used.", "Run `k9o login` again.");
            default:
              throw malformed("unknown poll answer");
          }
        }
        if (isTransient(e)) {
          failures++;
          if (failures >= MAX_CONSECUTIVE_FAILURES) {
            throw deviceError(
              "CLI_DEVICE_LOGIN_UNREACHABLE",
              `The gateway could not be reached while waiting for approval (${failures} failed attempts in a row).`,
              "Check the connection and --base-url, then run `k9o login` again.",
            );
          }
          // A rate-limited answer that names a wait is honoured, within the same bounds.
          if (e.retryAfterSec !== null && e.retryAfterSec > 0) interval = Math.max(interval, clampInterval(e.retryAfterSec));
          continue;
        }
        // Any other refusal (a 4xx that is not a device answer) cannot be cured by polling.
        throw new KError({ code: e.code, message: e.message, context: {}, recommendation: e.recommendation, status: e.status });
      }
    }
  } finally {
    external?.removeEventListener("abort", onExternalAbort);
  }
}

function expiredLocally(): KError {
  return deviceError("CLI_DEVICE_LOGIN_EXPIRED", "The sign-in code expired before it was approved.", "Run `k9o login` again.");
}
