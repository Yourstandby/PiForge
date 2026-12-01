# @yourstandby/fabric-mcp

MCP（stdio）服务器：让任何支持 MCP 的 agent 端一行配置就获得跨机派活能力。

```json
{
  "mcpServers": {
    "piforge-fabric": { "command": "npx", "args": ["-y", "@yourstandby/fabric-mcp"] }
  }
}
```

四个工具：`fabric_peers` / `fabric_dispatch` / `fabric_status` / `fabric_fetch`。

设计取舍：

- **不提供 shell 直通**：`fabric_dispatch` 只收结构化任务描述；能跑什么由被派方的 `--exec` 与 `grants` 决定，MCP 不能绕开。
- **stdout 只走协议**：所有日志进 stderr，否则客户端会解析失败。
- **MCP 只是翻译层**：真正的状态在 daemon 的控制面（命名管道/unix socket），MCP 进程可以随时重启。
