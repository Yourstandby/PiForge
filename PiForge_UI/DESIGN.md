---
version: alpha
name: PiForge Agent Workspace
description: Light, IDE-density multi-agent workspace — 55% chat stream with code, 45% task flow board on one vertical handoff bus, with a recruitable agent tree and a three-state contractor lifecycle.
colors:
  background: "#F9FAFB"
  surface: "#FFFFFF"
  surfaceSunken: "#F4F5F7"
  canvas: "#FBFBFD"
  ink: "#0F1729"
  inkSecondary: "#3F4757"
  inkMuted: "#5A6272"
  inkSubtle: "#6B7280"
  border: "#E8EAEE"
  borderStrong: "#DFE3E9"
  accent: "#4F46E5"
  accentSoft: "#EEF0FE"
  rail: "#C5CDD9"
  railPending: "#B45309"
  statusWorking: "#15803D"
  statusBlocked: "#B45309"
  statusThinking: "#1D4ED8"
  statusIdle: "#9AA3B0"
typography:
  sans:
    fontFamily: 'Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif'
    fontSize: 13px
    fontWeight: 400
    lineHeight: 1.5
    letterSpacing: -0.006em
  mono:
    fontFamily: '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace'
    fontSize: 11.2px
    fontWeight: 400
    lineHeight: 1.72
    letterSpacing: 0
  pageTitle:
    fontFamily: 'Inter, sans-serif'
    fontSize: 12.5px
    fontWeight: 600
    lineHeight: 1.35
    letterSpacing: -0.01em
  body:
    fontFamily: 'Inter, sans-serif'
    fontSize: 12.6px
    fontWeight: 400
    lineHeight: 1.68
  meta:
    fontFamily: '"JetBrains Mono", monospace'
    fontSize: 9px
    fontWeight: 400
    lineHeight: 1.6
    letterSpacing: 0.03em
spacing:
  unit: 4px
  topbarHeight: 46px
  boardPadding: 14px
  railGutter: 54px
  busAxis: 22px
  recruitIndent: 22px
  childGutter: 32px
  cardGap: 8px
  blockGap: 14px
radius:
  chip: 5px
  control: 7px
  field: 10px
  node: 11px
  pill: 999px
shadow:
  card: '0 1px 2px rgba(16,24,40,.06)'
  selectedNode: '0 1px 2px rgba(16,24,40,.06), 0 6px 20px -12px rgba(16,24,40,.28)'
  drawer: '-16px 0 34px -22px rgba(16,24,40,.34)'
  focusRing: '0 0 0 3px rgba(79,70,229,.12)'
---

## Overview

PiForge is a local multi-agent developer tool. This surface is the **collaboration
workspace** for one task: a chat stream on the left where five agents report work, and a
**task flow board** on the right where the same agents appear as a pipeline on a single
vertical handoff bus.

Voice: precise engineering instrument. Neutral gray-50 chrome, white surfaces, crisp 1px
borders, density close to an IDE. All saturation is spent on four status colors and the
single indigo accent. Chinese product chrome, English agent names, machine terms and code.
No dark surfaces, no gradients as fills, no isometric rooms, no scene furniture — an agent
is a 2D **head-and-shoulder crop in a circle**, never a body, a desk, a room or a floor
plane. One avatar form only: there is no full-body mode and no shape switch.

## Layout

- `46px` top bar: brand mark, breadcrumb chips (`workspace/piforge` › `segment-core`, plain
  chips, no fake navigation), run state, sample-data badge, participant stack.
- Body: `grid-template-columns: minmax(0,55fr) minmax(0,45fr)`. The split is horizontal at
  every width above `820px`; below that only, it becomes two rows (unavoidable on phones).
- Left column: thread header (title, derived agent counts, focus chip, 全部 / 阻塞项 / 待批准
  filter) → scrollable stream → composer. The stream is **not pinned on load**; it scrolls only
  after a send or a locate.
- Right column, top to bottom: header (title, `N nodes · M active · K 归队`, legend, sim toggle)
  → recruit bar → scrolling board body → `30px` footer (keyboard hint, handoff count,
  sample-data marker).

Every count on screen — header, stream meta, participant stack, footer — is derived from the
same `agents` map. Nothing is a literal.

## Task flow board

The board is **one vertical swimlane, never two columns**.

- The full-width Director card sits first; `.bus` follows with the single vertical spine at
  `left: 22px`, running from the Director's bottom edge to the last card's centre.
- Each worker is wrapped in `.slot`; `.slot::before` / `::after` draw the 30px tap and its
  arrowhead into the card's left edge. **Handoffs therefore never cross** — everything reads
  top → bottom on one axis, then left → right on a 30px tap.
- A recruited child sits in `.kids` (`margin-left: 44px`, its own short sub-axis at `left: 0`)
  and its slot indents a further `32px`. The parent grows a `.stem` from its centre down to the
  sub-axis, so a branch reads as an elbow rather than a floating card.
- `.bus-end` closes the axis with live counts (`4 tracks · 7 handoffs · 等待 gate`).

### DFS is the invariant

Render order comes from `dfsOrder(agents)` — children are emitted immediately after their
parent. That is the whole reason branches cannot cross and why a branch stays contiguous under
recruitment. Recruiting and recalling must never bypass it; the recall path relies on it to drop
a node back into its original position.

### Edges are derived, never listed

`deriveHandoffs(agents)` emits the standing pipeline (`coder → qa`, `ui → qa`, `qa → ops`) plus
one tree edge per non-root node, and drops any edge whose endpoint is archived or released. Edge
state is a function of the two agents' statuses (`blocked` if either side is blocked, `done` if
either is idle, `pending` if the child is awaiting approval). Never store edge state.

### Edge restraint

`--rail-o` (tweak: `railRestraint`, default `0.85`) governs the bus; taps use
`--tap-o = --rail-o * .68` so branches always read quieter than the spine. Hovering, focusing
or selecting a node promotes **only that node's** tap, tick and label to full accent. The
inbound label (`spec` / `brief` / `impl` / `gate`) is hidden at rest and fades in on that hot
state — never all labels at once.

### Card density — two levels

- **Rest**: avatar, name + short code, role, status chip, one mono log line, `n%`, a 3px meter
  and the outbound hop (`→ QA · impl`, `↳ 性能优化` for a leaf). Nothing else.
- **Pending** (recruit awaiting approval): dashed 1px border, desaturated avatar, `待批准` chip,
  log line replaced by the trigger reason, meter at 35% opacity.
- **Recalled**: a blue `已召回` chip beside the name; progress restarts at 40%.
- Actions always live in the drawer, never on the card. The Director card alone carries the
  4-item dispatch checklist, as a second grid row.

## Agents and the tree

`agents` is one map; every surface reads it. Each node carries:

| field | meaning |
|---|---|
| `parent` / `depth` / `seq` | tree position; `seq` keeps DFS order stable |
| `state` | lifecycle: `active` · `pending` · `archived` · `released` · `dismissed` |
| `status` | live signal: `working` · `blocked` · `thinking` · `idle` |
| `look` / `avatar` | procedural spec, or a preset/custom override |
| `born` / `rounds` / `recalls` / `doneCount` | progression, silent rounds, recall count |

**`state` and `status` are orthogonal and must never be merged.** A node can be `pending` and
`idle`, or `active` and `blocked`. Merging them makes "awaiting approval" indistinguishable from
"doing nothing".

## Recruitment

Recruits come from a fixed four-role roster (Perf / Test / Docs / TokenOps) so the tree stays
legible; free-text roles scatter the same job across nodes.

- Caps: `2` recruited children per parent, `depth 2`, `9` total occupied. The four seed members
  are a standing team and do **not** consume the Director's quota.
- `recruitPolicy` (tweak) is the behaviour switch: `ask` leaves a pending card plus an
  approving block in the stream, `auto` hires immediately, `off` only hires when clicked.
- Occupancy counts `active + pending + archived`. A `released` node frees its slot and also
  frees its roster role, which is what makes `释放名额` consequential.
- Every hire must state its trigger (`12 files · 超阈值`). A recruit with no reason is a bug.

### Avatars

`AgentAvatar` is the **only** avatar renderer, used by the stream, node cards, drawer and
participant stack. One resolver, four sources, in priority order:

1. `custom` — an uploaded image, `object-fit: cover` in a circular mask (enforces 1:1)
2. `preset` — one of 12 same-source presets
3. `procedural` — the agent's own `look` spec
4. initial letter — the only fallback, for an agent with no look at all

All procedural and preset heads share one crop, one light direction (`0.15,0 → 0.6,1`) and one
neutral gray ground (`#F5F7FA → #DCE1E8`). Only hair silhouette, glasses and shirt hue differ.
No pastel per-agent backgrounds — that is what made earlier passes look assembled from separate
assets.

Uploads are capped at 1MB, rejected with an inline message otherwise, and stay **in memory**;
the picker says so (`仅本机内存，刷新即失`) rather than pretending to persist.

## Motion

`avatarMotion` (tweak) selects implemented behaviour, not a decoration:

- `off` — static; also the automatic state for any blocked agent, so the board can settle.
- `idle` — the single loop: head `±max(1.6px, size×0.055)` at 4.2s, shoulders `scaleY(1.05)` at 5.6s
  (phase-offset), gaze `±0.6px` at 7.4s, double-blink at 5.4s. There is no second vocabulary — the
  head-shoulder crop is the only avatar, so one loop covers every surface.
- `scripted` — the same vocabulary, faster (head 2.9s, blink 3.7s). Not a second animation set.

### The perception floor

Anything under ~1.5px of displacement, or a scale under ~5%, is antialiased into nothing at these
sizes. The first pass failed exactly here: a 2px eye scaled to `0.12` is 0.24px of ink, and a
`scaleY(1.03)` shoulder on a 28px avatar is 0.4px. Both read as a still image.

So amplitudes are declared in **CSS px** and converted to SVG user units by `--av-k` (40/size):

```
--av-bob: max(1.6px, size × 0.055)   →  1.6px at 20px, 2.1px at 38px
--av-k:   40 / size                  →  transform: translateY(calc(var(--av-k) * var(--av-bob)))
```

`--av-vitality` (tweak `avatarVitality`) multiplies the head travel for calibration. `--av-d` is a
negative delay derived from the component uid, so a column of heads never blinks in unison.

### Blink is a drawn lid, not a squashed dot

`.av-open` (the pupils) and `.av-shut` (two 0.95-stroke lid arcs) cross-fade on hard steps, ~90ms
twice per cycle. A closed eye is therefore still a legible mark at 26px, whereas `scaleY` collapsed
the pupil into a sub-pixel smudge.

`prefers-reduced-motion` disables every avatar animation and pins `.av-shut` to `opacity: 0`.
Only `transform` and `opacity` animate. No file assets, no Lottie, no sprite sheets — the avatar
is inline SVG and stays programmatic at every size.

## Avatar shape

One framing, no switch. An agent is a **head-and-shoulders crop in a circle**: head fills the
upper frame, shoulders reach the lower edge, chin sits just below centre. There is no
`avatarStyle` tweak and no full-body branch — the earlier Q 版 figure (2.2 heads, contact
shadow) was removed rather than iterated, because a full body cannot be read at the 20–34px
sizes the board actually uses.

Resolution runs through the single `AgentAvatar` source order — `custom > preset > procedural >
initial` — so one replacement re-frames the stream, node cards, drawer and participant stack
together. Nothing is prop-drilled and no second resolver exists.

Sizes in use: `20px` participant stack, `26px` message rows, `28–34px` node cards, `38px` drawer.
`--av-k = 40 / size` keeps the drawn geometry identical across all four — only the CSS px
amplitude is recomputed.

## Drawer

Selecting a node opens an **overlay drawer inside the board** (`position: absolute`, `width:
min(366px, 94%)`) over a `rgba(15,23,41,.13)` scrim. It never squeezes the canvas, so spatial
memory survives.

- `role="dialog"` + `aria-modal`, labelled by the agent name.
- Focus moves to the close button on open, is trapped for `Tab`, and returns to the originating
  node button on close.
- `Esc` closes the avatar picker first if it is open, then the drawer. Focus returns to the
  originating node.
- The footer swaps by lifecycle state, never more than three actions: pending → `批准入场` /
  `拒绝`; archived → `重新召回` / `释放名额` / `定位会话`; blocked → `解除阻塞` / `重新分配` /
  `归队`; otherwise → `定位会话` / `归队`.
- Blocked agents expose `解除阻塞` / `重新分配`; both mutate shared state (status override,
  progress delta, an appended Director message) rather than showing a toast.

## Lifecycle

Three terminal states, all reusing the existing collapsed treatment. **Archive is the default,
deletion is the exception, quota recovery is manual.**

- `archived` — 归队. The node leaves the bus, its edges drop, and it collapses into the
  `回收池` tail as one dashed row (`perf-01 · 已归队 · 3 项`). It still occupies a slot, so the
  role stays reserved.
- `released` — 释放名额. Same row plus a `名额已释放` tag; now the slot and the role are free.
- `dismissed` — rejection of a `pending` card only. A node that has done work is never
  hard-deleted; removing it would erase the record of files it touched.

Auto-archive: a non-seed `active` node that reaches 100% archives itself after **3 silent
rounds**, and writes an undoable `archive` record into the stream. `blocked` nodes are exempt —
they may still be waiting on a human. `重新召回` reuses the same ID and history, returns the node
to its DFS position, and marks it `已召回`.

## Interaction contract

- Click / `Enter` / `Space` on a node → `select(id)`: sets the board selection and opens the
  drawer. Hiring never steals focus; the drawer opens only on an explicit node action.
- `↑ ↓ Home End` move focus between the `active` nodes in DFS order. Archived rows are skipped
  by arrow keys but remain in the normal `Tab` order.
- `全部 / 阻塞项 / 待批准` filter the stream from the same maps the board renders, so resolving
  a block or approving a hire removes it from the filter result.
- `阻塞项` is a live-status filter; `待批准` is a lifecycle filter. Keeping them apart stops a
  pending hire from masquerading as a blocker.
- Status semantics are fixed: green = working, amber = blocked, blue = thinking, gray = idle.

## Tweaks

Declared in `App.jsx` as `TWEAK_DEFAULTS`: `accentColor`, `density`, `railRestraint`,
`recruitPolicy`, `avatarMotion`. Defaults in the source must stay equal to the rendered values.

| tweak | binding | kind |
|---|---|---|
| `accentColor` | `--accent` via `--ocd-tweak-accent-color` | visual |
| `density` | `--d`, consumed as `calc(var(--d) * Npx)` on card padding | visual |
| `railRestraint` | `--rail-o`, with `--tap-o = --rail-o * .72` | visual |
| `recruitPolicy` | `ask` / `auto` / `off` — selects which hire path runs | structural |
| `avatarMotion` | `off` / `idle` / `scripted` — selects the motion class | structural |

The two structural tweaks are read through `useTweakVar`, which reads the injected custom
property and re-reads it when the host writes to `documentElement`. They must keep selecting
implemented behaviour, not inert JSON.


## Revision · gate, delivery list, illustration geometry

These settle open items from the previous pass and supersede any earlier wording that
conflicts with them.

### Illustration frame mechanics

The bitmap layer keeps the whole figure: frame width is `size × 0.8`, corner radius
`size × 0.2`, and the image is `object-fit: contain` with `object-position: 50% 100%`.
The bottom anchor is what stands the feet on the tinted ground — a centred `contain`
would float the figure. A 58% × 13% ellipse at 22% of the agent's status colour sits
behind the figure as a ground glow, so the model is still identifiable at 20px. The
image carries `z-index: 1` so the glow stays behind it; any control that overlaps the
avatar (the drawer's replace-avatar badge) must therefore be at `z-index: 2`.
Card avatars are 40 (director) / 36 (worker); the drawer uses 56, where a face is
readable. The fallback circle keeps `--av-k = 40 / size`.

### Gate is the lane's terminus

The board no longer ends in empty space. A gate card closes the single swimlane,
connected by the bus spine running to the board's bottom edge plus a 22px continuation
stub. No animation on the gate: a pulsing gate reads as a status light, and this is a
decision.

- Conditions are **derived**, never hand-listed: impl landed (coder working), status
  tokens wired (ui working), 24-case regression (qa working), manual sign-off
  (`gateOpen`). Each row shows a 5px state dot — grey todo, blue waiting, green ok,
  amber failed — plus a right-aligned value.
- Four states: `blocked` (any condition failed) → `hold` (waiting, not ready) →
  `ready` (the three technical conditions ok) → `open` (released).
- **The manual sign-off is not one of its own preconditions.** Only the three technical
  conditions decide whether release is offered, otherwise the gate deadlocks and nothing
  can ever ship.
- The one enabled action is always the one that is possible: `解除阻塞` while blocked
  (names the blocking owner and fixes that agent), `放行 10% 灰度` while ready.
  Releasing is a real transition — Ops leaves Idle at 24%, the canary deliverable
  becomes tickable, and the stream records it.

### Delivery list ownership

`tasks` lives in `App`, above both columns, so a tick cannot make the panes disagree.
Three states: `done` / `active` / `gated`. The Director card shows the list compactly;
the drawer carries the only real checkboxes. A `gated` row is disabled with an `等 gate`
chip and a reason title until the gate opens. `active` renders as a ring, never a solid
fill — a filled square reads as "checked" and contradicts the `0/4` count. Labels carry
no parenthetical wait-state, because a stale `（等 gate）` would contradict an open gate.

### Keyboard

`↑ ↓` move node focus, `⏎` opens the focused node natively, `N` recruits, `A` approves
and `R` rejects the single pending seat, `esc` closes the drawer and then the picker.
`A`/`R` are inert when no seat is pending; `N` is silent when the quota or cap refuses.
Board shortcuts do not fire while the drawer is open or from a text field.


## Capability surface

Each seat declares its own capability surface: a `skill` is a local, scope-limited tool
grant, an `mcp` entry is an external server reached over a transport (`stdio` / `sse`).
Both are **declarations on the agent record** the cards already read — no second roster,
no parallel store.

- Read order is declaration → grant → derived state. `listCaps` never writes: a missing
  per-agent copy falls back to the seat declaration, so a freshly recruited node already
  owns a surface with no seeding step.
- Four derived states, never a display flag: `on` (已授权 / 已连接), `revoked` (user
  withdrew it), `gated` (blocked by the gate), `suspended` (归队). A pending node reads
  `待批准`.
- **There is one gate.** `deploy.canary` carries `requires: 'gate'` and resolves against
  the same gate the delivery list waits on. A skill never gets a private lock, and
  "deliverable released but skill still locked" cannot happen.
- The card carries only the **size** of the surface: a mono `S2 M1` badge, turning amber
  via `data-warn` when a row is gated. Revoking a grant drops the count immediately —
  that count is the visible proof the drawer did something.
- The drawer is the only edit surface: `Skills · 本地工具授权` and `MCP · 外部服务连接`
  groups, each row `id / scope · transport / call count / state button`. The 可接入 strip
  offers unattached pool entries; an attached row can be removed with `✕`.
- Every grant, attach and detach writes a `record` block (kind `grant`) into the stream,
  so a capability change has an audit trail rather than a toast.
- An external call is an ordinary `tool` block in the stream (`mcp:playwright`), reusing
  the existing ok/fail tone. No new block type, no legend.
