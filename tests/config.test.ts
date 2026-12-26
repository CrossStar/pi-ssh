import { test } from "node:test";
import assert from "node:assert/strict";
import { expandTokens, hostMatches, parseSpec, parseTargetArgs, resolveRoute, type ConfigSource } from "../src/transport/config.ts";

function source(files: Record<string, string>): ConfigSource {
  return {
    read: (p) => files[p],
    list: (d) => Object.keys(files).filter((p) => p.startsWith(d + "/")).map((p) => p.slice(d.length + 1)),
    home: "/home/me",
    localUser: "me",
  };
}

const MOON = `
Host moon
    HostName 10.14.101.139
    Port 31417
    User wuzhixin
    IdentityFile ~/.ssh/moon_ed25519
    IdentitiesOnly yes
    ServerAliveInterval 30

Host jump
    HostName jump.example.org
    User j

Host inner
    HostName 10.0.0.5
    ProxyJump jump

Host viaproxy
    HostName target.internal
    ProxyCommand ssh -W %h:%p bastion
    ProxyJump jump

Host *
    User fallback
    ForwardX11 no
    Ciphers aes256-ctr
`;

test("resolves an alias with identity, port and user", () => {
  const r = resolveRoute(parseTargetArgs("moon"), source({ "/home/me/.ssh/config": MOON }));
  assert.equal(r.target.host, "10.14.101.139");
  assert.equal(r.target.port, 31417);
  assert.equal(r.target.user, "wuzhixin");
  assert.deepEqual(r.target.identityFiles, ["/home/me/.ssh/moon_ed25519"]);
  assert.equal(r.target.identitiesOnly, true);
  assert.deepEqual(r.jumps, []);
  assert.equal(r.proxyCommand, undefined);
  assert.deepEqual(r.ignored, ["ciphers"]); // quiet ones (ServerAliveInterval, ForwardX11) are not reported
});

test("command line overrides config; unknown hosts use defaults", () => {
  const src = source({ "/home/me/.ssh/config": MOON });
  const r = resolveRoute(parseTargetArgs("ssh -p 2222 -i ~/k alice@moon"), src);
  assert.equal(r.target.port, 2222);
  assert.equal(r.target.user, "alice");
  assert.deepEqual(r.target.identityFiles, ["/home/me/k"]);
  const plain = resolveRoute(parseTargetArgs("example.com"), src);
  assert.equal(plain.target.user, "fallback");
  assert.equal(plain.target.explicitIdentity, false);
  assert.ok(plain.target.identityFiles.includes("/home/me/.ssh/id_ed25519"));
});

test("ProxyJump resolves each jump through the config", () => {
  const r = resolveRoute(parseTargetArgs("inner"), source({ "/home/me/.ssh/config": MOON }));
  assert.equal(r.jumps.length, 1);
  assert.equal(r.jumps[0].host, "jump.example.org");
  assert.equal(r.jumps[0].user, "j");
  assert.equal(r.target.host, "10.0.0.5");
  const cli = resolveRoute(parseTargetArgs("-J jump,moon inner"), source({ "/home/me/.ssh/config": MOON }));
  assert.deepEqual(cli.jumps.map((j) => j.host), ["jump.example.org", "10.14.101.139"]);
});

test("first of ProxyCommand/ProxyJump wins and tokens are expanded", () => {
  const r = resolveRoute(parseTargetArgs("viaproxy"), source({ "/home/me/.ssh/config": MOON }));
  assert.equal(r.proxyCommand, "ssh -W target.internal:22 bastion");
  assert.deepEqual(r.jumps, []);
  // -J on the command line replaces config ProxyCommand
  const j = resolveRoute(parseTargetArgs("-J jump viaproxy"), source({ "/home/me/.ssh/config": MOON }));
  assert.equal(j.proxyCommand, undefined);
  assert.equal(j.jumps.length, 1);
});

test("a jump host's own ProxyCommand is used to reach it", () => {
  const cfg = `Host a\n  ProxyCommand nc -X 5 -x socks:1080 %h %p\nHost b\n  ProxyJump a\n`;
  const r = resolveRoute(parseTargetArgs("b"), source({ "/home/me/.ssh/config": cfg }));
  assert.equal(r.proxyCommand, "nc -X 5 -x socks:1080 a 22");
  assert.equal(r.jumps[0].host, "a");
});

test("rejects Match, cycles, and ProxyCommand on the command line", () => {
  assert.throws(() => resolveRoute(parseTargetArgs("x"), source({ "/home/me/.ssh/config": "Match host x\n  User y\n" })), /Match blocks are not supported/);
  const loop = "Host a\n  ProxyJump b\nHost b\n  ProxyJump a\n";
  assert.throws(() => resolveRoute(parseTargetArgs("a"), source({ "/home/me/.ssh/config": loop })), /Cyclic/);
  assert.throws(() => parseTargetArgs("-o ProxyCommand=evil host"), /-o options are not supported/);
  assert.throws(() => parseTargetArgs("host rm -rf /"), /remote commands are not accepted/);
});

test("Include with globs, relative to ~/.ssh", () => {
  const r = resolveRoute(parseTargetArgs("h"), source({
    "/home/me/.ssh/config": "Include conf.d/*.conf\n",
    "/home/me/.ssh/conf.d/10-h.conf": "Host h\n  HostName h.example\n  Port 2200\n",
  }));
  assert.equal(r.target.host, "h.example");
  assert.equal(r.target.port, 2200);
});

test("pattern helpers", () => {
  assert.equal(hostMatches(["*.lab", "!bad.lab"], "x.lab"), true);
  assert.equal(hostMatches(["*.lab", "!bad.lab"], "bad.lab"), false);
  assert.deepEqual(parseSpec("[::1]:2222"), { user: undefined, host: "::1", port: 2222 });
  assert.deepEqual(parseSpec("u@h:22"), { user: "u", host: "h", port: 22 });
  assert.equal(expandTokens("%r@%h:%p %%", { host: "h", port: 1, user: "u" }), "u@h:1 %");
  assert.throws(() => expandTokens("%C", { host: "h", port: 1, user: "u" }), /Unsupported/);
});
