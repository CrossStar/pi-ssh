// Remote shell scripts for detached jobs. Pure string builders; see DESIGN §5.
//
// Layout: <root>/jobs/<id>/{cmd,run,pid,cpid,started,out,exit}
//   pid   the runner (tail --pid follows it; it writes `exit` last)
//   cpid  the command's own session/process group (what kill targets)
import { sh } from "../transport/quote.ts";

export type MemoryMode = "systemd" | "ulimit" | "none";

export const ID_RE = /^[a-z0-9][a-z0-9-]{3,40}$/;

export function newJobId(now = Date.now(), rand = Math.random): string {
  return `${now.toString(36)}-${Math.floor(rand() * 0xffffff).toString(16).padStart(6, "0")}`;
}

/** Root expression evaluated by the remote shell. Default: /tmp/pi-ssh-$USER. */
export function rootExpr(root?: string): string {
  return root ? sh(root) : '"/tmp/pi-ssh-$(id -un)"';
}

function jobDir(root: string | undefined, id: string): string {
  if (!ID_RE.test(id)) throw new Error(`Invalid job id: ${id}`);
  return `root=${rootExpr(root)}; dir="$root/jobs/${id}"`;
}

/** Parse "512M", "2G", "1.5G" → bytes. */
export function parseMemory(text: string): number {
  const m = /^(\d+(?:\.\d+)?)\s*([KMGT]?)i?B?$/i.exec(text.trim());
  if (!m) throw new Error(`Invalid memory limit "${text}" (use e.g. 512M or 4G)`);
  const mult = { "": 1, K: 1024, M: 1024 ** 2, G: 1024 ** 3, T: 1024 ** 4 }[m[2].toUpperCase() as "" | "K" | "M" | "G" | "T"];
  const bytes = Math.round(Number(m[1]) * mult);
  if (bytes < 16 * 1024 * 1024) throw new Error(`Memory limit ${text} is too small (minimum 16M)`);
  return bytes;
}

export function formatBytes(n: number): string {
  for (const [unit, size] of [["G", 1024 ** 3], ["M", 1024 ** 2], ["K", 1024]] as const) {
    if (n >= size) return `${Math.round((n / size) * 10) / 10}${unit}`;
  }
  return `${n}B`;
}

/** Detect what the host supports. Prints KEY=VALUE lines. */
export function probeScript(): string {
  return [
    "echo USER=$(id -un)",
    'echo HOME="$HOME"',
    "if command -v systemd-run >/dev/null 2>&1 && systemd-run --user --scope -q -p MemoryMax=64M -p MemorySwapMax=0 true >/dev/null 2>&1; then echo MEMORY=systemd; else echo MEMORY=ulimit; fi",
    "if tail --pid=$$ -c +1 /dev/null >/dev/null 2>&1; then echo TAILPID=yes; else echo TAILPID=no; fi",
    "if command -v setsid >/dev/null 2>&1; then echo SETSID=yes; else echo SETSID=no; fi",
    "for t in rg fd fdfind; do command -v $t >/dev/null 2>&1 && echo HAS_$t=yes; done; true",
  ].join("\n");
}

export interface Probe {
  user: string;
  home: string;
  memory: MemoryMode;
  tailPid: boolean;
  setsid: boolean;
  tools: Set<string>;
}

export function parseProbe(text: string): Probe {
  const kv = new Map<string, string>();
  for (const line of text.split("\n")) {
    const i = line.indexOf("=");
    if (i > 0) kv.set(line.slice(0, i), line.slice(i + 1).trim());
  }
  const tools = new Set<string>();
  for (const [k] of kv) if (k.startsWith("HAS_")) tools.add(k.slice(4));
  return {
    user: kv.get("USER") ?? "",
    home: kv.get("HOME") ?? "",
    memory: kv.get("MEMORY") === "systemd" ? "systemd" : "ulimit",
    tailPid: kv.get("TAILPID") === "yes",
    setsid: kv.get("SETSID") === "yes",
    tools,
  };
}

// The runner is bash: it records its pid, starts the command in its own session
// (so a kill of that group never hits the runner), waits, and writes `exit` last.
const RUNNER = String.raw`dir=$1; cwd=$2; mode=$3; limit=$4; id=$5
: > "$dir/out"
date +%s > "$dir/started"
echo $$ > "$dir/pid.tmp" && mv "$dir/pid.tmp" "$dir/pid"
finish() { echo "$1" > "$dir/exit.tmp" && mv "$dir/exit.tmp" "$dir/exit"; exit 0; }
cd -- "$cwd" 2>>"$dir/out" || finish 97
# The command (not the runner) is the first thing the kernel OOM killer picks.
# Run the text (not the file) so error messages say "bash: line N", like a local shell.
inner='echo 1000 > /proc/self/oom_score_adj 2>/dev/null; exec /bin/bash -c "$(cat "$0")" bash'
case $mode in
  systemd) setsid systemd-run --user --scope -q --unit="pi-ssh-$id" -p MemoryMax="$limit" -p MemorySwapMax=0 -- /bin/bash -c "$inner" "$dir/cmd" >>"$dir/out" 2>&1 </dev/null & ;;
  ulimit) setsid /bin/bash -c "ulimit -v $limit 2>/dev/null; $inner" "$dir/cmd" >>"$dir/out" 2>&1 </dev/null & ;;
  *) setsid /bin/bash -c "$inner" "$dir/cmd" >>"$dir/out" 2>&1 </dev/null & ;;
esac
cpid=$!
echo $cpid > "$dir/cpid.tmp" && mv "$dir/cpid.tmp" "$dir/cpid"
wait $cpid
finish $?
`;

export interface StartSpec {
  id: string;
  command: string;
  cwd: string;
  mode: MemoryMode;
  /** Bytes; ignored for mode "none". */
  memoryBytes: number;
  root?: string;
}

/**
 * Idempotent start: a second run with the same id never starts a second copy.
 * Prints PISSH_STARTED once the runner has recorded its pid.
 */
export function startScript(spec: StartSpec): string {
  const limit = spec.mode === "systemd" ? String(spec.memoryBytes) : spec.mode === "ulimit" ? String(Math.floor(spec.memoryBytes / 1024)) : "0";
  const b64 = Buffer.from(spec.command, "utf8").toString("base64");
  return `set -u
umask 077
root=${rootExpr(spec.root)}
if [ -L "$root" ] || { [ -e "$root" ] && [ ! -O "$root" ]; }; then echo "PISSH_ERR unsafe job directory $root (symlink or not owned by you)" >&2; exit 90; fi
mkdir -p "$root/jobs" && chmod 700 "$root" || { echo "PISSH_ERR cannot create $root" >&2; exit 91; }
dir="$root/jobs/${spec.id}"
if mkdir "$dir" 2>/dev/null; then
  printf %s ${sh(b64)} | base64 -d > "$dir/cmd" || { echo "PISSH_ERR cannot write command" >&2; exit 91; }
  cat > "$dir/run" <<'PISSH_RUNNER_EOF'
${RUNNER}PISSH_RUNNER_EOF
  setsid /bin/bash "$dir/run" "$dir" ${sh(spec.cwd)} ${spec.mode} ${limit} ${spec.id} </dev/null >/dev/null 2>&1 &
fi
i=0
while [ ! -s "$dir/pid" ] && [ ! -e "$dir/exit" ] && [ $i -lt 200 ]; do sleep 0.05; i=$((i+1)); done
if [ -s "$dir/pid" ] || [ -e "$dir/exit" ]; then echo PISSH_STARTED; else echo "PISSH_ERR runner did not start" >&2; exit 92; fi
`;
}

/**
 * Stream `out` from byte `offset` until the runner exits; stdout carries only
 * output bytes, the final status goes to stderr as one PISSH_* line.
 */
export function followScript(id: string, offset: number, opts: { root?: string; tailPid?: boolean } = {}): string {
  // GNU tail --pid streams with no polling gaps; elsewhere poll the size.
  const stream = opts.tailPid === false
    ? `off=${offset}
while :; do
  done=0; [ -e "$dir/exit" ] && done=1
  size=$(wc -c < "$dir/out" | tr -d ' ')
  if [ "$size" -gt "$off" ]; then tail -c +$((off+1)) "$dir/out" | head -c $((size-off)); off=$size; fi
  [ $done = 1 ] && break
  sleep 0.3
done`
    : `if [ -e "$dir/exit" ]; then
  tail -c +${offset + 1} "$dir/out" 2>/dev/null
else
  tail -c +${offset + 1} -s 0.2 --pid="$(cat "$dir/pid")" -F "$dir/out" 2>/dev/null
fi`;
  return `${jobDir(opts.root, id)}
[ -d "$dir" ] || { echo PISSH_GONE >&2; exit 0; }
i=0; while [ ! -s "$dir/pid" ] && [ ! -e "$dir/exit" ]; do sleep 0.1; i=$((i+1)); [ $i -gt 100 ] && { echo PISSH_NOPID >&2; exit 0; }; done
${stream}
[ -e "$dir/exit" ] || sleep 0.5
if [ -e "$dir/exit" ]; then echo "PISSH_EXIT $(cat "$dir/exit")" >&2; else echo PISSH_LOST >&2; fi
`;
}

/** SIGTERM the command's group (and scope), SIGKILL after graceSeconds. */
export function killScript(id: string, graceSeconds = 5, root?: string): string {
  return `${jobDir(root, id)}
[ -d "$dir" ] || { echo PISSH_GONE; exit 0; }
[ -e "$dir/exit" ] && { echo PISSH_DONE; exit 0; }
cpid=$(cat "$dir/cpid" 2>/dev/null)
systemctl --user kill --signal=SIGTERM "pi-ssh-${id}.scope" >/dev/null 2>&1
[ -n "$cpid" ] && kill -TERM -- "-$cpid" 2>/dev/null
( sleep ${graceSeconds}; [ -e "$dir/exit" ] || { systemctl --user kill --signal=SIGKILL "pi-ssh-${id}.scope" >/dev/null 2>&1; [ -n "$cpid" ] && kill -KILL -- "-$cpid" 2>/dev/null; } ) </dev/null >/dev/null 2>&1 &
echo PISSH_KILLED
`;
}

/** One line: STATE exit size started cpid. STATE ∈ running|exited|lost|gone. */
export function statusScript(id: string, root?: string): string {
  return `${jobDir(root, id)}
[ -d "$dir" ] || { echo gone; exit 0; }
size=$(stat -c %s "$dir/out" 2>/dev/null || echo 0)
started=$(cat "$dir/started" 2>/dev/null || echo 0)
if [ -e "$dir/exit" ]; then echo "exited $(cat "$dir/exit") $size $started"; exit 0; fi
pid=$(cat "$dir/pid" 2>/dev/null)
if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then echo "running - $size $started"; else echo "lost - $size $started"; fi
`;
}

export function readScript(id: string, offset: number, limit: number, root?: string): string {
  return `${jobDir(root, id)}
[ -f "$dir/out" ] || { echo "no such job" >&2; exit 3; }
tail -c +${offset + 1} "$dir/out" | head -c ${limit}
`;
}

/** Newest first: id state exit size started, plus the first line of the command. */
export function listScript(limit: number, root?: string): string {
  return `root=${rootExpr(root)}
[ -d "$root/jobs" ] || exit 0
cd "$root/jobs" || exit 0
ls -1t | head -n ${limit} | while read -r id; do
  d="$root/jobs/$id"
  size=$(stat -c %s "$d/out" 2>/dev/null || echo 0); started=$(cat "$d/started" 2>/dev/null || echo 0)
  if [ -e "$d/exit" ]; then st="exited $(cat "$d/exit")"; elif [ -n "$(cat "$d/pid" 2>/dev/null)" ] && kill -0 "$(cat "$d/pid")" 2>/dev/null; then st="running -"; else st="lost -"; fi
  printf '%s %s %s %s\\t%s\\n' "$id" "$st" "$size" "$started" "$(head -c 200 "$d/cmd" 2>/dev/null | head -n 1)"
done
`;
}

/** Delete finished jobs older than maxAgeMinutes and keep at most maxJobs. */
export function cleanupScript(maxAgeMinutes = 1440, maxJobs = 200, root?: string): string {
  return `root=${rootExpr(root)}
[ -d "$root/jobs" ] || exit 0
find "$root/jobs" -mindepth 2 -maxdepth 2 -name exit -mmin +${maxAgeMinutes} 2>/dev/null | while read -r f; do rm -rf -- "\${f%/exit}"; done
cd "$root/jobs" && ls -1t | tail -n +${maxJobs + 1} | while read -r id; do [ -e "$id/exit" ] && rm -rf -- "$id"; done
true
`;
}
