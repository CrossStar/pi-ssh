// Dial one route (optionally through ProxyCommand and/or jump hosts) and
// authenticate every hop. No reconnection logic here; see session.ts.
import { Socket, connect as netConnect } from "node:net";
import type { Duplex } from "node:stream";
import ssh2 from "ssh2";
import type { AnyAuthMethod, AuthenticationType, Client as SshClient, NextAuthHandler } from "ssh2";
import type { Hop, Route } from "./config.ts";
import { HostKeyStore, hostId, type HostKeyVerdict } from "./hostkeys.ts";
import { spawnProxy, type ProxyStream } from "./proxy.ts";
import { PausableTimer, formatMs } from "./time.ts";

const { Client, utils } = ssh2;

export interface Prompter {
  /** Ask for a secret (password, passphrase). undefined = cancelled. */
  secret(label: string): Promise<string | undefined>;
  /** Ask to trust an unknown host key. */
  confirmHostKey(host: string, verdict: Extract<HostKeyVerdict, { kind: "unknown" }>): Promise<boolean>;
}

export interface CredentialCache {
  passwords: Map<string, string>;
  passphrases: Map<string, string>;
}

/**
 * Which SSH agent to offer, like OpenSSH would. On Windows, SSH_AUTH_SOCK is often a
 * Cygwin/MSYS socket file (Git Bash) that a native process cannot use; the Windows
 * OpenSSH agent pipe and then Pageant are the native choices.
 */
export function defaultAgent(env: NodeJS.ProcessEnv, platform: NodeJS.Platform, exists: (p: string) => boolean): string | undefined {
  const sock = env.SSH_AUTH_SOCK;
  if (platform !== "win32") return sock || undefined;
  if (sock && /^[/\\][/\\]\.[/\\]pipe[/\\]/.test(sock)) return sock;
  const pipe = "\\\\.\\pipe\\openssh-ssh-agent";
  if (exists(pipe)) return pipe;
  return "pageant";
}

export function createCredentialCache(): CredentialCache {
  return { passwords: new Map(), passphrases: new Map() };
}

export interface DialOptions {
  hostKeys: HostKeyStore;
  credentials: CredentialCache;
  /** Without a prompter, dialling fails instead of asking (used for automatic reconnects). */
  prompter?: Prompter;
  readKey(path: string): Buffer | undefined;
  agent?: string;
  /** Handshake + auth budget per hop, excluding time spent waiting for the user. */
  hopTimeoutMs: number;
  keepaliveIntervalMs: number;
  keepaliveCountMax: number;
  /** Test hook: replace TCP dialling. */
  tcp?: (host: string, port: number) => Duplex;
}

export class DialError extends Error {
  /** auth | hostkey | network | proxy | cancelled */
  readonly kind: string;
  constructor(kind: string, message: string) { super(message); this.kind = kind; this.name = "DialError"; }
}

export interface Dialled {
  client: SshClient;
  /** Close the destination, every jump client, and the proxy process. Idempotent. */
  close(): void;
  /** Resolves once the transport is gone, whatever the reason. */
  closed: Promise<string>;
}

const hopId = (hop: Hop) => `${hop.user}@${hostId(hop.host, hop.port)}`;

export async function dial(route: Route, opts: DialOptions): Promise<Dialled> {
  const clients: SshClient[] = [];
  let proxy: ProxyStream | undefined;
  const closeAll = () => {
    for (const c of [...clients].reverse()) { try { c.end(); c.destroy(); } catch { /* ignore */ } }
    proxy?.kill();
  };
  try {
    const hops = [...route.jumps, route.target];
    let sock: Duplex;
    if (route.proxyCommand) sock = proxy = spawnProxy(route.proxyCommand);
    else sock = (opts.tcp ?? tcpDial)(hops[0].host, hops[0].port);
    for (let i = 0; i < hops.length; i++) {
      if (i > 0) sock = await forward(clients[i - 1], hops[i], opts.hopTimeoutMs);
      clients.push(await connectHop(hops[i], sock, opts, proxy));
    }
  } catch (error) {
    closeAll();
    throw error;
  }
  const client = clients[clients.length - 1];
  let resolveClosed!: (why: string) => void;
  const closed = new Promise<string>((r) => { resolveClosed = r; });
  let lastError = "";
  for (const c of clients) {
    c.on("error", (e: Error) => { lastError ||= e.message; });
    c.once("close", () => { closeAll(); resolveClosed(lastError || "connection closed"); });
  }
  return { client, close: () => { lastError ||= "closed"; closeAll(); }, closed };
}

function tcpDial(host: string, port: number): Duplex {
  const s = netConnect({ host, port });
  s.setNoDelay(true);
  return s;
}

function forward(via: SshClient, hop: Hop, timeoutMs: number): Promise<Duplex> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new DialError("network", `Opening a tunnel to ${hop.label} timed out after ${formatMs(timeoutMs)}`)), timeoutMs);
    via.forwardOut("127.0.0.1", 0, hop.host, hop.port, (err, channel) => {
      clearTimeout(t);
      if (err) reject(new DialError("network", `Jump host could not reach ${hop.label} (${hop.host}:${hop.port}): ${err.message}`));
      else resolve(channel);
    });
  });
}

// A ProxyCommand that dies usually surfaces first as EPIPE; give it a moment to
// exit so its stderr (the actual reason) can be included.
async function withProxyNote(proxy?: ProxyStream): Promise<string> {
  if (!proxy) return "";
  const child = proxy.child;
  if (child.exitCode === null && child.signalCode === null) {
    await new Promise<void>((r) => { const t = setTimeout(r, 500); child.once("exit", () => { clearTimeout(t); r(); }); });
  }
  const tail = proxy.stderrTail().trim();
  return tail ? `; ProxyCommand said: ${tail.split("\n").slice(-2).join(" | ")}` : "";
}

function parsePrivate(data: Buffer, passphrase?: string): { ok: true } | { ok: false; encrypted: boolean; message: string } {
  const parsed = utils.parseKey(data, passphrase);
  if (parsed instanceof Error) return { ok: false, encrypted: /passphrase|encrypted/i.test(parsed.message), message: parsed.message };
  const keys = Array.isArray(parsed) ? parsed : [parsed];
  if (!keys.some((k) => k.isPrivateKey())) return { ok: false, encrypted: false, message: "not a private key" };
  return { ok: true };
}

function connectHop(hop: Hop, sock: Duplex, opts: DialOptions, proxy?: ProxyStream): Promise<SshClient> {
  return new Promise((resolve, reject) => {
    const client = new Client();
    let settled = false;
    let lastAuthError = "";
    let cancelled = false;
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      timer.stop();
      try { client.destroy(); } catch { /* ignore */ }
      reject(err);
    };
    const budget = hop.connectTimeoutMs ?? opts.hopTimeoutMs;
    const timer = new PausableTimer(budget, () => fail(new DialError("network", `SSH handshake with ${hop.label} timed out after ${formatMs(budget)}`)));
    const ask = <T>(fn: () => Promise<T>) => timer.around(fn);

    // Build the ordered list of methods to try, lazily resolving keys and secrets.
    const id = hopId(hop);
    type Step = () => Promise<AnyAuthMethod | undefined>;
    const steps: Step[] = [];
    if (opts.agent && !hop.identitiesOnly) steps.push(async () => ({ type: "agent", username: hop.user, agent: opts.agent! }));
    for (const file of hop.identityFiles) {
      steps.push(async () => {
        const data = opts.readKey(file);
        if (!data) {
          if (hop.explicitIdentity) lastAuthError = `identity file ${file} not found`;
          return undefined;
        }
        const cacheKey = `${id}|${file}`;
        let passphrase = opts.credentials.passphrases.get(cacheKey);
        let result = parsePrivate(data, passphrase);
        if (!result.ok && result.encrypted) {
          opts.credentials.passphrases.delete(cacheKey);
          if (!opts.prompter) { lastAuthError = `key ${file} needs its passphrase; reconnect with /ssh reconnect`; return undefined; }
          passphrase = await ask(() => opts.prompter!.secret(`Passphrase for ${file}`));
          if (passphrase === undefined) { cancelled = true; return undefined; }
          result = parsePrivate(data, passphrase);
          if (result.ok) opts.credentials.passphrases.set(cacheKey, passphrase);
        }
        if (!result.ok) { lastAuthError = `cannot use key ${file}: ${result.message}`; return undefined; }
        return { type: "publickey", username: hop.user, key: data, ...(passphrase ? { passphrase } : {}) };
      });
    }
    let hostKeyError: DialError | undefined;
    let pendingPassword: string | undefined;
    let passwordAttempts = 0;
    let triedCachedPassword = false;
    const passwordStep: Step = async () => {
      const cached = opts.credentials.passwords.get(id);
      if (cached && !triedCachedPassword) { triedCachedPassword = true; return { type: "password", username: hop.user, password: cached }; }
      opts.credentials.passwords.delete(id);
      if (!opts.prompter) return undefined;
      const password = await ask(() => opts.prompter!.secret(`Password for ${hop.label}`));
      if (password === undefined) { cancelled = true; return undefined; }
      pendingPassword = password;
      return { type: "password", username: hop.user, password };
    };

    const authHandler = (methodsLeft: AuthenticationType[] | null, _partial: boolean | null, next: NextAuthHandler) => {
      const giveUp = () => (next as unknown as (v: false) => void)(false);
      void (async () => {
        const allowed = (m: string) => !methodsLeft || methodsLeft.includes(m as AuthenticationType);
        while (steps.length && !cancelled) {
          const step = steps.shift()!;
          const method = await step();
          if (method && allowed(method.type === "agent" ? "publickey" : method.type)) return next(method);
        }
        if (!cancelled && (allowed("password") || allowed("keyboard-interactive")) && passwordAttempts < 3) {
          passwordAttempts++;
          if (allowed("keyboard-interactive") && !allowed("password")) {
            if (!opts.prompter) return giveUp();
            return next({ type: "keyboard-interactive", username: hop.user, prompt: (_n, _i, _l, prompts, finish) => {
              void ask(async () => {
                const answers: string[] = [];
                for (const p of prompts) {
                  const a = await opts.prompter!.secret(p.prompt.trim().replace(/:$/, "") || `Answer for ${hop.label}`);
                  if (a === undefined) { cancelled = true; break; }
                  answers.push(a);
                }
                finish(answers);
              });
            } });
          }
          const method = await passwordStep();
          if (method) return next(method);
        }
        giveUp();
      })().catch((e) => fail(e instanceof Error ? e : new Error(String(e))));
    };

    client.on("ready", () => {
      if (settled) return;
      settled = true;
      timer.stop();
      if (pendingPassword !== undefined) opts.credentials.passwords.set(id, pendingPassword);
      resolve(client);
    });
    client.on("error", (err: Error & { level?: string }) => {
      if (settled) return;
      if (cancelled) return fail(new DialError("cancelled", `Connection to ${hop.label} cancelled`));
      if (err instanceof DialError) return fail(err);
      // An unusable agent is not fatal: ssh2 reports it and moves on to the next method itself.
      if (err.level === "agent") { lastAuthError ||= `ssh agent ${opts.agent} unusable: ${err.message}`; return; }
      if (err.level === "client-authentication") {
        const detail = lastAuthError ? ` (${lastAuthError})` : "";
        return fail(new DialError("auth", `Authentication to ${hop.label} failed${detail}`));
      }
      void withProxyNote(proxy).then((note) => fail(new DialError(proxy ? "proxy" : "network", `Cannot connect to ${hop.label} (${hop.host}:${hop.port}): ${err.message}${note}`)));
    });
    client.on("close", () => { void withProxyNote(proxy).then((note) => fail(new DialError(proxy ? "proxy" : "network", `Connection to ${hop.label} closed during handshake${note}`))); });

    const hostVerifier = (key: Buffer, verify: (ok: boolean) => void) => {
      const verdict = opts.hostKeys.check(hop.host, hop.port, key);
      if (verdict.kind === "known") return verify(true);
      if (verdict.kind === "mismatch") {
        hostKeyError = new DialError("hostkey", `HOST KEY CHANGED for ${hostId(hop.host, hop.port)}: server now offers ${verdict.keyType} ${verdict.fingerprint}, which does not match ${verdict.source}. Refusing to connect; if the change is expected, remove the old entry first.`);
        return verify(false);
      }
      if (!opts.prompter) {
        hostKeyError = new DialError("hostkey", `Unknown host key for ${hostId(hop.host, hop.port)} (${verdict.keyType} ${verdict.fingerprint}); connect interactively to review it`);
        return verify(false);
      }
      void ask(() => opts.prompter!.confirmHostKey(hostId(hop.host, hop.port), verdict)).then((ok) => {
        if (ok) opts.hostKeys.trust(hop.host, hop.port, key);
        else hostKeyError = new DialError("hostkey", `Host key for ${hostId(hop.host, hop.port)} was not trusted`);
        verify(ok);
      }, () => verify(false));
    };
    // Runs before the generic error handler so a rejected key is reported as such.
    client.prependListener("error", () => { if (hostKeyError) fail(hostKeyError); });

    timer.start();
    try {
      client.connect({
        sock: sock as unknown as Socket,
        username: hop.user,
        readyTimeout: 0, // our PausableTimer owns the budget so prompts don't count
        keepaliveInterval: opts.keepaliveIntervalMs,
        keepaliveCountMax: opts.keepaliveCountMax,
        hostVerifier,
        authHandler: authHandler as never,
        tryKeyboard: true,
      });
    } catch (e) {
      fail(new DialError("network", `Cannot start SSH to ${hop.label}: ${(e as Error).message}`));
    }
  });
}
