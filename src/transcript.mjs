import fs from "node:fs";
import path from "node:path";

const SPINNER_OR_TRACE_RE = /^[○●>└⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏⣟⣯⣷⣾⣽⣻⢿⡿]/;
const USER_REQUEST_OPEN_RE = /^\s*<USER_REQUEST>\s*/;
const USER_REQUEST_CLOSE_RE = /\s*<\/USER_REQUEST>\s*$/;

function normalizeWs(text) {
  return String(text ?? "").replace(/\s+/g, " ").trim();
}

function transcriptPathForId(brainDir, id) {
  return path.join(brainDir, String(id), ".system_generated", "logs", "transcript.jsonl");
}

/**
 * Read and parse up to the last `maxBytes` of an Antigravity `transcript.jsonl` file.
 * Safe for arbitrarily large transcripts.
 *
 * @param {string} filePath
 * @param {number} [maxBytes=65536]
 * @returns {Array<object>}
 */
export function readTranscriptTail(filePath, maxBytes = 65536) {
  if (!filePath || !fs.existsSync(filePath)) return [];
  let fd;
  try {
    fd = fs.openSync(filePath, "r");
    const stat = fs.fstatSync(fd);
    if (stat.size === 0) return [];

    const start = Math.max(0, stat.size - maxBytes);
    const len = stat.size - start;
    const buf = Buffer.allocUnsafe(len);
    const bytesRead = fs.readSync(fd, buf, 0, len, start);
    let raw = buf.subarray(0, bytesRead).toString("utf8");

    if (start > 0) {
      const firstNewline = raw.indexOf("\n");
      if (firstNewline === -1) return [];
      raw = raw.slice(firstNewline + 1);
    }

    const entries = [];
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        entries.push(JSON.parse(trimmed));
      } catch {
        // Ignore malformed or partial trailing lines
      }
    }
    return entries;
  } catch {
    return [];
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close errors
      }
    }
  }
}

/**
 * Extract clean user and assistant conversation turns from parsed transcript entries.
 * Strips `<USER_REQUEST>` wrappers and skips empty model tool-call steps.
 *
 * @param {Array<object>} entries
 * @returns {Array<{ role: "user" | "assistant", text: string, createdAt: string | null, stepIndex: number | null }>}
 */
export function extractTurns(entries) {
  const turns = [];
  for (const entry of entries ?? []) {
    if (!entry || typeof entry !== "object") continue;

    if (entry.source === "USER_EXPLICIT" && entry.type === "USER_INPUT") {
      const raw = String(entry.content ?? "")
        .replace(USER_REQUEST_OPEN_RE, "")
        .replace(USER_REQUEST_CLOSE_RE, "")
        .trim();
      if (raw) {
        turns.push({
          role: "user",
          text: raw,
          createdAt: entry.created_at ?? null,
          stepIndex: Number.isInteger(entry.step_index) ? entry.step_index : null,
        });
      }
      continue;
    }

    if (entry.source === "MODEL" && entry.type === "PLANNER_RESPONSE") {
      const text = typeof entry.content === "string" ? entry.content.trim() : "";
      if (text) {
        turns.push({
          role: "assistant",
          text,
          createdAt: entry.created_at ?? null,
          stepIndex: Number.isInteger(entry.step_index) ? entry.step_index : null,
        });
      }
    }
  }
  return turns;
}

/**
 * Return the latest assistant reply (joining consecutive assistant messages after the last user turn).
 * @param {Array<{ role: string, text: string }>} turns
 * @returns {string}
 */
export function getLatestReply(turns) {
  if (!Array.isArray(turns) || turns.length === 0) return "";
  let lastUserIdx = -1;
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    if (turns[i].role === "user") {
      lastUserIdx = i;
      break;
    }
  }

  const repliesAfterUser = turns
    .slice(lastUserIdx + 1)
    .filter((t) => t.role === "assistant" && t.text)
    .map((t) => t.text);

  if (repliesAfterUser.length > 0) {
    return repliesAfterUser.join("\n\n");
  }

  for (let i = turns.length - 1; i >= 0; i -= 1) {
    if (turns[i].role === "assistant" && turns[i].text) {
      return turns[i].text;
    }
  }
  return "";
}

/**
 * Build a concise one-line topic preview for `/agents` from transcript turns or fallback screen text.
 * @param {Array<{ role: string, text: string }>} turns
 * @param {string} [fallbackScreenText]
 * @param {number} [maxLen=58]
 * @returns {string}
 */
export function getTopicPreview(turns, fallbackScreenText = "", maxLen = 58) {
  let candidate = "";
  if (Array.isArray(turns) && turns.length > 0) {
    for (let i = turns.length - 1; i >= 0; i -= 1) {
      if (turns[i].role === "user" && turns[i].text) {
        candidate = turns[i].text;
        break;
      }
    }
    if (!candidate) {
      for (let i = turns.length - 1; i >= 0; i -= 1) {
        if (turns[i].role === "assistant" && turns[i].text) {
          candidate = turns[i].text;
          break;
        }
      }
    }
  }

  if (!candidate && fallbackScreenText) {
    const lines = String(fallbackScreenText)
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.length >= 4 && !SPINNER_OR_TRACE_RE.test(l) && !/^[─━-]{5,}$/.test(l));
    candidate = lines[lines.length - 1] ?? "";
  }

  if (!candidate) return "";
  const firstLine = candidate.split("\n").find((l) => l.trim()) ?? candidate;
  const clean = firstLine
    .replace(/^[#>*\-\s]+/, "")
    .replace(/[`*_]/g, "")
    .replace(/\s+/g, " ")
    .trim();

  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1).trimEnd()}…`;
}

/**
 * List the most recently updated Antigravity `transcript.jsonl` files under `brainDir`.
 * @param {string} brainDir
 * @param {number} [limit=15]
 * @returns {Array<{ id: string, filePath: string, mtimeMs: number }>}
 */
export function listRecentBrainTranscripts(brainDir, limit = 15) {
  if (!brainDir || !fs.existsSync(brainDir)) return [];
  let dirents;
  try {
    dirents = fs.readdirSync(brainDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const found = [];
  for (const d of dirents) {
    if (!d.isDirectory()) continue;
    const filePath = transcriptPathForId(brainDir, d.name);
    try {
      const stat = fs.statSync(filePath);
      if (stat.isFile() && stat.size > 0) {
        found.push({ id: d.name, filePath, mtimeMs: stat.mtimeMs });
      }
    } catch {
      // Skip directories without transcript.jsonl
    }
  }

  found.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return found.slice(0, limit);
}

function extractScreenFingerprints(screenText) {
  const lines = String(screenText ?? "")
    .split("\n")
    .map((l) => l.trim())
    .filter(
      (l) =>
        l.length >= 18 &&
        !SPINNER_OR_TRACE_RE.test(l) &&
        !/^[─━-]{5,}$/.test(l) &&
        !/^https?:\/\//i.test(l)
    );

  // Pick up to 2 distinctive lines near the bottom (where the active conversation lives)
  const picks = [];
  for (let i = lines.length - 1; i >= 0 && picks.length < 2; i -= 1) {
    picks.push(normalizeWs(lines[i]).slice(0, 90));
  }
  return picks;
}

function turnsContainFingerprint(turns, fingerprints) {
  if (fingerprints.length === 0 || turns.length === 0) return false;
  const recentText = normalizeWs(
    turns
      .slice(-16)
      .map((t) => t.text)
      .join("\n")
  );
  return fingerprints.some((fp) => fp && recentText.includes(fp));
}

function turnsMatchPrompt(turns, promptHint, promptSentAtMs) {
  const needle = normalizeWs(promptHint).slice(0, 72);
  if (!needle) return false;
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    const t = turns[i];
    if (t.role !== "user") continue;
    if (promptSentAtMs && t.createdAt) {
      const ts = Date.parse(t.createdAt);
      if (Number.isFinite(ts) && ts < promptSentAtMs - 15000) {
        break;
      }
    }
    if (normalizeWs(t.text).includes(needle)) {
      return true;
    }
  }
  return false;
}

/**
 * Resolve the true active Antigravity conversation transcript for a Luvus pane,
 * recovering automatically when Luvus's `agent.session` UUID is stale.
 *
 * Resolution layers:
 *   1. Prompt match (deterministic match on newly sent prompt text)
 *   2. Screen-fingerprint match (cache -> reportedSession -> scan newest 15 transcripts)
 *   3. Direct cache/reported read only when neither `promptHint` nor `screenText` is given
 *
 * @param {object} params
 * @returns {{ conversationId: string | null, turns: Array<object>, matchedBy: string }}
 */
export function resolvePaneConversation({
  pane,
  reportedSession = "",
  brainDir = "",
  cachedSessions = {},
  promptHint = "",
  promptSentAtMs = 0,
  screenText = "",
} = {}) {
  if (!brainDir) {
    return { conversationId: null, turns: [], entries: [], matchedBy: "none" };
  }

  const cachedId = pane ? cachedSessions[String(pane)] : "";
  const candidateCache = new Map();

  function loadById(id) {
    if (!id) return null;
    if (candidateCache.has(id)) return candidateCache.get(id);
    const filePath = transcriptPathForId(brainDir, id);
    let mtimeMs = 0;
    try {
      mtimeMs = fs.statSync(filePath).mtimeMs;
    } catch {
      candidateCache.set(id, null);
      return null;
    }
    const entries = readTranscriptTail(filePath);
    const turns = extractTurns(entries);
    const rec = { id, mtimeMs, entries, turns };
    candidateCache.set(id, rec);
    return rec;
  }

  const recent = listRecentBrainTranscripts(brainDir, 15);
  const orderedIds = [];
  const pushUnique = (id) => {
    if (id && !orderedIds.includes(id)) orderedIds.push(id);
  };
  pushUnique(cachedId);
  pushUnique(reportedSession);
  for (const r of recent) pushUnique(r.id);

  // Layer 1: deterministic prompt match
  if (promptHint) {
    for (const id of orderedIds.slice(0, 12)) {
      const rec = loadById(id);
      if (!rec) continue;
      if (promptSentAtMs && rec.mtimeMs < promptSentAtMs - 10000) continue;
      if (turnsMatchPrompt(rec.turns, promptHint, promptSentAtMs)) {
        return { conversationId: rec.id, turns: rec.turns, entries: rec.entries, matchedBy: "prompt" };
      }
    }
  }

  // Layer 2: screen fingerprint match (guarantees we never return stale session data)
  const fingerprints = extractScreenFingerprints(screenText);
  if (fingerprints.length > 0) {
    for (const id of orderedIds) {
      const rec = loadById(id);
      if (!rec) continue;
      if (turnsContainFingerprint(rec.turns, fingerprints)) {
        const matchedBy =
          id === cachedId ? "cache" : id === reportedSession ? "reported" : "scan";
        return { conversationId: rec.id, turns: rec.turns, entries: rec.entries, matchedBy };
      }
    }
    return { conversationId: null, turns: [], entries: [], matchedBy: "none" };
  }

  // Layer 3: lightweight lookup when neither promptHint nor screenText was supplied (e.g. /agents)
  for (const [id, tag] of [
    [cachedId, "cache"],
    [reportedSession, "reported"],
  ]) {
    const rec = loadById(id);
    if (rec && rec.turns.length > 0) {
      return { conversationId: rec.id, turns: rec.turns, entries: rec.entries, matchedBy: tag };
    }
  }

  return { conversationId: null, turns: [], entries: [], matchedBy: "none" };
}

/**
 * Detect whether the transcript is currently waiting on an unanswered `ask_question` tool call.
 * Returns null if the latest entry is already a tool result (`GENERIC`) or not an `ask_question`.
 *
 * @param {Array<object>} entries
 * @returns {{ stepIndex: number, introText: string, questions: Array<{ question: string, options: string[], isMultiSelect: boolean }> } | null}
 */
export function extractPendingAskQuestion(entries) {
  if (!Array.isArray(entries) || entries.length === 0) return null;
  const last = entries[entries.length - 1];
  if (!last || last.source !== "MODEL" || last.type !== "PLANNER_RESPONSE") {
    return null;
  }
  const calls = Array.isArray(last.tool_calls) ? last.tool_calls : [];
  const askCall = calls.find((c) => c?.name === "ask_question");
  if (!askCall) return null;

  let rawQuestions = askCall.args?.questions;
  if (typeof rawQuestions === "string") {
    try {
      rawQuestions = JSON.parse(rawQuestions);
    } catch {
      return null;
    }
  }
  if (!Array.isArray(rawQuestions) || rawQuestions.length === 0) return null;

  const questions = rawQuestions
    .map((q) => ({
      question: String(q?.question ?? "").trim(),
      options: Array.isArray(q?.options) ? q.options.map((o) => String(o ?? "").trim()).filter(Boolean) : [],
      isMultiSelect: Boolean(q?.is_multi_select),
    }))
    .filter((q) => q.question && q.options.length > 0);

  if (questions.length === 0) return null;

  return {
    stepIndex: Number.isInteger(last.step_index) ? last.step_index : 0,
    introText: String(last.content ?? "").trim(),
    questions,
  };
}
