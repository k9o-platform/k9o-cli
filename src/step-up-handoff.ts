/**
 * A person's step-up, approved in the browser (the gateway side is `routes/auth-step-up-handoff.ts`).
 *
 * When a person's own session (not a workload) gets 401 `K9O_STEP_UP_REQUIRED` from `k9o keys rotate`,
 * `k9o auth-migration secrets`, `k9o auth-migration rollback` or `k9o data get --reveal` (among others), the CLI:
 *   1. asks the gateway for a hand-off for that one action on that one target (`client.stepUp.startHandoff`), on the
 *      session's own org address;
 *   2. prints the Console address and the code, which the person types there and approves with a fresh second factor.
 *      The code is never put in a URL, and only the plain address is ever opened in a browser;
 *   3. polls (`client.stepUp.pollHandoff`) every `interval` seconds until the proof arrives, once;
 *   4. sends the guarded call again, once, with that proof (`stepUpHandoff`). Never together with a dpop proof.
 *
 * The proof is one try. Whatever the guarded call answers after it was sent, the approval is used: the CLI never
 * retries with it, and says to run the command again. The hand-off code and the proof are held in memory, sent only to
 * the gateway, and appear in no output, error or file.
 *
 * Time, sleep and the browser opener are injectable (`handoffRuntime`) so tests run without waiting.
 */

import { KError, assertSecureBaseUrl, isStepUpUnsatisfiable, mfaMethodNotAllowedOf, type StepUpHandoffAction, type StepUpHandoffPoll } from "@k9o/core";
import { getFederatedSession } from "./federation.ts";
import { openInBrowser, shouldOpenBrowser, MAX_CONSECUTIVE_FAILURES } from "./device-login.ts";

/** Poll interval bounds in seconds: a gateway answer outside them is clamped. */
const MIN_INTERVAL_SEC = 1;
const MAX_INTERVAL_SEC = 60;
/** What `slow_down` adds when the gateway names no usable interval. */
const SLOW_DOWN_STEP_SEC = 5;
/** The longest a request may live locally, whatever the gateway says. */
const MAX_EXPIRES_IN_SEC = 3600;
/** Exit status for a hand-off ended with Ctrl-C (128 + SIGINT). */
export const EXIT_HANDOFF_INTERRUPTED = 130;

export const APPROVAL_USED = "That approval is used; run the command again to request a new one.";

/** Test seams. Unset outside tests. */
export type HandoffRuntime = {
  sleep?: ((ms: number, signal: AbortSignal) => Promise<void>) | undefined;
  now?: (() => number) | undefined;
  /** `false` never opens a browser. */
  openBrowser?: ((url: string) => void) | false | undefined;
  print?: ((text: string) => void) | undefined;
  signal?: AbortSignal | undefined;
};
export const handoffRuntime: HandoffRuntime = {};

/** The slice of the client this module uses. */
export type HandoffClient = {
  stepUp: {
    startHandoff(input: { action: StepUpHandoffAction; target: string | null; params?: Record<string, unknown> | undefined; boundParams?: Record<string, unknown> | undefined }): Promise<{ data: { handoffCode: string; userCode: string; verificationUri: string; expiresIn: number; interval: number; paramsDigest: string; paramsNonce?: string } }>;
    pollHandoff(handoffCode: string): Promise<StepUpHandoffPoll>;
  };
};

export class StepUpHandoffCancelled extends Error {
  constructor() {
    super("Cancelled.");
    this.name = "StepUpHandoffCancelled";
  }
}

/** The guarded call answered after the proof was sent. The approval is used whatever it said. */
export class StepUpApprovalUsed extends KError {}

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

function cliError(code: string, message: string, recommendation: string): KError {
  return new KError({ code, message, context: {}, recommendation });
}

function clamp(sec: number): number {
  return Math.min(MAX_INTERVAL_SEC, Math.max(MIN_INTERVAL_SEC, sec));
}

function isTransient(e: KError): boolean {
  if (e.code === "K9O_UPSTREAM_UNAVAILABLE") return true;
  return e.status !== null && (e.status === 429 || e.status >= 500) && e.code !== "K9O_STEP_UP_HANDOFF_UNAVAILABLE";
}

/** Say what a refusal on the hand-off routes means for the person; anything unrecognised passes through unchanged. */
export function explainHandoffError(e: unknown): unknown {
  if (!(e instanceof KError)) return e;
  const reason = typeof e.context["reason"] === "string" ? e.context["reason"] : null;
  if (e.status === 403 && reason === "person_session_required") {
    return new KError({
      code: e.code,
      message: "This step-up needs a person's own sign-in, and the current credential is not one (a token, a key or a workload cannot approve it in the browser).",
      context: { reason },
      recommendation: "Sign in as yourself with `k9o login` and run the command again. A workload answers a step-up with --step-up-proof-cmd (a dpop proof).",
      status: e.status,
      requestId: e.requestId,
    });
  }
  if (e.status === 401 && (e.code === "K9O_UNAUTHENTICATED" || e.code === "UNAUTHENTICATED")) {
    return new KError({
      code: e.code,
      message: "You are not signed in, so the step-up cannot be requested.",
      context: {},
      recommendation: "Run `k9o login`, then run the command again.",
      status: e.status,
      requestId: e.requestId,
    });
  }
  if (e.code === "K9O_STEP_UP_HANDOFF" && e.context["error"] === "org_address_required") {
    return new KError({
      code: e.code,
      message: "The step-up must be requested on your organization's own address, and this session is not using it.",
      context: { error: "org_address_required" },
      recommendation: "Sign in on the organization's own address (`k9o login --org <slug>`, or `--base-url` set to the organization's address) and run the command again.",
      status: e.status,
      requestId: e.requestId,
    });
  }
  if (e.code === "K9O_STEP_UP_HANDOFF" && e.context["error"] === "policy_changed") {
    return new KError({
      code: e.code,
      message: "The project's policy changed after this request was made, so it can't be approved. Nothing was changed.",
      context: { error: "policy_changed" },
      recommendation: "Run the command again to request a new approval under the current policy.",
      status: e.status,
      requestId: e.requestId,
    });
  }
  const notAllowed = mfaMethodNotAllowedOf(e);
  if (notAllowed !== null) {
    const names = notAllowed.allowed.map((k) => (k === "webauthn" ? "a passkey (webauthn)" : "an authenticator app (totp)"));
    return new KError({
      code: e.code,
      message: "Your organization's policy doesn't allow that second factor for this approval.",
      context: { method: notAllowed.method, allowed: [...notAllowed.allowed], ...(notAllowed.reason !== undefined ? { reason: notAllowed.reason } : {}) },
      recommendation: names.length > 0
        ? `Run the command again and approve in the browser with ${names.join(" or ")}.`
        : "Run the command again; ask an organization admin which second factors the policy allows.",
      status: e.status,
      requestId: e.requestId,
    });
  }
  if (e.code === "K9O_STEP_UP_HANDOFF_UNAVAILABLE") {
    return new KError({
      code: e.code,
      message: "No Console is configured for this platform, so a step-up cannot be approved in the browser.",
      context: {},
      recommendation: "Ask the platform's operator to configure the Console, or use a workload with --step-up-proof-cmd.",
      status: e.status,
      requestId: e.requestId,
    });
  }
  return e;
}

export type CollectOptions = {
  action: StepUpHandoffAction;
  /** `null` for an action whose whole target is the project; it is sent as an explicit JSON `null`. */
  target: string | null;
  /** The action's non-secret parameters, exactly as the guarded call sends them. Bound by the approval. */
  params?: Record<string, unknown> | undefined;
  /** For an action whose params the gateway looks up itself: a check that the approval binds what is expected. Never sent; it chooses nothing. */
  boundParams?: Record<string, unknown> | undefined;
  /** The project's id, when the caller knows it: a proof for another project is refused and not sent. */
  projectId?: string | undefined;
  /** What the person is approving, in a few words: "Rotating key vkey_1 in project portal". */
  what: string;
  noBrowser: boolean;
  /** One line printed before the code, for example the rollback's two-approval notice. */
  notice?: string | undefined;
  /**
   * For `tool.invoke`, `function.invoke` and `stream.publish`: receives the nonce minted for this approval, which the guarded call
   * sends in its body as `params_nonce`. It is secret: hold it in memory only, never print, log or store it.
   */
  onParamsNonce?: ((nonce: string) => void) | undefined;
};

/** Run one hand-off to its proof. Throws a KError, or StepUpHandoffCancelled on Ctrl-C. The proof is returned and printed nowhere. */
export async function collectHandoffProof(client: HandoffClient, o: CollectOptions): Promise<string> {
  const rt = handoffRuntime;
  const print = rt.print ?? ((t: string) => void process.stderr.write(t));
  const now = rt.now ?? Date.now;
  const sleep = rt.sleep ?? defaultSleep;
  const controller = new AbortController();
  const external = rt.signal;
  const abort = (): void => controller.abort();
  if (external !== undefined) {
    if (external.aborted) controller.abort();
    else external.addEventListener("abort", abort, { once: true });
  }
  // First Ctrl-C ends the wait cleanly; a second one, while a request hangs, exits at once.
  const onSigint = (): void => {
    if (controller.signal.aborted) process.exit(EXIT_HANDOFF_INTERRUPTED);
    controller.abort();
  };
  process.on("SIGINT", onSigint);
  try {
    let started;
    try {
      started = (await client.stepUp.startHandoff({ action: o.action, target: o.target, ...(o.params !== undefined ? { params: o.params } : {}), ...(o.boundParams !== undefined ? { boundParams: o.boundParams } : {}) })).data;
    } catch (e) {
      throw explainHandoffError(e);
    }
    if (started.paramsNonce !== undefined) o.onParamsNonce?.(started.paramsNonce);
    let uri: URL;
    try {
      uri = new URL(started.verificationUri);
      if (uri.protocol !== "https:" && uri.protocol !== "http:") throw new Error("scheme");
      assertSecureBaseUrl(uri.href);
    } catch (e) {
      if (e instanceof KError) throw e;
      throw cliError("CLI_STEP_UP_MALFORMED", "The gateway's step-up answer was not understood (bad verification address).", "Check --base-url, then run the command again.");
    }
    const deadline = now() + Math.min(started.expiresIn, MAX_EXPIRES_IN_SEC) * 1000;
    const minutes = Math.max(1, Math.round(Math.min(started.expiresIn, MAX_EXPIRES_IN_SEC) / 60));
    print(
      (o.notice !== undefined ? `${o.notice}\n\n` : "") +
        `${o.what} needs your approval in the browser. Open ${uri.href}\nand enter this code:\n\n    ${started.userCode}\n\n` +
        `Waiting for approval (the code expires in ${minutes} minute${minutes === 1 ? "" : "s"}). Press Ctrl-C to cancel.\n`,
    );
    // Only the plain address is opened, and never one that contains the code.
    const open = rt.openBrowser !== undefined ? rt.openBrowser : shouldOpenBrowser(process.env, o.noBrowser) ? openInBrowser : false;
    if (open !== false && !uri.href.includes(started.userCode) && uri.search === "" && uri.hash === "") {
      try {
        open(uri.href);
      } catch {
        // Best effort: the address is on screen.
      }
    }

    let interval = clamp(started.interval);
    let failures = 0;
    for (;;) {
      if (controller.signal.aborted) throw new StepUpHandoffCancelled();
      const remainingMs = deadline - now();
      if (remainingMs <= 0) throw expiredLocally();
      try {
        await sleep(Math.min(interval * 1000, remainingMs), controller.signal);
      } catch {
        throw new StepUpHandoffCancelled();
      }
      if (now() >= deadline) throw expiredLocally();

      let answer: StepUpHandoffPoll;
      try {
        answer = await client.stepUp.pollHandoff(started.handoffCode);
      } catch (e) {
        if (e instanceof KError && isTransient(e)) {
          failures++;
          if (failures >= MAX_CONSECUTIVE_FAILURES) {
            throw cliError("CLI_STEP_UP_UNREACHABLE", `The gateway could not be reached while waiting for approval (${failures} failed attempts in a row).`, "Check the connection and --base-url, then run the command again.");
          }
          if (e.retryAfterSec !== null && e.retryAfterSec > 0) interval = Math.max(interval, clamp(e.retryAfterSec));
          continue;
        }
        throw explainHandoffError(e);
      }
      failures = 0;
      switch (answer.status) {
        case "pending":
          continue;
        case "slow_down":
          interval = answer.interval !== null ? clamp(answer.interval) : clamp(interval + SLOW_DOWN_STEP_SEC);
          continue;
        case "denied":
          throw cliError("CLI_STEP_UP_DENIED", "The step-up was denied in the Console. Nothing was changed.", "Run the command again if you want to approve it.");
        case "expired":
          throw cliError("CLI_STEP_UP_EXPIRED", "The step-up request expired or was already collected. Nothing was changed.", "Run the command again to request a new approval.");
        case "approved":
          if (answer.action !== o.action || answer.target !== o.target || (o.projectId !== undefined && answer.project !== o.projectId)) {
            // A proof for something else would only be refused; do not send it.
            throw cliError("CLI_STEP_UP_MALFORMED", "The gateway's step-up answer was not for this action (nothing was sent).", "Run the command again.");
          }
          return answer.proof;
      }
    }
  } finally {
    process.removeListener("SIGINT", onSigint);
    external?.removeEventListener("abort", abort);
  }
}

function expiredLocally(): KError {
  return cliError("CLI_STEP_UP_EXPIRED", "The step-up request expired before it was approved. Nothing was changed.", "Run the command again to request a new approval.");
}

/** True when the run is signed in as a workload; a workload answers a step-up with --step-up-proof-cmd and never starts a hand-off. */
export function isWorkloadSession(): boolean {
  return getFederatedSession() !== null;
}

/** The refusal after the guarded call answered with the approval already sent: the error as it was, plus that the approval is used. */
export function approvalUsed(e: unknown): unknown {
  if (!(e instanceof KError)) return e;
  return new StepUpApprovalUsed({
    code: e.code,
    message: e.message,
    context: { ...e.context },
    recommendation: e.recommendation !== null ? `${e.recommendation} ${APPROVAL_USED}` : APPROVAL_USED,
    retryAfterSec: e.retryAfterSec,
    status: e.status,
    requestId: e.requestId,
  });
}

export type HandoffCall<T> = {
  /** `--no-browser`: print the address and code without opening a browser. */
  noBrowser: boolean;
  client: HandoffClient;
  action: StepUpHandoffAction;
  /**
   * The hand-off target, or a function that finds it. The function runs only after the guarded call was told it needs a
   * step-up (a vault reveal looks its secret's `sec_` id up then, never on a reveal that needs none).
   */
  target: string | null | (() => Promise<string>);
  /** The action's non-secret parameters, exactly as the guarded call sends them. */
  params?: Record<string, unknown> | undefined;
  what: string;
  notice?: string | undefined;
  /** Send the guarded call: without a proof first, then once with the proof. */
  call: (proof: string | undefined, paramsNonce?: string | undefined) => Promise<T>;
};

/**
 * Send the guarded call. If a person's session is told it needs a step-up, run the hand-off and send the call once
 * more with the proof. A workload's 401 is rethrown untouched (it uses --step-up-proof-cmd), and so is an answer no
 * step-up can meet, before the target is looked up. Whatever the call with the
 * proof answers, a failure ends it as `StepUpApprovalUsed`; the proof is never used a second time.
 */
export async function withStepUpHandoff<T>(o: HandoffCall<T>): Promise<T> {
  try {
    return await o.call(undefined);
  } catch (e) {
    if (!(e instanceof KError) || e.code !== "K9O_STEP_UP_REQUIRED" || e.status !== 401 || isWorkloadSession() || isStepUpUnsatisfiable(e)) throw e;
  }
  const target = typeof o.target === "function" ? await o.target() : o.target;
  let paramsNonce: string | undefined;
  const proof = await collectHandoffProof(o.client, {
    action: o.action,
    target,
    ...(o.params !== undefined ? { params: o.params } : {}),
    what: o.what,
    noBrowser: o.noBrowser,
    notice: o.notice,
    onParamsNonce: (n) => {
      paramsNonce = n;
    },
  });
  try {
    return await o.call(proof, paramsNonce);
  } catch (e) {
    throw approvalUsed(e);
  }
}
