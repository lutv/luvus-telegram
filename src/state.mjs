import fs from "node:fs";
import path from "node:path";

const DEFAULT_STATE = {
  activePane: null,
  muted: false,
  lastUpdateId: 0,
  pinnedStatusMsgId: null,
  paneSessions: {},
  outbox: [],
};

/**
 * Atomic JSON state store for active target, mute flag, and polling offset.
 * @param {string} stateFilePath
 */
export function createStateStore(stateFilePath) {
  let state = { ...DEFAULT_STATE };

  function load() {
    try {
      if (fs.existsSync(stateFilePath)) {
        const parsed = JSON.parse(fs.readFileSync(stateFilePath, "utf8"));
        state = {
          activePane: parsed.activePane ? String(parsed.activePane) : null,
          muted: Boolean(parsed.muted),
          lastUpdateId: Number.isInteger(parsed.lastUpdateId) ? parsed.lastUpdateId : 0,
          pinnedStatusMsgId: Number.isInteger(parsed.pinnedStatusMsgId)
            ? parsed.pinnedStatusMsgId
            : null,
          paneSessions:
            parsed.paneSessions && typeof parsed.paneSessions === "object" && !Array.isArray(parsed.paneSessions)
              ? { ...parsed.paneSessions }
              : {},
          outbox: Array.isArray(parsed.outbox)
            ? parsed.outbox
                .filter((item) => item && typeof item === "object" && item.id && item.kind)
                .slice(-25)
            : [],
        };
      }
    } catch {
      state = { ...DEFAULT_STATE };
    }
    return { ...state };
  }

  function save() {
    const dir = path.dirname(stateFilePath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmpPath = `${stateFilePath}.tmp.${process.pid}`;
    fs.writeFileSync(tmpPath, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
    fs.renameSync(tmpPath, stateFilePath);
  }

  function get() {
    return { ...state };
  }

  function update(patch) {
    state = { ...state, ...patch };
    save();
    return { ...state };
  }

  return { load, get, update };
}
