const { useState, useRef, useEffect, useMemo, Fragment } = React;

const TWEAK_DEFAULTS = /*EDITMODE-BEGIN*/{
  "accentColor": "#4F46E5",
  "density": 1,
  "railRestraint": 0.85,
  "recruitPolicy": "ask",
  "avatarMotion": "idle",
  "avatarVitality": 1
}/*EDITMODE-END*/;

/* ------------------------------------------------------------------ *
 * data
 * ------------------------------------------------------------------ */

const STATUS = {
  working: { label: 'Working', color: '#15803D', soft: '#E9F6EE', ink: '#14663A' },
  blocked: { label: 'Blocked', color: '#B45309', soft: '#FDF1E3', ink: '#8A4008' },
  thinking: { label: 'Thinking', color: '#1D4ED8', soft: '#EAF0FE', ink: '#1B44A8' },
  idle: { label: 'Idle', color: '#9AA3B0', soft: '#F1F3F6', ink: '#5A6272' },
};

/* Hard caps. perParent counts recruited children only — the four seed members
   are a standing team and do not consume the Director's recruit quota. */
const LIMITS = { perParent: 2, maxDepth: 2, global: 9, files: 12, todos: 6, fails: 3, silent: 3 };

/* 12 presets, one source: same crop, same light (0.15,0 → 0.6,1), same neutral
   ground. Only hair silhouette / glasses / shirt hue differ. */
const PRESETS = [
  { id: 'p01', skin: '#E9C6A8', hair: '#2F3947', shirt: '#475569', hairStyle: 'crop' },
  { id: 'p02', skin: '#D9A77E', hair: '#1F2937', shirt: '#4F46E5', hairStyle: 'curly' },
  { id: 'p03', skin: '#F1CFB4', hair: '#5B3A2A', shirt: '#0F766E', hairStyle: 'bun' },
  { id: 'p04', skin: '#C98D63', hair: '#2B2118', shirt: '#B45309', hairStyle: 'crop', glasses: true },
  { id: 'p05', skin: '#E7C0A0', hair: '#3F4653', shirt: '#64748B', hairStyle: 'cap' },
  { id: 'p06', skin: '#F3D9C0', hair: '#404B5C', shirt: '#334155', hairStyle: 'crop', glasses: true },
  { id: 'p07', skin: '#C58A5F', hair: '#191F28', shirt: '#0E7490', hairStyle: 'curly' },
  { id: 'p08', skin: '#E6BFA2', hair: '#6B4A32', shirt: '#7C3AED', hairStyle: 'bun', glasses: true },
  { id: 'p09', skin: '#D6A87E', hair: '#2A2118', shirt: '#1D4ED8', hairStyle: 'cap' },
  { id: 'p10', skin: '#EFCBAF', hair: '#4A3A2E', shirt: '#0F172A', hairStyle: 'crop' },
  { id: 'p11', skin: '#B97F58', hair: '#14181F', shirt: '#15803D', hairStyle: 'curly', glasses: true },
  { id: 'p12', skin: '#E3C3A6', hair: '#39404E', shirt: '#9A3412', hairStyle: 'bun' },
];

/* 15 character illustrations in touxiang/ — one per model family, so a row of
   avatars says "which model is on this node" instead of "some agent".
   They are full-body vertical art, so the frame is a rounded rect filled with
   object-fit: contain: the whole figure survives. A circular head crop would
   decapitate a standing character, and cropping to a bust was the thing the
   user explicitly rejected. Hue tints only the ground blob the figure stands
   on, so identity survives at 20px where faces do not. */
const ILLUS = [
  { id: 'claude', label: 'Claude', hue: '#C15F3C' },
  { id: 'gpt', label: 'GPT', hue: '#10A37F' },
  { id: 'gemini', label: 'Gemini', hue: '#4285F4' },
  { id: 'deepseek', label: 'DeepSeek', hue: '#4D6BFE' },
  { id: 'qwen', label: 'Qwen', hue: '#615CED' },
  { id: 'kimi', label: 'Kimi', hue: '#1F2937' },
  { id: 'glm', label: 'GLM', hue: '#0F62FE' },
  { id: 'grok', label: 'Grok', hue: '#111827' },
  { id: 'llama', label: 'Llama', hue: '#0866FF' },
  { id: 'mistral', label: 'Mistral', hue: '#FF7000' },
  { id: 'minimax', label: 'MiniMax', hue: '#E5484D' },
  { id: 'seed', label: 'Seed', hue: '#3B82F6' },
  { id: 'wenxin', label: '文心', hue: '#2932E1' },
  { id: 'perplexity', label: 'Perplexity', hue: '#20808D' },
  { id: 'jev', label: 'Jev', hue: '#6B7280' },
];

const ILLUS_INDEX = ILLUS.reduce((acc, it) => { acc[it.id] = it; return acc; }, {});

/* One standing cast: every agent, seed or recruited, keeps a stable character. */
const CAST = {
  director: 'claude', coder: 'deepseek', ui: 'gemini', qa: 'glm', ops: 'grok',
  perf: 'seed', test: 'kimi', docs: 'qwen', token: 'minimax',
};

const avatarFor = (id) => ({ source: 'illus', illusId: CAST[id] || 'claude' });

function hexA(hex, a) {
  const n = parseInt(hex.slice(1), 16);
  return 'rgba(' + ((n >> 16) & 255) + ', ' + ((n >> 8) & 255) + ', ' + (n & 255) + ', ' + a + ')';
}

/* Fixed roster — recruits come from a known set, never free text, so the tree
   stays legible and the same ID can be recalled instead of re-created. */
const ROSTER = [
  {
    key: 'perf', name: 'Perf', short: 'PRF', role: '性能剖析 · 火焰图', scope: '性能优化',
    task: '定位 512 并发下的 p99 毛刺', look: PRESETS[6],
    log: ['pprof -top -seconds 30', 'p99 84ms → 51ms', '比对 GC 停顿与 drain 时机'],
  },
  {
    key: 'test', name: 'Test', short: 'TST', role: '用例补齐 · 回归', scope: '回归补齐',
    task: '补 512 并发的边界用例', look: PRESETS[7],
    log: ['vitest run --shard 3', '新增 9 例 · 2 例待修', '等待 coder 修 backpressure'],
  },
  {
    key: 'docs', name: 'Docs', short: 'DOC', role: '接入文档 · 变更记录', scope: '接入文档',
    task: '补 batch API 迁移说明', look: PRESETS[8],
    log: ['git diff --stat docs/', '补 3 处签名变更', '生成 CHANGELOG 片段'],
  },
  {
    key: 'token', name: 'TokenOps', short: 'TKN', role: '令牌迁移 · 主题校验', scope: '令牌迁移',
    task: '校准 status token 对比度', look: PRESETS[10],
    log: ['contrast: 4.62 → 5.18', '替换 6 处硬编码', '导出 design-tokens.json'],
  },
];

/* ------------------------------------------------------------------ *
 * capabilities — one skill + MCP surface per seat
 * ------------------------------------------------------------------ */

/* A seat declares what it can do, not how it looks doing it. A skill is a local,
   scope-limited tool grant; an MCP entry is an external server reached over a
   transport. Both carry a call count so the panel can show use, not just names.
   These are declarations on the same agent record the cards already read — no
   second roster, no parallel state store. */
const CAP_DEFS = {
  director: [
    { id: 'plan.decompose', kind: 'skill', scope: 'write: plan/**', name: '拆解任务为轨', calls: 12 },
    { id: 'review.diff', kind: 'skill', scope: 'read: repo', name: '审阅交接差异', calls: 34 },
    { id: 'linear', kind: 'mcp', transport: 'stdio', scope: 'read + comment', name: '任务单同步', calls: 41 },
  ],
  coder: [
    { id: 'code.edit', kind: 'skill', scope: 'write: src/**', name: '编辑实现', calls: 128 },
    { id: 'shell.run', kind: 'skill', scope: 'exec: pnpm · tsc · vitest', name: '执行命令', calls: 96 },
    { id: 'filesystem', kind: 'mcp', transport: 'stdio', scope: 'rw: ./src', name: '工作区读写', calls: 214 },
    { id: 'git', kind: 'mcp', transport: 'stdio', scope: 'read + commit', name: '版本操作', calls: 57 },
  ],
  ui: [
    { id: 'ui.token', kind: 'skill', scope: 'write: tokens/**', name: '生成状态令牌', calls: 28 },
    { id: 'a11y.audit', kind: 'skill', scope: 'read: dom', name: '可访问性审计', calls: 9 },
    { id: 'figma', kind: 'mcp', transport: 'sse', scope: 'read: file', name: '取设计稿', calls: 16 },
  ],
  qa: [
    { id: 'test.run', kind: 'skill', scope: 'exec: vitest', name: '跑回归', calls: 73 },
    { id: 'trace.read', kind: 'skill', scope: 'read: artifacts', name: '读失败轨迹', calls: 21 },
    { id: 'playwright', kind: 'mcp', transport: 'stdio', scope: 'run: browser', name: '浏览器驱动', calls: 44 },
  ],
  /* The canary grant is gated by the same gate the delivery list waits on: one
     condition, two surfaces. A skill does not get its own private lock. */
  ops: [
    { id: 'deploy.canary', kind: 'skill', scope: 'exec: canary', name: '灰度发布', calls: 3, requires: 'gate' },
    { id: 'rollback.plan', kind: 'skill', scope: 'read: runbook', name: '回滚预案', calls: 6 },
    { id: 'k8s', kind: 'mcp', transport: 'sse', scope: 'read + scale', name: '集群只读与扩缩', calls: 11 },
  ],
  perf: [
    { id: 'perf.profile', kind: 'skill', scope: 'exec: pprof', name: '采样剖析', calls: 5 },
    { id: 'otel', kind: 'mcp', transport: 'sse', scope: 'read: traces', name: '取链路轨迹', calls: 18 },
  ],
  test: [
    { id: 'test.gen', kind: 'skill', scope: 'write: test/**', name: '生成用例', calls: 22 },
    { id: 'playwright', kind: 'mcp', transport: 'stdio', scope: 'run: browser', name: '浏览器驱动', calls: 31 },
  ],
  docs: [
    { id: 'docs.write', kind: 'skill', scope: 'write: docs/**', name: '写迁移说明', calls: 14 },
    { id: 'notion', kind: 'mcp', transport: 'sse', scope: 'read + append', name: '外部文档', calls: 9 },
  ],
  token: [
    { id: 'token.export', kind: 'skill', scope: 'write: design-tokens.json', name: '导出令牌', calls: 7 },
    { id: 'figma', kind: 'mcp', transport: 'sse', scope: 'read: styles', name: '取样式变量', calls: 12 },
  ],
};

/* Unattached and real: the drawer can hand one of these to a seat, which is what
   makes 能力 something you define rather than something you read. */
const CAP_POOL = [
  { id: 'sentry', kind: 'mcp', transport: 'sse', scope: 'read: issues', name: '错误聚合' },
  { id: 'postgres', kind: 'mcp', transport: 'sse', scope: 'read-only: analytics', name: '查询只读库' },
  { id: 'log.tail', kind: 'skill', scope: 'exec: tail -f', name: '跟踪运行日志' },
  { id: 'browser.nav', kind: 'skill', scope: 'read: dom', name: '驱动页面' },
];

function defaultCaps(seat) {
  return (CAP_DEFS[seat] || []).map((c) => Object.assign({ granted: true }, c));
}

/* Effective state comes from the agent lifecycle and the gate, never from a
   display flag: a revoked grant stays revoked, and a gated skill stays locked
   until the same gate the delivery list waits on is released. */
function capStateOf(agent, cap, gate) {
  if (!agent) return { key: 'suspended', label: '已挂起' };
  if (agent.state === 'pending') return { key: 'pending', label: '待批准' };
  if (isGone(agent)) return { key: 'suspended', label: '已挂起' };
  if (cap.requires === 'gate' && !(gate && gate.state === 'open')) return { key: 'gated', label: '等 gate' };
  if (cap.granted === false) return { key: 'revoked', label: cap.kind === 'mcp' ? '未连接' : '已撤销' };
  return { key: 'on', label: cap.kind === 'mcp' ? '已连接' : '已授权' };
}

function seedAgents() {
  const spec = [
    {
      id: 'director', name: 'Director', short: 'DIR', role: '调度 · 任务拆解', seq: 0,
      task: '拆解批量写入路径并分发 4 条轨', status: 'thinking', progress: 68,
      parent: null, depth: 0, look: PRESETS[0],
    },
    {
      id: 'coder', name: 'Coder', short: 'COD', role: '批量写入实现', seq: 1,
      task: 'batch flush + backpressure', status: 'working', progress: 74,
      parent: 'director', depth: 1, look: PRESETS[1],
    },
    {
      id: 'ui', name: 'UI', short: 'UI', role: '状态灯与令牌', seq: 2,
      task: '生成状态灯 token 并接入节点', status: 'working', progress: 52,
      parent: 'director', depth: 1, look: PRESETS[2],
    },
    {
      id: 'qa', name: 'QA', short: 'QA', role: '回归与闸门', seq: 3,
      task: '512 并发回归 · 22/24', status: 'blocked', progress: 91,
      parent: 'director', depth: 1, look: PRESETS[3],
    },
    {
      id: 'ops', name: 'Ops', short: 'OPS', role: '灰度发布', seq: 4,
      task: '等待 QA gate 后 10% 灰度', status: 'idle', progress: 12,
      parent: 'director', depth: 1, look: PRESETS[4],
    },
  ];
  const out = {};
  spec.forEach((s) => {
    out[s.id] = Object.assign(
      {
        state: 'active', seed: true, scope: null,
        recruitedAt: null, recruitReason: null, doneCount: 0, rounds: 0, recalls: 0, born: 0,
      },
      s,
      /* the standing cast, not a generic head: the character is part of who the
         agent is, so it ships with the seed instead of being picked afterwards. */
      { avatar: avatarFor(s.id) },
    );
  });
  return out;
}

/* DFS is the invariant that keeps handoff lines from ever crossing: a child is
   emitted immediately after its parent, so every branch stays contiguous. */
function dfsOrder(agents) {
  const byParent = {};
  Object.values(agents).forEach((a) => {
    if (a.state === 'dismissed') return;
    const p = a.parent || '__root';
    (byParent[p] = byParent[p] || []).push(a);
  });
  const out = [];
  const walk = (pid) => {
    (byParent[pid] || []).slice().sort((x, y) => x.seq - y.seq).forEach((a) => {
      out.push(a.id);
      walk(a.id);
    });
  };
  walk('__root');
  return out;
}

const isGone = (a) => a.state === 'archived' || a.state === 'released';
const occupiesSlot = (a) => a.state !== 'released' && a.state !== 'dismissed';
const clock = () => new Date().toLocaleTimeString('en-GB', { hour12: false }).slice(0, 5);

const INBOUND = { coder: 'spec', ui: 'brief', qa: 'impl', ops: 'gate' };
const NEXT_UP = {
  coder: { to: 'qa', label: 'impl' },
  ui: { to: 'qa', label: 'tokens' },
  qa: { to: 'ops', label: 'gate' },
};

/* The delivery list is the Director's own state, not a caption: it is owned by App
   so a tick in the drawer moves the card count, the card meter and the gate. */
const TASKS = [
  { key: 'impl', label: '实现 batch flush + backpressure', owner: 'CODER', done: false, active: true },
  { key: 'token', label: '状态灯 token 与节点联动', owner: 'UI', done: false, active: false },
  { key: 'regress', label: '512 并发写入回归（24 用例）', owner: 'QA', done: false, active: false },
  { key: 'canary', label: '10% 灰度发布', owner: 'OPS', done: false, active: false, gated: true },
];

/* The standing pipeline is topology, not a tree edge: impl and tokens funnel into
   QA, and QA owns the gate to Ops. Recruits add tree edges on top of it. */
const PIPELINE = [
  { from: 'coder', to: 'qa', label: 'impl' },
  { from: 'ui', to: 'qa', label: 'tokens' },
  { from: 'qa', to: 'ops', label: 'gate' },
];

function edgeState(from, to) {
  if (to.state === 'pending') return 'pending';
  if (from.status === 'blocked' || to.status === 'blocked') return 'blocked';
  if (from.status === 'idle' || to.status === 'idle') return 'done';
  return 'active';
}

/* Edges are derived, never hand-listed: a recruit immediately owns a real
   handoff, and an archived node drops its edges. */
function deriveHandoffs(agents) {
  const out = [];
  const live = (a) => a && !isGone(a) && a.state !== 'dismissed';

  PIPELINE.forEach((h) => {
    const from = agents[h.from];
    const to = agents[h.to];
    if (!live(from) || !live(to)) return;
    out.push({ from: h.from, to: h.to, label: h.label, state: edgeState(from, to) });
  });

  dfsOrder(agents).forEach((id) => {
    const a = agents[id];
    if (!a.parent) return;
    const p = agents[a.parent];
    if (!live(a) || !live(p)) return;
    out.push({ from: a.parent, to: a.id, label: a.seed ? INBOUND[a.id] || 'task' : 'recruit', state: edgeState(p, a) });
  });
  return out;
}

/* The gate is a node, not a caption. Every condition is derived from live agent
   state, so the lane terminates in something readable and actionable instead of a
   "waiting for gate" line nobody can act on. No motion: a gate does not animate. */
function deriveGate(agents, gateOpen) {
  const live = (a) => a && !isGone(a) && a.state !== 'dismissed';
  const act = (id) => (live(agents[id]) ? agents[id].status : 'gone');

  const conds = [
    {
      key: 'impl',
      label: 'impl 交接已落地',
      owner: 'coder',
      value: act('coder') === 'working' ? '已交付' : act('coder') === 'blocked' ? '未达' : act('coder') === 'gone' ? '缺员' : '排队',
      state: act('coder') === 'working' ? 'ok' : act('coder') === 'blocked' || act('coder') === 'gone' ? 'fail' : 'wait',
    },
    {
      key: 'tokens',
      label: '状态 token 已接入',
      owner: 'ui',
      value: act('ui') === 'working' ? '已接入' : act('ui') === 'gone' ? '缺员' : '待接',
      state: act('ui') === 'working' ? 'ok' : act('ui') === 'gone' ? 'fail' : 'wait',
    },
    {
      key: 'regress',
      label: '512 并发回归 24 用例',
      owner: 'qa',
      value: act('qa') === 'blocked' ? '22/24' : act('qa') === 'working' ? '24/24' : act('qa') === 'gone' ? '缺员' : '跑测中',
      state: act('qa') === 'blocked' ? 'fail' : act('qa') === 'working' ? 'ok' : act('qa') === 'gone' ? 'fail' : 'wait',
    },
    {
      key: 'manual',
      label: '人工放行',
      owner: 'director',
      value: gateOpen ? '已放行' : '待裁决',
      state: gateOpen ? 'ok' : 'wait',
    },
  ];

  const failed = conds.filter((c) => c.state === 'fail');
  /* The manual sign-off IS the release, so it must not be one of its own
     preconditions — otherwise the gate deadlocks and nothing can ever ship. The
     three technical conditions decide whether release is offered. */
  const ready = conds.filter((c) => c.key !== 'manual').every((c) => c.state === 'ok');
  return {
    conds,
    ok: conds.filter((c) => c.state === 'ok').length,
    total: conds.length,
    blockedBy: failed.length ? failed[0].owner : null,
    failed: failed.length,
    state: gateOpen ? 'open' : failed.length ? 'blocked' : ready ? 'ready' : 'hold',
  };
}

const LIVE_LOG = {
  director: ['比对各轨进度，重排 QA 前置条件', '裁决 gate 口径：512 是否算阻塞', '拆解完成，等待 QA 回报'],
  coder: ['写入 pMap 并发上限 4', 'pnpm tsc --noEmit → 0 error', '补 drain() 的背压分支'],
  ui: ['status token → CSS 变量', '对齐 4 个状态灯色板', '节点卡接入新的 token'],
  qa: ['vitest run sync/ → 2 failed', '阻塞：drain 超时未定义', '等待 coder 修 backpressure'],
  ops: ['预演 10% 灰度，等待 gate', '回滚脚本 dry-run 通过', '盯住 p99 与失败率'],
};

const INITIAL_MESSAGES = [
  {
    id: 'm1', agent: 'director', time: '09:31',
    text: '这段重构拆成 4 条轨，按 spec → impl → gate 的顺序走。QA 的闸门不通过，灰度不准开。',
    blocks: [{ type: 'note', tone: 'info', text: '4 条轨已挂到右侧板 · 交付清单在 Director 抽屉里勾选' }],
  },
  {
    id: 'm2', agent: 'coder', time: '09:34',
    text: '批量写入改成有界并发 + 统一 drain 出口，背压走队列水位，不再靠 sleep 兜底。',
    blocks: [{
      type: 'code', file: 'src/sync/batchWrite.ts', lang: 'ts',
      lines: [
        { n: 41, k: 'add', code: 'const drain = async (q: Queue) => {' },
        { n: 42, k: 'add', code: '  while (q.depth > HIGH_WATER) await q.yield();' },
        { n: 43, k: 'add', code: '  return q.flush({ concurrency: 4 });' },
        { n: 44, k: 'add', code: '};' },
        { n: 45, k: 'ctx', code: '' },
        { n: 46, k: 'del', code: '// await sleep(120); // 旧实现' },
      ],
    }],
  },
  {
    id: 'm3', agent: 'coder', time: '09:36',
    blocks: [{ type: 'tool', name: 'pnpm tsc', args: '--noEmit', result: '0 error', ok: true }],
  },
  {
    id: 'm4', agent: 'ui', time: '09:38',
    text: '状态灯改成 token 驱动，节点卡、抽屉、消息头共用一套色板。',
    blocks: [{ type: 'tool', name: 'token:sync', args: 'status/*', result: '4 tokens · 0 drift', ok: true }],
  },
  {
    id: 'm5', agent: 'qa', time: '09:41',
    text: '512 并发下有 2 例超时，卡在 drain 的边界上。不放行。',
    blocks: [
      {
        type: 'term', exit: 'exit 1',
        lines: [
          { k: 'ok', code: '✓ 22 passed' },
          { k: 'bad', code: '✗ 2 failed  sync/batchWrite.test.ts' },
          { k: 'bad', code: '  × drains under 512 concurrent writers  5121ms' },
        ],
      },
      { type: 'note', tone: 'blocked', text: '阻塞原因：drain 超时口径未定义，需要 Director 裁决。' },
    ],
  },
  {
    id: 'm6', agent: 'director', time: '09:42',
    text: '闸门维持关闭。QA 补边界用例，coder 把 HIGH_WATER 调成可配置项再看。',
  },
  {
    id: 'm7', agent: 'ops', time: '09:43',
    text: '灰度脚本已 dry-run 通过，等 gate 转绿就开 10%。',
  },
  {
    id: 'm8', agent: 'you', time: '09:44',
    text: '先别放开 512 的闸门，等 QA 回报后再走灰度。',
  },
  /* An MCP call looks exactly like a shell call in the stream — same block, same
     ok/fail tone. The transport is named in the tool, not in a legend. */
  {
    id: 'm9', agent: 'qa', time: '09:45',
    blocks: [{ type: 'tool', name: 'mcp:playwright', args: 'run --grep "512 concurrent"', result: '2 failed · 5121ms', ok: false }],
  },
];

/* ------------------------------------------------------------------ *
 * avatar — one resolver, four sources, one crop
 * ------------------------------------------------------------------ */

let AVATAR_SEQ = 0;

/* 只在首次挂载时取号：写进 render 体里会被 react-hooks/globals 判成渲染期副作用。 */
function nextAvatarUid() {
  AVATAR_SEQ += 1;
  return 'av' + AVATAR_SEQ;
}

/* Structural tweaks must change behaviour, not just paint pixels, so read the
   host-injected custom properties and re-read them when the panel writes. */
function useTweakVar(key, fallback) {
  const read = () => {
    if (typeof document === 'undefined') return fallback;
    const v = getComputedStyle(document.documentElement).getPropertyValue('--ocd-tweak-' + key).trim();
    return v || fallback;
  };
  const [val, setVal] = useState(read);
  useEffect(() => {
    if (typeof document === 'undefined') return undefined;
    const obs = new MutationObserver(() => setVal(read()));
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ['style', 'class'] });
    setVal(read());
    return () => obs.disconnect();
  }, [key]);
  return [val, setVal];
}

/* custom > preset > procedural > initial. Every surface renders this, so a
   replacement lands in the stream, node card, drawer and stack at once.
   One crop, one light, one neutral ground; only hair, glasses and shirt hue
   separate two agents. */
function AgentAvatar({ agent, size = 28, ring = false, decorative = false, motion = 'idle' }) {
  const ag = agent || { id: 'unknown', name: 'Agent', look: PRESETS[0] };
  const uidRef = useRef(null);
  if (uidRef.current === null) uidRef.current = nextAvatarUid();
  const uid = uidRef.current;
  const [broken, setBroken] = useState(false);
  const st = STATUS[ag.status] || STATUS.idle;
  const src = ag.avatar || { source: 'procedural' };
  const preset = src.source === 'preset' ? PRESETS.find((p) => p.id === src.presetId) : null;
  const a = preset || ag.look || PRESETS[0];
  const illus = src.source === 'illus' ? ILLUS_INDEX[src.illusId] : null;
  const mode = motion === 'off' || ag.status === 'blocked' ? 'off' : motion;
  const cls = 'av'
    + (ring ? ' av-ring' : '')
    + (ag.state === 'pending' ? ' av-pend' : '')
    + (src.source === 'custom' ? ' av-custom' : '');
  /* Amplitude is declared in CSS px and converted to user units by --av-k, so
     every size clears the ~1.5px perception floor instead of being antialiased
     away. --av-d de-syncs the loops so a column of heads never blinks in unison. */
  const seed = parseInt(uid.slice(2), 10) || 1;
  const avVars = {
    width: size,
    height: size,
    '--st': st.color,
    '--av-k': (40 / size).toFixed(4),
    '--av-bob': Math.max(1.6, size * 0.055).toFixed(2) + 'px',
    '--av-d': '-' + ((seed % 9) * 0.47).toFixed(2) + 's',
  };

  /* The illustration layer: the whole figure is drawn, so the frame is a rounded
     rect and not a circle. `contain` with a bottom anchor keeps the feet on the
     tinted ground and never crops the head — that is what "保留立绘全身风格"
     asks for, and cropping to a bust is exactly what was rejected. A missing
     file falls back to the drawn head instead of an empty box. */
  if (illus && !broken) {
    const fw = Math.round(size * 0.8);
    const avSeed = parseInt(uid.slice(2), 10) || 1;
    return (
      <span
        className={cls + ' av-fig'}
        style={{
          width: fw,
          height: size,
          borderRadius: Math.max(4, Math.round(size * 0.2)),
          '--st': st.color,
          '--av-bob': Math.max(1.3, size * 0.045).toFixed(2) + 'px',
          '--av-d': '-' + ((avSeed % 9) * 0.47).toFixed(2) + 's',
        }}
        data-motion={mode}
        data-status={ag.status || 'idle'}
        data-src="illus"
      >
        <img
          className="av-photo"
          src={'touxiang/' + illus.id + '.webp'}
          alt={decorative ? '' : ag.name + ' 立绘 · ' + illus.label + ' 拟人'}
          aria-hidden={decorative ? 'true' : undefined}
          onError={() => setBroken(true)}
          draggable="false"
        />
      </span>
    );
  }

  if (src.source === 'custom' && src.dataUrl) {
    return (
      <span className={cls} style={{ width: size, height: size, '--st': st.color }} data-motion={mode} data-status={ag.status || 'idle'}>
        <img className="av-img" src={src.dataUrl} alt={decorative ? '' : ag.name + ' 头像'} aria-hidden={decorative ? 'true' : undefined} />
      </span>
    );
  }

  if (!preset && !ag.look) {
    return (
      <span className={cls} style={{ width: size, height: size, '--st': st.color }} data-motion={mode} data-status={ag.status || 'idle'}>
        <span className="av-init" aria-hidden="true">{(ag.name || '?').slice(0, 1)}</span>
      </span>
    );
  }

  return (
    <span className={cls} style={avVars} data-motion={mode} data-status={ag.status || 'idle'}>
      <svg
        viewBox="0 0 40 40"
        width={size}
        height={size}
        role={decorative ? 'presentation' : 'img'}
        aria-label={decorative ? undefined : ag.name + ' 头像'}
        aria-hidden={decorative ? 'true' : undefined}
        focusable="false"
      >
        <defs>
          {/* one crop, one light direction, one neutral gray ground for all of them */}
          <linearGradient id={'abg-' + uid} x1="0.15" y1="0" x2="0.6" y2="1">
            <stop offset="0" stopColor="#F5F7FA" />
            <stop offset="1" stopColor="#DCE1E8" />
          </linearGradient>
          <clipPath id={'acp-' + uid}>
            <rect width="40" height="40" rx="20" />
          </clipPath>
        </defs>
        <g clipPath={'url(#acp-' + uid + ')'}>
          <rect width="40" height="40" fill={'url(#abg-' + uid + ')'} />
          <g>
            <path className="av-shoulder" d="M5 41c0-8 6.7-13 15-13s15 5 15 13z" fill={a.shirt} />
            <path className="av-shoulder" d="M5 41c0-8 6.7-13 15-13s15 5 15 13z" fill="#0F1729" opacity="0.07" />
          </g>
          <path d="M17.2 24.8h5.6v6.4h-5.6z" fill={a.skin} />
          <path d="M17.2 26.4c1.7 1.3 3.9 1.3 5.6 0v2.4c-1.7 1.3-3.9 1.3-5.6 0z" fill="#0F1729" opacity="0.08" />
          {/* the head is the only part that bobs; the neck and shirt hold still */}
            <g className="av-head">
          <ellipse cx="20" cy="19" rx="7.2" ry="8" fill={a.skin} />
          <ellipse cx="12.9" cy="19.6" rx="1.5" ry="2" fill={a.skin} />
          <ellipse cx="27.1" cy="19.6" rx="1.5" ry="2" fill={a.skin} />

          {a.hairStyle === 'bun' ? <circle cx="20" cy="7.6" r="2.6" fill={a.hair} /> : null}
          {a.hairStyle === 'curly' ? (
            <g fill={a.hair}>
              <circle cx="14.4" cy="14.2" r="2.6" />
              <circle cx="19" cy="12.2" r="2.9" />
              <circle cx="24" cy="13.4" r="2.7" />
              <circle cx="26.6" cy="16.4" r="2.1" />
            </g>
          ) : null}
          {a.hairStyle === 'cap' ? (
            <g fill={a.hair}>
              <path d="M12.2 14.6c0-3.7 3.5-6 7.8-6s7.8 2.3 7.8 6z" />
              <rect x="22.6" y="13.2" width="8.4" height="1.5" rx="0.75" />
            </g>
          ) : (
            <path
              d="M12.7 18.3c-.7-6 3-9.7 7.3-9.7s8 3.7 7.3 9.7c-.9-3.3-2.1-4.7-7.3-4.7s-6.4 1.4-7.3 4.7z"
              fill={a.hair}
            />
          )}

          <g className="av-gaze">
            <circle className="av-open" cx="17.3" cy="19.2" r="0.9" fill="#3B4252" />
            <circle className="av-open" cx="22.7" cy="19.2" r="0.9" fill="#3B4252" />
          </g>
          {/* the closed lid is a drawn line, not a squashed dot: it survives at 26px */}
          <g className="av-shut" stroke="#3B4252" strokeWidth="0.95" strokeLinecap="round" fill="none">
            <path d="M16.4 19.4c.6.55 1.2.55 1.8 0" />
            <path d="M21.8 19.4c.6.55 1.2.55 1.8 0" />
          </g>
          <path d="M18.5 22.5c.9.7 2.1.7 3 0" stroke="#A9734F" strokeWidth="0.9" fill="none" strokeLinecap="round" />

          {a.glasses ? (
            <g stroke="#2B3240" strokeWidth="0.85" fill="none">
              <rect x="14.1" y="17.1" width="5.3" height="4.1" rx="1.5" />
              <rect x="20.6" y="17.1" width="5.3" height="4.1" rx="1.5" />
              <path d="M19.4 19.1h1.2" />
            </g>
          ) : null}
            </g>
        </g>
      </svg>
    </span>
  );
}

/* ------------------------------------------------------------------ *
 * avatar zoom — one dialog, a mouse shortcut and a keyboard entrance
 * ------------------------------------------------------------------ */

/* A double click is mouse-only, so it is the shortcut and not the only door: the
   drawer also carries a focusable 放大 button. A module store keeps the callback
   out of four prop layers (stream → message, board → card → drawer). */
let ZOOM_SUBS = [];

function openAvatarZoom(agent, trigger) {
  if (!agent) return;
  ZOOM_SUBS.forEach((fn) => fn({ agent, trigger: trigger || null }));
}

function AvatarZoom({ agent, children }) {
  return (
    <span
      className="avz"
      title="双击放大立绘"
      onDoubleClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        openAvatarZoom(agent, e.currentTarget);
      }}
    >
      {children}
    </span>
  );
}

/* Which character is this seat actually showing? The cast seat is the source of
   truth; an explicit illus avatar overrides it. */
function modelOf(agent) {
  const seat = String(agent.id).split('-')[0];
  const id = (agent.avatar && agent.avatar.illusId) || CAST[seat];
  return ILLUS_INDEX[id] || null;
}

function ZoomDialog({ agent, status, progress, onClose }) {
  const closeRef = useRef(null);
  const rootRef = useRef(null);
  const model = modelOf(agent);
  const st = STATUS[status] || STATUS.idle;

  useEffect(() => {
    if (closeRef.current) closeRef.current.focus();
  }, [agent.id]);

  /* Capture phase so escape closes only the top layer: the board and the drawer
     both listen for escape on the window. */
  useEffect(() => {
    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
        return;
      }
      if (e.key !== 'Tab') return;
      const f = rootRef.current ? rootRef.current.querySelectorAll('button') : [];
      if (!f.length) return;
      const first = f[0];
      const last = f[f.length - 1];
      if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      } else if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onClose]);

  return (
    <div className="zscrim" onClick={onClose} aria-hidden="true">
      <div
        className="zbox"
        role="dialog"
        aria-modal="true"
        aria-labelledby="z-title"
        ref={rootRef}
        onClick={(e) => e.stopPropagation()}
      >
        <header className="z-head">
          <div className="z-title-wrap">
            <h3 className="z-title" id="z-title">{agent.name || agent.id}</h3>
            <p className="z-sub">{agent.id !== agent.name ? agent.id + ' · ' : ''}{agent.role}</p>
          </div>
          <button type="button" className="z-close" onClick={onClose} ref={closeRef} aria-label="关闭放大视图">✕</button>
        </header>

        {/* The figure is the subject here, so it gets the whole stage and no
            animation: a viewer that bobs is harder to look at, not livelier. */}
        <div className="z-stage">
          <AgentAvatar agent={agent} size={252} motion="off" />
        </div>

        <dl className="z-meta">
          <div className="z-row"><dt>模型</dt><dd>{model ? model.label + ' · 拟人（非官方）' : '程序化头像'}</dd></div>
          <div className="z-row">
            <dt>状态</dt>
            <dd><i className="z-dot" style={{ background: st.color }} aria-hidden="true" />{st.label}</dd>
          </div>
          <div className="z-row"><dt>进度</dt><dd>{Math.round(progress || 0)}%</dd></div>
        </dl>

        <p className="z-foot">双击任意头像放大 · <kbd>esc</kbd> 关闭</p>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ *
 * primitives
 * ------------------------------------------------------------------ */

function CheckBox({ state }) {
  return (
    <span className="cbox" data-check={state} aria-hidden="true">
      {state === 'done' ? (
        <svg viewBox="0 0 10 10" width="8" height="8">
          <path d="M1.6 5.2 4 7.5 8.4 2.6" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      ) : null}
      {state === 'current' ? <i /> : null}
    </span>
  );
}

/* ------------------------------------------------------------------ *
 * message blocks
 * ------------------------------------------------------------------ */

function Checklist({ items }) {
  return (
    <ul className="checklist">
      {items.map((t, i) => (
        <li className="check-row" key={i} data-check={t.check}>
          <CheckBox state={t.check} />
          <span className="check-label">{t.label}</span>
          <span className="check-own">{t.owner}</span>
        </li>
      ))}
    </ul>
  );
}

function CodeBlock({ block }) {
  return (
    <div className="code">
      <div className="code-head">
        <span className="code-file">{block.file}</span>
        <span className="code-lang">{block.lang}</span>
      </div>
      <pre className="code-body">
        {block.lines.map((l, i) => (
          <span className="cl" key={i} data-k={l.k}>
            <span className="ln">{l.n}</span>
            <span className="sign">{l.k === 'add' ? '+' : l.k === 'del' ? '−' : ' '}</span>
            <span className="src">{l.code}</span>
          </span>
        ))}
      </pre>
    </div>
  );
}

function TerminalBlock({ block }) {
  return (
    <div className="term">
      <div className="term-head">
        <span className="term-cmd">pnpm vitest run sync/</span>
        <span className="term-exit">{block.exit}</span>
      </div>
      <div className="term-body">
        {block.lines.map((l, i) => (
          <span className="tl" key={i} data-k={l.k}>{l.code}</span>
        ))}
      </div>
    </div>
  );
}

function ToolBlock({ block }) {
  return (
    <div className="tool">
      <span className="tool-glyph" aria-hidden="true">▸</span>
      <span className="tool-name">{block.name}</span>
      <span className="tool-args">{block.args}</span>
      <span className="tool-res" data-ok={block.ok ? 'true' : 'false'}>{block.result}</span>
    </div>
  );
}

/* A recruit is a decision, not a notification: it stays actionable until it is
   approved or rejected. */
function RecruitCard({ block, onDecide }) {
  const pending = block.decision === 'pending';
  const label = pending ? '待批准' : block.decision === 'approved' ? '已批准' : '已拒绝';
  return (
    <div className="rcruit" data-decision={block.decision}>
      <div className="rc-top">
        <span className="rc-glyph" aria-hidden="true">+</span>
        <span className="rc-id">{block.agentId}</span>
        <span className="rc-role">{block.role}</span>
        <span className="rc-chip" data-decision={block.decision}>{label}</span>
      </div>
      <p className="rc-reason">
        触发 <code>{block.reason}</code> · 挂载在 {block.hostName} 下
      </p>
      {pending ? (
        <div className="rc-act">
          <button type="button" className="btn-primary btn-xs" onClick={() => onDecide(true)}>批准入场</button>
          <button type="button" className="btn-ghost btn-xs" onClick={() => onDecide(false)}>拒绝</button>
        </div>
      ) : null}
    </div>
  );
}

function RecordLine({ block, onUndo }) {
  return (
    <div className="record">
      <span className="record-kind" data-kind={block.kind}>{block.kind}</span>
      <span className="record-text">{block.text}</span>
      {block.undoable && !block.undone ? (
        <button type="button" className="record-undo" onClick={() => onUndo(block)}>撤销</button>
      ) : null}
      {block.undone ? <span className="record-done">已撤销</span> : null}
    </div>
  );
}

function Block({ block, onDecide, onUndo }) {
  if (block.type === 'checklist') return <Checklist items={block.items} />;
  if (block.type === 'code') return <CodeBlock block={block} />;
  if (block.type === 'term') return <TerminalBlock block={block} />;
  if (block.type === 'tool') return <ToolBlock block={block} />;
  if (block.type === 'recruit') return <RecruitCard block={block} onDecide={(ok) => onDecide(block.agentId, ok)} />;
  if (block.type === 'record') return <RecordLine block={block} onUndo={onUndo} />;
  if (block.type === 'note') return <p className="note" data-tone={block.tone}>{block.text}</p>;
  return null;
}

function MessageRow({ msg, agents, target, onPick, motion, onDecide, onUndo }) {
  const agent = agents[msg.agent] || { id: 'you', name: 'You', role: '操作者', status: 'idle', look: PRESETS[5] };
  const st = STATUS[agent.status] || STATUS.idle;
  const flagged = agent.status === 'blocked';
  return (
    <article className="msg" data-target={target ? 'true' : 'false'} data-agent={msg.agent}>
      {agents[msg.agent] ? (
        <AvatarZoom agent={agent}>
          <AgentAvatar agent={agent} size={26} ring={msg.agent !== 'you'} motion={motion} />
        </AvatarZoom>
      ) : (
        <AgentAvatar agent={agent} size={26} ring={msg.agent !== 'you'} motion={motion} />
      )}
      <div className="msg-body">
        <header className="msg-head">
          {agents[msg.agent] ? (
            <button
              type="button"
              className="msg-name"
              onClick={() => onPick(msg.agent)}
              aria-label={'在任务流板聚焦 ' + agents[msg.agent].name}
            >
              {agents[msg.agent].name}
            </button>
          ) : (
            <span className="msg-name msg-name-static">{msg.agent === 'you' ? 'You' : msg.agent}</span>
          )}
          <span className="msg-role">{agent.role || '操作者'}</span>
          {flagged ? <span className="msg-flag" style={{ color: st.ink, background: st.soft }}>阻塞</span> : null}
          <time className="msg-time" dateTime={'2026-12-05T' + msg.time + ':00'}>{msg.time}</time>
        </header>
        {msg.text ? <p className="msg-text">{msg.text}</p> : null}
        {msg.blocks && msg.blocks.length ? (
          <div className="msg-blocks">
            {msg.blocks.map((b, i) => <Block key={i} block={b} onDecide={onDecide} onUndo={onUndo} />)}
          </div>
        ) : null}
      </div>
    </article>
  );
}

/* ------------------------------------------------------------------ *
 * left column
 * ------------------------------------------------------------------ */

function ChatColumn({ messages, agents, activeIds, selected, onPick, onClear, filter, setFilter, onSend, focusTarget, motion, onDecide, onUndo }) {
  const streamRef = useRef(null);
  const [draft, setDraft] = useState('');

  /* 阻塞项 is a live status filter; 待批准 is a lifecycle filter. Keeping them
     apart stops a pending hire from masquerading as a blocker. */
  const visible = useMemo(() => {
    if (filter === 'blocked') {
      return messages.filter((m) => {
        const a = agents[m.agent];
        const hasBlocked = (m.blocks || []).some((b) => b.tone === 'blocked');
        return (a && a.status === 'blocked') || hasBlocked;
      });
    }
    if (filter === 'pending') {
      return messages.filter((m) => {
        const a = agents[m.agent];
        return (a && a.state === 'pending') || (m.blocks || []).some((b) => b.type === 'recruit' && b.decision === 'pending');
      });
    }
    return messages;
  }, [messages, filter, agents]);

  useEffect(() => {
    const el = streamRef.current;
    if (!el || focusTarget === 'none') return;
    if (focusTarget === 'latest') {
      el.scrollTop = el.scrollHeight;
      return;
    }
    const matches = el.querySelectorAll('[data-agent="' + focusTarget + '"]');
    const node = matches[matches.length - 1];
    if (node) el.scrollTo({ top: Math.max(0, node.offsetTop - 14), behavior: 'smooth' });
  }, [focusTarget, messages.length]);

  const submit = (e) => {
    e.preventDefault();
    const text = draft.trim();
    if (!text) return;
    onSend(text);
    setDraft('');
  };

  const focusAgent = selected ? agents[selected] : null;
  const liveIds = activeIds.filter((id) => agents[id]);
  const running = liveIds.filter((id) => agents[id].status === 'working' || agents[id].status === 'thinking').length;
  const stuck = liveIds.filter((id) => agents[id].status === 'blocked').length;
  const awaiting = Object.values(agents).filter((a) => a.state === 'pending').length;
  const emptyNote = filter === 'pending'
    ? '当前没有待批准的招募。复杂任务触发判定后会出现在这里。'
    : filter === 'blocked'
      ? '当前没有阻塞项 —— 所有轨都在推进。'
      : '还没有消息。';

  return (
    <section className="chat" aria-label="协作会话">
      <header className="stream-head">
        <div className="stream-title-wrap">
          <h2 className="stream-title">批量写入路径重构</h2>
          <p className="stream-meta">{liveIds.length + awaiting} agents · {running} 执行中 · {stuck} 阻塞</p>
        </div>
        {focusAgent ? (
          <span className="focus-chip">
            聚焦 {focusAgent.short}
            <button type="button" onClick={onClear} aria-label="取消聚焦">✕</button>
          </span>
        ) : null}
        <div className="seg" role="group" aria-label="筛选消息">
          <button type="button" onClick={() => setFilter('all')} aria-pressed={filter === 'all'}>全部</button>
          <button type="button" onClick={() => setFilter('blocked')} aria-pressed={filter === 'blocked'}>阻塞项</button>
          <button type="button" onClick={() => setFilter('pending')} aria-pressed={filter === 'pending'}>
            待批准{awaiting ? ' ' + awaiting : ''}
          </button>
        </div>
      </header>

      <div className="stream" ref={streamRef} role="log" aria-live="polite" aria-label="消息流">
        {visible.length === 0 ? <p className="empty-note">{emptyNote}</p> : null}
        {visible.map((m) => (
          <MessageRow
            key={m.id}
            msg={m}
            agents={agents}
            target={selected && m.agent === selected}
            onPick={onPick}
            motion={motion}
            onDecide={onDecide}
            onUndo={onUndo}
          />
        ))}
      </div>

      <form className="composer" onSubmit={submit}>
        <div className="composer-box">
          <label className="sr-only" htmlFor="composer-input">给协作面板发送指令</label>
          <textarea
            id="composer-input"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) submit(e);
            }}
            rows={2}
            placeholder="给 Director 下指令，或直接 @coder 改一段实现…"
          />
          <div className="composer-row">
            <span className="composer-hint">⏎ 发送 · ⇧⏎ 换行</span>
            <button type="submit" className="btn-send" disabled={!draft.trim()}>发送</button>
          </div>
        </div>
      </form>
    </section>
  );
}

/* ------------------------------------------------------------------ *
 * right column — task flow board
 * ------------------------------------------------------------------ */

function NodeCard({ agent, agents, status, progress, log, selected, motion, onSelect, onHover, hitRef, tasks, time, caps, gate }) {
  const st = STATUS[status] || STATUS.idle;
  const pct = Math.max(0, Math.min(100, Math.round(progress)));
  /* The avatar is the one place where click and double click compete: a single
     click still opens the card, but it waits 180ms so a second click can cancel
     it and open the zoom instead of opening then closing the drawer. */
  const zoomTimer = useRef(null);
  useEffect(() => () => { if (zoomTimer.current) clearTimeout(zoomTimer.current); }, []);
  const isDir = agent.id === 'director' && agent.seed;
  const pending = agent.state === 'pending';
  const next = NEXT_UP[agent.id];
  const nextAgent = next ? agents[next.to] : null;
  const tracks = Object.values(agents).filter((a) => a.parent === 'director' && !isGone(a) && a.state !== 'pending').length;

  /* A number on a card has to say what it measures. The Director card carries the
     delivery list, so its meter counts closed deliverables instead of a mood. */
  const total = tasks ? tasks.length : 0;
  const doneTasks = tasks ? tasks.filter((t) => t.done).length : 0;
  const pctText = pending ? '—' : isDir ? '清单 ' + doneTasks + '/' + total : '进度 ' + pct + '%';

  let hop = null;
  if (isDir) hop = 'fan-out · ' + tracks + ' tracks';
  else if (next && nextAgent) hop = '→ ' + nextAgent.short + ' · ' + next.label;
  else if (agent.scope) hop = '↳ ' + agent.scope;

  /* The card carries the size of the surface, not the contents: S2 · M1 is enough
     to read a seat's range at a glance, and it drops the moment a grant is
     revoked — that count is the visible proof the drawer toggle did something. */
  const capList = caps || [];
  const capStates = capList.map((c) => capStateOf(agent, c, gate));
  const skillsOn = capList.filter((c, i) => c.kind === 'skill' && capStates[i].key === 'on').length;
  const mcpOn = capList.filter((c, i) => c.kind === 'mcp' && capStates[i].key === 'on').length;
  const capGated = capStates.some((s) => s.key === 'gated');
  const capTally = pending || (!skillsOn && !mcpOn) ? '' : 'S' + skillsOn + ' M' + mcpOn;
  const capAria = skillsOn + ' 个 skill 已授权 · ' + mcpOn + ' 个 MCP 已连接' + (capGated ? ' · 有 1 项等 gate' : '');

  return (
    <button
      type="button"
      className="node"
      data-variant={isDir ? 'director' : 'worker'}
      data-pending={pending ? 'true' : 'false'}
      data-selected={selected ? 'true' : 'false'}
      data-node={agent.id}
      ref={hitRef}
      onClick={() => onSelect(agent.id)}
      onMouseEnter={() => onHover(agent.id)}
      onMouseLeave={() => onHover(null)}
      onFocus={() => onHover(agent.id)}
      onBlur={() => onHover(null)}
      aria-label={agent.id + ' · ' + agent.role + ' · ' + (pending ? '待批准，未入场' : st.label + ' · ' + pctText)}
    >
      <span
          className="node-av avz"
          title="双击放大立绘"
          onClick={(e) => {
            e.stopPropagation();
            if (zoomTimer.current) clearTimeout(zoomTimer.current);
            zoomTimer.current = setTimeout(() => {
              zoomTimer.current = null;
              onSelect(agent.id);
            }, 180);
          }}
          onDoubleClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            if (zoomTimer.current) {
              clearTimeout(zoomTimer.current);
              zoomTimer.current = null;
            }
            openAvatarZoom(agent, e.currentTarget);
          }}
        >
        <AgentAvatar agent={agent} size={isDir ? 40 : 36} ring motion={motion} decorative />
        {pending ? null : <i className="node-dot" style={{ background: st.color }} aria-hidden="true" />}
      </span>
      <span className="node-text">
        <span className="node-line">
          <span className="node-name">{agent.seed ? agent.name : agent.id}</span>
          {pending ? <span className="node-chip">待批准</span> : null}
          {agent.recalls > 0 ? <span className="node-chip" data-tone="recall">已召回</span> : null}
        </span>
        <span className="node-sub">
          <span className="node-role">{agent.role}</span>
          {capTally ? <span className="node-caps" data-warn={capGated ? 'true' : 'false'} aria-label={capAria}>{capTally}</span> : null}
        </span>
        <span className="node-log">{pending ? '等待批准后入场 · ' + agent.recruitReason : log}</span>
      </span>
      <span className="node-meta">
        {pending ? (
          <span className="node-pct node-pct-none">—</span>
        ) : (
          <>
            <span className="node-pct" data-wide={isDir ? 'true' : 'false'}>{pctText}</span>
            <span className="meter" aria-hidden="true">
              <i className="meter-fill" style={{ width: pct + '%', background: st.color }} />
            </span>
          </>
        )}
        <span className="node-status" style={{ color: pending ? '#8A4008' : st.ink }}>
          {pending ? 'Pending' : st.label}
        </span>
      </span>
      {hop ? <span className="hop">{hop}{time ? <span className="hop-time">{time}</span> : null}</span> : null}
      {isDir ? (
        <span className="dir-grid">
          {(tasks || []).map((t) => (
            <span className="dir-task" key={t.key} data-check={t.done ? 'done' : t.active ? 'current' : 'todo'}>
              <i className="dir-glyph" data-state={t.done ? 'done' : t.active ? 'now' : 'todo'} aria-hidden="true" />
              <span className="dir-task-label">{t.label}</span>
            </span>
          ))}
        </span>
      ) : null}
    </button>
  );
}

/* The lane ends in a gate, not in empty space. Every condition is derived, the
   blocking owner is named, and the only enabled action is the one that is actually
   possible. Deliberately still: a gate that pulses reads as a status light, and
   this is a decision. */
function GateCard({ gate, onRelease, onFix }) {
  const tone = gate.state;
  const label = { open: '已放行', ready: '可放行', blocked: '阻塞', hold: '待裁决' }[tone];
  const note =
    tone === 'blocked'
      ? '阻塞于 ' + gate.blockedBy + ' · ' + gate.failed + ' 条未达'
      : tone === 'ready'
        ? '三条件满足，可放行 10% 灰度'
        : tone === 'open'
          ? '已放行 10% 灰度 · Ops 接管'
          : '等待子节点回报 · ' + gate.ok + '/' + gate.total;
  const releasable = tone === 'ready';
  return (
    <div className="gate-slot">
      <div className="gate" data-state={tone} role="group" aria-label={'Gate · 灰度准入 · ' + label}>
        <div className="gate-head">
          <span className="gate-glyph" aria-hidden="true">⊘</span>
          <span className="gate-title">Gate · 灰度准入</span>
          <span className="gate-chip" data-state={tone}>{label}</span>
        </div>
        <div className="gate-conds">
          {gate.conds.map((c) => (
            <span className="gate-cond" key={c.key} data-state={c.state}>
              <i className="gate-cond-dot" aria-hidden="true" />
              <span className="gate-cond-label">{c.label}</span>
              <span className="gate-cond-val">{c.value}</span>
            </span>
          ))}
        </div>
        <div className="gate-foot">
          <span className="gate-note" data-state={tone}>{note}</span>
          <span className="gate-act">
            {gate.failed ? (
              <button type="button" className="gate-go" onClick={() => onFix(gate.blockedBy)}>
                解除阻塞
              </button>
            ) : (
              <button
                type="button"
                className="gate-go"
                onClick={onRelease}
                disabled={!releasable}
                title={releasable ? '放行 10% 灰度，Ops 接管' : tone === 'open' ? '已放行' : '三条件未满足'}
              >
                {tone === 'open' ? '已放行' : '放行 10% 灰度'}
              </button>
            )}
          </span>
        </div>
      </div>
    </div>
  );
}

function ArchivedRow({ agent, hitRef, onSelect }) {
  return (
    <button
      type="button"
      className="arow"
      data-node={agent.id}
      ref={hitRef}
      onClick={() => onSelect(agent.id)}
      aria-label={agent.id + ' 已归队，完成 ' + agent.doneCount + ' 项，打开详情抽屉'}
    >
      <span className="arow-dash" aria-hidden="true" />
      <span className="arow-name">{agent.id}</span>
      <span className="arow-meta">已归队 · {agent.doneCount} 项</span>
      {agent.state === 'released' ? <span className="arow-tag">名额已释放</span> : null}
      <span className="arow-go" aria-hidden="true">详情</span>
    </button>
  );
}

function RecruitBar({ policy, setPolicy, host, canRecruit, blockReason, onRecruit, onFreeQuota, occupied, hasFreed }) {
  return (
    <div className="recruit-bar">
      <span className="rb-sig">招募策略</span>
      <span className="rb-occ" aria-label={'全局占用 ' + occupied + ' / ' + LIMITS.global}>{occupied}/{LIMITS.global}</span>
      <div className="seg seg-xs" role="group" aria-label="招募策略">
        {['ask', 'auto', 'off'].map((k) => (
          <button key={k} type="button" aria-pressed={policy === k} onClick={() => setPolicy(k)}>{k}</button>
        ))}
      </div>
      <button
        type="button"
        className="rb-go"
        onClick={onRecruit}
        disabled={!canRecruit}
        title={blockReason || '挂载在 ' + (host ? host.name : '—') + ' 下'}
        aria-label={blockReason || '招募助手，挂载在 ' + (host ? host.name : '—') + ' 下'}
      >
        {policy === 'ask' ? '触发招募判定' : '招募助手'}
      </button>
      {blockReason ? (
        <span className="rb-note">
          {blockReason}
          {hasFreed ? <button type="button" className="rb-free" onClick={onFreeQuota}>释放名额</button> : null}
        </span>
      ) : null}
    </div>
  );
}

function AvatarPicker({ agent, onAvatar, onChange, motionMode, setMotionMode }) {
  const [err, setErr] = useState('');
  const src = agent.avatar || { source: 'procedural' };
  const MAX = 1024 * 1024;

  const onFile = (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    if (!/^image\//.test(file.type)) {
      setErr('只接受图片文件');
      return;
    }
    if (file.size > MAX) {
      setErr('图片超过 1MB');
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      setErr('');
      onAvatar({ source: 'custom', dataUrl: String(reader.result) });
    };
    reader.onerror = () => setErr('读取失败，请重试');
    reader.readAsDataURL(file);
  };

  return (
    <div className="picker" role="group" aria-label="替换头像">
      <div className="pk-head">
        <span>模型立绘</span>
        <span className="pk-note">全身 · 非官方拟人 · 15</span>
      </div>
      <div className="pk-grid">
        {ILLUS.map((p) => (
          <button
            key={p.id}
            type="button"
            className="pk-item"
            aria-pressed={src.source === 'illus' && src.illusId === p.id}
            title={p.label + ' · ' + p.hue}
            aria-label={'使用 ' + p.label + ' 立绘'}
            onClick={() => { setErr(''); onAvatar({ source: 'illus', illusId: p.id }); }}
          >
            <AgentAvatar agent={{ ...agent, avatar: { source: 'illus', illusId: p.id } }} size={42} decorative motion="off" />
            <span className="pk-name">{p.label}</span>
          </button>
        ))}
      </div>
      <div className="pk-row">
        <label className="pk-upload">
          上传图片
          <input type="file" accept="image/*" onChange={onFile} />
        </label>
        <button type="button" className="pk-reset" onClick={() => { setErr(''); onAvatar({ source: 'procedural' }); }}>
          恢复默认
        </button>
        <button type="button" className="pk-reset" onClick={onChange} aria-label="收起头像设置">收起</button>
      </div>
      <p className="pk-hint">立绘等比完整显示 · 自传图 &lt;1MB · 仅本机内存，刷新即失</p>
      <div className="pk-motion">
        <span>全站动效</span>
        <div className="seg seg-xs" role="group" aria-label="头像动效">
          {['off', 'idle', 'scripted'].map((k) => (
            <button key={k} type="button" aria-pressed={motionMode === k} onClick={() => setMotionMode(k)}>{k}</button>
          ))}
        </div>
      </div>
      {err ? <p className="pk-err" role="alert">{err}</p> : null}
    </div>
  );
}

function AgentDrawer({ agent, agents, handoffs, status, progress, log, motion, onClose, onResolve, onReassign, onArchive, onRecall, onRelease, onDecide, onLocate, picker, onTogglePicker, onAvatar, motionMode, setMotionMode, tasks, onToggleTask, gate, caps, onCapGrant, onCapAttach, onCapDetach }) {
  const closeRef = useRef(null);
  const bodyRef = useRef(null);
  const st = STATUS[status] || STATUS.idle;
  const pct = Math.max(0, Math.min(100, Math.round(progress)));
  const parent = agent.parent ? agents[agent.parent] : null;
  const mine = handoffs.filter((h) => h.from === agent.id || h.to === agent.id);
  const pending = agent.state === 'pending';
  const archived = isGone(agent);
  /* The illustration carries the whole figure, so the drawer can afford height:
     56px is where a face is actually readable. */
  const avatarSize = 56;
  const isDirector = agent.id === 'director' && agent.seed;
  const list = tasks || [];
  const doneCount = list.filter((t) => t.done).length;

  /* Capabilities are declared per seat and granted per agent. The drawer is the
     only place they are edited, and every row derives its own state — a gated
     skill is locked by the gate, not by a checked flag somewhere else. */
  const capList = caps || defaultCaps(String(agent.id).split('-')[0]);
  const capRows = capList.map((c) => ({ cap: c, st: capStateOf(agent, c, gate) }));
  const skillRows = capRows.filter((r) => r.cap.kind === 'skill');
  const mcpRows = capRows.filter((r) => r.cap.kind === 'mcp');
  const capOnCount = capRows.filter((r) => r.st.key === 'on').length;
  const canEditCaps = !pending && !archived;
  const capPool = CAP_POOL.filter((p) => !capList.some((c) => c.id === p.id)).slice(0, 3);

  useEffect(() => {
    if (closeRef.current) closeRef.current.focus();
  }, [agent.id]);

  const trap = (e) => {
    if (e.key !== 'Tab') return;
    const root = bodyRef.current;
    if (!root) return;
    const f = root.querySelectorAll('button:not([disabled]), input, a[href], textarea');
    if (!f.length) return;
    const first = f[0];
    const last = f[f.length - 1];
    if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    } else if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    }
  };

  return (
    <aside
      className="drawer"
      role="dialog"
      aria-modal="true"
      aria-labelledby="dr-title"
      ref={bodyRef}
      onKeyDown={trap}
    >
      <header className="dr-head">
        <span
          className="dr-avatar-wrap avz"
          title="双击放大立绘"
          onDoubleClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            openAvatarZoom(agent, e.currentTarget);
          }}
        >
          <AgentAvatar agent={agent} size={avatarSize} ring motion={motion} />
          <button
            type="button"
            className="dr-av-btn"
            onClick={onTogglePicker}
            aria-expanded={picker}
            aria-label="替换头像"
            title="替换头像"
          >
            <svg viewBox="0 0 12 12" width="9" height="9" aria-hidden="true">
              <path d="M8.6 1.4 10.6 3.4 4.2 9.8 1.6 10.4 2.2 7.8z" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </button>
        </span>
        <div className="dr-title-wrap">
          <h3 className="dr-title" id="dr-title">{agent.id}</h3>
          <p className="dr-sub">{agent.role}{agent.state !== 'active' ? ' · ' + agent.state : ''}</p>
        </div>
                {/* Keyboard door to the zoom: a double click is a mouse-only shortcut,
            and this button is what makes the viewer reachable without one. */}
        <button
          type="button"
          className="dr-close dr-zoom"
          onClick={(e) => openAvatarZoom(agent, e.currentTarget)}
          aria-label="放大立绘"
          title="放大立绘"
        >
          <svg viewBox="0 0 12 12" width="11" height="11" aria-hidden="true" focusable="false">
            <circle cx="5" cy="5" r="3.4" fill="none" stroke="currentColor" strokeWidth="1.15" />
            <path d="M7.7 7.7 10.4 10.4" stroke="currentColor" strokeWidth="1.15" strokeLinecap="round" />
          </svg>
        </button>
        <button type="button" className="dr-close" onClick={onClose} ref={closeRef} aria-label="关闭详情">✕</button>
      </header>

      {picker ? (
        <AvatarPicker
          agent={agent}
          onAvatar={onAvatar}
          onChange={() => onTogglePicker()}
          motionMode={motionMode}
          setMotionMode={setMotionMode}
        />
      ) : null}

      <div className="dr-body">
        <div className="dr-grid">
          <div className="dr-row">
            <span className="dr-k">Status</span>
            <span className="dr-v">{pending ? '待批准' : agent.state === 'archived' ? '已归队' : agent.state === 'released' ? '名额已释放' : st.label}</span>
          </div>
          <div className="dr-row">
            <span className="dr-k">Progress</span>
            <span className="dr-v">
              <span className="meter meter-wide" aria-hidden="true">
                <i className="meter-fill" style={{ width: pct + '%', background: st.color }} />
              </span>
              <span className="dr-pct">{pct}%</span>
            </span>
          </div>
          <div className="dr-row">
            <span className="dr-k">挂载</span>
            <span className="dr-v mono">{parent ? parent.id + ' · depth ' + agent.depth : 'root'}</span>
          </div>
          <div className="dr-row">
            <span className="dr-k">任务</span>
            <span className="dr-v">{agent.task}</span>
          </div>
        </div>

        <div className="dr-section">
          <p className="dr-label">血缘</p>
          <p className="dr-lineage">
            {agent.seed
              ? (parent ? '初始成员 · 由 Director 分发' : '根节点 · 任务拆解与分发')
              : (parent ? parent.name : '—') + ' 招募 · ' + (agent.recruitedAt || '—') + ' · 原因 ' + (agent.recruitReason || '—')}
          </p>
          {agent.recalls > 0 ? <p className="dr-lineage">已召回 {agent.recalls} 次 · 复用历史上下文</p> : null}
        </div>

        <div className="dr-section">
          <p className="dr-label">当前日志</p>
          <p className="dr-log">{pending ? 'pending · 等待批准' : log}</p>
      </div>

        <div className="dr-section">
          <p className="dr-label cap-label">能力 · {capOnCount}/{capRows.length} 生效</p>
        <div className="cap-groups">
          {[
            { key: 'skill', title: 'Skills · 本地工具授权', rows: skillRows, glyph: '⚡' },
            { key: 'mcp', title: 'MCP · 外部服务连接', rows: mcpRows, glyph: '⛓' },
          ].map((g) => (
            <div className="cap-group" key={g.key}>
              <p className="cap-group-label">{g.title}</p>
              {g.rows.length ? (
                <ul className="cap-list">
                  {g.rows.map(({ cap, st }) => {
                    const locked = st.key === 'gated' || st.key === 'pending' || st.key === 'suspended';
                    const on = st.key === 'on';
                    return (
                      <li className="cap" key={cap.id} data-state={st.key} data-kind={cap.kind}>
                        <span className="cap-glyph" aria-hidden="true">{g.glyph}</span>
                        <span className="cap-main">
                          <span className="cap-id">{cap.id}</span>
                          <span className="cap-sub">{cap.scope}{cap.transport ? ' · ' + cap.transport : ''}{cap.requires === 'gate' ? ' · 受 gate 约束' : ''}</span>
                        </span>
                        <span className="cap-calls">{cap.calls ? cap.calls + ' 次' : '新接入'}</span>
                        <button
                          type="button"
                          className="cap-btn"
                          aria-pressed={on}
                          disabled={locked || !canEditCaps}
                          title={st.key === 'gated' ? '等 gate 放行后可用' : st.key === 'pending' ? '待批准后生效' : st.key === 'suspended' ? '已归队，能力挂起' : on ? '撤销该授权' : '授予该能力'}
                          onClick={() => onCapGrant(agent.id, cap.id, !on)}
                        >
                          {locked ? st.label : on ? '撤销' : '授权'}
                        </button>
                        {cap.attached && canEditCaps ? (
                          <button type="button" className="cap-x" aria-label={'移除 ' + cap.id} onClick={() => onCapDetach(agent.id, cap.id)}>✕</button>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
              ) : (
                <p className="cap-empty">未接入 · 从下方可接入列表选一项</p>
              )}
            </div>
          ))}
        </div>
        {canEditCaps && capPool.length ? (
          <div className="cap-pool">
            <p className="cap-group-label">可接入</p>
            <div className="cap-chips">
              {capPool.map((p) => (
                <button type="button" className="cap-chip" key={p.id} onClick={() => onCapAttach(agent.id, p)}>
                  + {p.id}
                  <span className="cap-chip-kind">{p.kind}</span>
                </button>
              ))}
            </div>
          </div>
        ) : null}
      </div>

      {isDirector && list.length ? (
          <div className="dr-section">
            <p className="dr-label">交付清单 · {doneCount}/{list.length}</p>
            <ul className="dr-tasks">
              {list.map((t) => {
                const locked = !!t.gated && (!gate || gate.state !== 'open');
                return (
                  <li className="dr-task" key={t.key} data-check={t.done ? 'done' : t.active ? 'current' : 'todo'}>
                    <label className="dr-task-box">
                      <input
                        type="checkbox"
                        checked={!!t.done}
                        disabled={locked}
                        onChange={() => onToggleTask(t.key)}
                      />
                      <span className="dr-task-label">{t.label}</span>
                    </label>
                    <span className="dr-task-own">{t.owner}</span>
                    {locked ? <span className="dr-task-lock" title="QA gate 未通过，灰度项不可交付">等 gate</span> : null}
                  </li>
                );
              })}
            </ul>
          </div>
        ) : null}

        <div className="dr-section">
          <p className="dr-label">交接关系 · {mine.length}</p>
          <ul className="dr-edges">
            {mine.length === 0 ? <li className="dr-empty">无交接边</li> : null}
            {mine.map((h) => (
              <li className="dr-edge" key={h.from + '-' + h.to}>
                <span className="dr-edge-path">{h.from} → {h.to}</span>
                <span className="dr-edge-label">{h.label}</span>
                <span className="dr-edge-state" data-state={h.state}>{h.state}</span>
              </li>
            ))}
          </ul>
        </div>
      </div>

      <footer className="dr-foot">
        {pending ? (
          <>
            <button type="button" className="btn-primary" onClick={() => onDecide(agent.id, true)}>批准入场</button>
            <button type="button" className="btn-ghost" onClick={() => onDecide(agent.id, false)}>拒绝</button>
          </>
        ) : archived ? (
          <>
            <button type="button" className="btn-primary" onClick={() => onRecall(agent.id)}>重新召回</button>
            {agent.state === 'archived' ? (
              <button type="button" className="btn-ghost" onClick={() => onRelease(agent.id)}>释放名额</button>
            ) : null}
            <button type="button" className="btn-ghost" onClick={() => onLocate(agent.id)}>定位会话</button>
          </>
        ) : status === 'blocked' ? (
          <>
            <button type="button" className="btn-primary" onClick={() => onResolve(agent.id)}>解除阻塞</button>
            <button type="button" className="btn-ghost" onClick={() => onReassign(agent.id)}>重新分配</button>
            {agent.seed ? null : <button type="button" className="btn-ghost" onClick={() => onArchive(agent.id)}>归队</button>}
          </>
        ) : (
          <>
            <button type="button" className="btn-primary" onClick={() => onLocate(agent.id)}>定位会话</button>
            {agent.seed ? null : <button type="button" className="btn-ghost" onClick={() => onArchive(agent.id)}>归队</button>}
          </>
        )}
      </footer>
    </aside>
  );
}

function TaskFlowBoard(props) {
  const {
    agents, selected, onSelect, onClose, statuses, logs, progress, handoffs, live, onToggleLive,
    motion, policy, setPolicy, complexity, over, host, canRecruit, blockReason, occupied, hasFreed,
    onRecruit, onFreeQuota, onResolve, onReassign, onArchive, onRecall, onRelease, onDecide, onLocate,
    picker, onTogglePicker, onAvatar, motionMode, setMotionMode,
    tasks, times, gate, onToggleTask, onReleaseGate,
    caps, onCapGrant, onCapAttach, onCapDetach,
  } = props;

  const hitRefs = useRef({});
  const order = useMemo(() => dfsOrder(agents), [agents]);
  const activeIds = order.filter((id) => agents[id].state === 'active');
  const archived = order.filter((id) => isGone(agents[id]));
  const director = agents.director;
  /* Same fallback as App: a seat that was never edited reads its declaration,
     so a freshly recruited node already owns a capability surface. */
  const capsFor = (id) => caps[id] || defaultCaps(String(id).split('-')[0]);

  const childIds = (pid) => order.filter((id) => agents[id].parent === pid && !isGone(agents[id]));

  const closeDrawer = () => {
    const el = selected ? hitRefs.current[selected] : null;
    onClose();
    if (el) el.focus();
  };

  useEffect(() => {
    const onKey = (e) => {
      if (e.key === 'Escape') {
        if (picker) { onTogglePicker(false); return; }
        if (selected) { closeDrawer(); }
        return;
      }
      const t = e.target;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
      if (selected) return;

      /* Board-level shortcuts. The pending seat is the only thing A/R can act on,
         and N is silent when the quota or the cap refuses the recruit. */
      const pend = order.map((id) => agents[id]).filter((a) => a.state === 'pending')[0];
      if (e.key === 'n' || e.key === 'N') {
        if (!canRecruit) return;
        e.preventDefault();
        onRecruit();
        return;
      }
      if ((e.key === 'a' || e.key === 'A') && pend) {
        e.preventDefault();
        onDecide(pend.id, true);
        return;
      }
      if ((e.key === 'r' || e.key === 'R') && pend) {
        e.preventDefault();
        onDecide(pend.id, false);
        return;
      }

      if (['ArrowDown', 'ArrowUp', 'Home', 'End'].indexOf(e.key) < 0) return;
      const nodes = activeIds;
      if (!nodes.length) return;
      const cur = t && t.getAttribute ? t.getAttribute('data-node') : null;
      let idx = nodes.indexOf(cur);
      if (e.key === 'ArrowDown') idx = idx < 0 ? 0 : Math.min(nodes.length - 1, idx + 1);
      else if (e.key === 'ArrowUp') idx = idx < 0 ? nodes.length - 1 : Math.max(0, idx - 1);
      else if (e.key === 'Home') idx = 0;
      else idx = nodes.length - 1;
      e.preventDefault();
      const el = hitRefs.current[nodes[idx]];
      if (el) el.focus();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  const renderNode = (id) => {
    const a = agents[id];
    const kids = childIds(id);
    return (
      <Fragment key={id}>
        <div className="slot" data-hot={props.hovered === id ? 'true' : 'false'}>
          <span className="tick" aria-hidden="true" />
          <span className="tap-label" aria-hidden="true">{a.seed ? INBOUND[id] : 'recruit'}</span>
          <NodeCard
            agent={a}
            agents={agents}
            status={statuses[id]}
            progress={progress[id]}
            log={logs[id]}
            selected={selected === id}
            motion={motion}
            onSelect={onSelect}
            onHover={props.onHover}
            hitRef={(el) => { hitRefs.current[id] = el; }}
            tasks={tasks}
            time={times[id]}
            caps={capsFor(id)}
            gate={gate}
          />
          {kids.length ? <span className="stem" aria-hidden="true" /> : null}
        </div>
        {kids.length ? <div className="kids">{kids.map(renderNode)}</div> : null}
      </Fragment>
    );
  };

  const tracks = Object.values(agents).filter((a) => a.parent === 'director' && !isGone(a) && a.state !== 'pending').length;
  const activeCount = activeIds.length;

  return (
    <section className="board" aria-label="任务流板">
      <header className="board-head">
        <div className="board-title-wrap">
          <h2 className="board-title">Task Flow</h2>
          <p className="board-meta">
            {order.length} nodes · {activeCount} active
            {archived.length ? ' · ' + archived.length + ' 归队' : ''}
          </p>
          <p className="board-sub" data-over={over ? 'true' : 'false'}>
            <i aria-hidden="true" />
            {complexity.files} files · {complexity.todos} todo · {complexity.fails} fail
            {over ? <b className="board-flag">超阈值</b> : null}
          </p>
        </div>
        <div className="legend" aria-label="状态图例">
          <span className="legend-item"><i style={{ background: STATUS.working.color }} />Working</span>
          <span className="legend-item"><i style={{ background: STATUS.blocked.color }} />Blocked</span>
          <span className="legend-item"><i style={{ background: STATUS.thinking.color }} />Thinking</span>
          <span className="legend-item"><i style={{ background: STATUS.idle.color }} />Idle</span>
        </div>

        <button type="button" className="sim" aria-pressed={live} onClick={onToggleLive}>
          <i aria-hidden="true" data-live={live ? 'true' : 'false'} />
          {live ? '实时' : '已暂停'}
        </button>
      </header>

      <div className="board-body">
        <RecruitBar
          policy={policy}
          setPolicy={setPolicy}
          complexity={complexity}
          over={over}
          host={host}
          canRecruit={canRecruit}
          blockReason={blockReason}
          onRecruit={onRecruit}
          onFreeQuota={onFreeQuota}
          occupied={occupied}
          hasFreed={hasFreed}
        />

        <div className="flow">
          <div className="slot slot-dir">
            <NodeCard
              agent={director}
              agents={agents}
              status={statuses.director}
              progress={progress.director}
              log={logs.director}
              selected={selected === 'director'}
              motion={motion}
              onSelect={onSelect}
              onHover={props.onHover}
              hitRef={(el) => { hitRefs.current.director = el; }}
              tasks={tasks}
              time={times.director}
              caps={capsFor('director')}
              gate={gate}
            />
          </div>

          <div className="bus">
            {childIds('director').map(renderNode)}
          </div>

          <GateCard gate={gate} onRelease={onReleaseGate} onFix={onResolve} />

          <p className="bus-end">
            <span className="bus-end-dot" aria-hidden="true" />
            {tracks} tracks · {handoffs.length} handoffs
          </p>

          {archived.length ? (
            <div className="archived-rows">
              <p className="archived-cap">回收池 · {archived.length} · 不占总线</p>
              {archived.map((id) => (
                <ArchivedRow
                  key={id}
                  agent={agents[id]}
                  hitRef={(el) => { hitRefs.current[id] = el; }}
                  onSelect={onSelect}
                />
              ))}
            </div>
          ) : null}
        </div>
      </div>

      <footer className="board-foot">
        <span className="foot-keys"><kbd>↑</kbd><kbd>↓</kbd> 节点 · <kbd>⏎</kbd> 打开 · <kbd>N</kbd> 招募 · <kbd>A</kbd>/<kbd>R</kbd> 批准拒绝 · <kbd>esc</kbd> 关闭</span>
        <span className="foot-meta">
          {handoffs.length} handoffs · 示例数据
        </span>
      </footer>

      {selected && agents[selected] ? (
        <>
          <div className="dr-scrim" onClick={closeDrawer} aria-hidden="true" />
          <AgentDrawer
            agent={agents[selected]}
            agents={agents}
            handoffs={handoffs}
            status={statuses[selected]}
            progress={progress[selected]}
            log={logs[selected]}
            motion={motion}
            onClose={closeDrawer}
            onResolve={onResolve}
            onReassign={onReassign}
            onArchive={onArchive}
            onRecall={onRecall}
            onRelease={onRelease}
            onDecide={onDecide}
            onLocate={onLocate}
            picker={picker}
            onTogglePicker={onTogglePicker}
            onAvatar={onAvatar}
            motionMode={motionMode}
            setMotionMode={setMotionMode}
            tasks={tasks}
            onToggleTask={onToggleTask}
            caps={capsFor(selected)}
            onCapGrant={onCapGrant}
            onCapAttach={onCapAttach}
            onCapDetach={onCapDetach}
            gate={gate}
          />
        </>
      ) : null}
    </section>
  );
}

/* ------------------------------------------------------------------ *
 * app
 * ------------------------------------------------------------------ */

function App() {
  const [agents, setAgents] = useState(seedAgents);
  const [messages, setMessages] = useState(INITIAL_MESSAGES);
  /* The delivery list is state, not a caption: a tick in the drawer moves the
     Director card count, its meter and the gate. It has to live here, above both
     columns, or the two panes disagree. */
  const [tasks, setTasks] = useState(TASKS);
  const [gateOpen, setGateOpen] = useState(false);
  /* Grants live here for the same reason the delivery list does: the drawer
     toggles them and the card counts them, so both panes read one map. Absent
     keys fall back to the seat's declaration instead of duplicating it. */
  const [caps, setCaps] = useState({});
  /* `trigger` is the element that opened the viewer, so closing returns focus to
     the avatar (or the drawer button) instead of dumping it on the body. */
  const [zoom, setZoom] = useState(null);
  const [selected, setSelected] = useState(null);
  const [hovered, setHovered] = useState(null);
  const [filter, setFilter] = useState('all');
  const [live, setLive] = useState(true);
  const [tick, setTick] = useState(0);
  const [focusTarget, setFocusTarget] = useState('none');
  const [picker, setPicker] = useState(false);
  const [policy, setPolicy] = useTweakVar('recruit-policy', TWEAK_DEFAULTS.recruitPolicy);
  const [motionMode, setMotionMode] = useTweakVar('avatar-motion', TWEAK_DEFAULTS.avatarMotion);
  const autoRef = useRef(false);
  const seqRef = useRef(0);

  useEffect(() => {
    if (!live) return undefined;
    const t = setInterval(() => setTick((n) => n + 1), 2600);
    return () => clearInterval(t);
  }, [live]);

  /* One subscriber for every avatar in both columns. */
  useEffect(() => {
    const fn = (payload) => setZoom(payload);
    ZOOM_SUBS.push(fn);
    return () => { ZOOM_SUBS = ZOOM_SUBS.filter((f) => f !== fn); };
  }, []);

  const closeZoom = () => {
    const t = zoom && zoom.trigger;
    setZoom(null);
    if (t && t.focus) t.focus();
  };

  const order = useMemo(() => dfsOrder(agents), [agents]);
  const activeIds = order.filter((id) => agents[id].state === 'active');

  const progress = useMemo(() => {
    const o = {};
    order.forEach((id) => {
      const a = agents[id];
      o[id] = a.seed ? Math.min(99, a.progress) : Math.min(100, a.progress + Math.max(0, tick - a.born) * 4);
    });
    return o;
  }, [agents, order, tick]);

  const statuses = useMemo(() => {
    const o = {};
    order.forEach((id) => { o[id] = agents[id].status; });
    return o;
  }, [agents, order]);

  const logs = useMemo(() => {
    const o = {};
    order.forEach((id) => {
      const a = agents[id];
      const pool = a.log && a.log.length ? a.log : LIVE_LOG[id];
      if (!a.seed && progress[id] >= 100) {
        o[id] = '任务完成 · 待回收（3 轮无新消息后自动归档）';
      } else {
        o[id] = pool && pool.length ? pool[tick % pool.length] : a.task;
      }
    });
    return o;
  }, [agents, order, tick, progress]);

  const handoffs = useMemo(() => deriveHandoffs(agents), [agents]);
  /* Same clock as the stream: a card time that disagreed with the message above
     it would be worse than showing no time at all. */
  const times = useMemo(() => {
    const o = {};
    messages.forEach((m) => { if (m.time) o[m.agent] = m.time; });
    return o;
  }, [messages]);
  const gate = useMemo(() => deriveGate(agents, gateOpen), [agents, gateOpen]);
  const complexity = useMemo(() => ({
    files: 11 + Math.floor(tick / 2),
    todos: 6 + Math.floor(tick / 3),
    fails: 2,
  }), [tick]);
  const over = complexity.files > LIMITS.files || complexity.todos > LIMITS.todos || complexity.fails > LIMITS.fails;

  const occupied = useMemo(() => Object.values(agents).filter(occupiesSlot).length, [agents]);
  /* Soft archive keeps the role reserved; only an explicit release returns it,
     which is what makes 释放名额 an action with consequences. */
  const nextSpec = useMemo(
    () => ROSTER.find((r) => !Object.values(agents).some((a) => a.id.indexOf(r.key + '-') === 0 && a.state !== 'released')),
    [agents],
  );
  const host = useMemo(() => {
    const pref = ['coder', 'ui', 'qa', 'ops'];
    for (let i = 0; i < pref.length; i += 1) {
      const a = agents[pref[i]];
      if (!a || isGone(a) || a.depth >= LIMITS.maxDepth) continue;
      const kids = Object.values(agents).filter((x) => x.parent === a.id && (x.state === 'active' || x.state === 'pending')).length;
      if (kids < LIMITS.perParent) return a;
    }
    const rest = Object.values(agents).filter((a) => a.state === 'active' && a.depth < LIMITS.maxDepth);
    for (let i = 0; i < rest.length; i += 1) {
      const a = rest[i];
      const kids = Object.values(agents).filter((x) => x.parent === a.id && (x.state === 'active' || x.state === 'pending')).length;
      if (kids < LIMITS.perParent) return a;
    }
    return null;
  }, [agents]);

  const blocked = [];
  if (occupied >= LIMITS.global) blocked.push('全局 ' + LIMITS.global + ' 节点已满');
  else if (!nextSpec) blocked.push('4 个临时职责已全部入场');
  else if (!host) blocked.push('没有可挂载的父节点');
  const blockReason = blocked.join(' · ');
  const canRecruit = !!host && !!nextSpec && occupied < LIMITS.global;
  const hasFreed = Object.values(agents).some((a) => a.state === 'archived');

  const push = (msg) => {
    seqRef.current += 1;
    setMessages((prev) => prev.concat(Object.assign({ id: 'msg-' + Date.now() + '-' + seqRef.current }, msg)));
  };

  const decideAgent = (id, approve) => {
    const a = agents[id];
    if (!a || a.state !== 'pending') return;
    setAgents((prev) => ({
      ...prev,
      [id]: { ...prev[id], state: approve ? 'active' : 'dismissed', status: approve ? 'working' : 'idle', born: tick, progress: 8 },
    }));
    setMessages((prev) => prev.map((m) => ({
      ...m,
      blocks: (m.blocks || []).map((b) => (b.type === 'recruit' && b.agentId === id ? { ...b, decision: approve ? 'approved' : 'rejected' } : b)),
    })));
    push({
      agent: 'director',
      time: clock(),
      text: approve
        ? id + ' 已批准入场，接管「' + (a.scope || a.role) + '」。'
        : '已拒绝招募 ' + id + '：名额留给更紧的一段任务，未入场节点不占交接关系。',
    });
  };

  const spawnRecruit = () => {
    if (!host || !nextSpec) return;
    if (occupied >= LIMITS.global) return;
    const spec = nextSpec;
    const n = Object.values(agents).filter((a) => a.id.indexOf(spec.key + '-') === 0).length + 1;
    const id = spec.key + '-' + String(n).padStart(2, '0');
    const seq = Object.values(agents).reduce((m, a) => Math.max(m, a.seq), 0) + 1;
    const pending = policy === 'ask';
    const reason = complexity.files + ' files · 超阈值';
    const hostName = host.name;

    setAgents((prev) => ({
      ...prev,
      [id]: {
        id, name: spec.name, short: spec.short, role: spec.role, task: spec.task,
        status: pending ? 'idle' : 'working', progress: 8,
        parent: host.id, depth: host.depth + 1, state: pending ? 'pending' : 'active',
        seed: false, seq, look: spec.look, avatar: avatarFor(spec.key),
        scope: spec.scope, recruitedAt: clock(), recruitReason: reason,
        doneCount: 0, rounds: 0, recalls: 0, born: tick, log: spec.log,
      },
    }));

    push({
      agent: 'director',
      time: clock(),
      text: pending
        ? hostName + ' 判定该段复杂度超出自身职责，申请招募 ' + spec.name + '（' + id + '）分担「' + spec.scope + '」。'
        : hostName + ' 已自行招募 ' + spec.name + '（' + id + '），接手「' + spec.scope + '」。',
      blocks: [{ type: 'recruit', agentId: id, name: spec.name, role: spec.role, reason, hostName, decision: pending ? 'pending' : 'approved' }],
    });
    /* never steal focus on hire: the new node lands in the lane and the stream
       records it, but the drawer stays shut unless the user opens it. */
  };

  /* Automation is the same rule in three modes: ask leaves a decision, auto
     hires straight away, off never acts on its own. */
  useEffect(() => {
    if (policy !== 'ask' && policy !== 'auto') return;
    if (!over || autoRef.current) return;
    if (Object.values(agents).some((a) => a.state === 'pending')) return;
    if (!canRecruit) return;
    autoRef.current = true;
    spawnRecruit();
  });

  const toggleTask = (key) => {
    setTasks((prev) => prev.map((t) => (t.key === key ? { ...t, done: !t.done, active: false } : t)));
  };

  /* Declaration → grant → derived state. listCaps never writes: a read falls back
     to the seat's declaration, and only a user action materialises a per-agent
     copy, so recruits inherit their seat's surface without any seeding step. */
  const listCaps = (id) => {
    if (caps[id]) return caps[id];
    return defaultCaps(String(id).split('-')[0]);
  };

  const grantCap = (id, capId, next) => {
    const cur = listCaps(id);
    const nxt = cur.map((c) => (c.id === capId ? Object.assign({}, c, { granted: next }) : c));
    const cap = cur.filter((c) => c.id === capId)[0];
    setCaps((prev) => Object.assign({}, prev, { [id]: nxt }));
    const onCount = nxt.filter((c) => c.granted !== false).length;
    push({
      agent: 'director',
      time: clock(),
      blocks: [{
        type: 'record', kind: 'grant',
        text: id + (next ? ' 恢复 ' : ' 撤销 ') + (cap ? cap.id : capId) + ' · 授权面 ' + onCount + '/' + nxt.length,
      }],
    });
  };

  /* 接入 / 移除 are the define half: a seat's surface is not a fixed list, and a
     grant record lands in the stream so the change has an audit trail. */
  const attachCap = (id, def) => {
    if (!def) return;
    const cur = listCaps(id);
    if (cur.some((c) => c.id === def.id)) return;
    const added = Object.assign({}, def, { granted: true, calls: 0, attached: true });
    setCaps((prev) => Object.assign({}, prev, { [id]: cur.concat([added]) }));
    push({
      agent: 'director',
      time: clock(),
      blocks: [{ type: 'record', kind: 'grant', text: id + ' 接入 ' + def.kind + ' ' + def.id + ' · ' + def.scope }],
    });
  };

  const detachCap = (id, capId) => {
    const cur = listCaps(id);
    const cap = cur.filter((c) => c.id === capId)[0];
    if (!cap) return;
    setCaps((prev) => Object.assign({}, prev, { [id]: cur.filter((c) => c.id !== capId) }));
    push({
      agent: 'director',
      time: clock(),
      blocks: [{ type: 'record', kind: 'grant', text: id + ' 移除 ' + cap.kind + ' ' + cap.id + ' · 能力面收窄到 ' + (cur.length - 1) + ' 项' }],
    });
  };

  /* Releasing the gate is a transition, not a notification: Ops leaves Idle, the
     canary deliverable becomes tickable, and the lane finally ends somewhere. */
  const releaseGate = () => {
    if (gateOpen) return;
    setGateOpen(true);
    setAgents((prev) => (prev.ops ? { ...prev, ops: { ...prev.ops, status: 'working', progress: 24 } } : prev));
    setTasks((prev) => prev.map((t) => (t.key === 'canary' ? { ...t, gated: false, active: true } : t)));
    push({ agent: 'director', time: clock(), text: 'gate 四条件全绿，放行 10% 灰度。Ops 接管，回滚脚本待命。' });
  };

  const archiveAgent = (id, automatic) => {
    const a = agents[id];
    if (!a) return;
    const done = (a.doneCount || 0) + (progress[id] >= 100 ? 3 : 1);
    setAgents((prev) => ({ ...prev, [id]: { ...prev[id], state: 'archived', rounds: 0, doneCount: done, status: 'idle' } }));
    push({
      agent: 'director',
      time: clock(),
      blocks: [{
        type: 'record', kind: 'archive', agentId: id, undoable: true,
        text: id + ' 归队 · 完成 ' + done + ' 项' + (automatic ? ' · 自动归档（连续 ' + LIMITS.silent + ' 轮无新消息）' : ''),
      }],
    });
  };

  /* Silent-round counter: a finished hire archives itself after N quiet ticks.
     Blocked nodes are exempt — they may still be waiting on a human. */
  useEffect(() => {
    if (!live) return;
    const due = Object.values(agents).filter((a) => {
      if (a.seed || a.state !== 'active' || a.status === 'blocked') return false;
      return Math.min(100, a.progress + Math.max(0, tick - a.born) * 4) >= 100;
    });
    if (!due.length) return;
    due.forEach((a) => {
      const rounds = (a.rounds || 0) + 1;
      if (rounds >= LIMITS.silent) archiveAgent(a.id, true);
      else setAgents((prev) => ({ ...prev, [a.id]: { ...prev[a.id], rounds } }));
    });
  }, [tick]);

  const releaseQuota = (id) => {
    setAgents((prev) => ({ ...prev, [id]: { ...prev[id], state: 'released' } }));
    push({
      agent: 'director',
      time: clock(),
      blocks: [{ type: 'record', kind: 'release', text: id + ' 名额已释放 · 全局占用回落至 ' + (occupied - 1) + '/' + LIMITS.global }],
    });
  };

  const recallAgent = (id) => {
    setAgents((prev) => ({
      ...prev,
      [id]: { ...prev[id], state: 'active', status: 'working', rounds: 0, recalls: (prev[id].recalls || 0) + 1, progress: 40, born: tick },
    }));
    push({
      agent: 'director',
      time: clock(),
      blocks: [{ type: 'record', kind: 'recall', text: id + ' 重新召回 · 复用历史上下文，回到原 DFS 位置' }],
    });
    setSelected(id);
  };

  const undoRecord = (block) => {
    const id = block.agentId;
    if (!agents[id]) return;
    setAgents((prev) => ({ ...prev, [id]: { ...prev[id], state: 'active', status: 'working', rounds: 0, progress: 40, born: tick } }));
    setMessages((prev) => prev.map((m) => ({
      ...m,
      blocks: (m.blocks || []).map((b) => (b.type === 'record' && b.agentId === id && b.kind === 'archive' ? { ...b, undone: true } : b)),
    })));
  };

  const resolveBlock = (id) => {
    const a = agents[id];
    setAgents((prev) => ({ ...prev, [id]: { ...prev[id], status: 'working', progress: Math.min(99, (prev[id].progress || 0) + 5) } }));
    push({
      agent: 'director',
      time: clock(),
      text: '解除 ' + a.short + ' 的阻塞：放宽 512 并发的 drain 超时口径，闸门按新口径重算。',
    });
  };

  const reassign = (id) => {
    const a = agents[id];
    const parentName = a.parent && agents[a.parent] ? agents[a.parent].name : 'Director';
    setAgents((prev) => ({ ...prev, [id]: { ...prev[id], status: 'thinking', progress: Math.max(20, (prev[id].progress || 0) - 12) } }));
    push({
      agent: 'director',
      time: clock(),
      text: a.short + ' 的一段任务已转回 ' + parentName + '，正在重新拆分后下发。',
    });
  };

  const locate = (id) => {
    setFilter('all');
    setFocusTarget('none');
    window.setTimeout(() => setFocusTarget(id), 0);
  };

  const send = (text) => {
    push({ agent: 'you', time: clock(), text });
    setFilter('all');
    setFocusTarget('latest');
  };

  const setAvatar = (id, avatar) => {
    setAgents((prev) => ({ ...prev, [id]: { ...prev[id], avatar } }));
  };

  const stackIds = activeIds.slice(0, 6);
  const extra = activeIds.length + Object.values(agents).filter((a) => a.state === 'pending').length - stackIds.length;

  const style = {
    '--accent': 'var(--ocd-tweak-accent-color, ' + TWEAK_DEFAULTS.accentColor + ')',
    '--d': 'var(--ocd-tweak-density, ' + TWEAK_DEFAULTS.density + ')',
    '--rail-o': 'var(--ocd-tweak-rail-restraint, ' + TWEAK_DEFAULTS.railRestraint + ')',
    '--tap-o': 'calc(var(--ocd-tweak-rail-restraint, ' + TWEAK_DEFAULTS.railRestraint + ') * .72)',
    '--av-vitality': 'var(--ocd-tweak-avatar-vitality, ' + TWEAK_DEFAULTS.avatarVitality + ')',
  };

  return (
      <div className="app" style={style} data-motion={motionMode}>
      <style>{CSS}</style>

      <header className="top">
        <span className="brand">
          <span className="brand-mark" aria-hidden="true">
            <svg viewBox="0 0 16 16" width="12" height="12">
              <path d="M8 1.6 14 5v6l-6 3.4L2 11V5z" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
              <path d="M8 8v6.4M8 8l6-3M8 8 2 5" fill="none" stroke="currentColor" strokeWidth="1.1" strokeLinejoin="round" opacity="0.55" />
            </svg>
          </span>
          <span className="brand-name">PiForge</span>
        </span>
        <nav className="crumbs" aria-label="工作区路径">
          <span className="crumb">workspace/piforge</span>
          <span className="crumb-sep" aria-hidden="true">›</span>
          <span className="crumb">segment-core</span>
        </nav>
        <span className="run-state"><i aria-hidden="true" data-live={live ? 'true' : 'false'} />{live ? 'running' : 'paused'}</span>
        <span className="demo-badge">示例数据</span>
        <span className="stack" aria-label="在场 agent">
          {stackIds.map((id) => (
            <span
              className="stack-av avz"
              key={id}
              title="双击放大立绘"
              onDoubleClick={(e) => {
                e.preventDefault();
                e.stopPropagation();
                openAvatarZoom(agents[id], e.currentTarget);
              }}
            >
              <AgentAvatar agent={agents[id]} size={20} ring motion={motionMode} decorative />
            </span>
          ))}
          {extra > 0 ? <span className="stack-more">+{extra}</span> : null}
        </span>
      </header>

      <div className="split">
        <ChatColumn
          messages={messages}
          agents={agents}
          activeIds={activeIds}
          selected={selected}
          onPick={(id) => { setSelected(id); setPicker(false); }}
          onClear={() => setSelected(null)}
          filter={filter}
          setFilter={setFilter}
          onSend={send}
          focusTarget={focusTarget}
          motion={motionMode}
          onDecide={decideAgent}
          onUndo={undoRecord}
        />
        <TaskFlowBoard
          agents={agents}
          selected={selected}
          onSelect={(id) => { setSelected(id); setPicker(false); }}
          onClose={() => { setSelected(null); setPicker(false); }}
          statuses={statuses}
          logs={logs}
          progress={progress}
          handoffs={handoffs}
          live={live}
          onToggleLive={() => setLive((v) => !v)}
          motion={motionMode}
          hovered={hovered}
          onHover={setHovered}
          policy={policy}
          setPolicy={setPolicy}
          complexity={complexity}
          over={over}
          host={host}
          canRecruit={canRecruit}
          blockReason={blockReason}
          occupied={occupied}
          hasFreed={hasFreed}
          onRecruit={spawnRecruit}
          onFreeQuota={() => {
            const oldest = Object.values(agents).filter((a) => a.state === 'archived').sort((x, y) => x.seq - y.seq)[0];
            if (oldest) releaseQuota(oldest.id);
          }}
          onResolve={resolveBlock}
          onReassign={reassign}
          onArchive={(id) => archiveAgent(id, false)}
          onRecall={recallAgent}
          onRelease={releaseQuota}
          onDecide={decideAgent}
          onLocate={locate}
          picker={picker}
          onTogglePicker={(force) => setPicker((v) => (typeof force === 'boolean' ? force : !v))}
          onAvatar={(avatar) => setAvatar(selected, avatar)}
          motionMode={motionMode}
          setMotionMode={setMotionMode}
          tasks={tasks}
          times={times}
          caps={caps}
          onCapGrant={grantCap}
          onCapAttach={attachCap}
          onCapDetach={detachCap}
          gate={gate}
          onToggleTask={toggleTask}
          onReleaseGate={releaseGate}
        />
      </div>
      {zoom ? (
        <ZoomDialog
          agent={agents[zoom.agent.id] || zoom.agent}
          status={statuses[zoom.agent.id]}
          progress={progress[zoom.agent.id]}
          onClose={closeZoom}
        />
      ) : null}

    </div>
  );
}

/* ------------------------------------------------------------------ *
 * styles
 * ------------------------------------------------------------------ */

const CSS = `
*, *::before, *::after { box-sizing: border-box; }
html, body, #root { height: 100%; margin: 0; }
body {
  background: #F9FAFB;
  font-family: Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
  color: #0F1729;
  font-size: 13px;
  line-height: 1.5;
  -webkit-font-smoothing: antialiased;
}
code, pre, kbd, .mono { font-family: "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }

.app {
  --bg: #F9FAFB; --surface: #FFFFFF; --sunken: #F4F5F7; --canvas: #FBFBFD;
  --ink: #0F1729; --ink-2: #3F4757; --ink-mut: #5A6272; --ink-sub: #6B7280;
  --border: #E8EAEE; --border-2: #DFE3E9; --rail: #C5CDD9;
  --accent: var(--ocd-tweak-accent-color, #4F46E5); --accent-soft: #EEF0FE;
  --shadow-card: 0 1px 2px rgba(16,24,40,.06);
  --shadow-sel: 0 1px 2px rgba(16,24,40,.06), 0 6px 20px -12px rgba(16,24,40,.28);
  --shadow-drawer: -16px 0 34px -22px rgba(16,24,40,.34);
  --d: 1; --rail-o: .85; --tap-o: .58;
  height: 100%;
  display: grid;
  grid-template-rows: 46px minmax(0, 1fr);
  background: var(--bg);
  overflow: hidden;
}
.sr-only {
  position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px;
  overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; border: 0;
}

/* ---------- top bar ---------- */
.top {
  display: flex; align-items: center; gap: 10px;
  padding: 0 12px;
  background: #fff;
  border-bottom: 1px solid var(--border);
  min-width: 0;
}
.brand { display: flex; align-items: center; gap: 6px; flex: none; }
.brand-mark {
  display: grid; place-items: center; width: 20px; height: 20px;
  border-radius: 6px; background: var(--accent-soft); color: var(--accent);
}
.brand-name { font-size: 12.5px; font-weight: 600; letter-spacing: -.01em; }
.crumbs { display: flex; align-items: center; gap: 5px; min-width: 0; }
.crumb {
  font: 10.5px/1 "JetBrains Mono", monospace;
  color: var(--ink-mut); background: var(--sunken);
  border: 1px solid var(--border); border-radius: 5px;
  padding: 3px 6px; white-space: nowrap;
}
.crumb-sep { color: #B6BDC9; font-size: 11px; }
.run-state {
  display: inline-flex; align-items: center; gap: 5px; margin-left: auto;
  font: 9.5px/1 "JetBrains Mono", monospace; color: var(--ink-mut);
  letter-spacing: .03em; text-transform: uppercase;
}
.run-state i { width: 5px; height: 5px; border-radius: 50%; background: #9AA3B0; }
.run-state i[data-live="true"] { background: #15803D; box-shadow: 0 0 0 3px rgba(21,128,61,.12); }
.demo-badge {
  font: 9px/1 "JetBrains Mono", monospace; letter-spacing: .03em;
  color: #8A4008; background: #FDF1E3; border: 1px solid #F3DFC6;
  border-radius: 999px; padding: 3px 7px; white-space: nowrap;
}
.stack { display: flex; align-items: center; }
.stack-av { margin-left: -6px; display: inline-flex; border-radius: 50%; }
.stack-av:first-child { margin-left: 0; }
.stack-more {
  margin-left: 3px; font: 9px/1 "JetBrains Mono", monospace;
  color: var(--ink-mut); background: var(--sunken);
  border-radius: 999px; padding: 3px 5px;
}

/* ---------- split ---------- */
.split {
  display: grid;
  grid-template-columns: minmax(0, 55fr) minmax(0, 45fr);
  min-height: 0;
  overflow: hidden;
}

/* ---------- chat ---------- */
.chat {
  display: flex; flex-direction: column; min-height: 0; min-width: 0;
  background: var(--bg);
  border-right: 1px solid var(--border);
}
.stream-head {
  display: flex; align-items: center; gap: 8px; flex-wrap: wrap;
  padding: 9px 12px 8px;
  background: #fff;
  border-bottom: 1px solid var(--border);
}
.stream-title-wrap { min-width: 0; }
.stream-title { margin: 0; font-size: 12.5px; font-weight: 600; letter-spacing: -.01em; }
.stream-meta { margin: 1px 0 0; font: 9px/1.4 "JetBrains Mono", monospace; color: var(--ink-mut); }
.focus-chip {
  display: inline-flex; align-items: center; gap: 4px;
  font: 9.5px/1 "JetBrains Mono", monospace;
  color: var(--accent); background: var(--accent-soft);
  border: 1px solid #DDE1FB; border-radius: 999px; padding: 3px 4px 3px 7px;
}
.focus-chip button {
  border: 0; background: transparent; color: inherit; cursor: pointer;
  font-size: 9px; padding: 0 2px; border-radius: 999px; line-height: 1;
}
.focus-chip button:hover { background: #DDE1FB; }
.seg {
  display: inline-flex; margin-left: auto;
  background: var(--sunken); border: 1px solid var(--border);
  border-radius: 7px; padding: 1px;
}
.seg button {
  border: 0; background: transparent; cursor: pointer;
  font: 10px/1 Inter, sans-serif; color: var(--ink-mut);
  padding: 4px 7px; border-radius: 5px; white-space: nowrap;
}
.seg button[aria-pressed="true"] { background: #fff; color: var(--ink); box-shadow: var(--shadow-card); }
.seg button:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
.seg-xs button { font-size: 9px; padding: 3px 5px; }

.stream {
  flex: 1; min-height: 0; overflow-y: auto;
  padding: 10px 12px 2px;
  scrollbar-width: thin;
}
.msg {
  display: grid; grid-template-columns: 26px minmax(0, 1fr);
  gap: 8px; padding: 8px 6px 9px; margin: 0 -6px;
  border-radius: 8px;
  border-top: 1px solid transparent;
}
.msg + .msg { border-top-color: #EFF1F4; }
.msg[data-target="true"] { background: #F3F4FF; box-shadow: inset 2px 0 0 var(--accent); }
.msg-body { min-width: 0; }
.msg-head { display: flex; align-items: baseline; gap: 6px; flex-wrap: wrap; }
.msg-name {
  border: 0; background: transparent; padding: 0; cursor: pointer;
  font: inherit; font-size: 11.5px; font-weight: 600; color: var(--ink);
  border-radius: 3px;
}
.msg-name:hover { color: var(--accent); text-decoration: underline; text-underline-offset: 2px; }
.msg-name:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
.msg-name-static { cursor: default; }
.msg-role { font-size: 10px; color: var(--ink-sub); }
.msg-flag {
  font: 9px/1 "JetBrains Mono", monospace; padding: 2px 5px; border-radius: 4px;
}
.msg-time { margin-left: auto; font: 9px/1 "JetBrains Mono", monospace; color: #8A93A2; }
.msg-text { margin: 4px 0 0; font-size: 12.6px; line-height: 1.68; color: var(--ink-2); }
.msg-blocks { display: flex; flex-direction: column; gap: 6px; margin-top: 6px; }
.empty-note {
  margin: 18px 4px; padding: 14px; text-align: center;
  font-size: 11.5px; color: var(--ink-sub);
  border: 1px dashed var(--border-2); border-radius: 9px; background: #FCFCFD;
}

/* ---------- blocks ---------- */
.checklist { list-style: none; margin: 0; padding: 6px 8px; border: 1px solid var(--border); border-radius: 9px; background: #fff; }
.check-row { display: grid; grid-template-columns: 12px minmax(0, 1fr) auto; gap: 7px; align-items: center; padding: 3px 0; }
.cbox {
  display: grid; place-items: center; width: 11px; height: 11px;
  border: 1px solid #C6CDD9; border-radius: 3px; color: #fff; background: #fff;
}
.cbox[data-check="done"] { background: var(--accent); border-color: var(--accent); }
.cbox[data-check="current"] { border-color: var(--accent); background: var(--accent-soft); }
.cbox[data-check="current"] i { width: 4px; height: 4px; border-radius: 1px; background: var(--accent); }
.check-label { font-size: 11.5px; color: var(--ink-2); }
.check-row[data-check="done"] .check-label { color: var(--ink-sub); text-decoration: line-through; }
.check-own { font: 8.5px/1 "JetBrains Mono", monospace; color: #8A93A2; letter-spacing: .04em; }

.code { border: 1px solid var(--border); border-radius: 9px; overflow: hidden; background: #FCFCFD; }
.code-head {
  display: flex; align-items: center; gap: 8px;
  padding: 5px 9px; background: #F7F8FA; border-bottom: 1px solid var(--border);
}
.code-file { font: 9.5px/1.3 "JetBrains Mono", monospace; color: var(--ink-2); }
.code-lang { margin-left: auto; font: 8.5px/1 "JetBrains Mono", monospace; color: #8A93A2; text-transform: uppercase; }
.code-body { margin: 0; padding: 6px 0; overflow-x: auto; }
.cl { display: grid; grid-template-columns: 24px 10px minmax(0, 1fr); font-size: 10.8px; line-height: 1.72; }
.ln { color: #A6AEBB; text-align: right; padding-right: 6px; user-select: none; }
.sign { color: #A6AEBB; }
.cl[data-k="add"] .sign { color: #15803D; }
.cl[data-k="del"] .sign { color: #B42318; }
.cl[data-k="add"] .src { color: #14663A; }
.cl[data-k="del"] .src { color: #8A2A22; }
.src { white-space: pre; color: var(--ink-2); padding-right: 10px; }

.term { border: 1px solid var(--border); border-radius: 9px; overflow: hidden; background: #FCFCFD; }
.term-head {
  display: flex; align-items: center; gap: 8px; padding: 5px 9px;
  background: #F7F8FA; border-bottom: 1px solid var(--border);
}
.term-cmd { font: 9.5px/1.3 "JetBrains Mono", monospace; color: var(--ink-2); }
.term-exit { margin-left: auto; font: 8.5px/1 "JetBrains Mono", monospace; color: #8A4008; background: #FDF1E3; border-radius: 4px; padding: 2px 5px; }
.term-body { display: flex; flex-direction: column; padding: 6px 9px; }
.tl { font-size: 10.5px; line-height: 1.72; white-space: pre-wrap; color: var(--ink-mut); }
.tl[data-k="ok"] { color: #14663A; }
.tl[data-k="bad"] { color: #8A2A22; }
.tl[data-k="dim"] { color: #8A93A2; }

.tool {
  display: flex; align-items: center; gap: 6px; flex-wrap: wrap;
  padding: 5px 8px; border: 1px solid var(--border); border-radius: 7px;
  background: #FCFCFD;
}
.tool-glyph { color: var(--accent); font-size: 9px; }
.tool-name { font: 10px/1 "JetBrains Mono", monospace; color: var(--ink); }
.tool-args { font: 9.5px/1 "JetBrains Mono", monospace; color: var(--ink-sub); }
.tool-res { margin-left: auto; font: 9px/1 "JetBrains Mono", monospace; padding: 2px 5px; border-radius: 4px; }
.tool-res[data-ok="true"] { color: #14663A; background: #E9F6EE; }
.tool-res[data-ok="false"] { color: #8A2A22; background: #FCEBEA; }

.note { margin: 0; font-size: 11.5px; line-height: 1.6; color: var(--ink-2); padding: 6px 9px; border-radius: 7px; background: var(--sunken); }
.note[data-tone="blocked"] { color: #8A4008; background: #FDF3E7; border: 1px solid #F3DFC6; }
.note[data-tone="ok"] { color: #14663A; background: #EDF7F0; border: 1px solid #D8ECDF; }

/* recruit decision card */
.rcruit {
  border: 1px solid #DDE1FB; border-radius: 9px; background: #FBFCFF;
  padding: 7px 9px;
}
.rcruit[data-decision="approved"] { border-color: #D8ECDF; background: #F8FCF9; }
.rcruit[data-decision="rejected"] { border-color: var(--border); background: #FAFAFB; }
.rc-top { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.rc-glyph {
  display: grid; place-items: center; width: 14px; height: 14px; border-radius: 4px;
  background: var(--accent-soft); color: var(--accent); font-size: 10px; line-height: 1;
}
.rc-id { font: 10.5px/1 "JetBrains Mono", monospace; color: var(--ink); }
.rc-role { font-size: 10px; color: var(--ink-sub); }
.rc-chip { margin-left: auto; font: 8.5px/1 "JetBrains Mono", monospace; padding: 2px 5px; border-radius: 4px; color: #8A4008; background: #FDF1E3; }
.rc-chip[data-decision="approved"] { color: #14663A; background: #E9F6EE; }
.rc-chip[data-decision="rejected"] { color: var(--ink-sub); background: var(--sunken); }
.rc-reason { margin: 5px 0 0; font-size: 10.5px; color: var(--ink-mut); }
.rc-reason code { font-size: 10px; background: var(--sunken); padding: 1px 4px; border-radius: 3px; }
.rc-act { display: flex; gap: 5px; margin-top: 7px; }

.record { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; padding: 4px 0; }
.record-kind {
  font: 8.5px/1 "JetBrains Mono", monospace; letter-spacing: .04em;
  padding: 2px 5px; border-radius: 4px; color: var(--ink-sub); background: var(--sunken);
  border: 1px solid var(--border);
}
.record-kind[data-kind="release"] { color: #8A4008; background: #FDF1E3; border-color: #F3DFC6; }
.record-kind[data-kind="recall"] { color: #1B44A8; background: #EAF0FE; border-color: #D8E3FB; }
.record-text { font: 9.5px/1.5 "JetBrains Mono", monospace; color: var(--ink-mut); }
.record-undo {
  border: 1px solid var(--border-2); background: #fff; cursor: pointer;
  font: 9px/1 Inter, sans-serif; color: var(--ink-2);
  padding: 2px 6px; border-radius: 5px;
}
.record-undo:hover { border-color: var(--accent); color: var(--accent); }
.record-undo:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
.record-done { font: 9px/1 "JetBrains Mono", monospace; color: #8A93A2; }

/* ---------- composer ---------- */
.composer { padding: 8px 12px 10px; background: #fff; border-top: 1px solid var(--border); }
.composer-box { border: 1px solid var(--border-2); border-radius: 10px; background: #fff; box-shadow: var(--shadow-card); }
.composer-box:focus-within { border-color: #C3C8F7; box-shadow: 0 0 0 3px rgba(79,70,229,.10); }
.composer textarea {
  display: block; width: 100%; border: 0; resize: none; background: transparent;
  padding: 8px 10px 4px; font: inherit; font-size: 12.5px; color: var(--ink);
  outline: none;
}
.composer textarea::placeholder { color: #96A0B0; }
.composer-row { display: flex; align-items: center; gap: 8px; padding: 0 8px 7px; }
.composer-hint { font: 9px/1 "JetBrains Mono", monospace; color: #8A93A2; }
.btn-send {
  margin-left: auto; border: 1px solid var(--accent); background: var(--accent);
  color: #fff; font: 10.5px/1 Inter, sans-serif; padding: 5px 11px;
  border-radius: 6px; cursor: pointer;
}
.btn-send:disabled { background: #E6E8EE; border-color: #E0E3EA; color: #9AA3B0; cursor: not-allowed; }
.btn-send:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }

/* ---------- board ---------- */
.board { position: relative; display: flex; flex-direction: column; min-height: 0; min-width: 0; background: var(--canvas); }
.board-head {
  display: flex; align-items: center; gap: 8px; flex-wrap: wrap;
  padding: 9px 12px 8px; background: #fff; border-bottom: 1px solid var(--border);
}
.board-title-wrap { min-width: 0; }
.board-title { margin: 0; font-size: 12.5px; font-weight: 600; letter-spacing: -.01em; }
.board-meta { margin: 1px 0 0; font: 9px/1.4 "JetBrains Mono", monospace; color: var(--ink-mut); }
.legend { display: flex; align-items: center; gap: 8px; margin-left: auto; }
.legend-item { display: inline-flex; align-items: center; gap: 3px; font: 8.5px/1 "JetBrains Mono", monospace; color: var(--ink-sub); }
.legend-item i { width: 5px; height: 5px; border-radius: 50%; }
.sim {
  display: inline-flex; align-items: center; gap: 5px;
  border: 1px solid var(--border); background: #fff; border-radius: 6px;
  font: 9.5px/1 "JetBrains Mono", monospace; color: var(--ink-2);
  padding: 4px 7px; cursor: pointer;
}
.sim i { width: 5px; height: 5px; border-radius: 50%; background: #9AA3B0; }
.sim i[data-live="true"] { background: #15803D; }
.sim:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }

.board-body { flex: 1; min-height: 0; overflow-y: auto; padding: 8px 12px 12px; scrollbar-width: thin; }

/* recruit bar */
.recruit-bar {
  display: flex; align-items: center; gap: 6px; flex-wrap: wrap;
  padding: 6px 8px; margin-bottom: 8px;
  background: #fff; border: 1px solid var(--border); border-radius: 9px;
  box-shadow: var(--shadow-card);
}
.rb-sig { display: inline-flex; align-items: center; gap: 4px; font: 9px/1 "JetBrains Mono", monospace; color: var(--ink-mut); }
.rb-sig i { width: 5px; height: 5px; border-radius: 50%; background: #C6CDD9; }
.rb-sig[data-over="true"] { color: #8A4008; }
.rb-sig[data-over="true"] i { background: #B45309; }
.rb-flag { font: 8.5px/1 "JetBrains Mono", monospace; color: #8A4008; background: #FDF1E3; border-radius: 4px; padding: 2px 5px; }
.rb-occ { font: 9px/1 "JetBrains Mono", monospace; color: var(--ink-sub); }
.rb-go {
  border: 1px solid var(--border-2); background: #fff; color: var(--ink);
  font: 10px/1 Inter, sans-serif; padding: 4px 8px; border-radius: 6px; cursor: pointer;
}
.rb-go:hover:not(:disabled) { border-color: var(--accent); color: var(--accent); }
.rb-go:disabled { color: #A6AEBB; background: #FAFAFB; cursor: not-allowed; }
.rb-go:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
.rb-note { flex-basis: 100%; font: 9px/1.4 "JetBrains Mono", monospace; color: #8A4008; display: flex; align-items: center; gap: 8px; }
.rb-free {
  border: 1px solid #F3DFC6; background: #FDF1E3; color: #8A4008;
  font: 9px/1 Inter, sans-serif; padding: 2px 6px; border-radius: 5px; cursor: pointer;
}
.rb-free:focus-visible { outline: 2px solid #B45309; outline-offset: 1px; }

/* flow */
.flow { padding-bottom: 4px; }
.slot { position: relative; margin-top: 8px; }
.slot-dir { margin-top: 0; }

.bus { position: relative; margin-top: 6px; }
.bus::before {
  content: ""; position: absolute; left: 22px; top: -6px; bottom: 0;
  width: 1px; background: var(--rail); opacity: var(--rail-o);
}
.bus > .slot { margin-left: 54px; }
.slot::before {
  content: ""; position: absolute; left: -32px; top: 50%; width: 30px; height: 1px;
  background: var(--rail); opacity: var(--tap-o);
}
.slot::after {
  content: ""; position: absolute; left: -4px; top: calc(50% - 3px);
  width: 0; height: 0;
  border-left: 3px solid var(--rail);
  border-top: 3px solid transparent; border-bottom: 3px solid transparent;
  opacity: var(--tap-o);
}
.slot-dir::before, .slot-dir::after { display: none; }
.tick {
  position: absolute; left: -35px; top: 50%; margin-top: -3px;
  width: 6px; height: 6px; border-radius: 50%;
  background: #fff; border: 1px solid var(--rail);
  box-shadow: 0 0 0 2px var(--canvas);
}
.tap-label {
  position: absolute; left: -33px; top: calc(50% - 13px); width: 32px;
  text-align: center; font: 8px/1 "JetBrains Mono", monospace; letter-spacing: .04em;
  color: var(--ink-mut); background: var(--canvas);
  opacity: 0; transition: opacity .14s ease; pointer-events: none;
}
.slot[data-hot="true"] .tap-label { opacity: 1; }
.slot[data-hot="true"]::before, .slot[data-hot="true"]::after { opacity: .95; background: #8A93A2; }
.slot[data-hot="true"] .tick { border-color: #8A93A2; }

.stem {
  position: absolute; left: -10px; top: 50%; bottom: -8px; width: 1px;
  background: var(--rail); opacity: var(--rail-o);
}
.kids { position: relative; margin-left: 44px; }
.kids::before {
  content: ""; position: absolute; left: 0; top: -8px; bottom: 27px;
  width: 1px; background: var(--rail); opacity: var(--rail-o);
}
.kids > .slot { margin-left: 32px; }
.kids .tap-label { display: none; }

.bus-end {
  display: flex; align-items: center; gap: 6px;
  margin: 10px 0 0 54px; padding-left: 0;
  font: 9px/1 "JetBrains Mono", monospace; color: #8A93A2;
}
.bus-end-dot { width: 5px; height: 5px; border-radius: 50%; background: var(--rail); }

.archived-rows {
  margin: 10px 0 0; padding-top: 8px;
  border-top: 1px dashed var(--border-2);
}
.archived-cap { margin: 0 0 5px; font: 8.5px/1 "JetBrains Mono", monospace; color: #8A93A2; letter-spacing: .04em; }
.arow {
  display: flex; align-items: center; gap: 6px; width: 100%;
  padding: 5px 8px; margin-bottom: 4px;
  background: #FCFCFD; border: 1px dashed var(--border-2); border-radius: 7px;
  cursor: pointer; text-align: left;
}
.arow:hover { border-color: #C6CDD9; background: #fff; }
.arow:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
.arow-name { font: 10px/1 "JetBrains Mono", monospace; color: var(--ink-2); }
.arow-meta { font-size: 10px; color: var(--ink-sub); }
.arow-tag { font: 8.5px/1 "JetBrains Mono", monospace; color: #8A4008; background: #FDF1E3; border-radius: 4px; padding: 2px 5px; }
.arow-go { margin-left: auto; font: 8.5px/1 "JetBrains Mono", monospace; color: #A6AEBB; }

/* avatar zoom — double click is the shortcut, the drawer button is the door */
.avz { display: inline-flex; flex: none; cursor: zoom-in; border-radius: inherit; }
.node-av.avz { border-radius: 10px; }
.dr-close.dr-zoom { margin-left: auto; }
.dr-close.dr-zoom ~ .dr-close { margin-left: 0; }
.zscrim {
  position: fixed; inset: 0; z-index: 40;
  display: grid; place-items: center; padding: 20px;
  background: rgba(15, 23, 41, .42);
  animation: zIn .14s ease-out;
}
/* 干活状态条：在跑的那一位呼吸，卡住的静止（见 app/collab-design.css 同名规则）。 */
@keyframes pf-activity-pulse { 0%, 100% { opacity: 1; } 50% { opacity: .35; } }
@keyframes zIn { from { opacity: 0; } to { opacity: 1; } }
.zbox {
  width: min(320px, 92vw);
  background: #fff; border: 1px solid var(--border-2); border-radius: 12px;
  box-shadow: 0 18px 48px -20px rgba(16, 24, 40, .5);
  padding: 11px 14px 10px;
}
.z-head { display: flex; align-items: flex-start; gap: 8px; }
.z-title-wrap { min-width: 0; }
.z-title { margin: 0; font: 12px/1.3 "JetBrains Mono", monospace; color: var(--ink); }
.z-sub { margin: 2px 0 0; font-size: 10px; color: var(--ink-sub); }
.z-close {
  margin-left: auto; flex: none; width: 22px; height: 22px; line-height: 1;
  border: 1px solid transparent; border-radius: 5px; background: transparent;
  color: var(--ink-sub); cursor: pointer; font-size: 11px;
}
.z-close:hover { background: var(--sunken); color: var(--ink); }
.z-close:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
/* A fixed stage plate: the figure never reflows on mount, keeps its 0.8 upright
   frame, and stands on the plate's bottom edge instead of floating. */
.z-stage {
  margin: 9px 0 8px; padding: 10px 0 14px;
  display: grid; place-items: end center;
  height: 300px; border-radius: 10px;
  background: linear-gradient(#FBFCFE, #F0F3F8);
  border: 1px solid var(--border);
}
.z-stage .av-fig { background: transparent; }
.z-meta { display: flex; flex-direction: column; gap: 3px; margin: 0; }
.z-row { display: grid; grid-template-columns: 42px minmax(0, 1fr); gap: 8px; align-items: center; }
.z-row dt { margin: 0; font: 8.5px/1.4 "JetBrains Mono", monospace; color: #8A93A2; letter-spacing: .04em; }
.z-row dd { margin: 0; font-size: 10.5px; color: var(--ink-2); display: flex; align-items: center; gap: 5px; }
.z-dot { width: 6px; height: 6px; border-radius: 50%; flex: none; }
.z-foot {
  margin: 9px 0 0; padding-top: 8px; border-top: 1px solid var(--border);
  font: 8.5px/1.5 "JetBrains Mono", monospace; color: #A6AEBB;
}
.z-foot kbd {
  font: 8.5px/1 "JetBrains Mono", monospace; color: var(--ink-2);
  border: 1px solid var(--border-2); border-bottom-width: 2px; border-radius: 4px;
  padding: 1px 4px; background: #fff;
}
@media (prefers-reduced-motion: reduce) {
  .zscrim { animation: none; }
}

/* capability surface — declared per seat, edited in the drawer, counted on the card */
.node-sub { display: flex; align-items: center; gap: 6px; min-width: 0; }
.node-caps {
  flex: none; font: 8px/1 "JetBrains Mono", monospace; letter-spacing: .04em;
  color: #7C8697; background: var(--sunken); border: 1px solid var(--border);
  padding: 1px 4px; border-radius: 4px;
}
.node-caps[data-warn="true"] { color: #8A4008; background: #FDF1E3; border-color: #F0DCC2; }
.cap-groups { display: flex; flex-direction: column; gap: 7px; }
.cap-group-label {
  margin: 0 0 4px; font: 8px/1 "JetBrains Mono", monospace;
  color: #A6AEBB; letter-spacing: .06em; text-transform: uppercase;
}
.cap-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 3px; }
.cap {
  display: flex; align-items: center; gap: 6px;
  padding: 4px 6px; border-radius: 6px;
  background: #FCFCFD; border: 1px solid var(--border);
}
.cap[data-state="gated"], .cap[data-state="revoked"], .cap[data-state="suspended"] { background: var(--sunken); }
.cap-glyph { flex: none; width: 10px; text-align: center; font-size: 9px; color: #A6AEBB; }
.cap[data-state="on"] .cap-glyph { color: var(--accent); }
.cap[data-state="gated"] .cap-glyph { color: #B45309; }
.cap-main { display: flex; flex-direction: column; min-width: 0; flex: 1 1 auto; }
.cap-id {
  font: 9.5px/1.25 "JetBrains Mono", monospace; color: var(--ink-2);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.cap-sub {
  font: 8px/1.3 "JetBrains Mono", monospace; color: #A6AEBB;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.cap-calls { flex: none; font: 8px/1 "JetBrains Mono", monospace; color: #98A1AE; }
.cap-btn {
  flex: none; cursor: pointer; font: 9px/1 Inter, sans-serif;
  color: var(--ink-2); background: #fff; border: 1px solid var(--border-2);
  padding: 3px 6px; border-radius: 5px;
}
.cap-btn[aria-pressed="true"] { color: #1B44A8; background: #EAF0FE; border-color: #C9D8FB; }
.cap-btn:disabled { cursor: default; color: #A6AEBB; background: var(--sunken); border-color: var(--border); }
.cap-btn:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
.cap-x {
  flex: none; cursor: pointer; font-size: 9px; line-height: 1;
  color: #A6AEBB; background: transparent; border: 0; padding: 3px 4px; border-radius: 4px;
}
.cap-x:hover { color: #B42318; background: #FDECEA; }
.cap-x:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
.cap-empty { margin: 0; font-size: 9.5px; color: #A6AEBB; }
.cap-pool { margin-top: 7px; }
.cap-chips { display: flex; flex-wrap: wrap; gap: 4px; }
.cap-chip {
  display: inline-flex; align-items: center; gap: 4px; cursor: pointer;
  font: 9px/1 "JetBrains Mono", monospace; color: var(--ink-2);
  background: #fff; border: 1px dashed var(--border-2); border-radius: 5px;
  padding: 4px 6px;
}
.cap-chip:hover { color: var(--accent); border-color: var(--accent); background: #EEF0FE; }
.cap-chip:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
.cap-chip-kind { font-size: 7.5px; color: #A6AEBB; letter-spacing: .04em; }

/* node card */
.node {
  display: grid; width: 100%; text-align: left;
  grid-template-columns: auto minmax(0, 1fr) auto;
  grid-template-areas: "av text meta" "av hop hop";
  gap: 2px 9px;
  padding: calc(var(--d) * 7px) calc(var(--d) * 9px);
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 11px;
  box-shadow: var(--shadow-card);
  cursor: pointer;
  font: inherit;
  transition: box-shadow .15s ease, border-color .15s ease;
}
.node:hover { border-color: var(--border-2); box-shadow: var(--shadow-sel); }
.node:focus-visible { outline: none; box-shadow: var(--shadow-sel), 0 0 0 3px rgba(79,70,229,.16); }
.node[data-selected="true"] { border-color: #C3C8F7; box-shadow: var(--shadow-sel), 0 0 0 3px rgba(79,70,229,.10); }
.node[data-pending="true"] { border-style: dashed; background: #FCFCFD; }
.node[data-variant="director"] {
  grid-template-areas: "av text meta" "av hop hop" "grid grid grid";
  padding: calc(var(--d) * 9px) calc(var(--d) * 10px);
}
.node-av { grid-area: av; position: relative; align-self: start; display: inline-flex; }
.node-dot {
  position: absolute; right: -1px; bottom: -1px;
  width: 7px; height: 7px; border-radius: 50%;
  border: 1.5px solid #fff;
}
.node-text { grid-area: text; min-width: 0; display: flex; flex-direction: column; gap: 1px; }
.node-line { display: flex; align-items: center; gap: 5px; flex-wrap: wrap; }
.node-name { font-size: 12px; font-weight: 600; letter-spacing: -.01em; color: var(--ink); }
.node-chip {
  font: 8.5px/1 "JetBrains Mono", monospace; letter-spacing: .02em;
  color: #8A4008; background: #FDF1E3; border-radius: 4px; padding: 2px 4px;
}
.node-chip[data-tone="recall"] { color: #1B44A8; background: #EAF0FE; }
.node-role { font-size: 10px; color: var(--ink-sub); }
.node-log {
  font: 9.5px/1.5 "JetBrains Mono", monospace; color: var(--ink-mut);
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.node-meta { grid-area: meta; display: flex; flex-direction: column; align-items: flex-end; gap: 3px; min-width: 56px; }
.node-pct { font: 9.5px/1 "JetBrains Mono", monospace; color: var(--ink-2); white-space: nowrap; }
.node-pct-none { color: #A6AEBB; }
.meter { display: block; width: 42px; height: 3px; border-radius: 2px; background: #EDEFF3; overflow: hidden; }
.meter-wide { width: 96px; }
.meter-fill { display: block; height: 100%; border-radius: 2px; transition: width .32s ease; }
.node-status { font: 8.5px/1 "JetBrains Mono", monospace; white-space: nowrap; letter-spacing: -.01em; }
.hop {
  grid-area: hop; margin-top: 2px;
  font: 8.5px/1.5 "JetBrains Mono", monospace; color: #8A93A2;
  letter-spacing: .02em;
}
.dir-grid {
  grid-area: grid; display: grid; grid-template-columns: 1fr 1fr; gap: 2px 10px;
  margin-top: 6px; padding-top: 6px; border-top: 1px solid var(--border);
}
.dir-task { display: flex; align-items: center; gap: 5px; min-width: 0; }
.dir-task-label {
  font-size: 10px; color: var(--ink-2);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.dir-task[data-check="done"] .dir-task-label { color: var(--ink-sub); text-decoration: line-through; }

/* ---------- footer ---------- */
.board-foot {
  display: flex; align-items: center; gap: 8px;
  height: 30px; padding: 0 12px;
  background: #fff; border-top: 1px solid var(--border);
  font: 9px/1 "JetBrains Mono", monospace; color: #8A93A2;
}
.foot-keys { display: inline-flex; align-items: center; gap: 3px; }
kbd {
  font: 8.5px/1 "JetBrains Mono", monospace; color: var(--ink-mut);
  background: var(--sunken); border: 1px solid var(--border);
  border-radius: 3px; padding: 2px 3px;
}
.foot-meta { margin-left: auto; }

/* ---------- drawer ---------- */
.dr-scrim { position: absolute; inset: 0; background: rgba(15,23,41,.14); z-index: 5; }
.drawer {
  position: absolute; top: 0; right: 0; bottom: 0;
  width: min(366px, 94%);
  display: flex; flex-direction: column;
  background: #fff; border-left: 1px solid var(--border);
  box-shadow: var(--shadow-drawer); z-index: 6;
  animation: drIn .18s ease-out;
}
@keyframes drIn { from { transform: translateX(10px); opacity: .6; } to { transform: none; opacity: 1; } }
.dr-head {
  display: flex; align-items: center; gap: 9px;
  padding: 10px 10px 9px 12px; border-bottom: 1px solid var(--border);
}
.dr-head {
  display: flex; align-items: center; gap: 9px;
  padding: 10px 10px 9px 12px; border-bottom: 1px solid var(--border);
}
.dr-avatar-wrap { position: relative; display: inline-flex; flex: none; }
.dr-av-btn {
  position: absolute; right: -3px; bottom: -3px;
  width: 16px; height: 16px; display: grid; place-items: center;
  border: 1px solid var(--border-2); border-radius: 50%;
  background: #fff; color: var(--ink-2); cursor: pointer;
  box-shadow: var(--shadow-card); padding: 0;
}
.dr-av-btn:hover { border-color: var(--accent); color: var(--accent); }
.dr-av-btn:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
/* The illustration img sits at z-index 1 so the tinted ground stays behind the
   figure; without this the badge would be unhittable. */
.dr-av-btn { z-index: 2; }
.dr-title-wrap { min-width: 0; }
.dr-title { margin: 0; font: 12px/1.3 "JetBrains Mono", monospace; color: var(--ink); }
.dr-sub { margin: 1px 0 0; font-size: 10px; color: var(--ink-sub); }
.dr-close {
  margin-left: auto; border: 1px solid transparent; background: transparent;
  color: var(--ink-sub); cursor: pointer; border-radius: 5px;
  width: 22px; height: 22px; line-height: 1; font-size: 11px;
}
.dr-close:hover { background: var(--sunken); color: var(--ink); }
.dr-close:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
.dr-body { flex: 1; min-height: 96px; overflow-y: auto; padding: 10px 12px 12px; scrollbar-width: thin; }
.dr-grid { display: flex; flex-direction: column; gap: 6px; }
.dr-row { display: grid; grid-template-columns: 58px minmax(0, 1fr); gap: 8px; align-items: center; }
.dr-k { font: 9px/1.4 "JetBrains Mono", monospace; color: #8A93A2; letter-spacing: .03em; }
.dr-v { font-size: 11px; color: var(--ink-2); display: flex; align-items: center; gap: 6px; }
.dr-v.mono { font: 10px/1.4 "JetBrains Mono", monospace; }
.dr-pct { font: 9.5px/1 "JetBrains Mono", monospace; color: var(--ink-mut); }
.dr-section { margin-top: 12px; padding-top: 10px; border-top: 1px solid var(--border); }
.dr-label { margin: 0 0 5px; font: 8.5px/1 "JetBrains Mono", monospace; color: #8A93A2; letter-spacing: .04em; text-transform: uppercase; }
.dr-lineage { margin: 0; font: 9.5px/1.6 "JetBrains Mono", monospace; color: var(--ink-mut); }
.dr-log {
  margin: 0; padding: 6px 8px; border-radius: 7px;
  background: var(--sunken); border: 1px solid var(--border);
  font: 10px/1.6 "JetBrains Mono", monospace; color: var(--ink-2);
}
.dr-edges { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 4px; }
.dr-empty { font-size: 10.5px; color: #8A93A2; }
.dr-edge { display: flex; align-items: center; gap: 6px; }
.dr-edge-path { font: 9.5px/1 "JetBrains Mono", monospace; color: var(--ink-2); }
.dr-edge-label { font: 8.5px/1 "JetBrains Mono", monospace; color: #8A93A2; }
.dr-edge-state {
  margin-left: auto; font: 8.5px/1 "JetBrains Mono", monospace;
  padding: 2px 5px; border-radius: 4px; color: var(--ink-sub); background: var(--sunken);
}
.dr-edge-state[data-state="blocked"] { color: #8A4008; background: #FDF1E3; }
.dr-edge-state[data-state="active"] { color: #1B44A8; background: #EAF0FE; }
.dr-edge-state[data-state="pending"] { color: #8A4008; background: #FDF1E3; }
.dr-foot { display: flex; gap: 6px; padding: 9px 12px; border-top: 1px solid var(--border); background: #FCFCFD; flex-wrap: wrap; }
.btn-primary {
  border: 1px solid var(--accent); background: var(--accent); color: #fff;
  font: 10.5px/1 Inter, sans-serif; padding: 6px 10px; border-radius: 6px; cursor: pointer;
}
.btn-primary:hover { background: #443BD4; }
.btn-ghost {
  border: 1px solid var(--border-2); background: #fff; color: var(--ink-2);
  font: 10.5px/1 Inter, sans-serif; padding: 6px 10px; border-radius: 6px; cursor: pointer;
}
.btn-ghost:hover { border-color: #C6CDD9; color: var(--ink); }
.btn-primary:focus-visible, .btn-ghost:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.btn-xs { padding: 4px 8px; font-size: 10px; }

/* picker */
.picker {
  padding: 9px 12px 10px; border-bottom: 1px solid var(--border);
  background: #FBFBFD;
  flex: 0 1 auto; min-height: 0; overflow-y: auto; scrollbar-width: thin;
}
.pk-head { display: flex; align-items: baseline; gap: 6px; font: 9px/1 "JetBrains Mono", monospace; color: var(--ink-mut); }
.pk-note { margin-left: auto; color: #A6AEBB; }
.pk-grid { display: grid; grid-template-columns: repeat(5, 1fr); gap: 5px; margin-top: 6px; }
.pk-item {
  display: flex; flex-direction: column; align-items: center; gap: 2px;
  padding: 3px 2px; min-width: 0;
  border: 1px solid transparent; border-radius: 7px; background: transparent; cursor: pointer;
}
.pk-item:hover { border-color: var(--border-2); background: #fff; }
.pk-item[aria-pressed="true"] { border-color: var(--accent); background: #fff; box-shadow: 0 0 0 2px rgba(79,70,229,.12); }
.pk-item:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
.pk-row { display: flex; align-items: center; gap: 6px; margin-top: 8px; }
.pk-upload {
  border: 1px solid var(--border-2); background: #fff; border-radius: 6px;
  font: 10px/1 Inter, sans-serif; color: var(--ink-2);
  padding: 5px 9px; cursor: pointer; position: relative; overflow: hidden;
}
.pk-upload:focus-within { outline: 2px solid var(--accent); outline-offset: 1px; }
.pk-upload input { position: absolute; inset: 0; opacity: 0; cursor: pointer; }
.pk-reset {
  border: 1px solid var(--border); background: #fff; border-radius: 6px;
  font: 10px/1 Inter, sans-serif; color: var(--ink-mut);
  padding: 5px 9px; cursor: pointer;
}
.pk-reset:hover { color: var(--ink); border-color: var(--border-2); }
.pk-reset:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
.pk-hint { margin: 7px 0 0; font: 8.5px/1.5 "JetBrains Mono", monospace; color: #8A93A2; }
.pk-motion { display: flex; align-items: center; gap: 8px; margin-top: 8px; font: 9px/1 "JetBrains Mono", monospace; color: var(--ink-mut); }
.pk-motion .seg { margin-left: auto; }
.pk-err { margin: 6px 0 0; font: 9px/1.4 "JetBrains Mono", monospace; color: #8A2A22; }

/* ---------- avatar ---------- */
.av {
  position: relative; display: inline-grid; place-items: center;
  border-radius: 50%; overflow: hidden; flex: none;
  background: #F0F2F5;
}
.av-ring { box-shadow: 0 0 0 1.5px #fff, 0 0 0 2.5px var(--border-2); }
.av-pend { filter: saturate(.25) opacity(.85); }
.av-img { width: 100%; height: 100%; object-fit: cover; display: block; }
/* Illustration layer: the whole figure is drawn, so the frame is a 0.8 rounded
   rect, not a circle. contain + a bottom anchor stands the feet on the tinted
   ground and never crops the head — a bust crop was the rejected option. */
.av-fig { background: #F4F6F9; --av-body-dur: 5.4s; }
.av-fig::before {
  content: ""; position: absolute; left: 50%; bottom: 4%;
  width: 58%; height: 13%; transform: translateX(-50%);
  border-radius: 50%; background: var(--st); opacity: .22;
  filter: blur(2.5px); pointer-events: none;
}
.av-photo {
  position: relative; z-index: 1;
  width: 100%; height: 100%;
  object-fit: contain; object-position: 50% 100%;
  display: block; filter: saturate(.94);
}
.av-fig[data-status="thinking"] { --av-body-dur: 4.1s; }
.av-fig[data-status="idle"] { --av-body-dur: 8.4s; }
.av-fig[data-motion="idle"] .av-photo,
.av-fig[data-motion="scripted"] .av-photo {
  animation: avBodyY var(--av-body-dur) ease-in-out infinite;
  animation-delay: var(--av-d, 0s);
}
@keyframes avBodyY {
  0%, 100% { transform: translateY(calc(var(--av-bob, 1.3px) * -0.5 * var(--av-vitality, 1))); }
  50% { transform: translateY(calc(var(--av-bob, 1.3px) * 0.5 * var(--av-vitality, 1))); }
}
.av-init { font: 600 11px/1 Inter, sans-serif; color: var(--ink-mut); }
.av svg { display: block; }
.av-shut { opacity: 0; }

/* ---- avatar motion ----------------------------------------------------
   Three parameters, all expressed in CSS px and converted to user units by
   --av-k so the amplitude is identical at 20px and at 38px:
     headY         ±bob (>= 1.6px)   4.2s
     shoulderScale 1.05              5.6s, phase-offset from the head
     gaze          ±0.6px            7.4s
     blink         drawn lid swap    5.4s, de-synced per avatar
   Anything below ~1.5px is antialiased away, which is why the old 0.12px
   breathe + scaleY(0.12) blink read as a still image. */
.av {
  --av-head-dur: 4.2s; --av-blink-dur: 5.4s; --av-gaze-dur: 7.4s;
  --av-vitality: var(--ocd-tweak-avatar-vitality, 1);
}
.av[data-status="thinking"] { --av-head-dur: 3.2s; --av-blink-dur: 4.1s; --av-gaze-dur: 5.2s; }
.av[data-status="idle"] { --av-head-dur: 8.4s; --av-blink-dur: 7.4s; --av-gaze-dur: 12s; }

.av[data-motion="idle"] .av-head,
.av[data-motion="scripted"] .av-head {
  animation: avHeadY var(--av-head-dur) ease-in-out infinite;
  animation-delay: var(--av-d, 0s);
}
.av[data-motion="idle"] .av-shoulder,
.av[data-motion="scripted"] .av-shoulder {
  transform-box: fill-box; transform-origin: 50% 100%;
  animation: avShoulder 5.6s ease-in-out infinite;
  animation-delay: var(--av-d, 0s);
}
.av[data-motion="idle"] .av-gaze,
.av[data-motion="scripted"] .av-gaze {
  animation: avGaze var(--av-gaze-dur) ease-in-out infinite;
  animation-delay: var(--av-d, 0s);
}
.av[data-motion="idle"] .av-open,
.av[data-motion="scripted"] .av-open {
  animation: avLidOpen var(--av-blink-dur) linear infinite;
  animation-delay: var(--av-d, 0s);
}
.av[data-motion="idle"] .av-shut,
.av[data-motion="scripted"] .av-shut {
  animation: avLidShut var(--av-blink-dur) linear infinite;
  animation-delay: var(--av-d, 0s);
}
/* scripted is a faster idle, not a new vocabulary */
.av[data-motion="scripted"] { --av-head-dur: 2.9s; --av-blink-dur: 3.7s; }

@keyframes avHeadY {
  0%, 100% { transform: translateY(calc(var(--av-k) * var(--av-bob) * var(--av-vitality, 1) * -1)); }
  50% { transform: translateY(calc(var(--av-k) * var(--av-bob) * var(--av-vitality, 1))); }
}
@keyframes avShoulder {
  0%, 100% { transform: scaleY(1); }
  50% { transform: scaleY(1.05); }
}
@keyframes avGaze {
  0%, 100% { transform: translateX(calc(var(--av-k) * -0.6px)); }
  50% { transform: translateX(calc(var(--av-k) * 0.6px)); }
}
@keyframes avLidOpen {
  0%, 29% { opacity: 1; }
  30%, 33% { opacity: 0; }
  34%, 87% { opacity: 1; }
  88%, 91% { opacity: 0; }
  92%, 100% { opacity: 1; }
}
@keyframes avLidShut {
  0%, 29% { opacity: 0; }
  30%, 33% { opacity: 1; }
  34%, 87% { opacity: 0; }
  88%, 91% { opacity: 1; }
  92%, 100% { opacity: 0; }
}

/* ---------- gate: the lane's explicit terminus ---------- */
.gate-slot { position: relative; margin: 22px 0 0 54px; }
.gate-slot::before {
  content: ""; position: absolute; left: -32px; top: -22px;
  width: 1px; height: 22px; background: var(--rail); opacity: var(--rail-o);
}
.gate {
  border: 1px dashed var(--border-2); border-radius: 11px;
  background: #FCFCFD; padding: 9px 10px;
  box-shadow: var(--shadow-card);
}
.gate[data-state="blocked"] { border-color: #E7C79B; background: #FEFAF4; }
.gate[data-state="open"], .gate[data-state="ready"] { border-style: solid; border-color: #BEDCC8; background: #F7FCF9; }
.gate-head { display: flex; align-items: center; gap: 6px; }
.gate-glyph {
  flex: none; width: 15px; height: 15px; display: grid; place-items: center;
  border-radius: 4px; background: var(--sunken); color: var(--ink-mut);
  font: 9px/1 "JetBrains Mono", monospace;
}
.gate[data-state="blocked"] .gate-glyph { background: #FDF1E3; color: #8A4008; }
.gate[data-state="open"] .gate-glyph, .gate[data-state="ready"] .gate-glyph { background: #E9F6EE; color: #14663A; }
.gate-title { font-size: 11px; font-weight: 600; letter-spacing: -.01em; color: var(--ink); }
.gate-chip {
  margin-left: auto; padding: 2px 5px; border-radius: 4px;
  font: 8.5px/1 "JetBrains Mono", monospace; color: var(--ink-sub); background: var(--sunken);
}
.gate-chip[data-state="blocked"] { color: #8A4008; background: #FDF1E3; }
.gate-chip[data-state="open"], .gate-chip[data-state="ready"] { color: #14663A; background: #E9F6EE; }
.gate-conds {
  display: grid; grid-template-columns: 1fr 1fr; gap: 3px 14px;
  margin-top: 7px; padding-top: 7px; border-top: 1px solid var(--border);
}
.gate-cond { display: flex; align-items: center; gap: 5px; min-width: 0; }
.gate-cond-dot { flex: none; width: 5px; height: 5px; border-radius: 50%; background: #C6CDD9; }
.gate-cond[data-state="ok"] .gate-cond-dot { background: #15803D; }
.gate-cond[data-state="wait"] .gate-cond-dot { background: #1D4ED8; }
.gate-cond[data-state="fail"] .gate-cond-dot { background: #B45309; }
.gate-cond-label {
  font-size: 9.5px; color: var(--ink-2);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.gate-cond-val { margin-left: auto; font: 8.5px/1 "JetBrains Mono", monospace; color: var(--ink-mut); white-space: nowrap; }
.gate-cond[data-state="fail"] .gate-cond-val { color: #8A4008; }
.gate-foot { display: flex; align-items: center; gap: 8px; margin-top: 8px; }
.gate-note { font: 8.5px/1.4 "JetBrains Mono", monospace; color: var(--ink-mut); }
.gate-note[data-state="blocked"] { color: #8A4008; }
.gate-act { margin-left: auto; }
.gate-go {
  border: 1px solid var(--border-2); background: #fff; cursor: pointer;
  font: 9.5px/1 Inter, sans-serif; color: var(--ink-2);
  padding: 4px 8px; border-radius: 6px;
}
.gate-go:hover:not(:disabled) { border-color: var(--accent); color: var(--accent); }
.gate-go:disabled { color: #A6AEBB; background: #F7F8FA; cursor: not-allowed; }
.gate-go:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
.gate[data-state="open"] .gate-go:not(:disabled), .gate[data-state="ready"] .gate-go:not(:disabled) { border-color: #15803D; color: #14663A; }

/* ---------- card micro-furniture ---------- */
.dir-glyph { flex: none; width: 9px; height: 9px; border-radius: 2px; border: 1px solid var(--border-2); background: #fff; }
.dir-glyph[data-state="done"] { border-color: #15803D; background: #15803D; box-shadow: inset 0 0 0 2.5px #fff; }
/* A solid fill reads as "checked", which contradicts the 0/4 count. Active is a
   ring: same size, no fill, so done and in-progress never look alike. */
.dir-glyph[data-state="now"] { border-color: var(--accent); background: #EEF0FE; box-shadow: inset 0 0 0 2px #fff; }
.node-pct[data-wide="true"] { color: var(--ink-sub); }
.hop-time { margin-left: 6px; color: #A6AEBB; }
.board-sub {
  margin: 2px 0 0; font: 8.5px/1.4 "JetBrains Mono", monospace;
  color: var(--ink-mut); letter-spacing: .02em;
}
.board-sub[data-over="true"] { color: #8A4008; }
.board-flag {
  display: inline-flex; align-items: center; gap: 3px;
  margin-left: 6px; padding: 1px 4px; border-radius: 4px;
  background: #FDF1E3; color: #8A4008; font: 8.5px/1.3 "JetBrains Mono", monospace;
}

/* ---------- drawer delivery list ---------- */
.dr-tasks { display: flex; flex-direction: column; gap: 1px; margin: 3px 0 0; }.dr-task {
  display: flex; align-items: center; gap: 7px;
  padding: 3px 0; border-bottom: 1px solid var(--border);
}
.dr-task:last-child { border-bottom: 0; }
.dr-task-box { display: flex; align-items: center; gap: 6px; flex: 1; min-width: 0; cursor: pointer; }
.dr-task-box input {
  flex: none; width: 11px; height: 11px; margin: 0;
  accent-color: var(--accent); cursor: pointer;
}
.dr-task-box input:disabled { cursor: not-allowed; }
.dr-task-label {
  font-size: 10.5px; color: var(--ink-2); line-height: 1.4;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.dr-task[data-check="done"] .dr-task-label { color: var(--ink-mut); text-decoration: line-through; }
.dr-task[data-check="current"] .dr-task-label { color: var(--ink); font-weight: 500; }
.dr-task-own { flex: none; font: 8.5px/1 "JetBrains Mono", monospace; color: #A6AEBB; }
.dr-task-lock {
  flex: none; padding: 1px 4px; border-radius: 3px;
  background: #FDF1E3; color: #8A4008; font: 8px/1.3 "JetBrains Mono", monospace;
}

/* ---------- avatar picker: named models ---------- */
.pk-name {
  max-width: 100%; font: 8px/1.15 "JetBrains Mono", monospace; color: var(--ink-mut);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}

@media (prefers-reduced-motion: reduce) {
  .av .av-head, .av .av-shoulder, .av .av-gaze, .av .av-open, .av .av-shut,
  .av svg { animation: none !important; }
  .av .av-photo { animation: none !important; }
  .av .av-shut { opacity: 0; }
  .drawer { animation: none; }
  .meter-fill { transition: none; }
}

/* ---------- responsive ---------- */
@media (max-width: 1180px) {
  .legend-item:nth-child(n + 3) { display: none; }
  .rb-occ { display: none; }
}
@media (max-width: 1000px) {
  .split { grid-template-columns: minmax(0, 54fr) minmax(0, 46fr); }
  .legend { display: none; }
  .dir-grid { grid-template-columns: 1fr; }
  .node-log { font-size: 9px; }
  .seg button { padding: 4px 5px; }
}
@media (max-width: 820px) {
  .app { grid-template-rows: 46px minmax(0, 1fr); overflow: auto; }
  .split { grid-template-columns: minmax(0, 1fr); grid-template-rows: minmax(320px, 1fr) minmax(360px, 1fr); overflow: visible; }
  .chat { border-right: 0; border-bottom: 1px solid var(--border); }
  .board { min-height: 360px; }
  .drawer { width: 100%; }
}
`;

ReactDOM.createRoot(document.getElementById('root')).render(<App />);
