const TERMINAL_RUN_STATES = new Set([
  "completed",
  "done",
  "succeeded",
  "review",
  "failed",
  "error",
]);

/**
 * Pure deterministic tracker for proactive agent & automation notifications.
 * Suppresses initial startup snapshots so booting never replays stale alerts.
 *
 * @param {{ workingIdleMinMs?: number, nowFn?: () => number }} [options]
 */
export function createStateTracker({
  workingIdleMinMs = 10000,
  nowFn = () => Date.now(),
} = {}) {
  let initializedAgents = false;
  let initializedRuns = false;
  let muted = false;

  // Map<paneId, { status: string, workingSince: number | null }>
  const paneStates = new Map();
  // Map<runKey, string> -> last notified status
  const seenRuns = new Map();

  function setMuted(value) {
    muted = Boolean(value);
  }

  function isMuted() {
    return muted;
  }

  /**
   * Reconcile current `luvus agent list` snapshot and emit state-change alerts.
   * @param {Array<object>} agents
   * @returns {Array<{ kind: string, agent: object }>}
   */
  function reconcileAgents(agents) {
    const now = nowFn();
    const alerts = [];
    const activePanes = new Set();

    for (const agent of agents ?? []) {
      const pane = String(agent.pane);
      activePanes.add(pane);
      const nextStatus = String(agent.status ?? "unknown").toLowerCase();
      const prev = paneStates.get(pane);

      if (!initializedAgents || !prev) {
        paneStates.set(pane, {
          status: nextStatus,
          workingSince: nextStatus === "working" ? now : null,
        });
        continue;
      }

      let nextWorkingSince = prev.workingSince;
      if (nextStatus === "working") {
        if (prev.status !== "working") {
          nextWorkingSince = now;
        }
      } else if (nextStatus !== "idle" && nextStatus !== "done") {
        nextWorkingSince = null;
      }

      if (nextStatus !== prev.status) {
        if (nextStatus === "blocked") {
          if (!muted) alerts.push({ kind: "agent_blocked", agent });
        } else if (nextStatus === "error" || nextStatus === "failed") {
          if (!muted) alerts.push({ kind: "agent_error", agent });
        } else if (nextStatus === "done" && prev.status === "working") {
          if (!muted) alerts.push({ kind: "agent_done", agent });
        } else if (nextStatus === "idle" && prev.status === "working") {
          const elapsed = prev.workingSince !== null ? now - prev.workingSince : 0;
          if (elapsed >= workingIdleMinMs && !muted) {
            alerts.push({ kind: "agent_done", agent });
          }
        }
      }

      if (nextStatus !== "working") {
        nextWorkingSince = null;
      }

      paneStates.set(pane, {
        status: nextStatus,
        workingSince: nextWorkingSince,
      });
    }

    // Prune closed panes so reopened panes start fresh
    for (const pane of paneStates.keys()) {
      if (!activePanes.has(pane)) {
        paneStates.delete(pane);
      }
    }

    if (!initializedAgents) {
      initializedAgents = true;
      return [];
    }

    return alerts;
  }

  /**
   * Reconcile automation history runs and emit alerts once per terminal run status.
   * @param {Array<object>} runs
   * @returns {Array<{ kind: string, run: object }>}
   */
  function reconcileAutomationHistory(runs) {
    const alerts = [];

    for (const run of runs ?? []) {
      const runId = String(
        run.run_id ?? run.id ?? `${run.automation_id ?? "auto"}:${run.started_at ?? run.created_at ?? ""}`
      );
      if (!runId) continue;

      const status = String(run.status ?? run.state ?? "").toLowerCase();
      const prevStatus = seenRuns.get(runId);

      if (!initializedRuns) {
        seenRuns.set(runId, status);
        continue;
      }

      if (prevStatus !== status) {
        seenRuns.set(runId, status);
        if (TERMINAL_RUN_STATES.has(status) && !muted) {
          alerts.push({ kind: "automation_finished", run });
        }
      }
    }

    // Bound memory if many runs accumulate
    if (seenRuns.size > 500) {
      const excess = seenRuns.size - 500;
      let removed = 0;
      for (const k of seenRuns.keys()) {
        seenRuns.delete(k);
        removed += 1;
        if (removed >= excess) break;
      }
    }

    if (!initializedRuns) {
      initializedRuns = true;
      return [];
    }

    return alerts;
  }

  return {
    setMuted,
    isMuted,
    reconcileAgents,
    reconcileAutomationHistory,
  };
}
