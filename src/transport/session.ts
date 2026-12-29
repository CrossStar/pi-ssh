// Connection state machine: one logical session that survives transport drops.
//
//   idle ─connect→ connecting ─ok→ connected ─drop→ reconnecting ─ok→ connected
//                     │fail                         │ after offlineAfterMs
//                     ▼                             ▼
//                    idle (error)                offline ─(keeps retrying)─ok→ connected
//   auth / host key failures during reconnect → failed (stop; needs /ssh reconnect)
import type { Client as SshClient, ClientChannel, SFTPWrapper } from "ssh2";
import type { Route } from "./config.ts";
import { DialError, type Dialled, type Prompter } from "./dial.ts";
import { DeadlineError, abortError, formatMs, sleep, withDeadline } from "./time.ts";

export type State = "idle" | "connecting" | "connected" | "reconnecting" | "offline" | "failed";

export interface StateInfo {
  state: State;
  /** Human label of the target, e.g. "moon". */
  label?: string;
  /** Last transport or dial error. */
  error?: string;
  /** When the current outage began (ms epoch), for reconnecting/offline. */
  downSince?: number;
  /** Increments on every successful (re)connect; lets callers detect a new transport. */
  generation: number;
}

export class OfflineError extends Error {
  constructor(message: string) { super(message); this.name = "OfflineError"; }
}

export interface SessionOptions {
  dial(route: Route, prompter?: Prompter): Promise<Dialled>;
  offlineAfterMs: number;
  backoffMs: (attempt: number) => number;
  now?: () => number;
}

export const defaultBackoff = (attempt: number) => Math.min(30_000, 1000 * 2 ** Math.min(attempt, 5));

export class Session {
  private opts: SessionOptions;
  private info: StateInfo = { state: "idle", generation: 0 };
  private route?: Route;
  private current?: Dialled;
  private sftpPromise?: Promise<SFTPWrapper>;
  private listeners = new Set<(info: StateInfo) => void>();
  private waiters = new Set<() => void>();
  private loop?: AbortController;
  private offlineTimer?: NodeJS.Timeout;

  constructor(opts: SessionOptions) { this.opts = opts; }

  get state(): StateInfo { return { ...this.info }; }
  get target(): Route | undefined { return this.route; }

  onChange(fn: (info: StateInfo) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private set(patch: Partial<StateInfo>): void {
    this.info = { ...this.info, ...patch };
    if (this.info.state === "connected") { delete this.info.error; delete this.info.downSince; }
    for (const fn of this.listeners) { try { fn(this.state); } catch { /* listener bugs must not break the session */ } }
    for (const w of [...this.waiters]) w();
  }

  private now(): number { return (this.opts.now ?? Date.now)(); }

  /** Interactive connect. Replaces any existing connection. */
  async connect(route: Route, label: string, prompter?: Prompter): Promise<void> {
    this.disconnect();
    this.route = route;
    this.set({ state: "connecting", label, error: undefined, downSince: undefined });
    try {
      const dialled = await this.opts.dial(route, prompter);
      if (this.route !== route) { dialled.close(); return; } // superseded while dialling
      this.attach(dialled);
    } catch (error) {
      if (this.route === route) { this.route = undefined; this.set({ state: "idle", error: (error as Error).message }); }
      throw error;
    }
  }

  /** Retry now (interactive), e.g. after `failed` or to skip backoff. */
  async reconnect(prompter?: Prompter): Promise<void> {
    if (!this.route) throw new Error("No SSH target; use /ssh <host> first");
    const route = this.route;
    this.stopLoop();
    this.current?.close();
    this.current = undefined;
    this.set({ state: "connecting" });
    try {
      const dialled = await this.opts.dial(route, prompter);
      if (this.route !== route) { dialled.close(); return; }
      this.attach(dialled);
    } catch (error) {
      if (this.route !== route) return;
      this.set({ state: "failed", error: (error as Error).message, downSince: this.info.downSince ?? this.now() });
      throw error;
    }
  }

  disconnect(): void {
    this.stopLoop();
    this.route = undefined;
    const c = this.current;
    this.current = undefined;
    this.sftpPromise = undefined;
    c?.close();
    if (this.info.state !== "idle") this.set({ state: "idle", error: undefined, downSince: undefined, label: undefined });
  }

  private attach(dialled: Dialled): void {
    this.current = dialled;
    this.sftpPromise = undefined;
    this.stopLoop();
    this.set({ state: "connected", generation: this.info.generation + 1 });
    void dialled.closed.then((why) => {
      if (this.current !== dialled) return; // closed on purpose or replaced
      this.current = undefined;
      this.sftpPromise = undefined;
      this.startLoop(why);
    });
  }

  private stopLoop(): void {
    this.loop?.abort();
    this.loop = undefined;
    if (this.offlineTimer) clearTimeout(this.offlineTimer);
    this.offlineTimer = undefined;
  }

  /**
   * Restart the reconnect loop without its backoff, keeping the outage's start
   * time and offline status. No-op unless a loop is running.
   */
  nudge(): void {
    if (!this.loop || !this.route) return;
    const { state, downSince, error } = this.info;
    this.stopLoop();
    this.startLoop(error ?? "retrying", { since: downSince, keepOffline: state === "offline", immediate: true });
  }

  private startLoop(why: string, resume: { since?: number; keepOffline?: boolean; immediate?: boolean } = {}): void {
    const route = this.route;
    if (!route) return;
    const since = resume.since ?? this.now();
    this.set({ state: resume.keepOffline ? "offline" : "reconnecting", error: why, downSince: since });
    const controller = new AbortController();
    this.loop = controller;
    this.offlineTimer = setTimeout(() => {
      if (this.loop === controller && this.info.state === "reconnecting") this.set({ state: "offline" });
    }, Math.max(0, since + this.opts.offlineAfterMs - this.now()));
    this.offlineTimer.unref?.();
    void (async () => {
      for (let attempt = 0; !controller.signal.aborted; attempt++) {
        try {
          if (!(resume.immediate && attempt === 0)) await sleep(this.opts.backoffMs(attempt), controller.signal);
          const dialled = await this.opts.dial(route); // no prompter: never ask during auto-reconnect
          if (controller.signal.aborted || this.route !== route) { dialled.close(); return; }
          this.attach(dialled);
          return;
        } catch (error) {
          if (controller.signal.aborted) return;
          const e = error as Error;
          if (e instanceof DialError && (e.kind === "auth" || e.kind === "hostkey")) {
            this.stopLoop();
            this.set({ state: "failed", error: e.message });
            return;
          }
          this.set({ error: e.message });
        }
      }
    })();
  }

  /** The live client, or an immediate OfflineError. Never waits. */
  client(): SshClient {
    if (this.current && this.info.state === "connected") return this.current.client;
    throw new OfflineError(this.describeDown());
  }

  describeDown(): string {
    const { state, label, error, downSince } = this.info;
    const name = label ?? "remote";
    const age = downSince ? ` for ${formatMs(this.now() - downSince)}` : "";
    const why = error ? ` (${error})` : "";
    switch (state) {
      case "idle": return "Not connected to any SSH host. Use /ssh <host>.";
      case "connecting": return `Still connecting to ${name}.`;
      case "reconnecting": return `Connection to ${name} lost${age}; reconnecting${why}.`;
      case "offline": return `${name} is offline${age}; still retrying in the background${why}.`;
      case "failed": return `Connection to ${name} failed${why}. Run /ssh reconnect.`;
      default: return `${name} is not available.`;
    }
  }

  /**
   * Wait until connected. Returns immediately when connected; rejects at once when
   * idle/failed/offline (callers should not queue behind a dead link), otherwise
   * waits up to `ms` for an in-progress reconnect.
   */
  async ready(ms: number, signal?: AbortSignal, opts: { patient?: boolean } = {}): Promise<SshClient> {
    const deadline = this.now() + ms;
    // An explicit request while offline: skip the backoff and wait for this one attempt.
    if (opts.patient && (this.info.state === "offline" || this.info.state === "reconnecting")) this.nudge();
    for (;;) {
      const { state } = this.info;
      if (state === "connected" && this.current) return this.current.client;
      if (state === "idle" || state === "failed" || (state === "offline" && !opts.patient)) throw new OfflineError(this.describeDown());
      const left = deadline - this.now();
      if (left <= 0) throw new OfflineError(this.describeDown());
      await new Promise<void>((resolve, reject) => {
        const done = () => { clearTimeout(t); this.waiters.delete(done); signal?.removeEventListener("abort", onAbort); resolve(); };
        const onAbort = () => { done(); reject(abortError("waiting for connection")); };
        const t = setTimeout(done, left);
        this.waiters.add(done);
        signal?.addEventListener("abort", onAbort, { once: true });
      });
      if (signal?.aborted) throw abortError("waiting for connection");
    }
  }

  /** Force the transport closed as if the network dropped (used when an operation proves the link dead). */
  dropTransport(reason: string): void {
    const c = this.current;
    if (!c) return;
    this.current = undefined;
    this.sftpPromise = undefined;
    c.close();
    this.startLoop(reason);
  }

  /**
   * Run a POSIX sh script on the host, with a deadline on opening the channel.
   * The channel's stdin is already ended: callers only read from it.
   *
   * SSH hands the exec string to the user's login shell, which may be fish,
   * csh or anything else. So the exec string is always `/bin/sh -s`, which every
   * shell runs as is, and the script itself goes over stdin. The `{ … }` makes
   * sh parse the whole script before running any of it, so a command that reads
   * stdin cannot swallow the rest of the script.
   */
  async exec(script: string, deadlineMs: number, signal?: AbortSignal): Promise<ClientChannel> {
    const client = this.client();
    let late: ClientChannel | undefined;
    let timedOut = false;
    const open = new Promise<ClientChannel>((resolve, reject) => {
      client.exec(REMOTE_SH, (err, channel) => {
        if (err) return reject(err);
        if (timedOut) { late = channel; channel.close(); return; }
        channel.end(wrapScript(script));
        resolve(channel);
      });
    });
    return withDeadline("opening a remote command", deadlineMs, open, () => { timedOut = true; void late; }, signal);
  }

  /** Run a short command and collect its output, with a deadline on the whole run. */
  async run(command: string, opts: { deadlineMs: number; signal?: AbortSignal; maxBytes?: number }): Promise<{ stdout: Buffer; stderr: Buffer; code: number | null; signal?: string }> {
    const channel = await this.exec(command, opts.deadlineMs, opts.signal);
    const max = opts.maxBytes ?? 16 * 1024 * 1024;
    const work = new Promise<{ stdout: Buffer; stderr: Buffer; code: number | null; signal?: string }>((resolve, reject) => {
      const out: Buffer[] = []; const err: Buffer[] = [];
      let outLen = 0; let errLen = 0;
      channel.on("data", (d: Buffer) => { if (outLen < max) { out.push(d); outLen += d.length; } });
      channel.stderr.on("data", (d: Buffer) => { if (errLen < max) { err.push(d); errLen += d.length; } });
      channel.on("error", reject);
      // Use the close event's arguments, not "exit": for fast commands ssh2 emits
      // "exit" in the same packet batch as the exec callback, before we can listen.
      // "close" waits for the stream to be consumed and repeats the exit status.
      channel.on("close", (c?: number | null, s?: string) => {
        const code = typeof c === "number" ? c : null;
        resolve({ stdout: Buffer.concat(out), stderr: Buffer.concat(err), code, ...(s ? { signal: s } : {}) });
      });
    });
    return withDeadline(`remote command`, opts.deadlineMs, work, () => { try { channel.close(); } catch { /* ignore */ } }, opts.signal);
  }

  /** Shared SFTP subsystem for the current transport, opened lazily with a deadline. */
  async sftp(deadlineMs: number): Promise<SFTPWrapper> {
    const client = this.client();
    if (!this.sftpPromise) {
      const p = withDeadline("opening SFTP", deadlineMs, new Promise<SFTPWrapper>((resolve, reject) => {
        client.sftp((err, sftp) => {
          if (err) return reject(err);
          sftp.once("close", () => { if (this.sftpPromise === p) this.sftpPromise = undefined; });
          resolve(sftp);
        });
      }));
      this.sftpPromise = p;
      p.catch(() => { if (this.sftpPromise === p) this.sftpPromise = undefined; });
    }
    return this.sftpPromise;
  }
}

/** The exec string sent to the login shell: plain enough for fish, csh, sh and the rest. */
export const REMOTE_SH = "/bin/sh -s";

/** The script as sh reads it from stdin: parsed whole before anything runs. */
export function wrapScript(script: string): string {
  return `{\n${script}\n}\n`;
}

export { DeadlineError };
