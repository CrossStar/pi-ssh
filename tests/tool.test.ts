import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Runtime } from "../src/runtime.ts";
import { HostKeyStore } from "../src/transport/hostkeys.ts";
import { registerUi, ENTRY_TYPE } from "../src/ui/command.ts";
import { startServer, keyPair } from "./helpers/fixtures.ts";
import { writeFileSync } from "node:fs";

const home = realpathSync(mkdtempSync(join(tmpdir(), "pi-ssh-tool-")));
mkdirSync(join(home, "proj/sub"), { recursive: true });
const cleanups: Array<() => Promise<void> | void> = [];
after(async () => { for (const c of cleanups.reverse()) await c(); });

async function setup() {
  const key = keyPair();
  const keyPath = join(home, "id_test");
  writeFileSync(keyPath, key.private, { mode: 0o600 });
  const server = await startServer({ home, authorizedKey: key.public, user: "u" });
  cleanups.push(() => server.close());
  const config = `Host testbox\n  HostName 127.0.0.1\n  Port ${server.port}\n  User u\n  IdentityFile ${keyPath}\n  IdentitiesOnly yes\n`;
  const store = new HostKeyStore({ read: () => undefined, write: () => {} }, [], "/x");
  store.check = () => ({ kind: "known", source: "test" });
  const rt = new Runtime("/tmp/unused-agent-dir", {
    hostKeys: store,
    settings: { quickMs: 3000, hopTimeoutMs: 3000 },
    source: { read: (p) => (p.endsWith("/.ssh/config") ? config : undefined), list: () => undefined, home: "/nonexistent-home", localUser: "u" },
  });
  cleanups.push(() => rt.disconnect());
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  const entries: any[] = [];
  const notes: string[] = [];
  const pi = {
    registerTool: (t: any) => tools.set(t.name, t),
    registerCommand: (n: string, c: any) => commands.set(n, c),
    appendEntry: (type: string, data: unknown) => entries.push({ type, data }),
    on: () => {},
  } as any;
  registerUi(pi, rt);
  // No UI: the agent path must never need a prompt for a key-based host.
  const ctx = { hasUI: false, cwd: "/local", ui: { notify: (m: string) => notes.push(m), setStatus: () => {} } } as any;
  const ssh = (params: Record<string, unknown>) => tools.get("ssh").execute("id", params, undefined, undefined, ctx);
  const text = (r: any) => r.content[0].text as string;
  return { rt, tools, commands, entries, notes, ctx, ssh, text };
}

test("the ssh tool is registered sequential with prompt guidance", async () => {
  const { tools } = await setup();
  const t = tools.get("ssh");
  assert.equal(t.executionMode, "sequential");
  assert.ok(t.promptSnippet && t.promptGuidelines.length >= 1);
});

test("agent can connect (with cwd), cd, check status and disconnect; state is persisted", async () => {
  const { rt, ssh, text, entries } = await setup();
  assert.match(text(await ssh({ action: "status" })), /not connected/);

  const r = await ssh({ action: "connect", target: "testbox", cwd: "proj" });
  assert.match(text(r), /connected to testbox/);
  assert.equal(rt.cwd, join(home, "proj"), "relative cwd resolves under the remote home");
  assert.match(text(r), /bash, read, write/);
  assert.deepEqual(entries.at(-1), { type: ENTRY_TYPE, data: { connected: true, target: "testbox", cwd: join(home, "proj") } });

  assert.match(text(await ssh({ action: "cd", cwd: "sub" })), /remote directory is now .*proj\/sub$/);
  assert.equal(rt.cwd, join(home, "proj/sub"));
  assert.match(text(await ssh({ action: "cd", cwd: "~" })), new RegExp(`${home}$`));
  assert.equal(entries.at(-1).data.cwd, home);

  assert.match(text(await ssh({ action: "status" })), /state\s+connected[\s\S]*cwd\s+/);

  assert.match(text(await ssh({ action: "disconnect" })), /disconnected/);
  assert.equal(rt.endpoint, undefined);
  assert.equal(entries.at(-1).data.connected, false);
});

test("errors are thrown with the action named, so the model sees isError", async () => {
  const { ssh, rt } = await setup();
  await assert.rejects(ssh({ action: "cd", cwd: "/" }), /ssh cd: not connected/);
  await assert.rejects(ssh({ action: "connect" }), /ssh connect: connect needs `target`/);
  await assert.rejects(ssh({ action: "connect", target: "testbox", cwd: "no/such/dir" }), /not usable/);
  assert.equal(rt.cwd, home, "falls back to home but stays connected");
  await assert.rejects(ssh({ action: "cd", cwd: "missing-dir" }), /ssh cd:/);
  assert.equal(rt.cwd, home, "a failed cd leaves the directory unchanged");
  await assert.rejects(ssh({ action: "connect", target: "-o ProxyCommand=evil host" }), /ssh connect:/);
});

test("/ssh command and the ssh tool share one implementation", async () => {
  const { commands, ctx, notes, rt, ssh } = await setup();
  const run = (a: string) => commands.get("ssh").handler(a, ctx);
  await run("testbox");
  assert.ok(notes.some((n) => /^ssh: connected to testbox/.test(n)), notes.join("|"));
  await run("cd proj");
  assert.equal(rt.cwd, join(home, "proj"));
  // The tool sees the connection the command made.
  assert.match((await ssh({ action: "status" })).content[0].text, /proj/);
  await run("off");
  assert.equal(rt.endpoint, undefined);
});
