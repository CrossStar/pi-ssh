import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Runtime } from "../src/runtime.ts";
import { HostKeyStore } from "../src/transport/hostkeys.ts";
import { registerUi } from "../src/ui/command.ts";
import { CHANNELS, execScript, registerRemoteEvents, remoteExec, type EventBus, type ExecParams, type ExecResult } from "../src/events.ts";
import { keyPair, startChaos, startServer, until } from "./helpers/fixtures.ts";

const home = realpathSync(mkdtempSync(join(tmpdir(), "pi-ssh-events-")));
mkdirSync(join(home, "proj/sub"), { recursive: true });
const cleanups: Array<() => Promise<void> | void> = [];
after(async () => { for (const c of cleanups.reverse()) await c(); });

/** An in-memory bus with the semantics of pi.events (synchronous fan-out). */
function fakeBus() {
  const handlers = new Map<string, Set<(d: unknown) => void>>();
  const emitted: Array<{ channel: string; data: unknown }> = [];
  const bus: EventBus = {
    on(channel, h) {
      let set = handlers.get(channel);
      if (!set) handlers.set(channel, (set = new Set()));
      set.add(h);
      return () => { set!.delete(h); };
    },
    emit(channel, data) {
      emitted.push({ channel, data });
      for (const h of [...(handlers.get(channel) ?? [])]) h(data);
    },
  };
  let n = 0;
  /** Send a request the way a caller would and wait for its reply. */
  const request = (channel: string, params: Record<string, unknown> = {}, ms = 10_000) => new Promise<any>((resolve, reject) => {
    const requestId = `r${++n}`;
    const t = setTimeout(() => { off(); reject(new Error(`no reply on ${channel}`)); }, ms);
    const off = bus.on(`${channel}:reply:${requestId}`, (reply) => { clearTimeout(t); off(); resolve(reply); });
    bus.emit(channel, { requestId, ...params });
  });
  const listeners = (channel: string) => handlers.get(channel)?.size ?? 0;
  const broadcasts = () => emitted.filter((e) => e.channel === CHANNELS.changed).map((e) => e.data);
  return { bus, request, listeners, broadcasts };
}

/** A Runtime that is not connected, with fields set by hand for the handler tests. */
function bareRuntime() {
  const store = new HostKeyStore({ read: () => undefined, write: () => {} }, [], "/x");
  return new Runtime("/tmp/unused-agent-dir", { hostKeys: store, source: { read: () => undefined, list: () => undefined, home: "/nonexistent-home", localUser: "u" } });
}

/** Pretend to be connected to `host` in `cwd` without a transport. */
function fakeConnected(rt: Runtime, host: string, cwd: string) {
  rt.endpoint = rt.resolve(host);
  rt.cwd = cwd;
  Object.defineProperty(rt, "state", { get: () => ({ state: "connected", label: host, generation: 1 }), configurable: true });
}

test("ping answers with the protocol version", async () => {
  const { bus, request } = fakeBus();
  registerRemoteEvents(bus, bareRuntime());
  assert.deepEqual(await request(CHANNELS.ping), { success: true, data: { protocol: 1 } });
});

test("state: not connected, then connected with host and cwd", async () => {
  const { bus, request } = fakeBus();
  const rt = bareRuntime();
  registerRemoteEvents(bus, rt);
  assert.deepEqual(await request(CHANNELS.state), { success: true, data: { connected: false } });
  fakeConnected(rt, "box", "/srv/work");
  assert.deepEqual(await request(CHANNELS.state), { success: true, data: { connected: true, host: "box", cwd: "/srv/work" } });
});

test("state: while the link is down, the selected host is reported without host and cwd", async () => {
  const { bus, request } = fakeBus();
  const rt = bareRuntime();
  registerRemoteEvents(bus, rt);
  fakeConnected(rt, "box", "/srv/work");
  Object.defineProperty(rt, "state", { get: () => ({ state: "reconnecting", label: "box", generation: 1 }), configurable: true });
  assert.deepEqual(await request(CHANNELS.state), { success: true, data: { connected: false, selected: "box" } });
  rt.endpoint = undefined;
  assert.deepEqual(await request(CHANNELS.state), { success: true, data: { connected: false } });
});

test("exec: parameters are passed through, the result comes back in the reply", async () => {
  const { bus, request } = fakeBus();
  const rt = bareRuntime();
  fakeConnected(rt, "box", "/srv");
  const seen: ExecParams[] = [];
  const result: ExecResult = { exitCode: 3, stdout: "o", stderr: "e", timedOut: false };
  registerRemoteEvents(bus, rt, { exec: async (p) => { seen.push(p); return result; } });
  const reply = await request(CHANNELS.exec, { command: "ls", cwd: "sub", stdin: "data", timeoutMs: 1234 });
  assert.deepEqual(seen, [{ command: "ls", cwd: "sub", stdin: "data", timeoutMs: 1234 }]);
  assert.deepEqual(reply, { success: true, data: result });
  await request(CHANNELS.exec, { command: "pwd" });
  assert.deepEqual(seen[1], { command: "pwd" }, "omitted fields stay omitted");
});

test("exec: not connected is an error reply", async () => {
  const { bus, request } = fakeBus();
  let called = false;
  registerRemoteEvents(bus, bareRuntime(), { exec: async () => { called = true; throw new Error("unreachable"); } });
  assert.deepEqual(await request(CHANNELS.exec, { command: "true" }), { success: false, error: "not connected" });
  assert.equal(called, false);
  // The real executor says the same thing.
  await assert.rejects(remoteExec(bareRuntime(), { command: "true" }), /^Error: not connected$/);
});

test("exec: executor errors become { success: false, error }", async () => {
  const { bus, request } = fakeBus();
  const rt = bareRuntime();
  fakeConnected(rt, "box", "/srv");
  registerRemoteEvents(bus, rt, { exec: async () => { throw new Error("connection lost"); } });
  assert.deepEqual(await request(CHANNELS.exec, { command: "x" }), { success: false, error: "connection lost" });
});

test("exec: concurrent requests each get their own reply", async () => {
  const { bus, request } = fakeBus();
  const rt = bareRuntime();
  fakeConnected(rt, "box", "/srv");
  let peak = 0; let active = 0;
  registerRemoteEvents(bus, rt, {
    maxConcurrent: 2,
    exec: async (p) => {
      active++; peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 30));
      active--;
      return { exitCode: 0, stdout: p.command, stderr: "", timedOut: false };
    },
  });
  const replies = await Promise.all(["a", "b", "c", "d", "e"].map((c) => request(CHANNELS.exec, { command: c })));
  assert.deepEqual(replies.map((r) => r.data.stdout), ["a", "b", "c", "d", "e"]);
  assert.equal(peak, 2, "bounded so the tools keep free channels");
});

test("unregister removes every handler and the state listener", async () => {
  const { bus, listeners, broadcasts } = fakeBus();
  const rt = bareRuntime();
  const off = registerRemoteEvents(bus, rt);
  for (const c of [CHANNELS.ping, CHANNELS.state, CHANNELS.exec]) assert.equal(listeners(c), 1);
  fakeConnected(rt, "box", "/a");
  rt.cwd = "/b";
  assert.deepEqual(broadcasts().at(-1), { connected: true, host: "box", cwd: "/b" });
  off();
  for (const c of [CHANNELS.ping, CHANNELS.state, CHANNELS.exec]) assert.equal(listeners(c), 0);
  assert.deepEqual(broadcasts().at(-1), { connected: false }, "going away is announced");
  const count = broadcasts().length;
  rt.cwd = "/c";
  assert.equal(broadcasts().length, count);
});

test("execScript: stdin travels as a base64 here-document, cwd is quoted", () => {
  const s = execScript({ command: "cat", baseCwd: "/base dir", cwd: "~/x y", stdin: "hi\n", timeoutMs: 1000 });
  assert.match(s, /^cd '\/base dir' \|\| exit 1\ncd "\$HOME"\/'x y' \|\| exit 1\n/);
  assert.match(s, /base64 -d <<'PI_SSH_STDIN_EOF' \| "\$@" \/bin\/bash -c cat\naGkK\nPI_SSH_STDIN_EOF$/);
  assert.match(execScript({ command: "true", timeoutMs: 1000 }), /\/bin\/bash -c true <\/dev\/null$/);
});

// ---- against a real SSH server --------------------------------------------

async function connected(opts: { chaos?: boolean } = {}) {
  const key = keyPair();
  const keyPath = join(home, `id_${Math.random().toString(36).slice(2)}`);
  writeFileSync(keyPath, key.private, { mode: 0o600 });
  const server = await startServer({ home, authorizedKey: key.public, user: "u" });
  cleanups.push(() => server.close());
  let port = server.port;
  let chaos: Awaited<ReturnType<typeof startChaos>> | undefined;
  if (opts.chaos) { chaos = await startChaos(server.port); cleanups.push(() => chaos!.close()); port = chaos.port; }
  const config = `Host testbox\n  HostName 127.0.0.1\n  Port ${port}\n  User u\n  IdentityFile ${keyPath}\n  IdentitiesOnly yes\n`;
  const store = new HostKeyStore({ read: () => undefined, write: () => {} }, [], "/x");
  store.check = () => ({ kind: "known", source: "test" });
  const rt = new Runtime("/tmp/unused-agent-dir", {
    hostKeys: store,
    settings: { quickMs: 3000, hopTimeoutMs: 3000, keepaliveIntervalMs: 200, keepaliveCountMax: 2 },
    source: { read: (p) => (p.endsWith("/.ssh/config") ? config : undefined), list: () => undefined, home: "/nonexistent-home", localUser: "u" },
  });
  cleanups.push(() => rt.disconnect());
  return { rt, server, chaos };
}

test("real exec: stdin, exit code, separate stdout and stderr, default and relative cwd", async () => {
  const { rt, server } = await connected();
  const { bus, request } = fakeBus();
  registerRemoteEvents(bus, rt);
  await rt.connect("testbox", "proj");
  const logins = server.logins;

  // A few hundred KB of base64, as an archive upload would send.
  const blob = Buffer.alloc(300 * 1024, 7).toString("base64");
  const r = await request(CHANNELS.exec, { command: "wc -c; pwd; echo oops >&2; exit 5", stdin: blob });
  assert.equal(r.success, true, JSON.stringify(r));
  assert.deepEqual(r.data, { exitCode: 5, stdout: `${blob.length}\n${join(home, "proj")}\n`, stderr: "oops\n", timedOut: false });

  const sub = await request(CHANNELS.exec, { command: "pwd; [[ -n $BASH_VERSION ]] && echo bash", cwd: "sub" });
  assert.deepEqual(sub.data, { exitCode: 0, stdout: `${join(home, "proj/sub")}\nbash\n`, stderr: "", timedOut: false });

  const abs = await request(CHANNELS.exec, { command: "pwd", cwd: home });
  assert.equal(abs.data.stdout, `${home}\n`);

  const missing = await request(CHANNELS.exec, { command: "pwd", cwd: "nope" });
  assert.equal(missing.data.exitCode, 1);
  assert.match(missing.data.stderr, /nope/);

  // Binary-safe round trip, and a command that reads stdin to the end.
  const text = "line 1\nüñíçødé\n'quotes' \"and\" $vars `ticks`\n";
  assert.equal((await request(CHANNELS.exec, { command: "cat", stdin: text })).data.stdout, text);

  // Without stdin the command sees EOF instead of hanging.
  assert.equal((await request(CHANNELS.exec, { command: "cat; echo end" })).data.stdout, "end\n");

  // Concurrent requests on the one connection.
  const many = await Promise.all([1, 2, 3, 4, 5, 6].map((i) => request(CHANNELS.exec, { command: `sleep 0.1; echo ${i}` })));
  assert.deepEqual(many.map((m) => m.data.stdout), ["1\n", "2\n", "3\n", "4\n", "5\n", "6\n"]);

  assert.equal(server.logins, logins, "reuses the authenticated connection");
});

test("real exec: timeout ends the remote process and reports timedOut", async () => {
  const { rt } = await connected();
  await rt.connect("testbox", undefined);
  const marker = join(home, `timeout-${Date.now()}`);
  const t0 = Date.now();
  const r = await remoteExec(rt, { command: `echo started; sleep 5; touch ${marker}`, timeoutMs: 500 });
  assert.ok(Date.now() - t0 < 4000, `took ${Date.now() - t0}ms`);
  assert.equal(r.timedOut, true);
  assert.equal(r.exitCode, null);
  assert.equal(r.stdout, "started\n");
  await new Promise((res) => setTimeout(res, 5500));
  assert.equal((await remoteExec(rt, { command: `test -e ${marker} && echo yes || echo no` })).stdout, "no\n", "the command was killed");
});

test("real exec: the local deadline answers even if the remote cannot end the command", async () => {
  const { rt } = await connected();
  await rt.connect("testbox", undefined);
  // The command ignores SIGTERM, so `timeout` cannot end it before its -k grace; only the local backstop answers in time.
  const t0 = Date.now();
  const r = await remoteExec(rt, { command: "trap '' TERM; echo x; sleep 3", timeoutMs: 200 }, { graceMs: 100 });
  assert.equal(r.timedOut, true);
  assert.equal(r.exitCode, null);
  assert.equal(r.stdout, "x\n");
  assert.ok(Date.now() - t0 < 1500, `took ${Date.now() - t0}ms`);
});

test("real exec: stdout and stderr are capped separately and truncated is set", async () => {
  const { rt } = await connected();
  await rt.connect("testbox", undefined);
  const r = await remoteExec(rt, { command: "head -c 5000 /dev/zero | tr '\\0' a; head -c 100 /dev/zero | tr '\\0' b >&2" }, { maxBytes: 1000 });
  assert.equal(r.stdout, "a".repeat(1000));
  assert.equal(r.stderr, "b".repeat(100));
  assert.equal(r.truncated, true);
  const small = await remoteExec(rt, { command: "echo hi" }, { maxBytes: 1000 });
  assert.equal("truncated" in small, false);
});

test("broadcasts remote:state on connect, cd, unexpected drop, reconnect and disconnect", async () => {
  const { rt, chaos } = await connected({ chaos: true });
  const { bus, broadcasts } = fakeBus();
  registerRemoteEvents(bus, rt);
  const tools = new Map<string, any>();
  const pi = { registerTool: (t: any) => tools.set(t.name, t), registerCommand: () => {}, appendEntry: () => {}, on: () => {} } as any;
  registerUi(pi, rt);
  const ctx = { hasUI: false, cwd: "/local", ui: { notify: () => {}, setStatus: () => {} } } as any;
  const ssh = (params: Record<string, unknown>) => tools.get("ssh").execute("id", params, undefined, undefined, ctx);

  await ssh({ action: "connect", target: "testbox", cwd: "proj" });
  // Exactly one broadcast for a connect: not before the cwd is known.
  assert.deepEqual(broadcasts(), [{ connected: true, host: "testbox", cwd: join(home, "proj") }]);

  await ssh({ action: "cd", cwd: "sub" });
  assert.deepEqual(broadcasts().at(-1), { connected: true, host: "testbox", cwd: join(home, "proj/sub") });

  chaos!.drop();
  await until(() => (broadcasts().at(-1) as any).connected === false, 5000, "drop broadcast");
  await until(() => (broadcasts().at(-1) as any).connected === true, 10_000, "reconnect broadcast");
  assert.deepEqual(broadcasts().at(-1), { connected: true, host: "testbox", cwd: join(home, "proj/sub") });

  const before = broadcasts().length;
  await ssh({ action: "disconnect" });
  assert.deepEqual(broadcasts().slice(before), [{ connected: false }]);
});

test("real exec: a dropped connection is an error reply, not a hang", async () => {
  const { rt, chaos } = await connected({ chaos: true });
  const { bus, request } = fakeBus();
  registerRemoteEvents(bus, rt);
  await rt.connect("testbox", undefined);
  const pending = request(CHANNELS.exec, { command: "sleep 10" });
  await new Promise((r) => setTimeout(r, 300));
  chaos!.stall(true);
  chaos!.drop();
  const reply = await pending;
  assert.equal(reply.success, false);
  assert.match(reply.error, /connection|lost|closed/i);
  assert.deepEqual(await request(CHANNELS.exec, { command: "true" }), { success: false, error: "not connected" }, "no queueing while down");
});
