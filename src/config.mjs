import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const DEFAULT_ENV_FILE = path.join(os.homedir(), ".config", "luvus-tg-bridge", ".env");
const DEFAULT_STATE_FILE = "~/.config/luvus-tg-bridge/state.json";
const TOKEN_REGEX = /^\d+:[A-Za-z0-9_-]{20,}$/;
const USER_ID_REGEX = /^\d+$/;
const CHAT_ID_REGEX = /^-?\d+$/;

/**
 * Expand a leading `~/` to the current user's home directory.
 * @param {string} filePath
 * @returns {string}
 */
export function expandHome(filePath) {
  if (!filePath) return filePath;
  if (filePath === "~") return os.homedir();
  if (filePath.startsWith("~/")) {
    return path.join(os.homedir(), filePath.slice(2));
  }
  return filePath;
}

function resolveDefaultBin(name) {
  const localCandidate = path.join(os.homedir(), ".local", "bin", name);
  if (fs.existsSync(localCandidate)) {
    return localCandidate;
  }
  return name;
}

function parseBoolEnv(raw, defaultValue = true) {
  if (raw === undefined || raw === "") return defaultValue;
  return !["0", "false", "no"].includes(String(raw).trim().toLowerCase());
}

/**
 * Parse simple KEY=VALUE lines from a .env file.
 * Supports comments (`#`), blank lines, optional `export `, and single/double quotes.
 * @param {string} content
 * @returns {Record<string, string>}
 */
export function parseEnvFile(content) {
  const parsed = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    const line = trimmed.startsWith("export ") ? trimmed.slice(7).trim() : trimmed;
    const eqIdx = line.indexOf("=");
    if (eqIdx <= 0) continue;

    const key = line.slice(0, eqIdx).trim();
    let val = line.slice(eqIdx + 1).trim();

    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      val = val.slice(1, -1);
    } else {
      const commentIdx = val.indexOf(" #");
      if (commentIdx !== -1) {
        val = val.slice(0, commentIdx).trim();
      }
    }

    parsed[key] = val;
  }
  return parsed;
}

const LUVUS_ENV_MAP = [
  ["LUVUS_SETTING_BOT_TOKEN", "TELEGRAM_BOT_TOKEN"],
  ["LUVUS_SETTING_ALLOWED_USER_ID", "TELEGRAM_ALLOWED_USER_ID"],
  ["LUVUS_SETTING_ALLOWED_CHAT_ID", "TELEGRAM_ALLOWED_CHAT_ID"],
  ["LUVUS_SETTING_ONLY_AGY", "ONLY_AGY"],
  ["LUVUS_SETTING_AUTO_PUSH_ARTIFACTS", "AUTO_PUSH_ARTIFACTS"],
  ["LUVUS_SETTING_PROJECTS_DIR", "PROJECTS_DIR"],
  ["LUVUS_BIN_PATH", "LUVUS_BIN"],
];

const LUVUS_TARGET_KEYS = new Set(LUVUS_ENV_MAP.map(([, target]) => target));

/**
 * Merge `.env` defaults, `LUVUS_SETTING_*` / `LUVUS_BIN_PATH`, and explicit env vars.
 * Precedence: non-empty explicit env > non-empty Luvus setting > `.env` file.
 * @param {Record<string, string | undefined>} env
 * @param {Record<string, string | undefined>} [fileVars]
 * @returns {Record<string, string | undefined>}
 */
export function applyLuvusModuleSettings(env = {}, fileVars = {}) {
  const merged = { ...fileVars };
  for (const [luvusKey, targetKey] of LUVUS_ENV_MAP) {
    const val = env[luvusKey];
    if (val !== undefined && String(val).trim() !== "") {
      merged[targetKey] = String(val);
    }
  }
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) continue;
    if (LUVUS_TARGET_KEYS.has(k) && String(v).trim() === "") continue;
    merged[k] = v;
  }
  return merged;
}

/**
 * Resolve env vars by overlaying file defaults under existing `env`.
 * Never mutates `process.env`.
 * @param {Record<string, string | undefined>} env
 * @param {{ projectRoot?: string }} [options]
 * @returns {{ mergedEnv: Record<string, string | undefined>, loadedEnvPath: string | null }}
 */
export function resolveEnvWithFile(env = process.env, { projectRoot = process.cwd() } = {}) {
  const candidates = [];
  if (env.LUVUS_TG_ENV_FILE) {
    candidates.push(expandHome(env.LUVUS_TG_ENV_FILE));
  } else {
    candidates.push(DEFAULT_ENV_FILE, path.join(projectRoot, ".env"));
  }

  let fileVars = {};
  let loadedEnvPath = null;
  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) {
      fileVars = parseEnvFile(fs.readFileSync(candidate, "utf8"));
      loadedEnvPath = candidate;
      break;
    }
  }

  return { mergedEnv: applyLuvusModuleSettings(env, fileVars), loadedEnvPath };
}

function parsePositiveInt(raw, fallback, label) {
  if (raw === undefined || raw === "") return fallback;
  const num = Number(raw);
  if (!Number.isInteger(num) || num <= 0) {
    throw new Error(`${label} must be a positive integer.`);
  }
  return num;
}

/**
 * Load and validate bridge configuration. Fail-closed when `requireTelegram` is true.
 * @param {Record<string, string | undefined>} [env]
 * @param {{ requireTelegram?: boolean, loadFile?: boolean, projectRoot?: string }} [options]
 */
export function loadConfig(
  env = process.env,
  { requireTelegram = true, loadFile = true, projectRoot = process.cwd() } = {}
) {
  let effectiveEnv;
  let loadedEnvPath = null;
  if (loadFile) {
    const resolved = resolveEnvWithFile(env, { projectRoot });
    effectiveEnv = resolved.mergedEnv;
    loadedEnvPath = resolved.loadedEnvPath;
  } else {
    effectiveEnv = applyLuvusModuleSettings(env, {});
  }

  const botToken = (effectiveEnv.TELEGRAM_BOT_TOKEN ?? "").trim();
  const allowedUserId = (effectiveEnv.TELEGRAM_ALLOWED_USER_ID ?? "").trim();
  const rawChatId = (effectiveEnv.TELEGRAM_ALLOWED_CHAT_ID ?? "").trim();
  const allowedChatId = rawChatId || allowedUserId;

  if (requireTelegram) {
    if (!botToken || !TOKEN_REGEX.test(botToken)) {
      throw new Error(
        "Missing or invalid TELEGRAM_BOT_TOKEN. Set it in ~/.config/luvus-tg-bridge/.env or env."
      );
    }
    if (!allowedUserId || !USER_ID_REGEX.test(allowedUserId)) {
      throw new Error(
        "Missing or invalid TELEGRAM_ALLOWED_USER_ID (must be a positive numeric Telegram user ID)."
      );
    }
    if (!allowedChatId || !CHAT_ID_REGEX.test(allowedChatId)) {
      throw new Error(
        "Invalid TELEGRAM_ALLOWED_CHAT_ID (must be a numeric Telegram chat ID)."
      );
    }
  }

  const rawLuvusBin = (effectiveEnv.LUVUS_BIN ?? "").trim();
  const rawAgyBin = (effectiveEnv.AGY_BIN ?? "").trim();
  const rawTimezone = (effectiveEnv.TIMEZONE ?? "").trim();
  const systemTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

  return {
    botToken,
    allowedUserId,
    allowedChatId,
    luvusBin: rawLuvusBin || resolveDefaultBin("luvus"),
    luvusSession: (effectiveEnv.LUVUS_SESSION ?? "").trim(),
    agyBin: rawAgyBin || resolveDefaultBin("agy"),
    projectsDir: expandHome((effectiveEnv.PROJECTS_DIR ?? "~/Projects").trim()),
    timezone: rawTimezone || systemTimezone,
    onlyAgy: parseBoolEnv(effectiveEnv.ONLY_AGY, true),
    pollIntervalMs: parsePositiveInt(effectiveEnv.POLL_INTERVAL_MS, 4000, "POLL_INTERVAL_MS"),
    workingIdleMinMs: parsePositiveInt(
      effectiveEnv.WORKING_IDLE_MIN_MS,
      10000,
      "WORKING_IDLE_MIN_MS"
    ),
    stateFile: expandHome((effectiveEnv.STATE_FILE ?? DEFAULT_STATE_FILE).trim()),
    brainDir: expandHome(
      (effectiveEnv.AGY_BRAIN_DIR ?? "~/.gemini/antigravity-cli/brain").trim()
    ),
    uploadDir: expandHome((effectiveEnv.UPLOAD_DIR ?? "/tmp/luvus-tg-uploads").trim()),
    maxUploadBytes: 20 * 1024 * 1024,
    autoPushArtifacts: parseBoolEnv(effectiveEnv.AUTO_PUSH_ARTIFACTS, true),
    loadedEnvPath,
  };
}
