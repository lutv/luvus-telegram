import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const ARTIFACT_EXTENSIONS = new Set([
  ".pdf",
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
  ".mp4",
  ".mp3",
  ".ogg",
  ".wav",
  ".html",
  ".csv",
  ".xlsx",
  ".docx",
  ".pptx",
  ".zip",
]);

const MAX_TELEGRAM_DOC_BYTES = 50 * 1024 * 1024;
const SEND_FILE_DIRECTIVE_RE = /\[\[send_file:\s*([^\]\n]+?)\s*\]\]/g;
const FILE_LINK_RE = /\[[^\]]+\]\(file:\/\/([^)\s#]+)(?:#[^)\s]*)?\)/g;

const SENSITIVE_EXTS = new Set([".pem", ".key", ".p12", ".pfx", ".kdbx"]);
const SENSITIVE_BASENAME_RE =
  /^(?:\.env(?:\..*)?|id_rsa|id_ed25519|id_ecdsa|id_dsa|state\.json)$/i;
const SENSITIVE_KEYWORD_RE = /(?:credentials|secret|token)/i;
const SENSITIVE_DIR_RE = /\/(?:\.ssh|\.gnupg|\.aws|\.config\/luvus-tg-bridge)(?:\/|$)/i;

function expandLocalPath(rawPath, cwd) {
  let p = String(rawPath ?? "").trim();
  if (!p) return "";
  if (p.startsWith("file://")) {
    p = p.slice(7);
  }
  try {
    p = decodeURIComponent(p);
  } catch {
    // Keep raw if malformed percent-encoding
  }
  if (p === "~") {
    p = os.homedir();
  } else if (p.startsWith("~/")) {
    p = path.join(os.homedir(), p.slice(2));
  }
  if (path.isAbsolute(p)) {
    return path.resolve(p);
  }
  return path.resolve(cwd || os.homedir(), p);
}

/**
 * Guardrail preventing automatic or directive-based exfiltration of secrets, keys, or bridge state.
 * @param {string} filePath
 * @returns {boolean}
 */
export function isSensitivePath(filePath) {
  const normalized = path.resolve(String(filePath ?? "")).replace(/\\/g, "/");
  const base = path.basename(normalized);
  if (base === ".env.example") return false;
  if (SENSITIVE_DIR_RE.test(normalized)) return true;
  if (SENSITIVE_BASENAME_RE.test(base)) return true;
  if (SENSITIVE_EXTS.has(path.extname(base).toLowerCase())) return true;
  if (SENSITIVE_KEYWORD_RE.test(base)) return true;
  return false;
}

function validateCandidateFile(resolvedPath, { checkExtension = false, maxAgeMs = 0, nowMs = Date.now() } = {}) {
  if (!resolvedPath || isSensitivePath(resolvedPath)) return false;
  if (checkExtension) {
    const ext = path.extname(resolvedPath).toLowerCase();
    if (!ARTIFACT_EXTENSIONS.has(ext)) return false;
  }
  let stat;
  try {
    stat = fs.statSync(resolvedPath);
  } catch {
    return false;
  }
  if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_TELEGRAM_DOC_BYTES) {
    return false;
  }
  if (maxAgeMs > 0 && stat.mtimeMs < nowMs - maxAgeMs) {
    return false;
  }
  return true;
}

/**
 * Extract outbound files to auto-push to Telegram from an `agy` reply:
 *   1. Explicit `[[send_file: <path>]]` directives (stripped cleanly from `cleanedText`)
 *   2. Freshly modified artifact `file://` links (within `maxAgeMs`, matching `ARTIFACT_EXTENSIONS`)
 *
 * @param {string} markdownText
 * @param {{ cwd?: string, maxFiles?: number, maxAgeMs?: number, nowMs?: number, autoPushLinks?: boolean }} [options]
 * @returns {{ cleanedText: string, files: string[] }}
 */
export function extractOutboundFiles(
  markdownText,
  {
    cwd = "",
    maxFiles = 3,
    maxAgeMs = 10 * 60 * 1000,
    nowMs = Date.now(),
    autoPushLinks = true,
  } = {}
) {
  const input = String(markdownText ?? "");
  const files = [];
  const seen = new Set();

  const addFile = (candidatePath, opts) => {
    if (files.length >= maxFiles) return;
    const resolved = expandLocalPath(candidatePath, cwd);
    if (!resolved || seen.has(resolved)) return;
    if (validateCandidateFile(resolved, opts)) {
      seen.add(resolved);
      files.push(resolved);
    }
  };

  const cleanedText = input
    .replace(SEND_FILE_DIRECTIVE_RE, (_m, rawTarget) => {
      addFile(rawTarget, { checkExtension: false, maxAgeMs: 0, nowMs });
      return "";
    })
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  if (autoPushLinks && files.length < maxFiles) {
    FILE_LINK_RE.lastIndex = 0;
    let match;
    while ((match = FILE_LINK_RE.exec(cleanedText)) !== null) {
      addFile(match[1], { checkExtension: true, maxAgeMs, nowMs });
      if (files.length >= maxFiles) break;
    }
  }

  return { cleanedText, files };
}
