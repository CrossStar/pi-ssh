# pi-ssh 进度

## 目标

本地 Pi 智能体在远端（首要 moon）上执行工具：不卡死、内存超限只结束命令、断网不丢命令、与其他插件解耦。设计见 `docs/DESIGN.md`。

## 关键决策

见 `docs/DESIGN.md` §11。要点：智能体在本地；从零重写；ssh2；bash 统一脱离式执行；默认 2 GiB 内存上限；只用宿主约定的 `details` 字段；长任务交给作业管理插件；命令叫 `/ssh`；任务目录放 `/tmp/pi-ssh-$USER/`。

## 否决过的方案

- SSHFS 挂载：断线时卡住整个 Pi。
- Mutagen 同步：只适合代码，不能作为工具的依赖。
- 智能体在 moon 上运行（tmux、VS Code Agent Host + pi-ahp）：卡死、内存吃满时智能体被一起结束。
- 复用 pi-always-on 的远端运行时：违反解耦原则。

## 已完成

- 设计稿 `docs/DESIGN.md`。
- 里程碑 1（连接层），代码：
  - `src/transport/config.ts`：解析 `~/.ssh/config`（Host 通配与否定、Include、`%h %p %r %n %d %u`、ProxyJump 多级与循环检测、ProxyCommand、`-p -i -J -l`；Match 报错；`-o` 和命令行 ProxyCommand 拒绝）。
  - `src/transport/proxy.ts`：ProxyCommand 子进程包成双工流，独立进程组，关闭时 SIGTERM→SIGKILL。
  - `src/transport/hostkeys.ts`：只读 `~/.ssh/known_hosts`（含哈希条目、`[host]:port`、通配、@revoked），新信任写 `<agentDir>/pi-ssh/known-hosts.json`；密钥变化一律拒绝。
  - `src/transport/dial.ts`：逐跳认证（agent → 密钥（口令提示）→ 密码/keyboard-interactive），等待用户输入时暂停握手计时；凭据只在进程内缓存。
  - `src/transport/session.ts`：状态机 idle/connecting/connected/reconnecting/offline/failed；保活 5s×3；退避重连；断线超 2 分钟进入 offline；离线时操作立即报错；自动重连从不提示，遇认证/主机密钥错误停在 failed。`run`/`exec`/`sftp` 都带截止时间。
  - `src/ui/command.ts`：`/ssh <目标> | cd | status | reconnect | off`，主机名补全，底栏状态（断线时每秒刷新时长），会话里存 `{target, cwd}`，`session_start` 后台恢复连接。
  - `src/ui/secret.ts`：TUI 掩码输入。
- 测试 `npm test`（17 项）：配置解析、known_hosts、真实 ssh2 服务器上的密码/密钥口令/主机密钥/ProxyJump/ProxyCommand，以及经故障代理的断网、静默卡死、长时间离线、命令截止时间、退出码。连跑 8 次全部通过。
- moon 实测（脚本驱动扩展入口，非真实 Pi 界面）：`/ssh moon` 直接认出 known_hosts，`/ssh cd`、`status`、`off`、会话恢复都正常。
- 里程碑 2（脱离式 bash），代码：
  - `src/jobs/scripts.ts`：远端脚本（探测、幂等启动、跟随输出、杀、状态、读、列表、清理）。作业目录 `/tmp/pi-ssh-$USER/jobs/<id>/`（700，拒绝符号链接根目录）。命令在 setsid 新会话里跑，有 `systemd-run --user --scope` 时用 MemoryMax+MemorySwapMax=0，否则 `ulimit -v`；`oom_score_adj` 1000。
  - `src/jobs/jobs.ts`：启动（同 id 重试不会重复执行）、按字节偏移续读、断线时从断线时刻起等最多 2 分钟再续、超时则返回作业 id；中止/超时杀整个进程组，离线时记下待重连后再杀；每次重连后清理 24 小时前或超过 200 个的旧作业。
  - `src/tools/bash.ts`：同名覆盖 `bash`（多一个 `memory` 参数；未连接时走内置本地实现）；`user_bash` 让 `!`/`!!` 也在远端跑；`ssh_job` 工具（status/wait/output/kill/list）；`before_agent_start` 往系统提示加 `<remote_host>` 段（主机、远端目录、内存上限、长任务请用作业管理器）。退出码 137 时补一句"多半超了内存上限"。
- 测试 `npm test` 24 项，连跑 3 次全过。新增 `tests/jobs.test.ts`：cwd/退出码/引号、断线不丢不重字节、离线后返回 id 再续读且只执行一次、幂等启动、中止杀进程组、超时、目录权限。
- moon 实测：
  - 脚本：退出码、256M 上限下 python 分配到 224MB 被杀得 137 且不影响后续命令、中止后 scope 和子进程都清干净；经故障代理"静默卡死→断开"时 40 行输出一字不差、自动重连一次。
  - 真实 Pi `AgentSession`（SDK + faux 模型 + 本扩展）：模型调用的 bash 在 moon 的远端目录执行，`PI_SESSION_ID` 不外泄，系统提示含 `<remote_host>`；`!` 命令走远端；`/ssh off` 后回到本地。

## 踩过的坑

- **ssh2 快速命令丢退出码**：在 moon 上 3/15 次 `exit` 事件在 exec 回调之前就发出，监听不到。改为读取 `close` 事件的参数（ssh2 会重复携带退出码）。测试里加了 30 次快速命令的回归检查。
- **known_hosts 的 `[host]:port` 被当成正则字符类**：导致 moon 不被识别、测试时误写了一条 pi-ssh 自己的信任记录（已移到 `/tmp/pi-ssh-known-hosts.from-test.json`）。通配转换改为只把 `*`、`?` 当通配，其他字符全部转义，并加了真实形状的测试。
- **ssh2 `generateKeyPairSync("ed25519")` 约 1/400 生成无法解析的私钥**：只影响测试，夹具里重试直到能解析。
- **ProxyCommand 失败先表现为 EPIPE**：等子进程退出最多 500ms 再报错，才能带上它的 stderr。
- **会话恢复不能阻塞 `session_start`**：moon 不通时会卡 20 秒，改为后台恢复。
- **报错行号显示成作业文件路径**：最初用 `bash "$cmdfile"` 运行，错误信息是 `/tmp/pi-ssh-…/cmd: line 1: …`，模型会被这个路径误导。改为 `bash -c "$(cat cmdfile)"`，和本地一样显示 `bash: line N`。
- **本地 `ps -g` 空组时退出码 1**：测试里按"没有输出"判断，不按退出码。

## 待办

1. 在真实 Pi 里装上试：TUI 下的密码输入框、主机密钥确认框、底栏显示。（与 sydney-kit 的 `/remote` 不冲突：里程碑 1 不覆盖任何工具。）
2. 里程碑 3：fs（read、write、edit、grep、find、ls）。
3. 里程碑 4：moon 上断网/超内存/BeeGFS 实测。
4. 里程碑 5：从 sydney-kit 删除 SSH 功能（DESIGN §8.1）。

## 下一步

里程碑 3：read/write/edit/grep/find/ls 走 SFTP 和远端命令（DESIGN §6）。装进真实 Pi 前注意：覆盖 `bash` 后会与 sydney-kit 的 `/remote` 同时接管工具，二者不要同时连接。
