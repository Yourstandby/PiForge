import test from "node:test";
import assert from "node:assert/strict";
import {
  ExtensionUiBridge,
  type ExtensionUiNotifyEvent,
  type ExtensionUiRequestEvent,
} from "./extension-ui-bridge.ts";

test("对话框对外信号：弹窗发 interrupt，答复发 resume", async () => {
  const signals: Array<Record<string, unknown>> = [];
  const bridge = new ExtensionUiBridge(
    () => {},
    (event) => signals.push(event as unknown as Record<string, unknown>),
  );
  void bridge.confirm("Allow?", "rm -rf /");
  assert.equal(signals.length, 1);
  assert.equal(signals[0].type, "interrupt");
  assert.equal(signals[0].kind, "approval");
  assert.equal((signals[0].payload as Record<string, unknown>).method, "confirm");
  const id = signals[0].id as string;
  assert.equal(bridge.respond({ id, confirmed: true }), null);
  assert.deepEqual(signals[1], { type: "resume", id, decision: "approve" });
});

test("取消答复发 reject", async () => {
  const signals: Array<Record<string, unknown>> = [];
  const bridge = new ExtensionUiBridge(
    () => {},
    (event) => signals.push(event as unknown as Record<string, unknown>),
  );
  void bridge.confirm("Allow?", "detail");
  const id = signals[0].id as string;
  assert.equal(bridge.respond({ id, cancelled: true }), null);
  assert.deepEqual(signals[1], { type: "resume", id, decision: "reject", note: "cancelled" });
});

test("confirm resolves true/false from respond", async () => {
  const events: ExtensionUiRequestEvent[] = [];
  const bridge = new ExtensionUiBridge((e) => {
    if (e.type === "extension_ui_request") events.push(e);
  });
  const p = bridge.confirm("Allow?", "rm -rf /");
  assert.equal(events.length, 1);
  assert.equal(events[0].method, "confirm");
  const err = bridge.respond({ id: events[0].id, confirmed: true });
  assert.equal(err, null);
  assert.equal(await p, true);

  const p2 = bridge.confirm("Allow?", "again");
  const id2 = events[1].id;
  bridge.respond({ id: id2, confirmed: false });
  assert.equal(await p2, false);
});

test("cancel resolves false for confirm and undefined for select", async () => {
  const events: ExtensionUiRequestEvent[] = [];
  const bridge = new ExtensionUiBridge((e) => {
    if (e.type === "extension_ui_request") events.push(e);
  });
  const c = bridge.confirm("t", "m");
  bridge.respond({ id: events[0].id, cancelled: true });
  assert.equal(await c, false);

  const s = bridge.select("pick", ["a", "b"]);
  bridge.respond({ id: events[1].id, cancelled: true });
  assert.equal(await s, undefined);
});

test("select resolves value", async () => {
  const events: ExtensionUiRequestEvent[] = [];
  const bridge = new ExtensionUiBridge((e) => {
    if (e.type === "extension_ui_request") events.push(e);
  });
  const p = bridge.select("pick", ["Trust", "Deny"]);
  bridge.respond({ id: events[0].id, value: "Trust" });
  assert.equal(await p, "Trust");
});

test("unknown id returns error", () => {
  const bridge = new ExtensionUiBridge(() => {});
  assert.match(bridge.respond({ id: "nope", confirmed: true })!, /Unknown/);
});

test("timeout auto-resolves confirm to false", async () => {
  const events: ExtensionUiRequestEvent[] = [];
  const bridge = new ExtensionUiBridge((e) => {
    if (e.type === "extension_ui_request") events.push(e);
  });
  const p = bridge.confirm("t", "m", { timeout: 20 });
  assert.equal(await p, false);
  assert.equal(bridge.pendingCount, 0);
});

test("destroy cancels pending", async () => {
  const bridge = new ExtensionUiBridge(() => {});
  const p = bridge.input("name");
  assert.equal(bridge.pendingCount, 1);
  bridge.destroy();
  assert.equal(await p, undefined);
  assert.equal(bridge.pendingCount, 0);
});

test("notify emits fire-and-forget event", () => {
  const notes: ExtensionUiNotifyEvent[] = [];
  const bridge = new ExtensionUiBridge((e) => {
    if (e.type === "extension_ui_notify") notes.push(e);
  });
  bridge.notify("hello", "warning");
  assert.equal(notes.length, 1);
  assert.equal(notes[0].message, "hello");
  assert.equal(notes[0].notifyType, "warning");
});

test("UI methods survive pi's spread-based uiContext wrapper", async () => {
  // pi's ExtensionRunner.wrapUIPromptContext() rebuilds the context as
  // `{ ...ui, select: ... }`. A class instance would lose every prototype
  // method there while hasUI() stayed true, so extensions crashed with
  // "ctx.ui.notify is not a function" and codemode reported the script failed.
  const events: (ExtensionUiRequestEvent | ExtensionUiNotifyEvent)[] = [];
  const bridge = new ExtensionUiBridge((e) => events.push(e));
  const wrapped = { ...bridge } as Record<string, unknown>;

  for (const name of [
    "notify",
    "select",
    "confirm",
    "input",
    "editor",
    "custom",
    "setStatus",
    "setWidget",
    "getToolsExpanded",
    "getTheme",
    "pendingRequests",
  ]) {
    assert.equal(typeof wrapped[name], "function", name + " must survive the spread");
  }

  // Methods lifted off the prototype must still be bound to the bridge.
  (wrapped.notify as (message: string, type: string) => void)("blocked", "warning");
  const note = events.at(-1);
  assert.equal(note?.type, "extension_ui_notify");
  assert.equal((note as ExtensionUiNotifyEvent).message, "blocked");

  const pending = (wrapped.confirm as (t: string, m: string) => Promise<boolean>)("Allow?", "rm -rf /");
  const request = events.at(-1) as ExtensionUiRequestEvent;
  assert.equal(request.method, "confirm");
  assert.equal(bridge.respond({ id: request.id, confirmed: true }), null);
  assert.equal(await pending, true);
});

test("pendingRequests keeps unanswered dialogs for SSE replay", async () => {
  const bridge = new ExtensionUiBridge(() => {});
  const input = bridge.input("Project name", "my-repo");
  const select = bridge.select("Pick one", ["a", "b"]);

  const pending = bridge.pendingRequests();
  assert.equal(pending.length, 2);
  assert.deepEqual(
    pending.map((request) => ({ method: request.method, title: request.title })),
    [
      { method: "input", title: "Project name" },
      { method: "select", title: "Pick one" },
    ],
  );
  // Payload survives so a late subscriber can rebuild the exact dialog.
  assert.equal(pending[0].placeholder, "my-repo");
  assert.deepEqual(pending[1].options, ["a", "b"]);

  const [first, second] = pending;
  bridge.respond({ id: first.id, value: "ok" });
  bridge.respond({ id: second.id, cancelled: true });
  assert.equal(await input, "ok");
  assert.equal(await select, undefined);
  assert.equal(bridge.pendingRequests().length, 0);
});

test("pendingRequests drops dialogs resolved by timeout or destroy", async () => {
  const bridge = new ExtensionUiBridge(() => {});
  const timedOut = bridge.confirm("t", "m", { timeout: 10 });
  assert.equal(await timedOut, false);
  assert.equal(bridge.pendingRequests().length, 0);

  void bridge.input("name");
  assert.equal(bridge.pendingRequests().length, 1);
  bridge.destroy();
  assert.equal(bridge.pendingRequests().length, 0);
});
