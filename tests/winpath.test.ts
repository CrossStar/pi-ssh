import { test } from "node:test";
import assert from "node:assert/strict";
import { win32 } from "node:path";
import { codecFor, identityCodec, win32Codec as c } from "../src/fs/winpath.ts";

// The built-ins on Windows run these through win32 path rules; this checks the
// rules keep encoded paths intact. Real Windows: scripts/windows-smoke.mts.

test("codec is identity off Windows", () => {
  assert.equal(codecFor("linux"), identityCodec);
  assert.equal(codecFor("darwin"), identityCodec);
  assert.equal(codecFor("win32"), c);
});

test("encoded paths survive win32.resolve and decode to the same POSIX path", () => {
  for (const p of ["/", "/mnt/home/u", "/tmp/a b.txt", "/x/C:/y", "/odd/100%/back\\slash", "/q/it's \"q\"", "/u/ünï cödé/文件.txt"]) {
    const e = c.encode(p);
    assert.ok(win32.isAbsolute(e), `${p} → ${e} must be absolute for win32`);
    assert.equal(c.decode(win32.resolve(e)), p, `${p} via ${e}`);
  }
});

test("relative paths joined by win32 rules resolve like POSIX; escaping the root fails loudly", () => {
  const cwd = c.encode("/mnt/home/u");
  assert.equal(c.decode(win32.resolve(cwd, "proj/a.txt")), "/mnt/home/u/proj/a.txt");
  assert.equal(c.decode(win32.resolve(cwd, "../v")), "/mnt/home/v");
  assert.equal(c.decode(win32.resolve(cwd, ".")), "/mnt/home/u");
  // win32 does not clamp ".." at a device root. fs.ts never lets that happen (it hands the
  // built-ins posix-resolved absolute paths), and if it ever did, decode refuses rather than guess.
  assert.throws(() => c.decode(win32.resolve(cwd, "../../../../../etc")), /not a pi-ssh remote path/);
});

test("decode refuses anything that is not ours", () => {
  assert.throws(() => c.decode("C:\\mnt\\home"), /not a pi-ssh remote path/);
});

test("decodeText rewrites encoded paths inside messages, leaving the rest", () => {
  const e = c.encode("/tmp/a b/it's.txt");
  assert.equal(c.decodeText(`ENOENT: no such file or directory, stat '${e}'`), `ENOENT: no such file or directory, stat '/tmp/a b/it's.txt'`);
  assert.equal(c.decodeText(`Path not found: ${c.encode("/etc")}`), "Path not found: /etc");
  assert.equal(c.decodeText(`Not a directory: ${c.encode("/")}`), "Not a directory: /");
  assert.equal(c.decodeText("nothing here C:\\x"), "nothing here C:\\x");
});
