import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { keyPair } from "./helpers/fixtures.ts";
import { HostKeyStore, fingerprint, keyType } from "../src/transport/hostkeys.ts";

function blob(): Buffer {
  const k = keyPair();
  return Buffer.from(k.public.trim().split(/\s+/)[1], "base64");
}

function memfs(files: Record<string, string> = {}) {
  return { files, read: (p: string) => files[p], write: (p: string, t: string) => { files[p] = t; } };
}

test("known_hosts plain and hashed entries, with ports", () => {
  const key = blob();
  const salt = randomBytes(20);
  const hashed = `|1|${salt.toString("base64")}|${createHmac("sha1", salt).update("[h2]:2222").digest("base64")}`;
  const fs = memfs({
    "/kh": `h1,10.0.0.1 ssh-ed25519 ${key.toString("base64")}\n[10.0.0.9]:31417 ssh-ed25519 ${key.toString("base64")}\n*.lab ssh-ed25519 ${key.toString("base64")}\n${hashed} ssh-ed25519 ${key.toString("base64")}\n`,
  });
  const store = new HostKeyStore(fs, ["/kh"], "/store.json");
  assert.equal(keyType(key), "ssh-ed25519");
  assert.equal(store.check("10.0.0.1", 22, key).kind, "known");
  assert.equal(store.check("h2", 2222, key).kind, "known");
  assert.equal(store.check("h2", 22, key).kind, "unknown");
  // Plain `[host]:port` entries: brackets are literal, not a regex class (real moon entry shape).
  assert.equal(store.check("10.0.0.9", 31417, key).kind, "known");
  assert.equal(store.check("1", 31417, key).kind, "unknown");
  assert.equal(store.check("a.lab", 22, key).kind, "known");
  assert.equal(store.check("alab", 22, key).kind, "unknown");
  const other = blob();
  const v = store.check("h1", 22, other);
  assert.equal(v.kind, "mismatch");
  assert.equal(v.kind === "mismatch" && v.fingerprint, fingerprint(other));
});

test("trusting writes only pi-ssh's own store", () => {
  const key = blob();
  const fs = memfs({ "/kh": "" });
  const store = new HostKeyStore(fs, ["/kh"], "/store.json");
  assert.equal(store.check("new", 2200, key).kind, "unknown");
  store.trust("new", 2200, key);
  assert.equal(fs.files["/kh"], "");
  assert.equal(store.check("new", 2200, key).kind, "known");
  assert.equal(store.check("new", 2200, blob()).kind, "mismatch");
  assert.match(fingerprint(key), /^SHA256:[A-Za-z0-9+/]+$/);
});
