/**
 * 提交前的那几件纯判定：能不能发、发什么、发完清哪些。
 *
 * 为什么从 TaskThread 里搬出来：这些规则每一条都被真实 bug 教过一次（空消息判空、
 * mention 以正文为唯一真相、附件失败时不能把正文一起吞掉），但它们和键盘事件、
 * 浮层、附件预览搅在一个 1187 行的组件里 —— 谁都不敢动，一动就怕按不动回车。
 * 搬成纯函数之后，规则能被单独锁住，组件只负责把结果改成 state。
 */

export type SubmitBlock = "empty" | "busy" | "no-workspace";

export interface SubmitGate {
  /** 正文（已 trim）。 */
  text: string;
  attachments: number;
  posting: boolean;
  attaching: boolean;
  committing: boolean;
  /** 有附件但没有工作区：附件会整批丢掉，不能静默放行。 */
  hasWorkspace: boolean;
}

/**
 * 现在能不能发；不能发时给出原因码（调用方按码给文案，不在纯函数里拼 i18n）。
 *
 * 只有附件没文字也算一条：人就贴了张图，不该被判成空消息。
 */
export function submitBlock(input: SubmitGate): SubmitBlock | null {
  if (input.posting || input.attaching || input.committing) return "busy";
  if (!input.text && input.attachments === 0) return "empty";
  if (input.attachments > 0 && !input.hasWorkspace) return "no-workspace";
  return null;
}

/**
 * 发完之后该留什么。
 *
 * 附件全部落盘成功才清正文与提及；有一条没写进去，正文与提及都得留着 ——
 * 它们还属于那段字，清了等于把人写好的东西吞掉。
 */
export interface PostReset {
  clearText: boolean;
  clearMentions: boolean;
  /** 仍然留在输入框里的附件路径（写盘失败的，等人重试）。 */
  keepAttachmentNames: string[];
}

export function postReset(input: {
  saved: readonly string[];
  failures: readonly { name: string; reason: string }[];
}): PostReset {
  const allSaved = input.failures.length === 0;
  return {
    clearText: allSaved,
    clearMentions: allSaved,
    keepAttachmentNames: input.failures.map((row) => row.name),
  };
}

/**
 * 附件落盘失败的原因拼成一行。
 *
 * 空数组返回空串而不是 undefined：调用方直接 setAttachError 就行，不必再判一次。
 */
export function describeAttachFailures(failures: readonly { name: string; reason: string }[]): string {
  return failures.map((row) => row.name + "：" + row.reason).join("；");
}
