// The live pi-ssh state shared by the command, footer and (later) the tools.
import { existsSync, readFileSync, readdirSync, writeFileSync, mkdirSync, renameSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { defaultSource, describeRoute, parseTargetArgs, resolveRoute, type ConfigSource, type Route, type TargetArgs } from "./transport/config.ts";
import { createCredentialCache, defaultAgent, dial, type CredentialCache, type Prompter } from "./transport/dial.ts";
import { HostKeyStore } from "./transport/hostkeys.ts";
import { sh, shPath } from "./transport/quote.ts";
import { Session, defaultBackoff, type StateInfo } from "./transport/session.ts";

export interface Settings {
  hopTimeoutMs: number;
  keepaliveIntervalMs: number;
  keepaliveCountMax: number;
  offlineAfterMs: number;
  /** Deadline for small operations: stat, pwd, opening channels. */
  quickMs: number;
}

export const defaultSettings: Settings = {
  hopTimeoutMs: 20_000,
  keepaliveIntervalMs: 5_000,
  keepaliveCountMax: 3,
  offlineAfterMs: 120_000,
  quickMs: 15_000,
};

/** What a session remembers so /reload and resume can reconnect. No secrets. */
export interface Saved {
  connected: boolean;
  /** The /ssh arguments as typed, e.g. "moon" or "-p 2222 alice@host". */
  target?: string;
  cwd?: string;
}

export interface Endpoint {
  args: TargetArgs;
  route: Route;
  label: string;
  /** The text the user typed; persisted for reconnects. */
  target: string;
}

function atomicWrite(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600 });
  renameSync(tmp, path);
}

export class Runtime {
  readonly settings: Settings;
  readonly session: Session;
  readonly credentials: CredentialCache = createCredentialCache();
  readonly hostKeys: HostKeyStore;
  private source: ConfigSource;
  endpoint?: Endpoint;
  private _cwd?: string;
  /** Remote $HOME, learned at connect time. */
  home?: string;
  private listeners = new Set<() => void>();
  private connecting = 0;

  /** Absolute remote working directory, set after connect. Changing it notifies onChange listeners. */
  get cwd(): string | undefined { return this._cwd; }
  set cwd(value: string | undefined) {
    if (value === this._cwd) return;
    this._cwd = value;
    this.notify();
  }

  /** True while connect() is still settling the endpoint and cwd: the session may already be up, the rest is not. */
  get settling(): boolean { return this.connecting > 0; }

  /** Called after any change to the connection, host or cwd (not during connect(); once at its end). */
  onChange(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  }

  private notify(): void {
    if (this.connecting) return;
    for (const fn of [...this.listeners]) { try { fn(); } catch { /* listener bugs must not break the runtime */ } }
  }

  constructor(agentDir: string, opts: { settings?: Partial<Settings>; source?: ConfigSource; hostKeys?: HostKeyStore } = {}) {
    this.settings = { ...defaultSettings, ...opts.settings };
    this.source = opts.source ?? defaultSource({ readFileSync, readdirSync });
    const sshDir = join(this.source.home ?? homedir(), ".ssh");
    this.hostKeys = opts.hostKeys ?? new HostKeyStore(
      { read: (p) => { try { return readFileSync(p, "utf8"); } catch { return undefined; } }, write: atomicWrite },
      [join(sshDir, "known_hosts"), join(sshDir, "known_hosts2")],
      join(agentDir, "pi-ssh", "known-hosts.json"),
    );
    this.session = new Session({
      dial: (route, prompter) => dial(route, {
        hostKeys: this.hostKeys,
        credentials: this.credentials,
        prompter,
        readKey: (p) => { try { return readFileSync(p); } catch { return undefined; } },
        agent: defaultAgent(process.env, process.platform, existsSync),
        hopTimeoutMs: this.settings.hopTimeoutMs,
        keepaliveIntervalMs: this.settings.keepaliveIntervalMs,
        keepaliveCountMax: this.settings.keepaliveCountMax,
      }),
      offlineAfterMs: this.settings.offlineAfterMs,
      backoffMs: defaultBackoff,
    });
    this.session.onChange(() => this.notify());
  }

  resolve(target: string): Endpoint {
    const args = parseTargetArgs(target);
    const route = resolveRoute(args, this.source);
    return { args, route, label: describeRoute(args, route), target };
  }

  /** Connect and settle the remote cwd. `cwd` may be relative to $HOME or start with ~. */
  async connect(target: string, cwd: string | undefined, prompter?: Prompter): Promise<void> {
    const endpoint = this.resolve(target);
    this.connecting++;
    try {
      await this.session.connect(endpoint.route, endpoint.args.destination, prompter);
      this.endpoint = endpoint;
      try {
        this.home = await this.realpath("~");
        this.cwd = cwd ? await this.realpath(cwd) : this.home;
      } catch (error) {
        if (cwd) { this.cwd = this.home; throw new Error(`Connected, but remote directory ${cwd} is not usable: ${(error as Error).message}. Using ${this.home}.`); }
        throw error;
      }
    } finally {
      this.connecting--;
      this.notify();
    }
  }

  disconnect(): void {
    // Forget the endpoint before the session reports idle, so no listener sees "idle but still selected".
    this.endpoint = undefined;
    this.home = undefined;
    this.session.disconnect();
    this.cwd = undefined;
  }

  /** Resolve a directory on the remote to an absolute path, relative to the current cwd. */
  async realpath(dir: string): Promise<string> {
    const base = this.cwd ? `cd ${sh(this.cwd)} 2>/dev/null; ` : "";
    const result = await this.session.run(`${base}cd ${shPath(dir)} && pwd -P`, { deadlineMs: this.settings.quickMs });
    const out = result.stdout.toString("utf8").trim();
    if (result.code !== 0 || !out.startsWith("/")) {
      throw new Error(result.stderr.toString("utf8").trim().split("\n").pop() || `cannot cd to ${dir}`);
    }
    return out;
  }

  get state(): StateInfo { return this.session.state; }

  saved(): Saved {
    return this.endpoint ? { connected: true, target: this.endpoint.target, ...(this.cwd ? { cwd: this.cwd } : {}) } : { connected: false };
  }

  /** `~/x` form of the cwd when under $HOME, for compact display. */
  displayCwd(): string | undefined {
    if (!this.cwd) return undefined;
    if (this.home && (this.cwd === this.home || this.cwd.startsWith(this.home + "/"))) return "~" + this.cwd.slice(this.home.length);
    return this.cwd;
  }
}
