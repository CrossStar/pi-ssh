import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, mkdirSync, writeFileSync, statSync, symlinkSync, lstatSync, chmodSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Route, Hop } from "../src/transport/config.ts";
import { createCredentialCache, dial } from "../src/transport/dial.ts";
import { HostKeyStore } from "../src/transport/hostkeys.ts";
import { Session } from "../src/transport/session.ts";
import { Jobs } from "../src/jobs/jobs.ts";
import { isLocalSkillPath, registerFsTools, remotePath } from "../src/tools/fs.ts";
import { remoteGrep, remoteFind } from "../src/fs/search.ts";
import { startChaos, startServer, until } from "./helpers/fixtures.ts";

const home = realpathSync(mkdtempSync(join(tmpdir(), "pi-ssh-fs-")));
const work = join(home, "work");
mkdirSync(work);
const cleanups: Array<() => Promise<void> | void> = [];
after(async () => { for (const c of cleanups.reverse()) await c(); });

type Tool = { name: string; execute: (...a: any[]) => Promise<any> };

async function setup() {
  const server = await startServer({ home, password: "pw" });
  const chaos = await startChaos(server.port);
  cleanups.push(() => chaos.close(), () => server.close());
  const store = new HostKeyStore({ read: () => undefined, write: () => {} }, [], "/x");
  store.check = () => ({ kind: "known", source: "test" });
  const credentials = createCredentialCache();
  credentials.passwords.set(`u@[127.0.0.1]:${chaos.port}`, "pw");
  const hop: Hop = { label: "t", host: "127.0.0.1", port: chaos.port, user: "u", identityFiles: [], explicitIdentity: false, identitiesOnly: true };
  const session = new Session({
    dial: (r) => dial(r, { hostKeys: store, credentials, readKey: () => undefined, hopTimeoutMs: 2000, keepaliveIntervalMs: 200, keepaliveCountMax: 2 }),
    offlineAfterMs: 60_000,
    backoffMs: () => 50,
  });
  await session.connect({ target: hop, jumps: [], ignored: [] } as Route, "t");
  cleanups.push(() => session.disconnect());
  // A minimal Runtime stand-in: the tools only read these fields.
  const rt = { session, endpoint: { args: { destination: "t" } }, cwd: work, home, settings: { quickMs: 3000 } } as any;
  const jobs = new Jobs(session, { root: join(home, "jobroot"), quickMs: 3000, detachAfterMs: 5000 });
  const tools = new Map<string, Tool>();
  const pi = { registerTool: (t: Tool) => tools.set(t.name, t) } as any;
  const fs = registerFsTools(pi, rt, jobs);
  // The local cwd is somewhere else entirely: every result must come from `work`.
  const ctx = { cwd: "/nonexistent-local-cwd", model: undefined } as any;
  const call = async (name: string, params: Record<string, unknown>, signal?: AbortSignal) => tools.get(name)!.execute("id", params, signal, undefined, ctx);
  const textOf = (r: any) => r.content.map((c: any) => c.text).join("");
  return { session, chaos, call, textOf, rt, fs, jobs };
}

test("remotePath maps ~ to the remote home and rejects Windows paths", () => {
  assert.equal(remotePath("~/a", "/home/x"), "/home/x/a");
  assert.equal(remotePath("~", "/home/x"), "/home/x");
  assert.equal(remotePath("rel/~x", "/home/x"), "rel/~x");
  assert.throws(() => remotePath("C:\\x", "/h"), /Windows/);
});

test("read: relative to the remote cwd, offset/limit, ~ is the remote home, missing file", async () => {
  const { call, textOf } = await setup();
  writeFileSync(join(work, "a.txt"), Array.from({ length: 50 }, (_, i) => `line ${i + 1}`).join("\n"));
  writeFileSync(join(home, "at-home.txt"), "home file\n");
  const r = await call("read", { path: "a.txt", offset: 10, limit: 3 });
  assert.match(textOf(r), /^line 10\nline 11\nline 12/);
  assert.match(textOf(await call("read", { path: "~/at-home.txt" })), /home file/);
  await assert.rejects(call("read", { path: "nope.txt" }), /ENOENT|not found/i);
  // A large file streams in chunks rather than one SFTP read.
  const big = Array.from({ length: 30000 }, (_, i) => `row ${i}`).join("\n");
  writeFileSync(join(work, "big.txt"), big);
  assert.match(textOf(await call("read", { path: "big.txt", offset: 29990, limit: 2 })), /^row 29989\nrow 29990/);
});

test("read: images come back as images", async () => {
  const { call } = await setup();
  // 1x1 PNG
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
  writeFileSync(join(work, "dot.png"), png);
  const r = await call("read", { path: "dot.png" });
  assert.ok(r.content.some((c: any) => c.type === "image" && c.mimeType === "image/png"), JSON.stringify(r.content).slice(0, 200));
});

test("write: creates parents, replaces atomically, keeps mode and symlinks, returns a patch", async () => {
  const { call, textOf } = await setup();
  const r1 = await call("write", { path: "deep/er/new.txt", content: "one\n" });
  assert.match(textOf(r1), /Successfully wrote/);
  assert.equal(r1.details, undefined, "no patch for a new file");
  assert.equal(readFileSync(join(work, "deep/er/new.txt"), "utf8"), "one\n");

  writeFileSync(join(work, "script.sh"), "echo a\n");
  chmodSync(join(work, "script.sh"), 0o750);
  const r2 = await call("write", { path: "script.sh", content: "echo b\n" });
  assert.equal(statSync(join(work, "script.sh")).mode & 0o777, 0o750);
  assert.match(r2.details.patch, /^-echo a$/m);
  assert.match(r2.details.patch, /^\+echo b$/m);

  writeFileSync(join(work, "real.txt"), "r\n");
  symlinkSync("real.txt", join(work, "link.txt"));
  await call("write", { path: "link.txt", content: "via link\n" });
  assert.ok(lstatSync(join(work, "link.txt")).isSymbolicLink(), "link stays a link");
  assert.equal(readFileSync(join(work, "real.txt"), "utf8"), "via link\n");
  assert.deepEqual(readdirSync(work).filter((n) => n.includes("pi-ssh")), [], "no temp files left");
});

test("edit: applies via the built-in, returns diff+patch, refuses when the file changed underneath", async () => {
  const { call, fs, textOf } = await setup();
  writeFileSync(join(work, "e.txt"), "alpha\nbeta\ngamma\n");
  const r = await call("edit", { path: "e.txt", edits: [{ oldText: "beta", newText: "BETA" }] });
  assert.match(textOf(r), /Successfully replaced 1 block/);
  assert.equal(readFileSync(join(work, "e.txt"), "utf8"), "alpha\nBETA\ngamma\n");
  assert.ok(r.details.diff && r.details.patch);

  // Change the file between edit's read and its write.
  const origRead = fs.readFile.bind(fs);
  let hit = false;
  fs.readFile = async (p: string, ...rest: any[]) => {
    const b = await origRead(p, ...rest);
    if (!hit && p.endsWith("e.txt")) { hit = true; writeFileSync(join(work, "e.txt"), "alpha\nBETA\ngamma\nsomeone else\n"); }
    return b;
  };
  await assert.rejects(call("edit", { path: "e.txt", edits: [{ oldText: "gamma", newText: "G" }] }), /changed on the remote host/);
  assert.equal(readFileSync(join(work, "e.txt"), "utf8"), "alpha\nBETA\ngamma\nsomeone else\n");
  fs.readFile = origRead;
});

test("ls lists the remote directory with / on directories", async () => {
  const { call, textOf } = await setup();
  mkdirSync(join(work, "lsdir/sub"), { recursive: true });
  writeFileSync(join(work, "lsdir/.hidden"), "");
  writeFileSync(join(work, "lsdir/B.txt"), "");
  assert.equal(textOf(await call("ls", { path: "lsdir" })), ".hidden\nB.txt\nsub/");
  await assert.rejects(call("ls", { path: "missing-dir" }), /not found/i);
});

test("grep and find run remotely with the built-in output shape (rg/fd and the grep/find fallbacks)", async () => {
  const { call, textOf, session } = await setup();
  mkdirSync(join(work, "g/src"), { recursive: true });
  writeFileSync(join(work, "g/src/a.ts"), "const x = 1;\nconst needle = 2;\n");
  writeFileSync(join(work, "g/src/b.py"), "needle = 3\n");
  writeFileSync(join(work, "g/weird:name.ts"), "needle\n");
  const r = await call("grep", { pattern: "needle", path: "g", glob: "*.ts" });
  assert.deepEqual(textOf(r).split("\n").sort(), ["src/a.ts:2: const needle = 2;", "weird:name.ts:1: needle"]);
  const ctxR = await call("grep", { pattern: "needle", path: "g/src/a.ts", context: 1 });
  assert.equal(textOf(ctxR), "a.ts-1- const x = 1;\na.ts:2: const needle = 2;");
  const lim = await call("grep", { pattern: "needle", path: "g", limit: 1 });
  assert.equal(lim.details.matchLimitReached, 1);
  assert.equal(textOf(await call("grep", { pattern: "absent-xyz", path: "g" })), "No matches found");

  const f = await call("find", { pattern: "*.ts", path: "g" });
  assert.deepEqual(textOf(f).split("\n").sort(), ["src/a.ts", "weird:name.ts"]);
  assert.equal(textOf(await call("find", { pattern: "src/*.py", path: "g" })), "src/b.py");

  // Fallbacks, for hosts without rg/fd.
  const q = { quickMs: 3000 };
  const gr = await remoteGrep(session, { pattern: "needle", glob: "*.ts" }, join(work, "g"), true, false, q);
  assert.deepEqual(gr.content[0].text.split("\n").sort(), ["src/a.ts:2: const needle = 2;", "weird:name.ts:1: needle"]);
  const gc = await remoteGrep(session, { pattern: "needle", context: 1 }, join(work, "g/src/a.ts"), false, false, q);
  assert.equal(gc.content[0].text, "a.ts-1- const x = 1;\na.ts:2: const needle = 2;");
  const fr = await remoteFind(session, { pattern: "*.ts" }, join(work, "g"), false, q);
  assert.deepEqual(fr.content[0].text.split("\n").sort(), ["src/a.ts", "weird:name.ts"]);
});

test("write interrupted by a dropped link is verified by hash after reconnect, never retried", async () => {
  const { call, chaos, fs, session } = await setup();
  writeFileSync(join(work, "w.txt"), "old\n");
  // Drop the link right after the rename request goes out.
  const proto = Object.getPrototypeOf(fs);
  const origRename = proto.rename;
  let calls = 0;
  fs.rename = async function (this: any, a: string, b: string) {
    calls++;
    await origRename.call(this, a, b);
    chaos.drop();
    throw new Error("connection lost");
  };
  const r = await call("write", { path: "w.txt", content: "new\n" });
  assert.equal(readFileSync(join(work, "w.txt"), "utf8"), "new\n");
  assert.match(r.content[0].text, /Successfully wrote/);
  assert.equal(calls, 1, "no retry");
  await until(() => session.state.state === "connected", 5000, "reconnect");

  // If the rename never happened, the tool says the outcome is unknown.
  fs.rename = async () => { chaos.drop(); throw new Error("connection lost"); };
  await assert.rejects(call("write", { path: "w.txt", content: "newer\n" }), /does not hold the new content[\s\S]*not retried/);
  assert.equal(readFileSync(join(work, "w.txt"), "utf8"), "new\n");
  delete (fs as any).rename;
  await until(() => session.state.state === "connected", 5000, "reconnect");
  await until(() => readdirSync(work).every((n) => !n.includes(".pi-ssh-")), 3000, "temp files cleaned up");
});

test("when not connected every tool runs locally against ctx.cwd", async () => {
  const { rt } = await setup();
  const tools = new Map<string, Tool>();
  registerFsTools({ registerTool: (t: Tool) => tools.set(t.name, t) } as any, { ...rt, endpoint: undefined, cwd: undefined }, {} as any);
  const local = mkdtempSync(join(tmpdir(), "pi-ssh-local-"));
  writeFileSync(join(local, "l.txt"), "local!\n");
  const r = await tools.get("read")!.execute("id", { path: "l.txt" }, undefined, undefined, { cwd: local });
  assert.match(r.content[0].text, /local!/);
});

test("read of a loaded skill's file stays local while connected, and is not marked remote", async () => {
  const { rt } = await setup();
  const skill = mkdtempSync(join(tmpdir(), "pi-ssh-skill-"));
  writeFileSync(join(skill, "SKILL.md"), "local skill\n");
  const tools = new Map<string, Tool>();
  const { markRemote } = await import("../src/ui/badge.ts");
  registerFsTools({ registerTool: (t: Tool) => tools.set(t.name, markRemote(rt, t as any)) } as any, rt, {} as any, process.platform, () => [skill]);
  const r = await tools.get("read")!.execute("id", { path: join(skill, "SKILL.md") }, undefined, undefined, { cwd: "/nonexistent-local-cwd" });
  assert.match(r.content[0].text, /local skill/);
  assert.equal(r.details?.sshHost, undefined);
  assert.equal(isLocalSkillPath(join(skill, "../x"), [skill]), false);
  assert.equal(isLocalSkillPath("SKILL.md", [skill]), false);
});
