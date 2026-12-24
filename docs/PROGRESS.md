# pi-ssh 进度

## 目标

本地 Pi 智能体在远端（首要 moon）上执行工具：不卡死、内存超限只结束命令、断网不丢命令、与其他插件解耦。设计见 `docs/DESIGN.md`。

## 关键决策

见 `docs/DESIGN.md` §11。要点：智能体在本地；从零重写；ssh2；bash 统一脱离式执行；默认 2 GiB 内存上限；只用宿主约定的 `details` 字段；长任务交给作业管理插件。

## 否决过的方案

- SSHFS 挂载：断线时卡住整个 Pi。
- Mutagen 同步：只适合代码，不能作为工具的依赖。
- 智能体在 moon 上运行（tmux、VS Code Agent Host + pi-ahp）：卡死、内存吃满时智能体被一起结束。
- 复用 pi-always-on 的远端运行时：违反解耦原则。

## 已完成

- 设计稿 `docs/DESIGN.md`。
- 前置：pi-always-on 远端作业不再默认使用本地会话目录（`hub.peers.<名字>.cwd`，D49，已推送，moon 已配置并验证）。

## 待办

1. 里程碑 1：transport（连接、认证、主机密钥、状态机、底栏）。
2. 里程碑 2：jobs（脱离式 bash、续读、幂等启动、内存限制、`ssh_job`、`!` 命令）。
3. 里程碑 3：fs（read、write、edit、grep、find、ls）。
4. 里程碑 4：故障注入集成测试；moon 实测。
5. 里程碑 5：从 sydney-kit 删除 SSH 功能（DESIGN §8.1）。

## 下一步

用户审阅设计稿后开始里程碑 1。
