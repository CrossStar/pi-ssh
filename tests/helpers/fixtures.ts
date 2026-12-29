// Test fixtures: an in-process SSH server that runs commands with the local
// /bin/sh, and a TCP proxy that can drop or stall connections on demand.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer, connect, type Server as NetServer, type Socket } from "node:net";
import ssh2 from "ssh2";
import type { AddressInfo } from "node:net";

const { Server, utils } = ssh2;

export interface FakeServer {
  port: number;
  hostKey: Buffer; // public key blob
  /** Number of successful authentications so far. */
  logins: number;
  close(): Promise<void>;
}

export interface FakeServerOptions {
  home: string;
  user?: string;
  password?: string;
  /** OpenSSH public key line accepted for publickey auth. */
  authorizedKey?: string;
  /** Allow direct-tcpip forwarding (acting as a jump host). */
  allowForward?: boolean;
  /** The user's login shell, which runs every exec string (`shell -c command`), as sshd does. Default /bin/sh. */
  loginShell?: string;
}

/**
 * ssh2's generateKeyPairSync("ed25519") produces an unparsable key about 1 in 400
 * times (measured: 5/2000). Retry until the key round-trips so tests don't flake.
 */
export function keyPair(opts?: { passphrase: string; cipher: string }): { private: string; public: string } {
  for (let i = 0; i < 20; i++) {
    const k = utils.generateKeyPairSync("ed25519", opts as never);
    const parsed = utils.parseKey(k.private, opts?.passphrase);
    if (!(parsed instanceof Error)) return k;
  }
  throw new Error("could not generate a usable test key");
}

export const SFTP_SERVER = ["/usr/lib/openssh/sftp-server", "/usr/libexec/openssh/sftp-server", "/usr/lib/ssh/sftp-server"].find((p) => existsSync(p)) ?? "/usr/lib/openssh/sftp-server";

export async function startServer(opts: FakeServerOptions): Promise<FakeServer> {
  const host = keyPair();
  const hostKey = Buffer.from(host.public.trim().split(/\s+/)[1], "base64");
  const allowed = opts.authorizedKey ? utils.parseKey(opts.authorizedKey) : undefined;
  const allowedKey = allowed && !(allowed instanceof Error) ? (Array.isArray(allowed) ? allowed[0] : allowed) : undefined;
  const clients = new Set<{ end(): void }>();
  const state: FakeServer = { port: 0, hostKey, logins: 0, close: async () => {} };

  const server = new Server({ hostKeys: [host.private] }, (client) => {
    clients.add(client);
    client.on("close", () => clients.delete(client));
    client.on("authentication", (ctx) => {
      if (opts.user && ctx.username !== opts.user) return ctx.reject();
      if (ctx.method === "password" && opts.password && ctx.password === opts.password) { state.logins++; return ctx.accept(); }
      if (ctx.method === "publickey" && allowedKey) {
        const pub = allowedKey.getPublicSSH();
        if (ctx.key.algo !== allowedKey.type || !Buffer.from(ctx.key.data).equals(pub)) return ctx.reject();
        if (!ctx.signature) return ctx.accept();
        if (allowedKey.verify(ctx.blob!, ctx.signature, ctx.hashAlgo) === true) { state.logins++; return ctx.accept(); }
        return ctx.reject();
      }
      ctx.reject(["password", "publickey"].filter((m) => (m === "password" ? !!opts.password : !!allowedKey)) as never);
    });
    client.on("ready", () => {
      client.on("session", (accept) => {
        const session = accept();
        session.on("exec", (acceptExec, _reject, info) => {
          const stream = acceptExec();
          const child = spawn(opts.loginShell ?? "/bin/sh", ["-c", info.command], { cwd: opts.home, env: { ...process.env, HOME: opts.home } });
          // A shell that exits without reading its stdin closes the pipe; like sshd, ignore EPIPE.
          child.stdin.on("error", () => {});
          stream.pipe(child.stdin);
          child.stdout.pipe(stream, { end: false });
          child.stderr.pipe(stream.stderr, { end: false });
          child.on("close", (code) => { try { stream.exit(code ?? 1); stream.end(); } catch { /* client gone */ } });
          stream.on("close", () => { if (child.exitCode === null) child.kill("SIGKILL"); });
        });
        // Real OpenSSH sftp-server behind the subsystem, so SFTP semantics (posix-rename, errors) are the real ones.
        session.on("subsystem", (acceptSub, rejectSub, info) => {
          if (info.name !== "sftp" || !existsSync(SFTP_SERVER)) return rejectSub();
          const stream = acceptSub();
          const child = spawn(SFTP_SERVER, ["-e"], { cwd: opts.home, env: { ...process.env, HOME: opts.home } });
          stream.pipe(child.stdin);
          child.stdout.pipe(stream);
          child.stderr.resume();
          stream.on("close", () => child.kill("SIGKILL"));
          child.on("close", () => { try { stream.end(); } catch { /* client gone */ } });
        });
      });
      if (opts.allowForward) {
        client.on("tcpip", (acceptTcp, rejectTcp, info) => {
          const s = connect(info.destPort, info.destIP);
          s.once("connect", () => { const ch = acceptTcp(); ch.pipe(s).pipe(ch); });
          s.once("error", () => rejectTcp());
        });
      }
    });
    client.on("error", () => { /* clients vanish in chaos tests */ });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  state.port = (server.address() as AddressInfo).port;
  state.close = () => new Promise<void>((r) => { for (const c of clients) c.end(); server.close(() => r()); });
  return state;
}

export interface Chaos {
  port: number;
  /** Destroy every live connection (simulates the network dropping). */
  drop(): void;
  /** Stop forwarding bytes in both directions without closing (simulates a hang). */
  stall(on: boolean): void;
  /** Refuse new connections. */
  refuse(on: boolean): void;
  connections(): number;
  close(): Promise<void>;
}

export async function startChaos(targetPort: number, targetHost = "127.0.0.1"): Promise<Chaos> {
  const pairs = new Set<[Socket, Socket]>();
  let stalled = false;
  let refusing = false;
  const server: NetServer = createServer((inbound) => {
    if (refusing) return inbound.destroy();
    const outbound = connect(targetPort, targetHost);
    const pair: [Socket, Socket] = [inbound, outbound];
    pairs.add(pair);
    const pipe = (from: Socket, to: Socket) => from.on("data", (d) => { if (!stalled) to.write(d); });
    pipe(inbound, outbound);
    pipe(outbound, inbound);
    const end = () => { inbound.destroy(); outbound.destroy(); pairs.delete(pair); };
    inbound.on("close", end); outbound.on("close", end);
    inbound.on("error", end); outbound.on("error", end);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    port: (server.address() as AddressInfo).port,
    drop: () => { for (const [a, b] of pairs) { a.destroy(); b.destroy(); } pairs.clear(); },
    stall: (on) => { stalled = on; },
    refuse: (on) => { refusing = on; },
    connections: () => pairs.size,
    close: () => new Promise<void>((r) => { for (const [a, b] of pairs) { a.destroy(); b.destroy(); } server.close(() => r()); }),
  };
}

export async function until(cond: () => boolean, ms = 5000, what = "condition"): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}
