import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, realpathSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Route, Hop } from "../src/transport/config.ts";
import { createCredentialCache, defaultAgent, dial, DialError, type DialOptions, type Prompter } from "../src/transport/dial.ts";
import { HostKeyStore, hostId } from "../src/transport/hostkeys.ts";
import { Session, OfflineError } from "../src/transport/session.ts";
import type { Client } from "ssh2";
import { keyPair, startChaos, startServer, until } from "./helpers/fixtures.ts";

const home = realpathSync(mkdtempSync(join(tmpdir(), "pi-ssh-test-")));
mkdirSync(join(home, "work"));
const cleanups: Array<() => Promise<void> | void> = [];
after(async () => { for (const c of cleanups.reverse()) await c(); });

function hop(port: number, extra: Partial<Hop> = {}): Hop {
  return { label: `test:${port}`, host: "127.0.0.1", port, user: "u", identityFiles: [], explicitIdentity: false, identitiesOnly: true, ...extra };
}
function memStore(trusted: Array<[number, Buffer]> = []) {
  const files: Record<string, string> = {};
  const store = new HostKeyStore({ read: (p) => files[p], write: (p, t) => { files[p] = t; } }, [], "/s.json");
  for (const [port, key] of trusted) store.trust("127.0.0.1", port, key);
  return store;
}
function options(store: HostKeyStore, extra: Partial<DialOptions> = {}): DialOptions {
  return { hostKeys: store, credentials: createCredentialCache(), readKey: () => undefined, hopTimeoutMs: 3000, keepaliveIntervalMs: 200, keepaliveCountMax: 2, ...extra };
}
const prompter = (answers: { secret?: string[]; trust?: boolean } = {}): Prompter & { asked: string[] } => {
  const asked: string[] = [];
  const secrets = [...(answers.secret ?? [])];
  return {
    asked,
    secret: async (label) => { asked.push(label); return secrets.shift(); },
    confirmHostKey: async (host) => { asked.push(`trust ${host}`); return answers.trust ?? false; },
  };
};
async function runPwd(client: Client): Promise<string> {
  return new Promise((resolve, reject) => client.exec("cd ~/work && pwd -P", (err, ch) => {
    if (err) return reject(err);
    let out = ""; ch.on("data", (d: Buffer) => { out += d; }); ch.on("close", () => resolve(out.trim()));
  }));
}

test("password auth, host key prompt, credential cache", async () => {
  const server = await startServer({ home, user: "u", password: "pw" });
  cleanups.push(() => server.close());
  const store = memStore();
  const route: Route = { target: hop(server.port), jumps: [], ignored: [] };

  // Unknown key without a prompter is refused (automatic reconnects never trust new keys).
  await assert.rejects(dial(route, options(store)), (e: DialError) => e.kind === "hostkey" && /Unknown host key/.test(e.message));
  // Declining the prompt is refused too.
  await assert.rejects(dial(route, options(store, { prompter: prompter({ trust: false }) })), /not trusted/);

  const opts = options(store, { prompter: prompter({ trust: true, secret: ["pw"] }) });
  const d = await dial(route, opts);
  assert.equal(await runPwd(d.client), join(home, "work"));
  d.close();
  assert.equal(await d.closed, "closed");
  assert.equal(store.check("127.0.0.1", server.port, server.hostKey).kind, "known");

  // Second dial reuses the cached password with no prompter at all.
  const again = await dial(route, { ...opts, prompter: undefined });
  again.close();

  // Wrong cached password, no prompter: auth error (not retried as network).
  opts.credentials.passwords.set(`u@${hostId("127.0.0.1", server.port)}`, "bad");
  await assert.rejects(dial(route, { ...opts, prompter: undefined }), (e: DialError) => e.kind === "auth");
});

test("host key mismatch is refused even with a prompter", async () => {
  const server = await startServer({ home, password: "pw" });
  cleanups.push(() => server.close());
  const wrong = Buffer.from(keyPair().public.split(" ")[1], "base64");
  const store = memStore([[server.port, wrong]]);
  const p = prompter({ trust: true, secret: ["pw"] });
  await assert.rejects(dial({ target: hop(server.port), jumps: [], ignored: [] }, options(store, { prompter: p })), /HOST KEY CHANGED/);
  assert.deepEqual(p.asked, []);
});

test("encrypted private key asks for the passphrase once", async () => {
  const pair = keyPair({ passphrase: "secret", cipher: "aes256-ctr" });
  const keyFile = join(home, "id_test");
  writeFileSync(keyFile, pair.private, { mode: 0o600 });
  const server = await startServer({ home, authorizedKey: pair.public });
  cleanups.push(() => server.close());
  const store = memStore();
  const p = prompter({ trust: true, secret: ["secret"] });
  const opts = options(store, { prompter: p, readKey: (f) => (f === keyFile ? Buffer.from(pair.private) : undefined) });
  const route: Route = { target: hop(server.port, { identityFiles: [keyFile], explicitIdentity: true }), jumps: [], ignored: [] };
  (await dial(route, opts)).close();
  assert.deepEqual(p.asked, [`trust ${hostId("127.0.0.1", server.port)}`, `Passphrase for ${keyFile}`]);
  (await dial(route, { ...opts, prompter: undefined })).close(); // cached passphrase
});

test("ProxyJump through a jump host", async () => {
  const target = await startServer({ home, password: "t" });
  const jump = await startServer({ home, password: "j", allowForward: true });
  cleanups.push(() => target.close(), () => jump.close());
  const store = memStore([[target.port, target.hostKey], [jump.port, jump.hostKey]]);
  const p = prompter({ secret: ["j", "t"] });
  const d = await dial({ target: hop(target.port), jumps: [hop(jump.port)], ignored: [] }, options(store, { prompter: p }));
  assert.equal(await runPwd(d.client), join(home, "work"));
  assert.equal(p.asked.length, 2);
  d.close();
  await d.closed;
});

test("ProxyCommand pipes through a child process and is killed on close", async () => {
  const server = await startServer({ home, password: "pw" });
  cleanups.push(() => server.close());
  const script = join(home, "pipe.cjs");
  writeFileSync(script, `const s=require("net").connect(+process.argv[2],"127.0.0.1");process.stdin.pipe(s);s.pipe(process.stdout);s.on("close",()=>process.exit(0));`);
  const store = memStore([[server.port, server.hostKey]]);
  const route: Route = { target: hop(server.port), jumps: [], proxyCommand: `${JSON.stringify(process.execPath)} ${JSON.stringify(script)} ${server.port}`, ignored: [] };
  const d = await dial(route, options(store, { prompter: prompter({ secret: ["pw"] }) }));
  assert.equal(await runPwd(d.client), join(home, "work"));
  d.close();
  await d.closed;

  // A ProxyCommand that fails reports its stderr.
  const bad: Route = { ...route, proxyCommand: "echo nope >&2; exit 3" };
  await assert.rejects(dial(bad, options(store, { prompter: prompter({ secret: ["pw"] }) })), /nope/);
});

test("session: drop → reconnect, stall → keepalive detects → reconnect, offline fails fast", async () => {
  const server = await startServer({ home, password: "pw" });
  const chaos = await startChaos(server.port);
  cleanups.push(() => chaos.close(), () => server.close());
  const store = new HostKeyStore({ read: () => undefined, write: () => {} }, [], "/x");
  store.check = () => ({ kind: "known", source: "test" });
  const credentials = createCredentialCache();
  const route: Route = { target: hop(chaos.port), jumps: [], ignored: [] };
  const session = new Session({
    dial: (r, p) => dial(r, { ...options(store), credentials, prompter: p, hopTimeoutMs: 1500 }),
    offlineAfterMs: 1500,
    backoffMs: () => 50,
  });
  const states: string[] = [];
  session.onChange((s) => states.push(s.state));
  await session.connect(route, "test", prompter({ secret: ["pw"] }));
  assert.equal(session.state.generation, 1);
  assert.equal((await session.run("echo hi", { deadlineMs: 2000 })).stdout.toString().trim(), "hi");

  // 1. Hard drop: transport closes, session reconnects using the cached password.
  chaos.drop();
  await until(() => session.state.state === "connected" && session.state.generation === 2, 5000, "reconnect after drop");
  assert.ok(states.includes("reconnecting"));

  // 2. Silent hang: only keepalive can notice (200ms × 2).
  chaos.stall(true);
  await until(() => session.state.state !== "connected", 3000, "keepalive to notice the stall");
  // While down, operations fail immediately instead of hanging.
  const t0 = Date.now();
  assert.throws(() => session.client(), OfflineError);
  await assert.rejects(session.run("echo x", { deadlineMs: 5000 }), OfflineError);
  assert.ok(Date.now() - t0 < 200);
  chaos.drop();
  chaos.stall(false);
  await until(() => session.state.state === "connected", 5000, "reconnect after stall");

  // 3. Long outage: reconnecting → offline, ready() rejects at once, recovery is automatic.
  chaos.refuse(true);
  chaos.drop();
  await until(() => session.state.state === "offline", 4000, "offline state");
  await assert.rejects(session.ready(10_000), OfflineError);
  assert.match(session.describeDown(), /offline for \d/);
  chaos.refuse(false);
  await until(() => session.state.state === "connected", 5000, "recover from offline");

  // 4. A deadline on a hung command.
  await assert.rejects(session.run("sleep 5", { deadlineMs: 300 }), /timed out after 300ms/);

  // 5. Exit status of fast commands is never lost (ssh2 can emit "exit" before
  //    the exec callback returns; moon showed 3/15 lost codes before the fix).
  for (let i = 0; i < 30; i++) {
    const r = await session.run(i % 2 ? "exit 7" : "true", { deadlineMs: 2000 });
    assert.equal(r.code, i % 2 ? 7 : 0, `run ${i}`);
  }

  session.disconnect();
  assert.equal(session.state.state, "idle");
  assert.throws(() => session.client(), /Not connected/);
});

test("session: auth failure during auto-reconnect stops in failed state", async () => {
  const server = await startServer({ home, password: "pw" });
  const chaos = await startChaos(server.port);
  cleanups.push(() => chaos.close(), () => server.close());
  const store = new HostKeyStore({ read: () => undefined, write: () => {} }, [], "/x");
  store.check = () => ({ kind: "known", source: "test" });
  const credentials = createCredentialCache();
  const session = new Session({ dial: (r, p) => dial(r, { ...options(store), credentials, prompter: p }), offlineAfterMs: 10_000, backoffMs: () => 30 });
  await session.connect({ target: hop(chaos.port), jumps: [], ignored: [] }, "t", prompter({ secret: ["pw"] }));
  credentials.passwords.clear(); // e.g. password rotated / cache lost
  chaos.drop();
  await until(() => session.state.state === "failed", 4000, "failed state");
  assert.match(session.describeDown(), /reconnect/);
  await session.reconnect(prompter({ secret: ["pw"] }));
  assert.equal(session.state.state, "connected");
  session.disconnect();
});

test("session: a patient ready() while offline retries at once instead of waiting out the backoff", async () => {
  const server = await startServer({ home, password: "pw" });
  const chaos = await startChaos(server.port);
  cleanups.push(() => chaos.close(), () => server.close());
  const store = new HostKeyStore({ read: () => undefined, write: () => {} }, [], "/x");
  store.check = () => ({ kind: "known", source: "test" });
  const credentials = createCredentialCache();
  // Backoff grows long quickly, like the real 1→30s schedule.
  const session = new Session({ dial: (r, p) => dial(r, { ...options(store), credentials, prompter: p, hopTimeoutMs: 1500 }), offlineAfterMs: 300, backoffMs: (n) => (n < 2 ? 50 : 60_000) });
  await session.connect({ target: hop(chaos.port), jumps: [], ignored: [] }, "t", prompter({ secret: ["pw"] }));
  chaos.refuse(true);
  chaos.drop();
  await until(() => session.state.state === "offline", 3000, "offline");
  await new Promise((r) => setTimeout(r, 300)); // now parked in the 60s backoff
  const since = session.state.downSince;
  chaos.refuse(false);
  await assert.rejects(session.ready(1000), OfflineError, "impatient callers still fail fast");
  const t0 = Date.now();
  await session.ready(5000, undefined, { patient: true });
  assert.ok(Date.now() - t0 < 3000, `reconnected in ${Date.now() - t0}ms`);
  assert.equal(session.state.state, "connected");
  // A nudge that fails keeps the outage's start time and offline state.
  chaos.refuse(true);
  chaos.drop();
  await until(() => session.state.state === "offline", 3000, "offline again");
  const since2 = session.state.downSince;
  await assert.rejects(session.ready(400, undefined, { patient: true }), OfflineError);
  assert.equal(session.state.downSince, since2);
  assert.equal(session.state.state, "offline");
  assert.notEqual(since, undefined);
  session.disconnect();
});

test("an unusable ssh agent is skipped, not fatal: the key file still logs in", async () => {
  // Windows: SSH_AUTH_SOCK from Git Bash is a Cygwin socket file native Node cannot use.
  // Here: an agent socket that does not exist fails the same way (ssh2 error level "agent").
  const pair = keyPair();
  const keyFile = join(home, "id_agentless");
  writeFileSync(keyFile, pair.private, { mode: 0o600 });
  const server = await startServer({ home, authorizedKey: pair.public });
  cleanups.push(() => server.close());
  const store = memStore();
  const opts = options(store, { prompter: prompter({ trust: true }), agent: join(home, "no-such-agent.sock"), readKey: (f) => (f === keyFile ? Buffer.from(pair.private) : undefined) });
  // identitiesOnly false, like a Host block without IdentitiesOnly: the agent is tried first.
  const route: Route = { target: hop(server.port, { identityFiles: [keyFile], explicitIdentity: true, identitiesOnly: false }), jumps: [], ignored: [] };
  const d = await dial(route, opts);
  assert.equal(await runPwd(d.client), join(home, "work"));
  d.close();
});


test("agent choice: SSH_AUTH_SOCK on POSIX; on Windows only a named pipe, else the OpenSSH pipe, else Pageant", () => {
  const no = () => false, yes = () => true;
  assert.equal(defaultAgent({ SSH_AUTH_SOCK: "/tmp/a.sock" }, "linux", no), "/tmp/a.sock");
  assert.equal(defaultAgent({}, "darwin", no), undefined);
  assert.equal(defaultAgent({ SSH_AUTH_SOCK: "/tmp/ssh-XX/agent.1" }, "win32", yes), "\\\\.\\pipe\\openssh-ssh-agent");
  assert.equal(defaultAgent({ SSH_AUTH_SOCK: "/tmp/ssh-XX/agent.1" }, "win32", no), "pageant");
  assert.equal(defaultAgent({ SSH_AUTH_SOCK: "\\\\.\\pipe\\custom" }, "win32", no), "\\\\.\\pipe\\custom");
  assert.equal(defaultAgent({}, "win32", yes), "\\\\.\\pipe\\openssh-ssh-agent");
});
