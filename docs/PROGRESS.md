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

- 里程碑 3（文件工具），代码：
  - `src/fs/sftp.ts`：SFTP 操作逐次带截止时间；SFTP 错误码映射成 `ENOENT`/`EACCES`，让 Pi 的路径查找认得"不存在"；分块流式读；原子写（同目录临时文件 → 保留原权限 → posix-rename 覆盖，符号链接写到目标保持链接不变）；写到一半断线时等重连读回比对 sha256，一致算成功，否则报"结果未知，请先读取"，从不重试。
  - `src/fs/search.ts`：grep 用远端 rg（`--json`），没有时退回 GNU grep（`-Z` 防文件名含冒号）；find 用 fd，没有时退回 find；输出格式、上限、`details` 与内置工具一致；远端 120 秒超时。
  - `src/tools/fs.ts`：read/edit/ls 复用内置定义并传入 operations；write 自己实现以做原子写并返回宿主约定的 `details.patch`；edit 写前比对哈希，读后被别人改过就拒绝；`~` 映射为远端 home，Windows 路径直接拒绝；未连接时全部走本地内置实现。
- 测试 33 项，连跑 3 次全过。测试服务器的 SFTP 子系统接的是真实 OpenSSH `sftp-server`。新增 `tests/fs.test.ts`：相对路径、`~`、大文件分段、图片、写入保留权限与链接、patch、edit 冲突、ls、grep/find 及其退回实现、写入断线后哈希核验（成功/未知两种）、未连接走本地。
- moon 实测（真实 AgentSession）：7 个工具在 `/tmp` 与 BeeGFS 的 home 下都正常，单次 15–70ms；不存在的文件报 ENOENT。

- 里程碑 4（moon 故障实测，部分）：经故障代理在 moon 上断网 3 秒、拒绝重连——bash 在 6.5 秒后返回作业 id，网络恢复后 `ssh_job wait` 收齐 12/12 行与退出码 5；随后 2MB 原子写成功、远端大小一致。
- 测试 34 项，连跑 3 次全过。

- `ssh` 工具（用户要求智能体也能自己连接和 cd）：`connect`（可带 `cwd`，相对路径基于远端 home）/`cd`/`status`/`disconnect`，与 `/ssh` 共用同一套动作函数；`executionMode: "sequential"`，不与其他工具并发；工具描述列出 `~/.ssh/config` 里的主机；失败时抛错让模型看到 isError。`tests/tool.test.ts` 4 项；真实 AgentSession 中模型自己连 moon、cd 到 watermark、跑 bash/ls、断开后 bash 回到本地。测试共 38 项，连跑 3 次全过。

- 远端标识（用户要求显眼地表明命令在远端执行）：`src/ui/badge.ts`。`setWidget` 横幅；`markRemote` 包裹被覆盖的 7 个工具，远端结果写入 `details.sshHost`，远端抛错转为带标记的 isError 结果（本地仍抛错）；`registerToolRenderer` 包裹 `next()` 的渲染器，在首行前加徽标、其余行缩进，内层按剩余宽度渲染。加载顺序：本机 settings 已把 pi-ssh 挪到 sydney-kit 之前（resolver 按加载顺序，先注册者包裹后者）。`tests/badge.test.ts` 7 项；用真实 sydney-kit 渲染验证：远端 bash/read 行带 ` moon `，断开后的本地 bash 行不带。动机之一：我自己在连接状态下误把本地命令跑到了 moon 上。

- Windows 修复（用户在 Windows 上报 ls/read 失败：`Path not found: C:/mnt/home/...`）：Pi 内置 read/edit/ls 用本机 `path.resolve` 解析路径（`utils/paths.js` 的 `resolvePath`，Windows 上还会把 `/mnt/c/...` 当成盘符），把远端 `/mnt/...` 变成 `C:\mnt\...`，之后才交给我们的 operations。只在 `mapPath` 里先算绝对路径不够，因为内置工具会对绝对路径再做一次 resolve。修法 `src/fs/winpath.ts`：Windows 上把远端绝对路径编码为 `\\.\pi-ssh\mnt\home\...`（设备命名空间根，win32 规则下保持绝对且原样，本地 realpath 立即 ENOENT；名字里的 `% \ : ' " 换行` 百分号编码），operations 里解码回 POSIX，结果和错误消息里的编码路径也替换回去。fs.ts 总是先用 posix.resolve 得到绝对路径再编码，所以 `..` 不会越过根；万一越过，decode 直接报错不猜。Linux/macOS 上 codec 是恒等，行为不变。write/grep/find 本来就用 posix 自行解析，不受影响。验证：用 WSL 互操作在真实 Windows Node（win32 v22.23.4）上跑 `scripts/windows-smoke.mts` 连 moon，修复前 13 个调用 10 个失败，修复后 0 个意外失败；`tests/winpath.test.ts` 5 项；全部 50 项连跑 3 次通过。Linux 上无法模拟内置工具的 win32 解析（它读 `process.platform`），所以 Windows 回归靠 smoke 脚本。

- 用户要求：去掉底栏 `ssh moon:~/…`，横幅文字居中。底栏状态整个移除（`statusText`/`setStatus` 删掉），它表达的状态（连接中、失败、断线时长）并入 `bannerText`，横幅成为唯一状态显示；`centerLine` 让文字居中（之后按用户要求去掉两侧横线，只用空格居中）。`tests/badge.test.ts` 8 项。

- Windows 连接失败（用户报 `Cannot connect to moon: Invalid cygwin unix socket path`）：ssh2 在 Windows 上把非命名管道的 `SSH_AUTH_SOCK`（Git Bash/MSYS 的 socket 文件）当 Cygwin agent 读，失败；而且 dial 把 ssh2 的 `level: "agent"` 错误当成致命网络错误，直接放弃连接，没有轮到 IdentityFile。另一种情形：不设 SSH_AUTH_SOCK 时回退到 pageant/系统 agent，agent 没有密钥时报 `Failed to retrieve identities from agent`，同样整条连接失败。修法：(1) agent 错误只记录、不致命，ssh2 自己会接着试下一个方法；(2) `defaultAgent`：POSIX 用 SSH_AUTH_SOCK；Windows 只接受命名管道形式的 SSH_AUTH_SOCK，否则用存在的 `\\.\pipe\openssh-ssh-agent`，再否则 pageant。验证：在真实 Windows Node 上用 Runtime 连 moon，已安装版本两种情形都失败（与用户报错一致），修复版本两种都连上（约 150ms）；`tests/transport.test.ts` 新增 2 项（不可用 agent 不致命——修复前失败、修复后通过；agent 选择规则）。

- raspi 上 bash/grep/find 报 `Remote host has no setsid`：误报。raspi 登录 shell 是 fish，sshd 用 `fish -c <exec 字符串>` 执行命令，pi-ssh 的 sh 脚本 fish 解析不了，探测脚本无输出，被当成没有 setsid。只读 SFTP 的 read/ls/write/edit 不受影响。测试服务器固定 `/bin/sh -c`，所以没测出来。修法：`Session.exec` 的 exec 字符串固定为 `/bin/sh -s`（任何 shell 都能原样执行），脚本经 stdin 发送并包在 `{ … }` 里，sh 先读完整个块再执行，命令读 stdin 也吃不掉后续脚本；用户命令本来就由 `/bin/bash -c` 执行。探测失败改报"远端无法运行 /bin/sh 探测脚本"并附输出。测试：fixtures 加 `loginShell`，`tests/shell.test.ts` 5 项（fish 下脚本/探测/bash 语法/退出码、读 stdin 的命令、grep/find/cd、坏 shell 的报错）；还原旧 exec 方式后其中 2 项失败。真机：raspi 上 bash（`[[ ]]`、数组、退出码 3）、grep、find 全部成功。

- 横幅与 pi-always-on 小部件上下跳动：Pi 的 `setExtensionWidget` 先删再插 Map，每次 `setWidget(key, …)` 都把该小部件移到最后；pi-ssh 每次状态变化（包括断线时每秒）都重新 setWidget，于是和 ao 的小部件（ao 每次刷新也 setWidget）轮流换位。修法：`createBanner` 每个会话只挂载一次，组件渲染时读实时状态，之后的变化只 `requestRender()`；回到本地才卸载。`tests/badge.test.ts` 新增 1 项。

- 用户要求横幅完全不跳：改为 `placement: "belowEditor"`。输入框上方是 ao 进度等经常增减行数的小部件，夹在中间的东西会跟着动；输入框下方的内容贴着屏幕底部，只挂一次就不再变位。下方区域目前只有 pi-subagents 的 fleet 列表（同样只挂一次）。

- 用户决定：去掉输入框附近的横幅，改在底栏状态行、always-on 状态右边显示。Pi 底栏把所有插件状态按 key 排序放在同一行（`ao` < `pi-ssh`），位置不随小部件变化，彻底不跳。`statusLabel` 输出 `⇄ 主机 · 目录`，按状态着色；`createBanner`/`centerLine` 删除。此前的 belowEditor 方案（未推送的 `3a1c88f`）被取代。

- 中立事件协议（用户同意放宽 DESIGN §8，见 §8.3 与决策 11）：`src/events.ts` 在 `pi.events` 上提供 `remote:rpc:ping`/`state`/`exec` 和 `remote:state` 广播，`session_start` 注册、`session_shutdown` 注销。exec 复用同一条连接（`Session.exec`，`/bin/sh -s`），stdin 写成脚本里的 base64 here-document（dash 会预读 stdin，脚本后再写入的字节会被吞掉，已在本机 dash 上确认）；超时用远端 GNU `timeout -k 2` 加本地兜底截止时间。`Runtime` 新增 `onChange`（session 状态和 cwd 变化）与 `settling`（connect 尚未确定 cwd 时不广播、不接受 exec）。`tests/events.test.ts` 14 项； moon 上用同样的脚本经 `ssh moon /bin/sh -s` 冒烟：400 KB stdin 完整、stdout/stderr/退出码正确、超时 124。

## 踩过的坑

- **ssh2 快速命令丢退出码**：在 moon 上 3/15 次 `exit` 事件在 exec 回调之前就发出，监听不到。改为读取 `close` 事件的参数（ssh2 会重复携带退出码）。测试里加了 30 次快速命令的回归检查。
- **known_hosts 的 `[host]:port` 被当成正则字符类**：导致 moon 不被识别、测试时误写了一条 pi-ssh 自己的信任记录（已移到 `/tmp/pi-ssh-known-hosts.from-test.json`）。通配转换改为只把 `*`、`?` 当通配，其他字符全部转义，并加了真实形状的测试。
- **ssh2 `generateKeyPairSync("ed25519")` 约 1/400 生成无法解析的私钥**：只影响测试，夹具里重试直到能解析。
- **ProxyCommand 失败先表现为 EPIPE**：等子进程退出最多 500ms 再报错，才能带上它的 stderr。
- **会话恢复不能阻塞 `session_start`**：moon 不通时会卡 20 秒，改为后台恢复。
- **报错行号显示成作业文件路径**：最初用 `bash "$cmdfile"` 运行，错误信息是 `/tmp/pi-ssh-…/cmd: line 1: …`，模型会被这个路径误导。改为 `bash -c "$(cat cmdfile)"`，和本地一样显示 `bash: line N`。
- **断线后立即 `ready()` 可能拿到将死的连接**：会话还没察觉断线时直接返回旧连接，读回失败。写入核验改为循环"等就绪 → 读回"，直到成功或等满。
- **离线后 `ssh_job` 立即失败**：`ready()` 在 offline 状态直接报错，而重连循环正停在长退避里，网络恢复后也要等满退避。增加 `ready(…, {patient: true})`：用户或模型明确发起操作时，跳过退避立即重试一次，失败仍保持原离线状态与起始时间。普通操作仍然离线即报错，不排队。
- **本地 `ps -g` 空组时退出码 1**：测试里按"没有输出"判断，不按退出码。

## 待办

1. 里程碑 4 剩余：真实断网（非代理）下的表现、BeeGFS 卡住时 SFTP 截止时间是否及时报错。
2. 在真实 Pi 里装上试：密码输入框、主机密钥确认框、底栏、工具渲染。注意：pi-ssh 现在覆盖了 bash 和文件工具，和 sydney-kit 的 SSH 功能会争同名工具，试之前先关掉 sydney-kit 的 `features.ssh`。
3. 里程碑 5：从 sydney-kit 删除 SSH 功能（DESIGN §8.1）。

## 下一步

里程碑 4：moon 上更多故障实测（真实断网中途的 write/edit、长时间离线后 ssh_job 续接）；然后在真实 Pi 里装上试。装进真实 Pi 前注意：覆盖 `bash` 后会与 sydney-kit 的 `/remote` 同时接管工具，二者不要同时连接。
