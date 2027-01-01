import { isKeyGuardOn } from "./key-guard.js";

/**
 * AgentGlob: gives up a call to the key guard when the guard itself is down.
 *
 * Without OpenShell such a call is refused at once. Inside OpenShell the call is taken, can't be passed on, and gets no
 * answer for about 5 minutes, and the chat waits with it. A plain time limit would also cut off a model that thinks
 * long, so the guard is asked instead: it answers this question itself, with a 401, and passes nothing on.
 */
const ASK_URL = "http://venice.key-guard:8787/venice/models";
const FIRST_ASK_MS = 10_000;
const ASK_EVERY_MS = 5_000;
const ASK_LIMIT_MS = 10_000;
/** Longer than a planned restart: the guard first ends its running calls (15 s) and takes no new ones meanwhile. */
const DOWN_AFTER_MS = 25_000;
/** An older failure says nothing about now. */
const FORGET_MS = 60_000;

const WATCHED = Symbol.for("agentglob.keyGuardWatch");

type Times = { first: number; every: number; limit: number; downAfter: number };

function hostOf(input: RequestInfo | URL): string {
  try {
    return new URL(input instanceof Request ? input.url : input).hostname;
  } catch {
    return "";
  }
}

/**
 * An answer and not a thrown error: that would read as a lost connection, which the model client (3 times) and the chat
 * session (4 times) both try again, 12 waits in all. This status is tried again by neither.
 */
function guardDown(): Response {
  return Response.json(
    { error: { message: "the key guard on this server does not answer", type: "key_guard_down" } },
    { status: 424, headers: { "x-should-retry": "false" } },
  );
}

export function watchKeyGuard(
  fetchImpl: typeof fetch,
  times: Times = {
    first: FIRST_ASK_MS,
    every: ASK_EVERY_MS,
    limit: ASK_LIMIT_MS,
    downAfter: DOWN_AFTER_MS,
  },
): typeof fetch {
  // Shared by all calls: the next one, or another try, goes on counting and does not start from nothing.
  let silent: { since: number; last: number } | undefined;
  let asking: Promise<void> | undefined;

  const askGuard = async () => {
    const start = Date.now();
    try {
      const r = await fetchImpl(ASK_URL, { signal: AbortSignal.timeout(times.limit) });
      await r.body?.cancel();
      // 502 to 504 come from whoever stands before the guard, not from the guard.
      if (r.status < 500) {
        silent = undefined;
        return;
      }
    } catch {
      // No answer
    }
    silent = { since: silent?.since ?? start, last: Date.now() };
  };
  const ask = () => (asking ??= askGuard().finally(() => (asking = undefined)));

  const watched = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    if (!hostOf(input).endsWith(".key-guard")) {
      return fetchImpl(input, init);
    }
    const giveUp = new AbortController();
    const own = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    let timer: NodeJS.Timeout | undefined;
    let done = false;
    const plan = (ms: number) => {
      timer = setTimeout(async () => {
        await ask();
        if (done) {
          return;
        }
        if (silent && Date.now() - silent.since >= times.downAfter) {
          giveUp.abort();
        } else {
          plan(times.every);
        }
      }, ms);
      timer.unref();
    };
    if (silent && Date.now() - silent.last > FORGET_MS) {
      silent = undefined;
    }
    plan(silent ? 0 : times.first);
    try {
      const signal = own ? AbortSignal.any([own, giveUp.signal]) : giveUp.signal;
      const response = await fetchImpl(input, { ...init, signal });
      if (response.status < 500) {
        silent = undefined;
      }
      return response;
    } catch (err) {
      if (giveUp.signal.aborted && !own?.aborted) {
        return guardDown();
      }
      throw err;
    } finally {
      done = true;
      clearTimeout(timer);
    }
  };
  return Object.assign(watched, fetchImpl, { [WATCHED]: true }) as typeof fetch;
}

/** Called where the program starts (both ways in), before anything makes a client. Only inside OpenShell: elsewhere a guard that is down refuses at once. */
export function installKeyGuardWatch(env: NodeJS.ProcessEnv = process.env): void {
  if (env.OPENSHELL_SANDBOX === "1" && isKeyGuardOn(env) && !(WATCHED in globalThis.fetch)) {
    globalThis.fetch = watchKeyGuard(globalThis.fetch);
  }
}
