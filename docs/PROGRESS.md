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

## 踩过的坑

- **ssh2 快速命令丢退出码**：在 moon 上 3/15 次 `exit` 事件在 exec 回调之前就发出，监听不到。改为读取 `close` 事件的参数（ssh2 会重复携带退出码）。测试里加了 30 次快速命令的回归检查。
- **known_hosts 的 `[host]:port` 被当成正则字符类**：导致 moon 不被识别、测试时误写了一条 pi-ssh 自己的信任记录（已移到 `/tmp/pi-ssh-known-hosts.from-test.json`）。通配转换改为只把 `*`、`?` 当通配，其他字符全部转义，并加了真实形状的测试。
- **ssh2 `generateKeyPairSync("ed25519")` 约 1/400 生成无法解析的私钥**：只影响测试，夹具里重试直到能解析。
- **ProxyCommand 失败先表现为 EPIPE**：等子进程退出最多 500ms 再报错，才能带上它的 stderr。
- **会话恢复不能阻塞 `session_start`**：moon 不通时会卡 20 秒，改为后台恢复。

## 待办

1. 在真实 Pi 里装上试：TUI 下的密码输入框、主机密钥确认框、底栏显示。（与 sydney-kit 的 `/remote` 不冲突：里程碑 1 不覆盖任何工具。）
2. 里程碑 2：jobs（脱离式 bash、续读、幂等启动、内存限制、`ssh_job`、`!` 命令）。
3. 里程碑 3：fs（read、write、edit、grep、find、ls）。
4. 里程碑 4：moon 上断网/超内存/BeeGFS 实测。
5. 里程碑 5：从 sydney-kit 删除 SSH 功能（DESIGN §8.1）。

## 下一步

里程碑 2：脱离式 bash。
