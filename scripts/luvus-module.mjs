#!/usr/bin/env node
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../src/config.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");
const ENTRYPOINT = path.join(PROJECT_ROOT, "bin", "luvus-tg-bridge.mjs");

const STATE_DIR =
  process.env.LUVUS_MODULE_STATE_DIR ||
  path.join(os.homedir(), ".config", "luvus-tg-bridge", "module-state");
const PID_FILE = path.join(STATE_DIR, "bridge.pid");
const LOG_FILE = path.join(STATE_DIR, "bridge.log");

function ensureStateDir() {
  fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
}

function isSystemdServiceActive() {
  if (process.platform !== "linux") return false;
  try {
    const out = execFileSync("systemctl", ["--user", "is-active", "luvus-tg-bridge"], {
      timeout: 3000,
      stdio: ["ignore", "pipe", "ignore"],
      encoding: "utf8",
    });
    return out.trim() === "active";
  } catch {
    return false;
  }
}

function isLaunchdServiceActive() {
  if (process.platform !== "darwin") return false;
  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  if (uid == null) return false;
  try {
    const out = execFileSync(
      "launchctl",
      ["print", `gui/${uid}/com.lutv.luvus-tg-bridge`],
      {
        timeout: 3000,
        stdio: ["ignore", "pipe", "ignore"],
        encoding: "utf8",
      }
    );
    return /state = running|pid = \d+/i.test(out);
  } catch {
    return false;
  }
}

function getOsServiceStatus() {
  if (isSystemdServiceActive()) {
    return {
      active: true,
      label: "systemd user service: luvus-tg-bridge",
      stopCmd: "systemctl --user stop luvus-tg-bridge",
      restartCmd: "systemctl --user restart luvus-tg-bridge",
    };
  }
  if (isLaunchdServiceActive()) {
    const uid = typeof process.getuid === "function" ? process.getuid() : "$(id -u)";
    return {
      active: true,
      label: "macOS launchd service: com.lutv.luvus-tg-bridge",
      stopCmd: `launchctl bootout gui/${uid}/com.lutv.luvus-tg-bridge`,
      restartCmd: `launchctl kickstart -k gui/${uid}/com.lutv.luvus-tg-bridge`,
    };
  }
  return { active: false, label: "", stopCmd: "", restartCmd: "" };
}

function readPid() {
  try {
    const raw = fs.readFileSync(PID_FILE, "utf8").trim();
    const pid = Number(raw);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

function isPidAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function cleanupStalePid() {
  const pid = readPid();
  if (pid && !isPidAlive(pid)) {
    try {
      fs.unlinkSync(PID_FILE);
    } catch {
      // ignore
    }
    return null;
  }
  return pid;
}

function isBoolSettingTrue(raw, defaultValue = true) {
  if (raw === undefined || raw === "") return defaultValue;
  return !["0", "false", "no"].includes(String(raw).trim().toLowerCase());
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function startDetached() {
  ensureStateDir();
  const logFd = fs.openSync(LOG_FILE, "a", 0o600);
  let child;
  try {
    child = spawn(process.execPath, [ENTRYPOINT, "start"], {
      cwd: PROJECT_ROOT,
      env: process.env,
      detached: true,
      stdio: ["ignore", logFd, logFd],
    });
  } finally {
    fs.closeSync(logFd);
  }
  fs.writeFileSync(PID_FILE, `${child.pid}\n`, { mode: 0o600 });
  child.unref();
  return child.pid;
}

function checkTelegramConfig() {
  try {
    const cfg = loadConfig(process.env, { requireTelegram: true, projectRoot: PROJECT_ROOT });
    return { valid: true, cfg };
  } catch (err) {
    return { valid: false, error: err.message };
  }
}

function cmdStartup() {
  if (!isBoolSettingTrue(process.env.LUVUS_SETTING_START_WITH_LUVUS, true)) {
    console.log("[luvus-telegram] Autostart disabled (start_with_luvus=false).");
    return;
  }
  const osSvc = getOsServiceStatus();
  if (osSvc.active) {
    console.log(`[luvus-telegram] Already running via ${osSvc.label}.`);
    return;
  }
  const existingPid = cleanupStalePid();
  if (existingPid) {
    console.log(`[luvus-telegram] Already running (pid ${existingPid}).`);
    return;
  }
  const configStatus = checkTelegramConfig();
  if (!configStatus.valid) {
    console.log(
      "[luvus-telegram] Setup required: configure Bot Token & Allowed User ID in Luvus Settings -> Modules -> Telegram Bridge (or ~/.config/luvus-tg-bridge/.env)."
    );
    return;
  }
  const pid = startDetached();
  console.log(`[luvus-telegram] Started daemon (pid ${pid}). Log: ${LOG_FILE}`);
}

function cmdStart() {
  const osSvc = getOsServiceStatus();
  if (osSvc.active) {
    console.log(`[luvus-telegram] Already running via ${osSvc.label}.`);
    return;
  }
  const existingPid = cleanupStalePid();
  if (existingPid) {
    console.log(`[luvus-telegram] Already running (pid ${existingPid}).`);
    return;
  }
  const configStatus = checkTelegramConfig();
  if (!configStatus.valid) {
    console.error(`[luvus-telegram] Configuration error: ${configStatus.error}`);
    process.exit(1);
  }
  const pid = startDetached();
  console.log(`[luvus-telegram] Started daemon (pid ${pid}). Log: ${LOG_FILE}`);
}

async function cmdStop() {
  const pid = cleanupStalePid();
  if (pid) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // ignore if exited right before signal
    }
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline && isPidAlive(pid)) {
      await sleep(100);
    }
    try {
      fs.unlinkSync(PID_FILE);
    } catch {
      // ignore
    }
    console.log(`[luvus-telegram] Stopped module daemon (pid ${pid}).`);
    return;
  }

  const osSvc = getOsServiceStatus();
  if (osSvc.active) {
    console.log(
      `[luvus-telegram] Managed by ${osSvc.label}. Run: ${osSvc.stopCmd}`
    );
    return;
  }

  console.log("[luvus-telegram] Not running.");
}

async function cmdRestart() {
  const osSvc = getOsServiceStatus();
  if (osSvc.active) {
    console.log(
      `[luvus-telegram] Managed by ${osSvc.label}. Run: ${osSvc.restartCmd}`
    );
    return;
  }
  await cmdStop();
  cmdStart();
}

function cmdStatus() {
  const osSvc = getOsServiceStatus();
  const pid = cleanupStalePid();
  const configStatus = checkTelegramConfig();

  if (osSvc.active) {
    console.log(`State: active (${osSvc.label})`);
  } else if (pid) {
    console.log(`State: running (module daemon, pid ${pid})`);
  } else {
    console.log("State: stopped");
  }

  if (fs.existsSync(LOG_FILE)) {
    console.log(`Log file: ${LOG_FILE}`);
  }
  console.log(
    `Telegram config: ${configStatus.valid ? "valid" : `incomplete (${configStatus.error})`}`
  );
}

function cmdCheck() {
  execFileSync(process.execPath, [ENTRYPOINT, "check"], {
    cwd: PROJECT_ROOT,
    env: process.env,
    stdio: "inherit",
  });
}

const cmd = process.argv[2] ?? "status";

switch (cmd) {
  case "startup":
    cmdStartup();
    break;
  case "start":
    cmdStart();
    break;
  case "stop":
    await cmdStop();
    break;
  case "restart":
    await cmdRestart();
    break;
  case "status":
    cmdStatus();
    break;
  case "check":
    cmdCheck();
    break;
  default:
    console.error(`Unknown module action: ${cmd}`);
    process.exit(1);
}
