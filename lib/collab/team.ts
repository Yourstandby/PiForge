/**
 * 默认团队：主 Agent + 4 个席位（设计稿里固定在场的 5 个人）。
 *
 * 他们**不是**"假装在干活"的假数据：state=placeholder，状态一律 idle，进度 0，
 * 点位由真实子 Agent 按名字接替（同名即接管，席位卡消失）。设计稿里 Coder 的
 * "74%" 是当初的演示值，这里没有对应的事实来源，所以不写。
 */
export interface TeamSeat {
  id: string;
  name: string;
  /** 席位职责（副标题）。 */
  role: string;
  /** 默认任务说明：接活之前显示"待分配"的语义，不是进行中的活。 */
  task: string;
  /** 交接标签（设计稿里挂在子卡左侧的那几个小字）。 */
  inbound: string;
  illusId: string;
  hue: string;
  /** 固定能力：席位一接活就带着这些授权，卡片上的 S/M 就是它们。 */
  skills: readonly string[];
  mcp: readonly string[];
}

export const TEAM_SEATS: readonly TeamSeat[] = [
  {
    id: "coder", name: "Coder", role: "实现 · 改造", task: "等待分配任务", inbound: "spec",
    illusId: "deepseek", hue: "#4D6BFE",
    /**
     * 技能/MCP 一律留空：这些名字原来是手写的（ts-refactor / github / sentry…），
     * 面板照它渲染“可以接入”，但机器上多半没装 —— 模型那边既没有那个 skill 也没有
     * 那个 MCP server。现在由人从真清单（/api/collab/installed-caps）里挑。
     */
    skills: [], mcp: [],
  },
  {
    id: "ui", name: "UI", role: "界面 · 视觉", task: "等待分配任务", inbound: "brief",
    illusId: "gemini", hue: "#4285F4",
    skills: [], mcp: [],
  },
  {
    id: "qa", name: "QA", role: "回归 · 闸门", task: "等待分配任务", inbound: "impl",
    illusId: "glm", hue: "#0F62FE",
    skills: [], mcp: [],
  },
  {
    id: "ops", name: "Ops", role: "发布 · 运维", task: "等待分配任务", inbound: "gate",
    illusId: "grok", hue: "#111827",
    skills: [], mcp: [],
  },
];

/** 席位 id / 名称查表。 */
export function findSeat(value: string): TeamSeat | undefined {
  const key = value.trim().toLowerCase();
  return TEAM_SEATS.find((seat) => seat.id === key || seat.name.toLowerCase() === key);
}

/** 席位的固定能力声明（CAP_POOL 的 id）。 */
export function seatCapIds(seatId: string): readonly string[] {
  const seat = findSeat(seatId);
  return seat ? [...seat.skills, ...seat.mcp] : [];
}

/**
 * 派活给席位的任务书：它就是子 Agent 的第一条 prompt。
 *
 * 子 Agent 是"一次性任务"而不是常驻进程，所以任务书必须自含：你是谁、你带什么能力、
 * 这次分派的是什么、做完往哪里写。否则它睁眼只有一句"等待分配任务"。
 */
export function seatBriefing(seat: TeamSeat, task: string): string {
  return [
    "你是协作面板的「" + seat.name + "」席位（" + seat.role + "）。",
    "固定能力：skill " + (seat.skills.join(", ") || "无") + "；MCP " + (seat.mcp.join(", ") || "无") + "。",
    "本次分派：" + (task.trim() || "阅读黑板，认领属于本席位的待办。"),
    "做法：用 board 工具 read 取上下文 → 执行 → 把结果 post 回 board（refs 加 \"seat:" + seat.id + "\"）；遇到阻塞就 post question，等人放行。",
    /* 席位是执行者，不是下一层派活人：不写这句会被模型顺着"director 该派活"的提示再套娃一级。 */
    "本席位的活自己做，不要再往下派。",
    /**
     * 缺人手怎么办：**写成事实，然后继续干**。
     *
     * 不写这段，模型遇到"要两个人"只有两种坏选择：停在那里等（链路挂死），
     * 或者自己把整块揽下来（超出预算也超出能力）。这里给它第三条路 ——
     * 申请写进 refs 让人和 Director 都看得见，自己接着做不冲突的部分。
     * 能不能真加到人由 Host 的配额判定（agent-host/collab-capacity），不是审批。
     */
    "要更多人手时：用 board 工具 post 一条 kind:\"task\" 的记录，refs 写 [\"request:people\", \"scope:<你打算覆盖的文件，逗号分隔>\", \"budget:<给下游的上下文预算>\"]，正文一句话说明缺什么角色。发完不要停：继续做与那些人手不冲突的部分，把自己该交的交付物先交掉。",
  ].join("\n");
}
