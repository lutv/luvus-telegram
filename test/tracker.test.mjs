import assert from "node:assert/strict";
import test from "node:test";
import { createStateTracker } from "../src/tracker.mjs";

function makeAgent(pane, status, workspace = "demo-app") {
  return { pane, status, workspace_name: workspace, agent: "antigravity" };
}

test("tracker emits zero alerts on initial snapshot", () => {
  let now = 1000;
  const tracker = createStateTracker({ workingIdleMinMs: 10000, nowFn: () => now });

  const initial = tracker.reconcileAgents([
    makeAgent("1", "blocked"),
    makeAgent("2", "done"),
    makeAgent("3", "working"),
  ]);
  assert.deepEqual(initial, []);
});

test("tracker emits on blocked, working->done, and debounced working->idle without duplicates", () => {
  let now = 1000;
  const tracker = createStateTracker({ workingIdleMinMs: 10000, nowFn: () => now });

  tracker.reconcileAgents([
    makeAgent("1", "idle"),
    makeAgent("2", "working"),
    makeAgent("3", "working"),
  ]);

  // Pane 1 becomes blocked; Pane 2 finishes after 2s (idle < 10s suppressed); Pane 3 becomes done
  now = 3000;
  const step1 = tracker.reconcileAgents([
    makeAgent("1", "blocked"),
    makeAgent("2", "idle"),
    makeAgent("3", "done"),
  ]);
  assert.deepEqual(
    step1.map((e) => [e.kind, e.agent.pane]),
    [
      ["agent_blocked", "1"],
      ["agent_done", "3"],
    ]
  );

  // Repeated same state produces no duplicate alerts
  now = 4000;
  const step2 = tracker.reconcileAgents([
    makeAgent("1", "blocked"),
    makeAgent("2", "working"),
    makeAgent("3", "done"),
  ]);
  assert.deepEqual(step2, []);

  // Pane 2 works for >= 10s then becomes idle -> emits agent_done
  now = 15000;
  const step3 = tracker.reconcileAgents([
    makeAgent("1", "blocked"),
    makeAgent("2", "idle"),
    makeAgent("3", "done"),
  ]);
  assert.deepEqual(
    step3.map((e) => [e.kind, e.agent.pane]),
    [["agent_done", "2"]]
  );
});

test("tracker suppresses notifications when muted and does not replay stale transitions on unmute", () => {
  let now = 1000;
  const tracker = createStateTracker({ nowFn: () => now });

  tracker.reconcileAgents([makeAgent("1", "working")]);
  tracker.setMuted(true);

  now = 5000;
  const mutedAlerts = tracker.reconcileAgents([makeAgent("1", "blocked")]);
  assert.deepEqual(mutedAlerts, []);

  tracker.setMuted(false);
  now = 6000;
  // Still blocked -> no stale replay
  assert.deepEqual(tracker.reconcileAgents([makeAgent("1", "blocked")]), []);
});

test("tracker deduplicates automation history runs across polls", () => {
  const tracker = createStateTracker();
  assert.deepEqual(
    tracker.reconcileAutomationHistory([{ run_id: "r1", status: "completed" }]),
    []
  );

  const next = tracker.reconcileAutomationHistory([
    { run_id: "r1", status: "completed" },
    { run_id: "r2", status: "running" },
    { run_id: "r3", status: "failed" },
  ]);
  assert.deepEqual(
    next.map((e) => [e.kind, e.run.run_id]),
    [["automation_finished", "r3"]]
  );

  // r2 finishes on next poll
  const next2 = tracker.reconcileAutomationHistory([
    { run_id: "r2", status: "completed" },
    { run_id: "r3", status: "failed" },
  ]);
  assert.deepEqual(
    next2.map((e) => [e.kind, e.run.run_id]),
    [["automation_finished", "r2"]]
  );
});
