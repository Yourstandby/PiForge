/** daemon 入口的再导出：CLI / MCP 都从这里拿 `main`，不直接摸 agent-host 内部路径。 */
export {
  main,
  parseArgs,
  callDaemon,
  controlSocketPath,
  serveControl,
  DEFAULT_AGENT_DIR,
} from "../../../agent-host/fabric/daemon.ts";
