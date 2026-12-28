// Pi's built-in read/edit/ls resolve paths with the local platform's rules. On
// Windows that turns the remote "/mnt/x" into "C:\mnt\x" before our operations
// see it. So on Windows the built-ins get remote paths in a form win32 rules
// keep intact, and our operations turn it back into the POSIX path.
//
//   /mnt/home/a b.txt  <->  \\.\pi-ssh\mnt\home\a b.txt
//
// `\\.\pi-ssh` is a device-namespace root no local file can have, so a lookup
// on it (the mutation queue calls realpath) fails at once with ENOENT. Names
// are percent-encoded for the characters win32 would split on or that end a
// path in error messages, so decoding is exact.
import { posix, win32 } from "node:path";

export interface PathCodec {
  /** Absolute POSIX path -> what the built-in should see. */
  encode(posixPath: string): string;
  /** A path a built-in handed to our operations -> absolute POSIX path. */
  decode(p: string): string;
  /** Replace encoded paths inside messages with their POSIX form. */
  decodeText(text: string): string;
}

const ROOT = "\\\\.\\pi-ssh";
const SPECIAL = /[%\\:'"\n]/g;
const enc = (name: string) => name.replace(SPECIAL, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`);
const dec = (name: string) => name.replace(/%([0-9A-F]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));
// An encoded path in text: the root, then anything a path can hold once encoded.
const IN_TEXT = /\\\\\.\\pi-ssh((?:\\[^\\:'"\n]*)*)/g;

export const identityCodec: PathCodec = { encode: (p) => p, decode: (p) => p, decodeText: (t) => t };

export const win32Codec: PathCodec = {
  encode(p) {
    const names = posix.resolve("/", p).split("/").filter(Boolean);
    return names.length ? `${ROOT}\\${names.map(enc).join("\\")}` : `${ROOT}\\`;
  },
  decode(p) {
    if (!p.toLowerCase().startsWith(ROOT.toLowerCase())) {
      throw new Error(`internal: ${p} is not a pi-ssh remote path`);
    }
    // Normalize as the built-in would have (drops "." and resolves ".." at the root).
    const rest = win32.resolve(p).slice(ROOT.length);
    return "/" + rest.split("\\").filter(Boolean).map(dec).join("/");
  },
  decodeText: (text) => text.replace(IN_TEXT, (_, rest: string) => "/" + rest.split("\\").filter(Boolean).map(dec).join("/")),
};

export const codecFor = (platform: NodeJS.Platform): PathCodec => (platform === "win32" ? win32Codec : identityCodec);
