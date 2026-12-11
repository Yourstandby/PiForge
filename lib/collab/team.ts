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
  /**
   * 席位默认模型（工卡的一部分）。
   *
   * 缺省不填 = 跟着派活方走（input.model 优先，见 agent-host/subagents.ts）。填了才有
   * 「这个位子固定用某个模型」的效果 —— 不在这里写死任何具体型号，免得源码里出现一个
   * 和设置面板可能互相矛盾的默认值。
   */
  model?: string;
}

/**
 * 项目级工卡覆盖（<cwd>/.pi/collab/seat-config.json）。
 *
 * 只允许换「能力与模型」：id/name/role 是黑板 refs、席位接管判定和 UI 身份锚，
 * 一旦可改，seat:coder 与卡片上的 Coder 就会指向两个东西。
 */
export interface SeatOverride {
  skills?: readonly string[];
  mcp?: readonly string[];
  model?: string;
}

/** 纯函数合并：出厂默认 ← 项目覆盖。不读盘，Host 与浏览器都能调。 */
export function applySeatOverride(seat: TeamSeat, override?: SeatOverride | null): TeamSeat {
  if (!override) return seat;
  const model = override.model?.trim() || seat.model;
  return {
    ...seat,
    skills: override.skills ?? seat.skills,
    mcp: override.mcp ?? seat.mcp,
    ...(model ? { model } : {}),
  };
}

export const TEAM_SEATS: readonly TeamSeat[] = [
  {
    id: "coder", name: "Coder", role: "实现 · 改造", task: "等待分配任务", inbound: "spec",
    illusId: "deepseek", hue: "#4D6BFE",
    /**
     * 席位是**员工的配置**，不是「建议能力」：人是照着一张工卡配的（各席位固定哪几样），
     * Host 按这张工卡发授权（agent-host/seat-registry.ts），任务书里只留一行指针
     * （见 seatBriefing：逐条抄明细是同一份配置的又一次渲染，白烧 token 还会写旧）。
     *
     * 曾经这里是空的 —— 理由是「机器上多半没装，写了等于骗人」。但空数组同样骗人：
     * 面板照样渲染「可以接入」，任务书里却写着 skill 无 / MCP 无，席位上工只会说
     * 「我没有那个工具」。真实的可用性由 /api/collab/installed-caps 报，缺的那几样在
     * 面板上标成不可用即可 —— 配置归配置，装没装是另一件事，不能混成一个空数组。
     */
    skills: ["ts-refactor", "git-flow"], mcp: ["filesystem"],
  },
  {
    id: "ui", name: "UI", role: "界面 · 视觉", task: "等待分配任务", inbound: "brief",
    illusId: "gemini", hue: "#4285F4",
    skills: ["playwright", "ts-refactor"], mcp: ["filesystem"],
  },
  {
    id: "qa", name: "QA", role: "回归 · 闸门", task: "等待分配任务", inbound: "impl",
    illusId: "glm", hue: "#0F62FE",
    skills: ["playwright"], mcp: ["github", "sentry"],
  },
  {
    id: "ops", name: "Ops", role: "发布 · 运维", task: "等待分配任务", inbound: "gate",
    illusId: "grok", hue: "#111827",
    skills: ["git-flow"], mcp: ["github", "postgres"],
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
    /*
     * 只留一行指针，不再逐条列 skill / MCP 明细。
     *
     * 为什么能省：席位的固定能力来自工卡（本文件的 TEAM_SEATS + 项目覆盖
     * seat-config.json），而真正决定"这个席位能用什么工具"的是 Host 的授权面
     * （agent-host/tool-grants.ts + seat-registry.ts：授权是按同一张工卡发的）。
     * 任务书再抄一遍，抄的不过是同一份配置的第三次渲染 —— 每次派活（含多席位并行）
     * 都要为这几十个字付一遍 token，而且工卡一改，任务书里那份就成了骗人的旧话
     * ：「写着能用 github，实际没授权」比不写更糟。席位想知道自己带了什么，
     * 看授权面就行，那里是唯一事实。
     *
     * 技能正文仍然只给路径：正文动辄几十行，每次派活都灌一遍等于白烧上下文，
     * 而且盘上的版本才是唯一事实（人随时会改 SKILL.md）。席位基线工具里带着 read
     * （见 agent-host/tool-grants.ts 的 SEAT_BASELINE_TOOLS），按需去读即可。
     * 没有固定技能的席位（skills 为空）连这一行都不写，省得它去 read 一个不存在的目录。
     */
    "能力清单见授权面（按工卡发放，不需要在任务书里重复）。",
    ...(seat.skills.length > 0
      ? [
          "技能正文：" + seat.skills.map((id) => ".pi/skills/" + id + "/SKILL.md").join("、") +
            "（开工前先 read 它，按里面的步骤做；文件不存在就跳过，别自己编一套）。",
        ]
      : []),
    "本次分派：" + (task.trim() || "阅读黑板，认领属于本席位的待办。"),
    "做法：用 board 工具 read 取上下文 → 执行 → 把结果 post 回 board（refs 加 \"seat:" + seat.id + "\"）；遇到阻塞就 post question，等人放行。",
    /* 席位是执行者，不是下一层派活人：不写这句会被模型顺着"director 该派活"的提示再套娃一级。 */
    "本席位的活自己做，不要再往下派。",
    /*
     * 交付口径（人对 QA 验收方式拍板的那一条）：认证据，不认口头结论。
     * 以前任务书只说"把结果 post 回 board"，于是席位上工交回来的是一段散文，
     * 人看不出这条改动有没有跑过、动了哪些文件 —— 而 gate 的 verify 与 QA 的活
     * 全都建立在 refs 上（见 lib/collab/evidence.ts）。
     */
    "交付必须带证据：post 时 refs 写 \"commit:<sha>\"；跑过校验再写 \"verify:<退出码>:<命令>\"（只有 0 算通过）。没有这两样的结论，人只能凭感觉信。",
    ...(seat.id === "qa"
      ? [
          "验收口径：先跑 `git show --name-only --format= <sha>` 取这条提交真正改过的文件，再对照派活正文里「改动范围：」那一行。多出来的文件就是越界 —— post 一条 question 点名它们，不要自己动手改。",
        ]
      : []),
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
