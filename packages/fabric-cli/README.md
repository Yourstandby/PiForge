# @yourstandby/fabric-cli

```
piforge-fabric up        --name PC-A [--repo <仓库>] --exec "pi -p {prompt}" [--discoverable] [--labels gpu,build]
piforge-fabric peers     本机 + 已配对机器的在线状态
piforge-fabric scan      扫一圈局域网（需要对方开了 --discoverable）
piforge-fabric pair      --address <ip> [--port 7788]     发起配对，打印 6 位 SAS
piforge-fabric allow     <nodeId> [--grants workspace-rw+bash]
piforge-fabric dispatch  --to <nodeId|auto> --prompt "..." [--deadline quick|build|long]
piforge-fabric status    [taskId]
piforge-fabric diff      <taskId>        取回对端回传的 patch
piforge-fabric diagnose  为什么扫不到 / 派不出活
piforge-fabric audit     [--tail 20]     远程任务执行审计
piforge-fabric panic     急停：停发现、断全部连接、档位降回 read-only
```

命令名是 `piforge-fabric` 而不是 `piforge`：桌面版的 `PiForge.exe` 以后也会放命令行到 PATH，
两个同名二进制在 Windows 上会互相覆盖，且报错极难查。
