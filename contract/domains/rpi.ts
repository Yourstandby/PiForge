/**
 * rpi 底座在 Host 契约里的形状。
 *
 * 只描述外壳：会话怎么列、事件怎么带。事件本体是上游帧原样
 * （`Record<string, unknown>`），转发层不做二次解释 —— 上游协议长新帧时
 * 不该逼着契约跟着改。
 */
export interface RpiSessionView {
  sessionId: string;
  cwd: string;
  /** Unix epoch ms。 */
  createdAt: number;
  /** 有 prompt 在跑。 */
  running: boolean;
  /** ready 帧自报的 Pi 兼容基线；未握手时为 null。 */
  piBaseline: string | null;
  /**
   * 会话文件在磁盘上的位置；刚建好还没落盘时为 null。
   * 有了它，重新打开同一场对话才能接回去（`--session <path>`）。
   */
  path: string | null;
  /**
   * 上游 get_state 报的当前模型。rpi 会话没有 pi 的会话对象，模型只能从这里来 ——
   * 缺了它界面就会退回「Auto」，切模型也无从显示。
   */
  model: { provider: string | null; modelId: string } | null;
}
