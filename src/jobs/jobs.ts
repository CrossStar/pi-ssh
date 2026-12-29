// Detached remote commands that survive transport drops. See DESIGN §5.
import { OfflineError, type Session } from "../transport/session.ts";
import { DeadlineError, abortError, formatMs, sleep } from "../transport/time.ts";
import { cleanupScript, followScript, killScript, listScript, newJobId, parseProbe, probeScript, readScript, startScript, statusScript, type Probe } from "./scripts.ts";

export interface JobsOptions {
  /** Job root on the remote; default /tmp/pi-ssh-$USER. */
  root?: string;
  quickMs: number;
  /** How long a running command waits for a dropped link before returning its id. */
  detachAfterMs: number;
}

export type JobOutcome =
  | { kind: "exited"; exitCode: number; id: string }
  | { kind: "detached"; id: string; reason: string }
  | { kind: "lost"; id: string; reason: string }
  | { kind: "timeout"; id: string }
  | { kind: "aborted"; id: string };

export interface RunOptions {
  command: string;
  cwd: string;
  memoryBytes: number;
  onData: (data: Buffer) => void;
  signal?: AbortSignal;
  /** Seconds; kill the command after this long. */
  timeoutSeconds?: number;
  /** Called once the remote side confirmed the start. */
  onStarted?: (id: string) => void;
  /** Kill the job when timeoutSeconds passes (default true; ssh_job wait passes false). */
  killOnTimeout?: boolean;
}

export class JobError extends Error {
  constructor(message: string) { super(message); this.name = "JobError"; }
}

export class Jobs {
  private session: Session;
  private opts: JobsOptions;
  private probed?: { generation: number; probe: Probe };
  /** Kill requests issued while offline, sent after the next reconnect. */
  private pendingKills = new Set<string>();
  private cleanedGeneration = -1;

  constructor(session: Session, opts: JobsOptions) {
    this.session = session;
    this.opts = opts;
    session.onChange((s) => {
      if (s.state === "connected" && this.pendingKills.size) void this.flushKills();
    });
  }

  async probe(): Promise<Probe> {
    const gen = this.session.state.generation;
    if (this.probed?.generation === gen) return this.probed.probe;
    const r = await this.session.run(probeScript(), { deadlineMs: this.opts.quickMs });
    const probe = parseProbe(r.stdout.toString("utf8"));
    if (!probe.user) {
      const said = (r.stderr.toString("utf8").trim() || r.stdout.toString("utf8").trim()).slice(0, 300);
      throw new JobError(`The remote host could not run pi-ssh's /bin/sh probe (exit ${r.code})${said ? `: ${said}` : ""}`);
    }
    if (!probe.setsid) throw new JobError("Remote host has no `setsid`; pi-ssh needs it to keep commands alive across disconnects");
    this.probed = { generation: gen, probe };
    if (this.cleanedGeneration !== gen) {
      this.cleanedGeneration = gen;
      void this.session.run(cleanupScript(1440, 200, this.opts.root), { deadlineMs: this.opts.quickMs }).catch(() => {});
    }
    return probe;
  }

  /** Start a job and stream it to completion, riding out reconnects. */
  async run(o: RunOptions): Promise<JobOutcome> {
    if (o.signal?.aborted) throw abortError("command");
    const probe = await this.probe();
    const id = newJobId();
    const script = startScript({ id, command: o.command, cwd: o.cwd, mode: probe.memory, memoryBytes: o.memoryBytes, root: this.opts.root });
    await this.startIdempotent(id, script, o.signal);
    o.onStarted?.(id);
    return this.follow(id, 0, o, probe.tailPid);
  }

  /** The start script is idempotent per id, so retrying after a drop is safe. */
  private async startIdempotent(id: string, script: string, signal?: AbortSignal): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      try {
        const r = await this.session.run(script, { deadlineMs: this.opts.quickMs, signal });
        const out = r.stdout.toString("utf8");
        if (out.includes("PISSH_STARTED")) return;
        const err = r.stderr.toString("utf8").match(/PISSH_ERR (.*)/)?.[1] ?? (r.stderr.toString("utf8").trim() || `start exited with ${r.code}`);
        throw new JobError(`Could not start remote command: ${err}`);
      } catch (error) {
        if (error instanceof JobError || (error as Error).name === "AbortError") throw error;
        // Transport trouble: maybe the job started, maybe not. Wait for the link, then retry with the same id.
        if (attempt >= 3) throw error;
        await this.waitForLink(this.opts.detachAfterMs, signal).catch((e) => {
          throw new JobError(`Could not confirm the remote command started (${(error as Error).message}); job id ${id}. ${(e as Error).message}`);
        });
      }
    }
  }

  private async waitForLink(ms: number, signal?: AbortSignal): Promise<void> {
    const down = this.session.state;
    const elapsed = down.downSince ? Date.now() - down.downSince : 0;
    await this.session.ready(Math.max(0, ms - elapsed), signal);
  }

  /**
   * Stream output from `offset` until exit. On a dropped link, wait up to
   * detachAfterMs (measured from when the outage began) and resume at the byte
   * we reached; otherwise return `detached` with the id.
   */
  async follow(id: string, offset: number, o: Omit<RunOptions, "command" | "cwd" | "memoryBytes">, tailPid = true): Promise<JobOutcome> {
    const started = Date.now();
    const deadline = o.timeoutSeconds ? started + o.timeoutSeconds * 1000 : undefined;
    let got = offset;
    for (;;) {
      if (o.signal?.aborted) { await this.killSoon(id); return { kind: "aborted", id }; }
      let channel;
      try {
        channel = await this.session.exec(followScript(id, got, { root: this.opts.root, tailPid }), this.opts.quickMs, o.signal);
      } catch (error) {
        const r = await this.handleDrop(id, error, o.signal);
        if (r) return r;
        continue;
      }
      const result = await new Promise<{ status?: string; error?: Error; timedOut?: boolean; aborted?: boolean }>((resolve) => {
        let stderr = "";
        let timer: NodeJS.Timeout | undefined;
        const finish = (v: { status?: string; error?: Error; timedOut?: boolean; aborted?: boolean }) => {
          if (timer) clearTimeout(timer);
          o.signal?.removeEventListener("abort", onAbort);
          resolve(v);
        };
        const onAbort = () => { try { channel.close(); } catch { /* ignore */ } finish({ aborted: true }); };
        o.signal?.addEventListener("abort", onAbort, { once: true });
        if (deadline) timer = setTimeout(() => { try { channel.close(); } catch { /* ignore */ } finish({ timedOut: true }); }, Math.max(0, deadline - Date.now()));
        channel.on("data", (d: Buffer) => { got += d.length; o.onData(d); });
        channel.stderr.on("data", (d: Buffer) => { stderr += d.toString("utf8"); });
        channel.on("error", (e: Error) => finish({ error: e }));
        channel.on("close", () => {
          const m = stderr.match(/PISSH_(EXIT|GONE|LOST|NOPID)\s*(\S*)/);
          finish(m ? { status: `${m[1]} ${m[2]}`.trim() } : { error: new Error("connection lost while streaming output") });
        });
      });
      if (result.aborted) { await this.killSoon(id); return { kind: "aborted", id }; }
      if (result.timedOut) { if (o.killOnTimeout !== false) await this.killSoon(id); return { kind: "timeout", id }; }
      if (result.status) {
        const [kind, value] = result.status.split(" ");
        if (kind === "EXIT") return { kind: "exited", exitCode: Number(value), id };
        if (kind === "GONE") return { kind: "lost", id, reason: "the job directory is gone (remote /tmp cleaned or host rebooted)" };
        if (kind === "NOPID") return { kind: "lost", id, reason: "the runner never recorded its pid" };
        // LOST: runner died without writing exit (reboot, OOM of the runner, kill -9).
        const st = await this.status(id).catch(() => undefined);
        if (st?.state === "exited") continue; // raced with the final write; read the rest
        return { kind: "lost", id, reason: "the command was interrupted and its exit status is unknown (remote reboot or the runner was killed)" };
      }
      const r = await this.handleDrop(id, result.error!, o.signal);
      if (r) return r;
    }
  }

  private async handleDrop(id: string, error: unknown, signal?: AbortSignal): Promise<JobOutcome | undefined> {
    if ((error as Error).name === "AbortError") { await this.killSoon(id); return { kind: "aborted", id }; }
    if (!(error instanceof OfflineError) && !(error instanceof DeadlineError)) {
      // A channel error usually means the transport is going down; let the session notice.
      await sleep(200);
    }
    try {
      await this.waitForLink(this.opts.detachAfterMs, signal);
      return undefined; // reconnected: resume
    } catch (e) {
      if ((e as Error).name === "AbortError") { await this.killSoon(id); return { kind: "aborted", id }; }
      return { kind: "detached", id, reason: this.session.describeDown() };
    }
  }

  /** Kill now if connected, otherwise once the link is back. */
  async killSoon(id: string): Promise<void> {
    try {
      await this.session.run(killScript(id, 5, this.opts.root), { deadlineMs: this.opts.quickMs });
    } catch {
      this.pendingKills.add(id);
    }
  }

  private async flushKills(): Promise<void> {
    for (const id of [...this.pendingKills]) {
      try { await this.session.run(killScript(id, 5, this.opts.root), { deadlineMs: this.opts.quickMs }); this.pendingKills.delete(id); }
      catch { return; }
    }
  }

  async status(id: string): Promise<JobStatus> {
    const r = await this.session.run(statusScript(id, this.opts.root), { deadlineMs: this.opts.quickMs });
    return parseStatus(id, r.stdout.toString("utf8").trim());
  }

  async read(id: string, offset: number, limit: number): Promise<Buffer> {
    const r = await this.session.run(readScript(id, offset, limit, this.opts.root), { deadlineMs: this.opts.quickMs * 2 });
    if (r.code !== 0) throw new JobError(r.stderr.toString("utf8").trim() || `cannot read job ${id}`);
    return r.stdout;
  }

  async list(limit = 20): Promise<Array<JobStatus & { command: string }>> {
    const r = await this.session.run(listScript(limit, this.opts.root), { deadlineMs: this.opts.quickMs });
    return r.stdout.toString("utf8").split("\n").filter(Boolean).map((line) => {
      const [head, command = ""] = line.split("\t");
      const [id, ...rest] = head.split(" ");
      return { ...parseStatus(id, rest.join(" ")), command };
    });
  }
}

export interface JobStatus {
  id: string;
  state: "running" | "exited" | "lost" | "gone";
  exitCode?: number;
  size: number;
  startedAt?: number;
}

export function parseStatus(id: string, line: string): JobStatus {
  const [state, exit, size, started] = line.split(/\s+/);
  if (state === "gone" || !state) return { id, state: "gone", size: 0 };
  return {
    id,
    state: state as JobStatus["state"],
    ...(state === "exited" ? { exitCode: Number(exit) } : {}),
    size: Number(size) || 0,
    ...(Number(started) > 0 ? { startedAt: Number(started) * 1000 } : {}),
  };
}

export function describeStatus(s: JobStatus, now = Date.now()): string {
  const age = s.startedAt ? ` · started ${formatMs(Math.max(0, now - s.startedAt))} ago` : "";
  switch (s.state) {
    case "running": return `running · ${s.size} bytes of output${age}`;
    case "exited": return `exited with code ${s.exitCode} · ${s.size} bytes of output${age}`;
    case "lost": return `interrupted, exit status unknown · ${s.size} bytes of output${age}`;
    case "gone": return "no such job (finished jobs are removed after 24 hours, or the remote /tmp was cleaned)";
  }
}
