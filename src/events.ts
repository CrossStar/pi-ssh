// A neutral event protocol on Pi's in-process bus (pi.events), so other
// extensions can see where tools run and run a command over the same
// authenticated connection. pi-ssh only provides it; it never consumes it and
// does not know who listens. DESIGN §8.3.
//
// Request:  events.emit(channel, { requestId, ...params })
// Reply:    events.emit(`${channel}:reply:${requestId}`, { success: true, data } | { success: false, error })
import type { ClientChannel } from "ssh2";
import type { Runtime } from "./runtime.ts";
import { sh, shPath } from "./transport/quote.ts";

/** Minimal event bus: the shape of pi.events. */
export interface EventBus {
  on(channel: string, handler: (data: unknown) => void): () => void;
  emit(channel: string, data: unknown): void;
}

export const PROTOCOL_VERSION = 1;

export const CHANNELS = {
  ping: "remote:rpc:ping",
  state: "remote:rpc:state",
  exec: "remote:rpc:exec",
  /** Broadcast with a RemoteState payload whenever it changes. */
  changed: "remote:state",
} as const;

export interface RemoteState {
  connected: boolean;
  /** Same value as `details.sshHost` on tool results. */
  host?: string;
  /** Absolute remote working directory. */
  cwd?: string;
  /**
   * Only when not connected: the host the tools are still routed to (connecting,
   * reconnecting, offline). Tool calls made now wait for that host instead of
   * running locally, so listeners should wait too rather than treat them as local.
   */
  selected?: string;
}

export interface ExecParams {
  command: string;
  cwd?: string;
  stdin?: string;
  timeoutMs?: number;
}

export interface ExecResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  truncated?: true;
}

export const EXEC_DEFAULT_TIMEOUT_MS = 60_000;
/** Per stream; beyond this the tail is dropped and `truncated` is set. */
export const EXEC_MAX_BYTES = 1024 * 1024;
/** Channels used by this protocol at once. sshd allows 10 sessions per connection (MaxSessions); leave room for the tools. */
export const EXEC_MAX_CONCURRENT = 4;

export type RpcReply<T> = { success: true; data: T } | { success: false; error: string };

/** The current state as the protocol reports it. Connected means usable now: link up and cwd settled. */
export function remoteState(rt: Runtime): RemoteState {
  const host = rt.endpoint?.args.destination;
  if (!host) return { connected: false };
  if (rt.settling || rt.state.state !== "connected") return { connected: false, selected: host };
  return { connected: true, host, ...(rt.cwd ? { cwd: rt.cwd } : {}) };
}

/**
 * The sh script for one exec. stdin travels inside the script as a base64
 * here-document: the script itself arrives on the channel's stdin (see
 * Session.exec), and dash reads ahead, so bytes sent after it would be lost.
 * GNU `timeout` (when present) runs the command in its own process group and
 * ends the whole group; without it the local deadline closes the channel.
 */
export function execScript(p: { command: string; baseCwd?: string; cwd?: string; stdin?: string; timeoutMs: number }): string {
  const lines: string[] = [];
  if (p.baseCwd) lines.push(`cd ${sh(p.baseCwd)} || exit 1`);
  if (p.cwd) lines.push(`cd ${shPath(p.cwd)} || exit 1`);
  const secs = (Math.max(1, p.timeoutMs) / 1000).toFixed(3);
  lines.push(`if command -v timeout >/dev/null 2>&1; then set -- timeout -k 2 ${secs}; else set --; fi`);
  const run = `"$@" /bin/bash -c ${sh(p.command)}`;
  if (p.stdin === undefined || p.stdin === "") {
    lines.push(`${run} </dev/null`);
  } else {
    const b64 = Buffer.from(p.stdin, "utf8").toString("base64").replace(/.{1,76}/g, "$&\n");
    // `_` is not in the base64 alphabet, so no data line can end the document.
    lines.push(`base64 -d <<'PI_SSH_STDIN_EOF' | ${run}`, b64 + "PI_SSH_STDIN_EOF");
  }
  return lines.join("\n");
}

/** Keeps the first `max` bytes of a stream and remembers whether more came. */
class Capped {
  private parts: Buffer[] = [];
  private size = 0;
  cut = false;
  private max: number;
  constructor(max: number) { this.max = max; }
  push(d: Buffer): void {
    const room = this.max - this.size;
    if (room <= 0) { if (d.length) this.cut = true; return; }
    const piece = d.length > room ? d.subarray(0, room) : d;
    if (piece.length < d.length) this.cut = true;
    this.parts.push(piece);
    this.size += piece.length;
  }
  text(): string { return Buffer.concat(this.parts).toString("utf8"); }
}

/** Run one command on the current connection. Light: no job, no memory limit, no UI. */
export async function remoteExec(rt: Runtime, params: ExecParams, opts: { maxBytes?: number; graceMs?: number } = {}): Promise<ExecResult> {
  if (!rt.endpoint || rt.settling || rt.state.state !== "connected") throw new Error("not connected");
  if (typeof params?.command !== "string") throw new Error("command must be a string");
  if (params.cwd !== undefined && typeof params.cwd !== "string") throw new Error("cwd must be a string");
  if (params.stdin !== undefined && typeof params.stdin !== "string") throw new Error("stdin must be a string");
  const timeoutMs = typeof params.timeoutMs === "number" && params.timeoutMs > 0 ? params.timeoutMs : EXEC_DEFAULT_TIMEOUT_MS;
  const max = opts.maxBytes ?? EXEC_MAX_BYTES;
  const script = execScript({ command: params.command, baseCwd: rt.cwd, cwd: params.cwd, stdin: params.stdin, timeoutMs });

  const started = Date.now();
  const channel: ClientChannel = await rt.session.exec(script, rt.settings.quickMs);
  const out = new Capped(max);
  const err = new Capped(max);
  return new Promise<ExecResult>((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void) => { if (settled) return; settled = true; clearTimeout(timer); fn(); };
    const result = (exitCode: number | null, timedOut: boolean): ExecResult => {
      const r: ExecResult = { exitCode, stdout: out.text(), stderr: err.text(), timedOut };
      if (out.cut || err.cut) r.truncated = true;
      return r;
    };
    // Backstop when the remote has no `timeout` or it cannot end the command.
    // Answer at once: on a stalled link the channel's close may never come back.
    const timer = setTimeout(() => {
      try { channel.signal("KILL"); } catch { /* not supported everywhere */ }
      try { channel.close(); } catch { /* already closed */ }
      finish(() => resolve(result(null, true)));
    }, timeoutMs + (opts.graceMs ?? 5_000));
    timer.unref?.();
    channel.on("data", (d: Buffer) => out.push(d));
    channel.stderr.on("data", (d: Buffer) => err.push(d));
    channel.on("error", (e: Error) => finish(() => reject(e)));
    // "close" repeats the exit status (see Session.run for why not "exit").
    channel.on("close", (c?: number | null, signal?: string) => finish(() => {
      const code = typeof c === "number" ? c : null;
      // GNU timeout exits 124 (TERM worked) or 137 (needed KILL).
      const timedOut = (code === 124 || code === 137) && Date.now() - started >= timeoutMs;
      if (!timedOut && code === null && !signal) {
        // sshd always sends an exit status or signal; none means the channel or the link went away.
        return reject(new Error("connection closed before the remote command finished"));
      }
      resolve(result(timedOut ? null : code, timedOut));
    }));
  });
}

/** Wire one request channel; replies follow the shape `{ success, data | error }`. */
function handle<P>(events: EventBus, channel: string, fn: (params: P) => unknown | Promise<unknown>): () => void {
  return events.on(channel, async (raw: unknown) => {
    const params = (raw ?? {}) as P & { requestId?: unknown };
    if (typeof params.requestId !== "string" && typeof params.requestId !== "number") return; // nowhere to reply
    const reply = `${channel}:reply:${params.requestId}`;
    try {
      events.emit(reply, { success: true, data: await fn(params) });
    } catch (error) {
      events.emit(reply, { success: false, error: (error as Error)?.message ?? String(error) });
    }
  });
}

/** A counting semaphore: at most `n` holders at once, the rest wait in order. */
function limiter(n: number): <T>(work: () => Promise<T>) => Promise<T> {
  let active = 0;
  const queue: Array<() => void> = [];
  return async (work) => {
    if (active >= n) await new Promise<void>((r) => queue.push(r));
    active++;
    try { return await work(); } finally { active--; queue.shift()?.(); }
  };
}

export interface RemoteEventsOptions {
  /** Replaceable for tests. */
  exec?: (params: ExecParams) => Promise<ExecResult>;
  maxConcurrent?: number;
}

/** Register the protocol handlers and the state broadcast. Returns the unregister function. */
export function registerRemoteEvents(events: EventBus, rt: Runtime, opts: RemoteEventsOptions = {}): () => void {
  const exec = opts.exec ?? ((p: ExecParams) => remoteExec(rt, p));
  const limit = limiter(opts.maxConcurrent ?? EXEC_MAX_CONCURRENT);
  const offs = [
    handle(events, CHANNELS.ping, () => ({ protocol: PROTOCOL_VERSION })),
    handle(events, CHANNELS.state, () => remoteState(rt)),
    handle<ExecParams>(events, CHANNELS.exec, ({ command, cwd, stdin, timeoutMs }) => {
      if (!rt.endpoint || rt.settling) throw new Error("not connected");
      return limit(() => exec({ command, ...(cwd !== undefined ? { cwd } : {}), ...(stdin !== undefined ? { stdin } : {}), ...(timeoutMs !== undefined ? { timeoutMs } : {}) }));
    }),
  ];
  // Broadcast only real changes: the session reports every state step, most of which leave RemoteState as it was.
  let last = JSON.stringify(remoteState(rt));
  const broadcast = (now: RemoteState) => {
    const key = JSON.stringify(now);
    if (key === last) return;
    last = key;
    events.emit(CHANNELS.changed, now);
  };
  offs.push(rt.onChange(() => broadcast(remoteState(rt))));
  return () => {
    for (const off of offs.splice(0)) off();
    // Going away while connected: listeners must not keep using a host we no longer serve.
    broadcast({ connected: false });
  };
}
