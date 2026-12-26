// Small timing helpers. Every remote operation in pi-ssh goes through a deadline.

export class DeadlineError extends Error {
  constructor(what: string, ms: number) {
    super(`${what} timed out after ${formatMs(ms)}`);
    this.name = "DeadlineError";
  }
}

export function formatMs(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return s % 60 ? `${m}m${String(s % 60).padStart(2, "0")}s` : `${m}m`;
}

/**
 * Race `work` against a timer. On timeout `onTimeout` runs (to tear down the
 * channel or socket) and the promise rejects; the work's later result is ignored.
 */
export function withDeadline<T>(what: string, ms: number, work: Promise<T>, onTimeout?: () => void, signal?: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let done = false;
    const finish = (fn: () => void) => { if (done) return; done = true; clearTimeout(timer); signal?.removeEventListener("abort", onAbort); fn(); };
    const timer = setTimeout(() => finish(() => { try { onTimeout?.(); } finally { reject(new DeadlineError(what, ms)); } }), ms);
    const onAbort = () => finish(() => { try { onTimeout?.(); } finally { reject(abortError(what)); } });
    if (signal?.aborted) return onAbort();
    signal?.addEventListener("abort", onAbort, { once: true });
    work.then((v) => finish(() => resolve(v)), (e) => finish(() => reject(e)));
  });
}

export function abortError(what: string): Error {
  const e = new Error(`${what} aborted`);
  e.name = "AbortError";
  return e;
}

/** A timer that can be paused while waiting for the user (e.g. a host key prompt). */
export class PausableTimer {
  private remaining: number;
  private started = 0;
  private timer?: NodeJS.Timeout;
  private fire: () => void;
  constructor(ms: number, fire: () => void) { this.remaining = ms; this.fire = fire; }
  start(): void { if (this.timer || this.remaining <= 0) return; this.started = Date.now(); this.timer = setTimeout(() => { this.timer = undefined; this.fire(); }, this.remaining); }
  pause(): void { if (!this.timer) return; clearTimeout(this.timer); this.timer = undefined; this.remaining -= Date.now() - this.started; }
  stop(): void { if (this.timer) clearTimeout(this.timer); this.timer = undefined; this.remaining = 0; }
  async around<T>(fn: () => Promise<T>): Promise<T> { this.pause(); try { return await fn(); } finally { if (this.remaining > 0) this.start(); } }
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError("sleep"));
    const t = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(t); reject(abortError("sleep")); };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
