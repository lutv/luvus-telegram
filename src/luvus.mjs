import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { cleanAgyOutput, stripAnsi } from "./format.mjs";

const execFileAsync = promisify(execFile);

const SAFE_KEYS = new Set([
  "enter",
  "esc",
  "escape",
  "ctrl+c",
  "ctrl+d",
  "ctrl+z",
  "up",
  "down",
  "left",
  "right",
  "tab",
  "shift+tab",
  "space",
  "backspace",
  "y",
  "n",
  "1",
  "2",
  "3",
  "4",
  "5",
]);

function defaultRunner(bin, args, options = {}) {
  return execFileAsync(bin, args, {
    timeout: 25000,
    maxBuffer: 4 * 1024 * 1024,
    ...options,
  });
}

function parseJsonEnvelope(stdout, args) {
  const raw = String(stdout ?? "").trim();
  if (!raw) return {};

  // Some commands may emit trailing status lines; look for JSON object first.
  const firstBrace = raw.indexOf("{");
  const jsonSlice = firstBrace > 0 ? raw.slice(firstBrace) : raw;
  let parsed;
  try {
    parsed = JSON.parse(jsonSlice);
  } catch {
    throw new Error(`Unexpected non-JSON response from luvus (${args[0] ?? ""}): ${raw.slice(0, 200)}`);
  }

  if (parsed?.error) {
    const code = parsed.error.code ?? "luvus_error";
    const msg = parsed.error.message ?? JSON.stringify(parsed.error);
    const err = new Error(`${code}: ${msg}`);
    err.code = code;
    throw err;
  }
  return parsed?.result ?? parsed;
}

/**
 * Resolve a user target query (pane ID, agent name, workspace/project name, or unique substring).
 * @param {Array<object>} agents
 * @param {string} query
 */
export function resolveAgentTarget(agents, query) {
  const q = String(query ?? "").trim();
  if (!q) return { error: "not_found", matches: [] };
  const qLower = q.toLowerCase();

  // 1. Exact pane ID match
  const byPane = agents.filter((a) => String(a.pane) === q);
  if (byPane.length === 1) return { agent: byPane[0] };

  // 2. Exact case-insensitive agent alias/name match
  const byName = agents.filter((a) => a.name && String(a.name).toLowerCase() === qLower);
  if (byName.length === 1) return { agent: byName[0] };
  if (byName.length > 1) return { error: "ambiguous", matches: byName };

  // 3. Exact case-insensitive workspace_name or project match
  const byWs = agents.filter(
    (a) =>
      String(a.workspace_name ?? "").toLowerCase() === qLower ||
      String(a.project ?? "").toLowerCase() === qLower
  );
  if (byWs.length === 1) return { agent: byWs[0] };
  if (byWs.length > 1) return { error: "ambiguous", matches: byWs };

  // 4. Unique case-insensitive substring match across name / workspace_name / project
  const bySub = agents.filter((a) => {
    const haystack = [a.name, a.workspace_name, a.project]
      .filter(Boolean)
      .map((s) => String(s).toLowerCase());
    return haystack.some((h) => h.includes(qLower));
  });
  if (bySub.length === 1) return { agent: bySub[0] };
  if (bySub.length > 1) return { error: "ambiguous", matches: bySub };

  return { error: "not_found", matches: [] };
}

/**
 * Resolve a workspace by workspace_id, exact name, or unique substring.
 * @param {Array<object>} workspaces
 * @param {string} query
 */
export function resolveWorkspace(workspaces, query) {
  const q = String(query ?? "").trim();
  if (!q) return { error: "not_found", matches: [] };
  const qLower = q.toLowerCase();

  const byId = workspaces.filter(
    (w) => String(w.workspace_id) === q || String(w.workspace) === q
  );
  if (byId.length === 1) return { workspace: byId[0] };

  const byName = workspaces.filter((w) => String(w.name ?? "").toLowerCase() === qLower);
  if (byName.length === 1) return { workspace: byName[0] };
  if (byName.length > 1) return { error: "ambiguous", matches: byName };

  const bySub = workspaces.filter((w) => String(w.name ?? "").toLowerCase().includes(qLower));
  if (bySub.length === 1) return { workspace: bySub[0] };
  if (bySub.length > 1) return { error: "ambiguous", matches: bySub };

  return { error: "not_found", matches: [] };
}

/**
 * Create a Luvus CLI client using argument-array execution only (never shell).
 * @param {{ bin?: string, session?: string, runner?: Function }} [options]
 */
export function createLuvusClient({
  bin = "luvus",
  session = "",
  onlyAgy = true,
  runner = defaultRunner,
} = {}) {
  async function runLuvus(args, { expectJson = true } = {}) {
    const fullArgs = session ? ["--session", session, ...args] : [...args];
    let stdout;
    try {
      const res = await runner(bin, fullArgs);
      stdout = res.stdout;
    } catch (err) {
      // Luvus often writes structured JSON errors to stdout or stderr on non-zero exit.
      const combined = [err?.stdout, err?.stderr].filter(Boolean).join("\n").trim();
      if (combined.includes("{")) {
        parseJsonEnvelope(combined, args);
      }
      throw new Error(combined || err.message || "luvus command failed");
    }
    return expectJson ? parseJsonEnvelope(stdout, args) : String(stdout ?? "");
  }

  return {
    async ping() {
      return runLuvus(["ping"]);
    },

    async ensureServer() {
      try {
        return await runLuvus(["ping"]);
      } catch {
        await runLuvus(["server", "start"]);
        return runLuvus(["ping"]);
      }
    },

    async openWorkspace(dirPath) {
      if (!String(dirPath ?? "").trim()) {
        throw new Error("Workspace directory path is required.");
      }
      return runLuvus(["workspace", "open", String(dirPath)]);
    },

    async listAgents({ onlyAgy: onlyAgyOverride } = {}) {
      const res = await runLuvus(["agent", "list"]);
      const agents = res.agents ?? [];
      const filterAgy = onlyAgyOverride ?? onlyAgy;
      if (!filterAgy) return agents;
      return agents.filter((a) => String(a.agent ?? "").toLowerCase() === "antigravity");
    },

    async startAgy(name, { anchorPane, extraArgs = [] } = {}) {
      const cleanName = String(name ?? "").trim();
      if (!cleanName) throw new Error("Agent/pane name is required.");
      const args = ["agent", "start", cleanName, "--kind", "antigravity"];
      if (anchorPane) {
        args.push("--anchor", String(anchorPane));
      }
      args.push("--auto");
      if (Array.isArray(extraArgs) && extraArgs.length > 0) {
        args.push("--", ...extraArgs.map(String));
      }
      return runLuvus(args);
    },

    async closePane(pane) {
      return runLuvus(["pane", "close", String(pane)]);
    },

    async listAgentSessions() {
      const res = await runLuvus(["agent", "sessions"]);
      return res.sessions ?? [];
    },

    async getAgyUsage(agyBin = "agy") {
      const res = await runner(agyBin, ["usage"]);
      const rows = [];
      for (const line of String(res.stdout ?? "").split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const parts = line.split("\t");
        if (parts.length < 3) continue;
        rows.push({
          group: parts[0].trim(),
          metric: parts[1].trim(),
          remaining: parts[2].trim(),
          resetAt: (parts[3] ?? "").trim(),
        });
      }
      return rows;
    },

    async namePane(pane, alias) {
      const cleanAlias = String(alias ?? "").trim();
      if (!cleanAlias) throw new Error("Alias name is required (or '--clear').");
      if (cleanAlias === "--clear") {
        return runLuvus(["pane", "name", "--clear", "--pane", String(pane)]);
      }
      return runLuvus(["pane", "name", cleanAlias, "--pane", String(pane)]);
    },

    async listWorkspaces() {
      const res = await runLuvus(["workspace", "list"]);
      return res.workspaces ?? [];
    },

    async promptAgent(target, text) {
      if (!String(text ?? "").trim()) {
        throw new Error("Prompt text cannot be empty.");
      }
      return runLuvus(["agent", "prompt", String(target), String(text)]);
    },

    async sendKeys(target, keys) {
      const normalized = keys.map((k) => String(k).trim().toLowerCase()).filter(Boolean);
      if (normalized.length === 0) {
        throw new Error("At least one key is required (e.g., enter, esc, ctrl+c).");
      }
      for (const k of normalized) {
        if (!SAFE_KEYS.has(k)) {
          throw new Error(
            `Unsupported key '${k}'. Allowed keys: ${Array.from(SAFE_KEYS).join(", ")}`
          );
        }
      }
      return runLuvus(["agent", "keys", String(target), ...normalized]);
    },

    async readAgent(target, lines = 45) {
      const clamped = Math.max(1, Math.min(200, Number(lines) || 45));
      const res = await runLuvus(["agent", "read", String(target), "--lines", String(clamped)]);
      const rawText = stripAnsi(res.text ?? "");
      return {
        ...res,
        rawText,
        text: cleanAgyOutput(rawText),
      };
    },

    async gitDiffSummary(cwd) {
      if (!cwd) throw new Error("Pane has no working directory.");
      const [statusRes, diffRes] = await Promise.all([
        runner("git", ["-C", cwd, "status", "--short"]),
        runner("git", ["-C", cwd, "diff", "--stat"]),
      ]);
      return {
        status: String(statusRes.stdout ?? "").trimEnd(),
        diffStat: String(diffRes.stdout ?? "").trimEnd(),
      };
    },

    async listAutomations() {
      const res = await runLuvus(["automation", "list"]);
      return res.automations ?? [];
    },

    async automationHealth() {
      return runLuvus(["automation", "health"]);
    },

    async automationHistory(id, limit = 10) {
      const args = ["automation", "history"];
      if (id) args.push(String(id));
      args.push("--limit", String(Math.max(1, Math.min(200, Number(limit) || 10))));
      const res = await runLuvus(args);
      return res.runs ?? res.history ?? res.entries ?? [];
    },

    async runAutomation(id) {
      return runLuvus(["automation", "run", String(id)]);
    },

    async enableAutomation(id) {
      return runLuvus(["automation", "enable", String(id)]);
    },

    async disableAutomation(id) {
      return runLuvus(["automation", "disable", String(id)]);
    },

    async deleteAutomation(id) {
      return runLuvus(["automation", "delete", String(id)]);
    },

    async createAutomation({
      name,
      title,
      prompt,
      agent = "antigravity",
      workspaceId,
      scheduleArgs,
      timezone = "Asia/Jakarta",
      mode = "workspace",
      access = "read-only",
      targetMode = "new-worker",
      pane,
      terminalId,
      ifBusy = "wait",
    }) {
      const args = [
        "automation",
        "create",
        String(name),
        "--title",
        String(title),
        "--prompt",
        String(prompt),
        "--agent",
        String(agent),
        "--workspace-id",
        String(workspaceId),
        ...scheduleArgs,
        "--timezone",
        String(timezone),
        "--mode",
        String(mode),
        "--access",
        String(access),
      ];
      if (targetMode === "active-agent" && pane && terminalId) {
        args.push(
          "--target",
          "active-agent",
          "--pane",
          String(pane),
          "--terminal-id",
          String(terminalId),
          "--if-busy",
          String(ifBusy)
        );
      } else if (targetMode === "new-worker") {
        args.push("--target", "new-worker");
      }
      return runLuvus(args);
    },
  };
}

/**
 * Subscribe to `luvus events` NDJSON stream with bounded backoff reconnection.
 * Ignores noisy `terminal.output_ready` events.
 * @param {{ bin?: string, session?: string, onEvent: Function, onError?: Function }} options
 */
export function startEventStream({
  bin = "luvus",
  session = "",
  onEvent,
  onError = () => {},
}) {
  let stopped = false;
  let child = null;
  let reconnectTimer = null;
  let backoffMs = 1000;

  function connect() {
    if (stopped) return;
    const args = session ? ["--session", session, "events"] : ["events"];
    child = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"] });

    let buffer = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      buffer += chunk;
      let idx;
      while ((idx = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line) continue;

        let evt;
        try {
          evt = JSON.parse(line);
        } catch {
          continue;
        }

        if (evt?.result?.type === "subscription_started") {
          backoffMs = 1000;
          continue;
        }
        if (evt?.event === "terminal.output_ready") {
          continue;
        }
        if (evt?.event === "resync_required") {
          child?.kill("SIGTERM");
          continue;
        }
        onEvent(evt);
      }
    });

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      const msg = chunk.trim();
      if (msg) onError(new Error(msg));
    });

    child.on("close", () => {
      child = null;
      if (stopped) return;
      const delay = backoffMs;
      backoffMs = Math.min(30000, backoffMs * 2);
      reconnectTimer = setTimeout(connect, delay);
    });

    child.on("error", (err) => {
      onError(err);
    });
  }

  connect();

  return {
    stop() {
      stopped = true;
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (child) {
        child.kill("SIGTERM");
        child = null;
      }
    },
  };
}
