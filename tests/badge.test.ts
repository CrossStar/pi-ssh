import { test } from "node:test";
import assert from "node:assert/strict";
import { visibleWidth } from "@earendil-works/pi-tui";
import { bannerText, markRemote, statusLabel, prefixLines, registerBadges, rowHost } from "../src/ui/badge.ts";

const theme = { inverse: (s: string) => `[${s}]`, bold: (s: string) => s, fg: (_c: string, s: string) => s } as any;

function fakeRt(dest?: string, state = "connected") {
  return {
    endpoint: dest ? { args: { destination: dest } } : undefined,
    state: { state: dest ? state : "idle" },
    displayCwd: () => (dest ? "~/proj" : undefined),
  } as any;
}

test("markRemote stamps details.sshHost only while connected and keeps existing details", async () => {
  const rt = fakeRt("moon");
  const def = markRemote(rt, { name: "bash", execute: async () => ({ content: [], details: { exitCode: 0 } }) } as any);
  assert.deepEqual((await def.execute("i", {}, undefined, undefined, {} as any)).details, { exitCode: 0, sshHost: "moon" });
  rt.endpoint = undefined;
  assert.deepEqual((await def.execute("i", {}, undefined, undefined, {} as any)).details, { exitCode: 0 });
});

test("markRemote turns remote throws into marked isError results; local throws stay throws", async () => {
  const rt = fakeRt("moon");
  const def = markRemote(rt, { name: "read", execute: async () => { throw new Error("ENOENT: x"); } } as any);
  const r: any = await def.execute("i", {}, undefined, undefined, {} as any);
  assert.equal(r.isError, true);
  assert.equal(r.details.sshHost, "moon");
  assert.match(r.content[0].text, /ENOENT/);
  rt.endpoint = undefined;
  await assert.rejects(def.execute("i", {}, undefined, undefined, {} as any), /ENOENT/);
});

test("markRemote leaves tools it does not override alone", () => {
  const def = { name: "ssh_job", execute: async () => ({}) } as any;
  assert.equal(markRemote(fakeRt("moon"), def), def);
});

test("a finished row trusts its own result, so history stays right after disconnect or switch", () => {
  assert.equal(rowHost(fakeRt(), { details: { sshHost: "moon" } }), "moon");
  assert.equal(rowHost(fakeRt("raspi"), { details: { sshHost: "moon" } }), "moon");
  assert.equal(rowHost(fakeRt("moon"), { details: {} }), undefined, "ran locally");
  assert.equal(rowHost(fakeRt("moon"), undefined), "moon", "still running: live host");
  assert.equal(rowHost(fakeRt(), undefined), undefined);
});

test("prefixLines keeps every line within the width", () => {
  const out = prefixLines(["a".repeat(50), "b"], "[moon] ", 30);
  assert.ok(out[0].startsWith("[moon] "));
  assert.ok(out[1].startsWith("       b"));
  for (const l of out) assert.ok(visibleWidth(l) <= 30);
});

test("the renderer wraps whatever renders next, badges remote rows, and passes others through", () => {
  let resolver: any;
  registerBadges({ registerToolRenderer: (r: any) => { resolver = r; } } as any, fakeRt());
  const inner = { renderCall: () => ({ render: (w: number) => [`call w=${w}`], invalidate() {} }), renderResult: () => ({ render: () => [], invalidate() {} }) };
  const def = resolver("bash", () => inner);
  const state: any = {};
  const row = def.renderCall({}, theme, { state });
  def.renderResult({ details: { sshHost: "moon" } }, {}, theme, { state });
  const lines = row.render(40);
  assert.ok(lines[0].startsWith("⇄ moon │ "), lines[0]);
  assert.match(lines[0], /call w=31/, "inner renders in the remaining width");
  def.renderResult({ details: {} }, {}, theme, { state });
  assert.deepEqual(row.render(40), ["call w=40"]);
  assert.equal(resolver("ssh_job", () => inner), inner);
  assert.equal(resolver("bash", () => undefined), undefined, "no renderer to wrap: host default");
});

test("the banner carries every connection state (there is no footer status)", () => {
  assert.equal(bannerText(fakeRt()), undefined);
  assert.deepEqual(bannerText(fakeRt("moon")), { text: "remote · moon · ~/proj", level: "warning" });
  assert.deepEqual(bannerText(fakeRt("moon", "connecting")), { text: "remote · moon · connecting…", level: "muted" });
  const down = fakeRt("moon", "reconnecting");
  down.state.downSince = 1_000;
  assert.deepEqual(bannerText(down, 66_000), { text: "remote · moon · reconnecting 1m05s · ~/proj", level: "error" });
  down.state.state = "offline";
  assert.match(bannerText(down, 66_000)!.text, /offline 1m05s/);
  assert.match(bannerText(fakeRt("moon", "failed"))!.text, /failed · \/ssh reconnect/);
});

test("the footer status is one short coloured segment: ⇄ host · dir", () => {
  const theme = { fg: (c: string, s: string) => `<${c}>${s}</${c}>` };
  assert.equal(statusLabel(fakeRt(), theme), undefined, "nothing while tools run locally");
  assert.equal(statusLabel(fakeRt("moon"), theme), "<warning>⇄ moon · ~/proj</warning>");
  const down = fakeRt("moon", "offline");
  down.state.downSince = 1_000;
  assert.equal(statusLabel(down, theme, 66_000), "<error>⇄ moon · offline 1m05s · ~/proj</error>");
  assert.ok(!/[\n\r\t]/.test(statusLabel(fakeRt("moon"), theme)!), "single line");
});

