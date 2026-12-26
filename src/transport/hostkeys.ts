// Host key verification. OpenSSH's known_hosts is consulted read-only (so hosts
// you already trust need no prompt); new trust decisions go to pi-ssh's own file.
import { createHash, createHmac } from "node:crypto";
import { dirname } from "node:path";

export interface HostKeyFs {
  read(path: string): string | undefined;
  write(path: string, text: string): void;
}

export type HostKeyVerdict =
  | { kind: "known"; source: string }
  | { kind: "unknown"; fingerprint: string; keyType: string }
  | { kind: "mismatch"; fingerprint: string; keyType: string; source: string };

export function fingerprint(blob: Buffer): string {
  return "SHA256:" + createHash("sha256").update(blob).digest("base64").replace(/=+$/, "");
}

/** Key type is the first length-prefixed string of the wire-format blob. */
export function keyType(blob: Buffer): string {
  if (blob.length < 4) return "unknown";
  const n = blob.readUInt32BE(0);
  return blob.subarray(4, 4 + n).toString("ascii");
}

export function hostId(host: string, port: number): string {
  return port === 22 ? host : `[${host}]:${port}`;
}

/** known_hosts patterns: only `*` and `?` are wildcards; `[host]:port` brackets are literal. */
export function globRegExp(pattern: string): RegExp {
  const body = pattern.replace(/[.*+?^${}()|[\]\\]/g, (c) => (c === "*" ? ".*" : c === "?" ? "." : "\\" + c));
  return new RegExp("^" + body + "$", "i");
}

function nameMatches(field: string, id: string): boolean {
  if (field.startsWith("|1|")) {
    const [, , salt, hash] = field.split("|");
    if (!salt || !hash) return false;
    return createHmac("sha1", Buffer.from(salt, "base64")).update(id).digest("base64") === hash;
  }
  let positive = false;
  for (const raw of field.split(",")) {
    const negated = raw.startsWith("!");
    const pattern = negated ? raw.slice(1) : raw;
    const re = globRegExp(pattern);
    if (re.test(id)) { if (negated) return false; positive = true; }
  }
  return positive;
}

interface Entry { names: string; type: string; key: string; marker?: string }

function parseKnownHosts(text: string): Entry[] {
  const out: Entry[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const parts = line.split(/\s+/);
    const marker = parts[0].startsWith("@") ? parts.shift() : undefined;
    if (parts.length < 3) continue;
    out.push({ names: parts[0], type: parts[1], key: parts[2], marker });
  }
  return out;
}

export interface StoreRecord { host: string; keyType: string; key: string; fingerprint: string; addedAt: string }

export class HostKeyStore {
  private fs: HostKeyFs;
  private knownHostsPaths: string[];
  private storePath: string;
  constructor(fs: HostKeyFs, knownHostsPaths: string[], storePath: string) {
    this.fs = fs; this.knownHostsPaths = knownHostsPaths; this.storePath = storePath;
  }

  private ownRecords(): StoreRecord[] {
    const text = this.fs.read(this.storePath);
    if (!text) return [];
    const parsed = JSON.parse(text);
    return Array.isArray(parsed?.hosts) ? parsed.hosts : [];
  }

  check(host: string, port: number, blob: Buffer): HostKeyVerdict {
    const id = hostId(host, port);
    const type = keyType(blob);
    const key = blob.toString("base64");
    const fp = fingerprint(blob);
    let mismatch: string | undefined;
    for (const path of this.knownHostsPaths) {
      const text = this.fs.read(path);
      if (!text) continue;
      for (const entry of parseKnownHosts(text)) {
        if (entry.marker === "@cert-authority" || !nameMatches(entry.names, id)) continue;
        if (entry.marker === "@revoked") { if (entry.key === key) return { kind: "mismatch", fingerprint: fp, keyType: type, source: `${path} (revoked)` }; continue; }
        if (entry.type !== type) continue; // a host may have one key per type
        if (entry.key === key) return { kind: "known", source: path };
        mismatch ??= path;
      }
    }
    for (const record of this.ownRecords()) {
      if (record.host !== id || record.keyType !== type) continue;
      if (record.key === key) return { kind: "known", source: this.storePath };
      mismatch ??= this.storePath;
    }
    return mismatch ? { kind: "mismatch", fingerprint: fp, keyType: type, source: mismatch } : { kind: "unknown", fingerprint: fp, keyType: type };
  }

  trust(host: string, port: number, blob: Buffer, now = new Date()): void {
    const id = hostId(host, port);
    const type = keyType(blob);
    const records = this.ownRecords().filter((r) => !(r.host === id && r.keyType === type));
    records.push({ host: id, keyType: type, key: blob.toString("base64"), fingerprint: fingerprint(blob), addedAt: now.toISOString() });
    this.fs.write(this.storePath, JSON.stringify({ version: 1, hosts: records }, null, 2) + "\n");
  }

  get path(): string { return this.storePath; }
  get directory(): string { return dirname(this.storePath); }
}
