# pi-ssh

A [Pi](https://github.com/earendil-works/pi) extension that runs the agent's tools on a remote host over SSH, while the agent, the session and the model requests stay on your machine.

Once connected, the built-in `bash`, `read`, `write`, `edit`, `grep`, `find` and `ls` work on the remote host, and so do `!` / `!!` shell commands. If you disconnect, they go back to local. One exception: `read` of a file inside a loaded skill's directory stays local, because the system prompt lists skills with their local paths.

## Why the agent stays local

If the agent runs on the remote host, then a hang, an out-of-memory kill or a dropped link there ends the agent and loses the session with it. pi-ssh keeps the agent local and makes every remote tool call survive those failures:

- **Nothing hangs.** Every remote operation has a deadline. Keepalives detect silent stalls. While the link is down, operations fail immediately with a clear status instead of queuing.
- **Out of memory kills only the command.** Each `bash` command runs in its own `systemd-run --user --scope` with `MemoryMax` (default 2G) and no swap. Without systemd it falls back to `ulimit -v`. The command is the preferred OOM victim (`oom_score_adj` 1000), so sshd and your login shells are spared.
- **Commands survive a dropped connection.** Commands run detached (`setsid`) on the remote. Their output goes to `/tmp/pi-ssh-$USER/jobs/<id>/`, on the host's local disk rather than a network home. After a reconnect, output resumes from the exact byte offset, and a start that was retried is never run twice. If the link stays down for 2 minutes, `bash` returns the job id; `ssh_job` collects the rest later.
- **Writes are atomic.** `write` and `edit` write a temp file and rename it over the target, keeping file mode and symlinks. If the link drops mid-write, pi-ssh checks the result by hash after reconnecting and never retries blindly. `edit` refuses to write if the file changed after it was read.

## Install

```sh
pi install git:github.com/CrossStar/pi-ssh
```

Requires Pi ≥ 1.11. The remote needs `/bin/sh`, `bash` and `setsid`; your login shell can be anything (fish, zsh, csh…): pi-ssh runs its scripts with `/bin/sh` and your commands with `/bin/bash`, so bash syntax always works. Variables your login shell exports non-interactively (e.g. `set -gx` in `config.fish`) are inherited; aliases and functions are not. `systemd-run --user`, `rg`, `fd` and GNU `tail --pid` are used when present.

## Use

| Command | |
| --- | --- |
| `/ssh <target>` | Connect. Target is a `~/.ssh/config` alias or `user@host[:port]`; `-p`, `-i`, `-l`, `-J` are accepted. Tab-completes host aliases. |
| `/ssh cd <dir>` | Change the remote working directory. |
| `/ssh status` | Connection details. |
| `/ssh reconnect` | Reconnect now (prompts for credentials if needed). |
| `/ssh off` | Disconnect; tools run locally again. |

The footer status line shows the host, the remote directory and the connection state. The connection is saved in the session, so `/reload` and resuming the session reconnect automatically in the background.

While connected it reads `⇄ <host> · <dir>` in yellow (red with the elapsed time while the link is down; it sits right of other extensions' statuses such as always-on's), and every tool row that ran remotely starts with `⇄ <host> │`. The badge comes from `details.sshHost` in the result, so resumed sessions and rows from before a disconnect stay correct. The badge wraps whichever renderer draws the row, so list pi-ssh **before** any package that restyles built-in tool rows.

The model gets three additions:

- **`ssh` tool** (`connect`, `cd`, `status`, `disconnect`). The agent can connect to a host (optionally straight into a directory), change the remote directory or go back to local by itself. It shares one implementation with `/ssh`, needs no prompts for key-based hosts, and runs sequentially so no other tool call races a connection change. The tool description lists the hosts from `~/.ssh/config`.
- **`bash` `memory` parameter.** Raises the memory limit for a single command, e.g. `"8G"`.
- **`ssh_job` tool** (`status`, `wait`, `output`, `kill`, `list`). Follows up on a command that outlived a dropped connection.

A `<remote_host>` section in the system prompt tells the model where its tools run.

`bash` is for commands that finish within minutes. Run training jobs and other long work through a proper job manager.

## For other extensions

Extension hooks cannot call tools, so pi-ssh offers a small, neutral protocol on Pi's event bus (`pi.events`). Requests are `emit(channel, { requestId, ...params })`, and the reply comes on `` `${channel}:reply:${requestId}` `` as `{ success: true, data }` or `{ success: false, error }`.

| Channel | Params | Reply `data` |
| --- | --- | --- |
| `remote:rpc:ping` | none | `{ protocol: 1 }` |
| `remote:rpc:state` | none | `{ connected, host?, cwd?, selected? }` |
| `remote:rpc:exec` | `command`, `cwd?`, `stdin?`, `timeoutMs?` | `{ exitCode, stdout, stderr, timedOut, truncated? }` |

`host` equals `details.sshHost` on tool results, and `cwd` is the absolute remote directory. `connected` is true only while the link is up. While connecting, reconnecting or offline, `selected` names the host the tools are still routed to: tool calls made then wait for that host rather than run locally. `exec` runs `bash -c` over the connection that is already authenticated. It starts in the current remote directory unless `cwd` says otherwise (relative paths resolve from there). `stdin` is fed to the command and then closed. The default timeout is 60 s; on timeout the remote process is ended and `timedOut` is true. stdout and stderr are kept separately, up to 1 MB each. While not connected the reply is `{ success: false, error: "not connected" }`. These calls do not use the job machinery, the memory limit or the UI.

`remote:state` is broadcast with `{ connected, host?, cwd? }` on connect, disconnect (including a dropped link), a remote `cd` and a reconnect. If no one answers `ping`, pi-ssh is not loaded. Details are in `docs/DESIGN.md` §8.3.

```ts
const requestId = crypto.randomUUID();
const off = pi.events.on(`remote:rpc:exec:reply:${requestId}`, (reply) => { off(); /* … */ });
pi.events.emit("remote:rpc:exec", { requestId, command: "git status --short" });
```

## SSH configuration

pi-ssh speaks SSH itself (via [ssh2](https://github.com/mscdex/ssh2)) and reads a subset of `~/.ssh/config`:

- **Supported:**
  - `Host` patterns with `!` negation, and `Include`;
  - `HostName`, `User`, `Port`, `IdentityFile`, `IdentitiesOnly`;
  - `ProxyJump` (multi-hop) and `ProxyCommand`;
  - the tokens `%h %p %r %n %d %u %%`.
- **Unsupported:** `Match` blocks are rejected with an error rather than ignored. Directives that don't matter to pi-ssh are listed by `/ssh status`.

Authentication order is: agent (`SSH_AUTH_SOCK`), then identity files (asking for passphrases), then password or keyboard-interactive. Secrets live only in process memory. Automatic reconnects never prompt.

Host keys are checked against `~/.ssh/known_hosts`, which is read-only to pi-ssh. Keys you accept for new hosts are stored in `~/.pi/agent/pi-ssh/known-hosts.json`. A changed key is always refused.

## Development

```sh
npm install
npm test        # node --test; real ssh2 server + OpenSSH sftp-server + fault-injecting proxy
npm run check   # tsc
```

Design notes, in Chinese: `docs/DESIGN.md`. Progress log: `docs/PROGRESS.md`.

## Windows

Works from a Windows machine against POSIX hosts. Pi's built-in read/edit/ls resolve paths with Windows rules, so pi-ssh hands them remote paths in an encoded form (`\\.\pi-ssh\...`) and translates back; results and errors show plain POSIX paths. `scripts/windows-smoke.mts` exercises the file tools from a real Windows Node.

SSH agent on Windows: a `SSH_AUTH_SOCK` that is a named pipe is used; otherwise the Windows OpenSSH agent pipe if it exists, else Pageant. A Git Bash/Cygwin socket file is ignored, and an agent that fails is skipped in favour of your `IdentityFile`s.

## License

MIT
