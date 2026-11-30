import test from "node:test";
import assert from "node:assert/strict";
import {
  PROCESS_RESTARTABLE,
  PROCESS_TRANSITIONS,
  ProcessStateError,
  assertTransition,
  canRestart,
  canTransition,
  isTerminalStatus,
  statusAfterExit,
} from "./process-state.ts";

test("state machine allows only the documented edges", () => {
  const legal: Array<[Parameters<typeof canTransition>[0], Parameters<typeof canTransition>[1]]> = [
    ["starting", "running"],
    ["starting", "stopping"],
    ["starting", "stopped"],
    ["starting", "crashed"],
    ["running", "stopping"],
    ["running", "stopped"],
    ["running", "exited"],
    ["running", "crashed"],
    ["stopping", "stopped"],
    ["stopping", "crashed"],
  ];
  for (const [from, to] of legal) {
    assert.equal(canTransition(from, to), true, `${from} → ${to} should be legal`);
    assert.doesNotThrow(() => assertTransition(from, to));
  }

  const illegal: Array<[Parameters<typeof canTransition>[0], Parameters<typeof canTransition>[1]]> = [
    ["starting", "starting"],
    ["running", "starting"],
    ["running", "running"],
    ["stopping", "running"],
    ["stopped", "running"],
    ["stopped", "stopping"],
    ["crashed", "running"],
    ["exited", "running"],
    ["exited", "stopped"],
  ];
  for (const [from, to] of illegal) {
    assert.equal(canTransition(from, to), false, `${from} → ${to} should be illegal`);
    assert.throws(() => assertTransition(from, to), ProcessStateError);
  }
});

test("terminal states never transition on their own", () => {
  for (const status of ["stopped", "crashed", "exited"] as const) {
    assert.equal(isTerminalStatus(status), true);
    assert.deepEqual(PROCESS_TRANSITIONS[status], []);
    assert.equal(canRestart(status), true);
    assert.ok(PROCESS_RESTARTABLE.includes(status));
  }
  for (const status of ["starting", "running", "stopping"] as const) {
    assert.equal(isTerminalStatus(status), false);
    assert.equal(canRestart(status), false);
  }
});

test("a requested stop wins over the exit signal (no crash, no completion)", () => {
  assert.deepEqual(statusAfterExit("stopping", null, "SIGTERM"), {
    status: "stopped",
    exitReason: "stopped",
  });
  assert.deepEqual(statusAfterExit("stopping", 130, "SIGINT"), {
    status: "stopped",
    exitReason: "stopped",
  });
});

test("natural exit is code 0 without a signal", () => {
  assert.deepEqual(statusAfterExit("running", 0, null), {
    status: "exited",
    exitReason: "natural",
  });
  assert.deepEqual(statusAfterExit("starting", 0, null), {
    status: "exited",
    exitReason: "natural",
  });
});

test("an external kill is reported as killed, not as a crash", () => {
  // Termination signals: nobody in this host asked, but the program did not break.
  for (const signal of ["SIGTERM", "SIGINT", "SIGKILL", "SIGHUP"]) {
    assert.deepEqual(statusAfterExit("running", null, signal), {
      status: "stopped",
      exitReason: "killed",
    });
  }
  // Windows taskkill /F: code 1, no signal, nothing on stderr.
  assert.deepEqual(statusAfterExit("running", 1, null, { platform: "win32" }), {
    status: "stopped",
    exitReason: "killed",
  });
  // A requested stop still wins over every kill signature.
  assert.deepEqual(statusAfterExit("stopping", 1, null, { platform: "win32" }), {
    status: "stopped",
    exitReason: "stopped",
  });
});

test("a crash needs evidence: crash signal, stderr, or an unexplained code", () => {
  assert.deepEqual(statusAfterExit("running", null, "SIGSEGV"), {
    status: "crashed",
    exitReason: "crashed",
  });
  assert.deepEqual(statusAfterExit("running", null, "SIGABRT"), {
    status: "crashed",
    exitReason: "crashed",
  });
  // Code 1 with output on stderr is a program failing, not a kill.
  assert.deepEqual(
    statusAfterExit("running", 1, null, { platform: "win32", errorOutput: true }),
    { status: "crashed", exitReason: "crashed" },
  );
  // Code 3 cannot come from taskkill /F, so it stays a crash on every platform.
  assert.deepEqual(statusAfterExit("running", 3, null, { platform: "win32" }), {
    status: "crashed",
    exitReason: "crashed",
  });
  // POSIX exit(1) is a plain crash.
  assert.deepEqual(statusAfterExit("running", 1, null, { platform: "linux" }), {
    status: "crashed",
    exitReason: "crashed",
  });
});
