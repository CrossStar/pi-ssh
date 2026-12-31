# pi-ssh 设计

状态：里程碑 1–3 已实现，进度见 `docs/PROGRESS.md`。决策记录见文末。

## 1. 目标

让本地运行的 Pi 智能体在远端机器（首要目标：moon 登录节点）上工作。智能体、会话、模型请求都留在本地，只有工具的执行发生在远端。

按重要性排序：

1. **不卡死**。远端卡住、BeeGFS 卡住、断网时，Pi 照常响应；每个工具调用在截止时间内返回明确状态。
2. **内存吃满只结束那条命令**。不殃及 sshd、登录 shell、VS Code 远程服务。moon 上每个用户只有 6 GiB 内存配额，没有交换空间。
3. **断网不丢命令**。命令在远端继续运行，重连后补齐输出，不会重复执行。
4. **解耦**。只用 Pi 宿主的公开接口，不调用、不读取其他插件的接口和数据；对外只提供不点名任何插件的中立事件协议（§8.3）。

非目标：

- 不是作业系统。长任务（训练、评测、Slurm 作业）交给专门的作业管理插件（例如 pi-always-on 的 `ao_run`）。pi-ssh 的脱离式执行只为让一次工具调用不怕断网，不做通知、重试、失败分类。
- 不把智能体放到远端运行（tmux 里的 Pi、Agent Host/pi-ahp 方案已否决，见 §11）。
- 不同步文件到本地（不做 SSHFS、Mutagen 一类）。

## 2. 用户可见的功能

| 功能 | 说明 |
| --- | --- |
| `/ssh <目标>` | 连接。目标是 `~/.ssh/config` 别名或 `user@host[:port]`；支持 `-i`、`-J` |
| `/ssh cd <路径>`、`/ssh status`、`/ssh off` | 切换远端目录、查看状态、断开（回到本地工具） |
| 内置工具改到远端执行 | `read`、`write`、`edit`、`bash`、`grep`、`find`、`ls` |
| `!` 和 `!!` 命令 | 你输入的 shell 命令同样在远端执行 |
| `ssh` 工具 | 智能体自己连接（可直接指定远端目录）、切换远端目录、查看状态、断开；与 `/ssh` 共用同一实现，顺序执行 |
| 远端标识 | 连接期间底栏状态行显示 `⇄ 主机 · 目录`（黄色，断线时红色）；远端执行的工具行前加黄色 `⇄ 主机 │`，依据结果里的 `details.sshHost`，恢复会话后照样正确；徽标包裹下游渲染器，pi-ssh 需排在改写内置工具显示的插件之前 |
| `ssh_job` 工具 | 查看、等待、读取输出、结束一条还在远端运行的命令 |
| 状态显示 | 底栏状态行（key `pi-ssh`，按 key 排序在 always-on 的 `ao` 右边）显示主机、远端目录、连接状态（连接中 / 已连接 / 重连中 / 离线 / 失败，断线时附已断开时长）；不用小部件，因为输入框上下的小部件会随其他插件增减、重新注册而换位 |
| 系统提示 | 每轮注明远端主机（SSH 别名）和远端目录，说明本地目录只是 Pi 自己的位置 |

第一版不做：端口转发、服务器记忆、多台远端同时连接。

## 3. 结构

```
pi-ssh/
  index.ts          入口：注册工具、命令、事件
  src/transport/    SSH 连接：状态机、保活、重连、认证、主机密钥
  src/jobs/         脱离式执行：启动、续读、查询、结束、清理
  src/fs/           远端文件操作：读、写、编辑，带截止时间和哈希核对
  src/tools/        替换内置工具；ssh_job
  src/ui/           /ssh 命令、底栏状态与工具行徽标、系统提示片段
  src/events.ts     供其他插件使用的中立事件协议（§8.3）
  tests/            单元测试；带故障注入的集成测试（§9）
```

运行时依赖：`ssh2`（SSH 协议实现）、`ssh-config`（解析 `~/.ssh/config`）。Pi 宿主包作为 peerDependencies。

## 4. 连接（transport）

### 4.1 选择 ssh2

用进程内的 `ssh2` 库，不调用系统 `ssh` 命令：

- 断线判定、重连、每个操作的截止时间都由插件控制。
- 密码、密钥口令、主机指纹确认能在 Pi 界面里交互。
- Windows 原生也能用。

代价：`~/.ssh/config` 需要插件自己解析，支持的指令见 §4.1.1。遇到不支持的指令时连接报错并说明，不静默忽略。

#### 4.1.1 支持的 `~/.ssh/config` 指令

| 指令 | 支持 | 说明 |
| --- | --- | --- |
| `HostName`、`User`、`Port`、`IdentityFile`、`ServerAliveInterval` | 是 | |
| `ProxyJump`（及 `-J`） | 是 | 先连上跳板机，在其上开 `direct-tcpip` 转发通道，把通道作为 ssh2 的 `sock` 交给下一段连接；支持多级，检测循环 |
| `ProxyCommand` | 是 | 见 §4.1.2 |
| `Match` | 否，报错 | 条件可能需要在本机执行命令判断，规则复杂；确有需要时再做 |
| 其他指令 | 忽略并记录 | 只影响 OpenSSH 客户端行为、与本插件无关的指令（例如 `ControlMaster`）不报错 |

#### 4.1.2 `ProxyCommand`

ssh2 不执行 `ProxyCommand`，但连接选项 `sock` 可以传入任意双工流代替 TCP 连接。实现方式与 OpenSSH 相同：

1. 替换 `%h`（主机）、`%p`（端口）、`%r`（用户）、`%%`，用本机 shell 运行命令（Windows 上用 `cmd /c`）。
2. 把子进程的 stdin、stdout 包成一个双工流，作为 `sock` 传给 ssh2；stderr 收集起来，连接失败时附在错误里。
3. 子进程退出视为断线；SSH 连接关闭或判定断线时主动结束子进程（先 SIGTERM，2 秒后 SIGKILL）。

注意：

- 代理进程在网络断开时可能不退出（例如 `nc` 卡住），所以断线仍由 SSH keepalive 判定（§4.2），判定后主动结束代理进程，不等它自己退出。
- 只执行 `~/.ssh/config` 里写的 `ProxyCommand`。`/ssh` 命令行和任何工具参数都不接受 `ProxyCommand`，避免模型借此在本机执行命令。
- `ProxyCommand none` 表示不用代理。同一主机同时有 `ProxyJump` 和 `ProxyCommand` 时，按 OpenSSH 规则取先出现的那个。

### 4.2 状态机

```
disconnected ──connect──▶ connecting ──ok──▶ connected
                              │                 │ 保活连续 3 次无回应 / socket 错误
                              ▼                 ▼
                           failed          reconnecting ──ok──▶ connected
                                                │ 超过离线阈值
                                                ▼
                                             offline ──后台继续重试──▶ connected
```

- 保活：每 5 秒一次 SSH keepalive，连续 3 次无回应判定断线。
- 重连：指数退避（1s、2s、4s … 上限 30s），一直重试直到用户 `/ssh off`。
- `offline`：断线超过 2 分钟。此时新工具调用立即返回“远端离线”，不排队等待。
- 认证信息（密码、口令）只缓存在进程内，重连时复用，不写盘。
- 主机密钥：首次连接核对指纹并确认，信任记录存在 `<agentDir>/pi-ssh/known-hosts.json`；密钥变化时拒绝连接并提示。

### 4.3 截止时间

每个远程操作都带截止时间，到期就放弃这次操作（本地返回错误），不等远端回应：

| 操作 | 默认截止时间 |
| --- | --- |
| 打开通道、stat、小文件读取 | 15 秒 |
| 文件写入 | 30 秒 + 按大小增加 |
| `grep`、`find`、`ls` | 60 秒（也受工具自己的 timeout 参数约束） |
| bash 的启动确认 | 15 秒 |

一个通道超时后直接丢弃，后续操作开新通道。卡在 BeeGFS 上的远端进程无法结束，但不影响本地。

## 5. 脱离式执行（jobs）

`bash` 工具和 `!` 命令都用这套机制，不另设快速路径：统一一套逻辑更容易保证正确，额外代价约一次往返。

### 5.1 远端目录

```
/tmp/pi-ssh-$USER/jobs/<id>/    目录权限 700
  cmd          要执行的命令（原样）
  out          stdout 与 stderr 合并输出
  pid          进程组 ID
  started      启动时间
  exit         退出码（结束时写入；先写临时文件再 rename）
```

`<id>` 由本地生成（时间戳 + 随机数），启动请求带上它，所以启动可以安全地重试。

### 5.2 启动

远端执行的启动脚本（概念上）：

```bash
mkdir -p "$dir" && [ ! -e "$dir/pid" ] || exit 0     # 同一 id 已启动：幂等
setsid bash -c '
  echo $$ > "$dir/pid"; date +%s > "$dir/started"
  echo 1000 > /proc/self/oom_score_adj 2>/dev/null
  cd "$cwd" || exit 97
  <内存限制包装> bash -c "$cmd" > "$dir/out" 2>&1 < /dev/null
  echo $? > "$dir/exit.tmp" && mv "$dir/exit.tmp" "$dir/exit"
' < /dev/null > /dev/null 2>&1 &
```

内存限制包装按优先级：

1. `systemd-run --user --scope -q -p MemoryMax=<limit> -p MemorySwapMax=0 --`（已在 moon 实测：超限进程被结束，退出码 137）。
2. 没有可用的 systemd 用户实例时，退回 `ulimit -v`，并在工具结果中注明“内存限制降级”。

默认上限 2 GiB，可在配置中修改，也可以通过 `bash` 的可选参数 `memoryLimit` 按命令指定。

### 5.3 读取输出

- 开一个持续的读取通道（`tail -c +<offset> -F out` 加上对 `exit` 的检测），按字节位置读，流式交给 Pi 的 `onUpdate`。
- 本地记录已收到的字节数。断线重连后从该位置继续，输出不丢不重。
- 输出截断沿用 Pi 内置 bash 的规则（尾部保留、完整输出存本地临时文件）。

### 5.4 断线时的确定性

| 断线发生在 | 重连后 |
| --- | --- |
| 启动请求发出、未确认 | 按 id 查询远端：目录存在则视为已启动并续读；不存在则重新提交（启动脚本幂等） |
| 运行中 | 续读；若 `exit` 已存在，读完剩余输出后返回 |
| 远端机器重启（`pid` 对应进程不在、无 `exit`） | 返回“命令被中断，退出状态未知”，附已收到的输出 |

### 5.5 等待与返回

- 正常情况下，等到命令结束或工具 timeout。timeout 到期时结束进程组，返回已收到的输出。
- 断线持续超过 2 分钟（进入 `offline`）时，工具先返回：“命令仍在远端运行，编号 `<id>`；用 `ssh_job` 继续等待或查看”。
- 用户按 Esc 中止时，向远端进程组发 SIGTERM，5 秒后 SIGKILL；离线时记下待结束，重连后执行。

### 5.6 `ssh_job` 工具

`action`：`status`、`wait`（等到结束或超时）、`output`（按偏移读取）、`kill`、`list`。只能操作本插件创建的任务。

### 5.7 清理

结束超过 24 小时的任务目录在每次连接时清理；总数超过 200 个时按时间删除最旧的。

## 6. 文件操作（fs）

用 SFTP 子系统，每个操作带截止时间（§4.3）。路径一律按远端 POSIX 规则解析：相对路径基于远端目录，`~` 展开为远端 home，Windows 风格路径直接拒绝。

| 工具 | 实现 |
| --- | --- |
| `read` | 复用 Pi 的 `createReadToolDefinition`，提供 `ReadOperations`（含 `createReadStream`，大文件按需读取） |
| `write` | 先写同目录临时文件，再 rename 覆盖。写前读出旧内容（有上限），结果的 `details.patch` 返回标准 unified diff |
| `edit` | 复用 Pi 的 `createEditToolDefinition` 与 `EditOperations`；写前再读一次并比较哈希，文件在读取后被改过则拒绝写入 |
| `grep`、`find`、`ls` | 覆盖 `execute()`，在远端运行 `rg`（没有时退回 `grep -rn`）、`find`、`ls`，输出按 Pi 内置工具的格式与上限截断 |

写入时断线：重连后比较远端文件的哈希与预期内容。一致则视为成功；不一致返回“写入结果未知，请先读取文件确认”。不自动重试。

结果的 `details` 形状与 Pi 内置工具一致（`patch`、`diff`、`truncation` 等），这样任何渲染器（Pi 内置的或界面插件的）都按宿主约定显示，不需要知道 pi-ssh 的存在。不添加插件专属字段。

## 7. 与 Pi 的接入方式

只用公开接口：

- 以内置工具同名调用 `pi.registerTool` 覆盖内置工具。未连接时执行本地的 Pi 内置实现（`create*ToolDefinition(cwd)`），连接后走远端。覆盖时显式带上内置的 `promptSnippet`、`promptGuidelines`（它们不会被继承）。
- 不提供 `renderCall`、`renderResult`：继承内置渲染器，也让界面插件照常接管显示。
- `pi.on("user_bash")` 接管 `!` 命令。
- `pi.on("before_agent_start")` 追加系统提示片段（远端主机、远端目录、bash 与长任务的分工）。
- `ctx.ui.setStatus("pi-ssh", …)` 在底栏状态行显示连接状态。
- `pi.registerCommand("ssh")`、`pi.registerTool("ssh_job")`。
- `pi.events` 上的中立事件协议（§8.3），在 `session_start` 注册、`session_shutdown` 注销。
- 连接状态按会话保存在 `pi.appendEntry("pi-ssh", …)`（只存主机与目录，不存凭据），`/reload` 或恢复会话时自动重连。

## 8. 与其他插件的关系

遵守解耦原则：不调用其他插件的接口，不读取它们的数据。对外只提供一套中立事件协议（§8.3）：协议不点名任何插件，pi-ssh 只提供、不消费，也不知道谁在用。

### 8.1 sydney-kit

sydney-kit 原有的 SSH 功能（`vendor/pi-ssh-remote`、`src/ssh/`、`entries/ssh-workspace.ts`）在 pi-ssh 可用后删除。拆分后：

- sydney-kit 只做显示，不再替换任何工具的执行。随之删除：本地 `write` 快照（`src/tools/write-snapshot.ts`）、入口间协调 `deferLocalSnapshot`、`remote` 工具的名字特判、`sydneyShell`/`sydneyWrite`/`sydneyDiffPatch` 字段的读取、`ssh2` 与 `ssh-config` 依赖、`features.ssh`。
- 差异显示改为只读宿主约定的 `details.patch`。
- 已接受的损失：只装 sydney-kit 时本地 `write` 不再显示修改前后对比（Pi 内置 `write` 不返回 patch）；命令卡片不再显示主机标签（主机改由 pi-ssh 的底栏状态和工具行徽标显示）。

### 8.2 作业管理插件（例如 pi-always-on）

两者靠模型串联，共享的只有主机名、远端目录、文件路径这些普通字符串。

| 判断依据 | pi-ssh `bash` | 作业管理工具（`ao_run`） |
| --- | --- | --- |
| 时长 | 几分钟以内 | 更长或不确定 |
| GPU / 计算节点 | 否，只在登录节点 | 是（sbatch、分配模板） |
| 离开时要人盯 | 否 | 是（通知、重跑、早报） |

典型流程：pi-ssh 改代码、跑冒烟测试 → `ao_run`（`exec` 与 pi-ssh 用同一个机器名，`cwd` 省略时用 ao 配置的 `hub.peers.<名字>.cwd`）→ 结束本轮 → `<ao-events>` 回报 → `ao_inspect` 看摘要，必要时用 pi-ssh `read` 读运行目录里的完整日志 → 修复后重新提交。

pi-ssh 的系统提示和“命令仍在运行”的提示只用通用说法（“长任务交给你环境中的作业管理工具”），不点名任何插件。pi-ssh 不读 `ao.run.v1` 运行目录格式，不提供“转交”功能。

### 8.3 中立事件协议

插件的钩子里调用不了工具，但有的插件需要知道工具在哪台主机、哪个目录执行，或者要在远端跑一条命令。pi-ssh 在 Pi 进程内的事件总线 `pi.events` 上提供下面的协议（`src/events.ts`），请求与回复的形状沿用常见的跨插件 RPC 约定：

- 请求：`pi.events.emit(通道, { requestId, ...参数 })`
- 回复：`pi.events.emit(\`${通道}:reply:${requestId}\`, { success: true, data } | { success: false, error })`

`RemoteState` = `{ connected: boolean, host?: string, cwd?: string }`。`host` 与工具结果里的 `details.sshHost` 相同（`~/.ssh/config` 别名或输入的目标）；`cwd` 是远端工作目录的绝对路径。`connected` 表示此刻可用：连接正常且远端目录已确定；连接中、重连中、离线时都为 `false`，此时不带 `host` 和 `cwd`；但工具仍指向某台主机（这时调用的工具会等这台主机，不会改在本机执行）时带 `selected: <主机>`，监听者应等它恢复，而不是把工具调用当作本机操作。

| 通道 | 参数 | 回复 `data` | 说明 |
| --- | --- | --- | --- |
| `remote:rpc:ping` | 无 | `{ protocol: 1 }` | 探测协议是否存在及版本 |
| `remote:rpc:state` | 无 | `RemoteState` | 当前状态 |
| `remote:rpc:exec` | `command`、`cwd?`、`stdin?`、`timeoutMs?` | `{ exitCode, stdout, stderr, timedOut, truncated? }` | 在当前连接上执行一条命令，见下 |
| `remote:state`（广播） | — | payload 为 `RemoteState` | 连接成功、断开（含意外断线）、`cd` 改了远端目录、重连成功（含恢复会话后自动重连）、插件卸载时发出；状态没变时不重复发 |

`remote:rpc:exec` 的约定：

- 复用已认证的同一条 SSH 连接，每次开一个 exec 通道，不另开登录。exec 字符串仍是 `/bin/sh -s`（§5 之外的同一套方式，兼容 fish 等登录 shell），命令由 `/bin/bash -c` 执行。
- `cwd` 省略时用 pi-ssh 当前的远端目录；相对路径基于当前远端目录，`~` 展开为远端 home。目录进不去时，命令不执行，返回 `exitCode: 1`，stderr 附 `cd` 的报错。
- `stdin`（UTF-8 字符串）以 base64 here-document 形式和脚本一起送到远端，解码后作为命令的标准输入，读完即 EOF；不给 `stdin` 时标准输入是 `/dev/null`。不能在脚本之后直接写入通道：脚本本身经由通道的 stdin 送达，dash 会预读，后续字节会被吞掉。
- 超时（默认 60 秒）：远端有 GNU `timeout` 时由它结束命令的整个进程组（先 TERM，2 秒后 KILL）；本地另有截止时间（超时后再等 5 秒）关闭通道并立即回复，链路卡死时也不会挂住。超时回复 `timedOut: true`、`exitCode: null`，附已收到的输出。
- stdout、stderr 分开收集，各保留前 1 MB，超出的尾部丢弃并带 `truncated: true`。
- 没有可用连接（未连接、连接中、重连中、离线）时立即回复 `{ success: false, error: "not connected" }`，不排队等待重连。运行中断线回复错误，不转成脱离式作业。
- 可以并发；同时最多占用 4 个通道（sshd 默认每条连接 10 个会话，给工具留余量），其余请求排队。
- 不走 bash 工具的那一套：没有作业目录、内存限制、`PI_*` 环境变量处理，不显示徽标，也不出现在界面上。

## 9. 测试

- 单元测试：路径解析、启动脚本生成与转义、偏移续读、状态机转换、哈希核对、`~/.ssh/config` 解析与 `%h %p %r` 替换。
- 集成测试：本地用 `ssh2` 的服务端起一个 SSH 服务器（命令在本机执行），中间插入可控的 TCP 代理，能随时：
  - 掐断连接（断网）；
  - 暂停转发不关闭（卡死，测保活判定与截止时间）；
  - 在启动请求发出后立即掐断（测 §5.4 的幂等重提交）；
  - 经 `ProxyCommand`（本地跑一个转发脚本）和 `ProxyJump`（两级测试服务器）连接，并在代理进程卡住时验证保活判定与进程清理。
- 在 moon 上实测（手动脚本，按 `script-logging.md` 输出日志）：断网后输出补齐且不重复执行；超内存命令被结束（137）而 Pi 和 sshd 存活；BeeGFS 路径上的读写截止时间生效。

## 10. 里程碑

1. transport：连接、认证、主机密钥、`ProxyJump`/`ProxyCommand`、状态机、状态显示。
2. jobs：脱离式 bash、续读、幂等启动、内存限制、`ssh_job`、`!` 命令。
3. fs：read、write、edit（哈希核对）、grep、find、ls。
4. 故障注入集成测试；moon 实测。
5. 安装 pi-ssh 并验证后，从 sydney-kit 删除 SSH 功能（§8.1），各自提交。

## 11. 决策记录

| # | 决策 | 原因 |
| --- | --- | --- |
| 1 | 智能体留在本地，只在远端执行 | moon 上卡死、内存吃满比断网更常见、后果更重；智能体在远端时会被一起结束，会话丢失 |
| 2 | 从零重写，不迁移 sydney-kit 中的 vendor 代码，不兼容其配置 | 新的核心是脱离式执行与截止时间，旧代码的结构不适合 |
| 3 | 使用 ssh2 而非系统 ssh | 断线判定、截止时间、交互认证都由插件控制 |
| 3a | 支持 `ProxyCommand`（经 ssh2 的 `sock` 选项），不支持 `Match` | `sock` 接受任意双工流，实现简单；`Match` 需要在本机执行命令判断条件，暂不需要 |
| 4 | bash 统一走脱离式执行，不设快速路径 | 一套逻辑，正确性好保证 |
| 5 | 默认每条命令 2 GiB 内存上限，优先 systemd-run scope | moon 用户配额 6 GiB；scope 能精确限制命令而不影响其他进程 |
| 6 | 结果 `details` 只用宿主约定的字段 | 让任何渲染器都能显示，不形成插件间的数据耦合 |
| 7 | 不做作业系统，长任务交给作业管理插件 | 避免重复实现；两者靠模型和普通字符串配合 |
| 9 | 连接命令叫 `/ssh` | 不与 sydney-kit 旧功能的 `/remote` 同名，迁移期间不冲突 |
| 10 | 任务目录放 `/tmp/pi-ssh-$USER/`（登录节点本地盘） | 避开 BeeGFS 卡顿；记录只用于续读一次命令的输出，节点重启后丢失可以接受（按 §5.4 报“退出状态未知”） |
| 8 | 否决 SSHFS、Mutagen、远端运行智能体（tmux / Agent Host / pi-ahp） | 前者断线时卡住整个 Pi；后者见决策 1 |
| 11 | 放宽“不为其他插件提供接口”：在 `pi.events` 上提供中立事件协议（§8.3），只提供、不消费、不点名插件 | 插件钩子里调用不了工具，却需要知道远端位置、在远端执行检查；中立协议不形成对某个插件的依赖，exec 复用已认证连接、不走作业机制，保持轻量 |
