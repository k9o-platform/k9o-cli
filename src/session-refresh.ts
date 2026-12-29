/**
 * Mid-command session refresh: a fetch wrapper that answers a 401 from the gateway (an access token that expired while
 * the command ran) by refreshing the session once and sending the same request again once.
 *
 * Rules:
 *   - Single flight: requests that fail with a 401 at the same time share one refresh (the refresh token is single-use,
 *     so a second concurrent refresh would spend a token that is already gone).
 *   - One resend per request, never more. The second answer is returned as it is, 401 included.
 *   - Only a request that is safe to send again is resent, by the same rule the HTTP client applies to its own retries:
 *     GET, HEAD, OPTIONS and DELETE, or any method that carries an `idempotency-key` header. Its body must also be
 *     replayable (a string, bytes, a Blob or a form; never a stream). Anything else gets its 401 back unchanged.
 *   - Only a request that carries the session's own bearer token is considered; anything else passes straight through.
 *   - A step-up 401 is not an expired session: a request carrying a hand-off proof (one try) and an answer of
 *     `K9O_STEP_UP_REQUIRED` are returned as they are.
 *   - A failed refresh throws what `refresh` throws (the sign-in-again error). No token is put in any message here.
 */

type FetchFn = typeof globalThis.fetch;

/** Methods the HTTP client already retries on its own (RFC 9110 idempotent). */
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS", "DELETE"]);

/** True when the request can be sent a second time without risk of applying it twice, and its body can be replayed. */
export function isSafeToResend(method: string, headers: Headers, body: unknown): boolean {
  if (!SAFE_METHODS.has(method.toUpperCase()) && !headers.has("idempotency-key")) return false;
  if (body === undefined || body === null) return true;
  if (typeof ReadableStream !== "undefined" && body instanceof ReadableStream) return false;
  if (typeof body === "object" && body !== null && Symbol.asyncIterator in body) return false;
  return true;
}

async function isStepUpChallenge(response: Response): Promise<boolean> {
  try {
    return ((await response.clone().json()) as { code?: unknown } | null)?.code === "K9O_STEP_UP_REQUIRED";
  } catch {
    return false;
  }
}

export type RefreshOn401Options = {
  /** The fetch to wrap; defaults to the global fetch, looked up at call time. */
  base?: FetchFn | undefined;
  /** The access token the session starts the command with. */
  token: string;
  /**
   * Get a fresh access token after `failedToken` was refused: refresh the stored session and save it. Throws the
   * sign-in-again error when the session cannot be refreshed.
   */
  refresh: (failedToken: string) => Promise<string>;
};

export function refreshOn401Fetch(opts: RefreshOn401Options): FetchFn {
  let current = opts.token;
  const known = new Set<string>([opts.token]);
  let inflight: Promise<string> | null = null;

  const refreshOnce = (failed: string): Promise<string> => {
    if (inflight === null) {
      inflight = opts
        .refresh(failed)
        .then((t) => {
          current = t;
          known.add(t);
          return t;
        })
        .finally(() => {
          inflight = null;
        });
    }
    return inflight;
  };

  return (async (input: Parameters<FetchFn>[0], init?: Parameters<FetchFn>[1]) => {
    const base = opts.base ?? globalThis.fetch;
    const response = await base(input, init);
    if (response.status !== 401) return response;
    if (typeof input === "object" && !(input instanceof URL)) return response; // a Request object: its body is spent
    const headers = new Headers(init?.headers);
    const auth = headers.get("authorization") ?? "";
    const used = auth.startsWith("Bearer ") ? auth.slice(7) : "";
    if (used.length === 0 || !known.has(used)) return response;
    const method = init?.method ?? "GET";
    if (!isSafeToResend(method, headers, init?.body)) return response;
    if (init?.signal?.aborted === true) return response;
    if (headers.has("x-k9o-step-up-handoff") || (await isStepUpChallenge(response))) return response;

    // Another request already refreshed while this one was in flight: use that token, do not spend a second refresh.
    const next = used !== current ? current : await refreshOnce(used);
    try {
      await response.body?.cancel();
    } catch {
      // the first answer is being discarded; nothing to do if it cannot be cancelled
    }
    headers.set("authorization", `Bearer ${next}`);
    return base(input, { ...init, headers });
  }) as FetchFn;
}
