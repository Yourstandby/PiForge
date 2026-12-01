# @yourstandby/fabric

跨机派活的局域网 fabric：两台机器配对后，A 把任务派给 B，B 在隔离 worktree 里跑自己的 agent CLI，把 patch 回传给 A。

## 三句话上手

```bash
npm i -g @yourstandby/fabric-cli
piforge-fabric up --name PC-B --repo ~/work/demo --exec "pi -p {prompt}"   # 被派方
piforge-fabric dispatch --to auto --prompt "把 README 的标题改成 Demo"        # 派活方
```

## 设计约束（改之前先读）

- **零第三方依赖**：只用 `node:*`。这条有测试守着（`scripts/fabric-budget.test.mjs`）。
- **执行器不认识具体 agent**：`--exec` 模板由用户填（`pi -p {prompt}` / `claude -p {prompt}` / `codex exec`）。
- **工作区隔离**：远程任务一律跑在 `git worktree` 副本里，永不直接改本机工作区。
- **默认不广播**：`discoverable` 默认关，必须显式 `--discoverable`；已配对的点名探测不受影响。
- **协议带版本**：发现包与握手都带 `protocolVersion`，不兼容时拒绝并给出人话原因。
- **bash 授权只能一次性授予**，并且必须有 `panic` 逃生门（停发现 + 断连 + 档位降回 read-only）。

## 当前状态

`0.1.0` 尚未 publish：源码仍物理位于 `agent-host/fabric/`，本包是入口与边界，
下一步把它们搬进来（届时 `agent-host/fabric` 消失，PiForge 改为消费者）。
