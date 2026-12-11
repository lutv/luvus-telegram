#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runCheck, runDaemon, runSendFile } from "../src/index.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");

function readVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, "package.json"), "utf8"));
    return pkg.version || "0.1.0";
  } catch {
    return "0.1.0";
  }
}

function printHelp() {
  console.log(`luvus-tg-bridge v${readVersion()} — Zero-dependency Telegram proactive bridge for Luvus & Antigravity

Usage:
  luvus-tg-bridge [start]            Start the Telegram bridge daemon
  luvus-tg-bridge check | --check    Verify Luvus connectivity and Telegram config
  luvus-tg-bridge send <path> [cap]  Send a local file/artifact to Telegram
  luvus-tg-bridge init               Create ~/.config/luvus-tg-bridge/.env template (0600)
  luvus-tg-bridge install-service    Install background service (Linux systemd / macOS launchd)
  luvus-tg-bridge --version | -v     Print version
  luvus-tg-bridge --help | -h        Show this help`);
}

function runInit() {
  const configDir = path.join(os.homedir(), ".config", "luvus-tg-bridge");
  const envFile = path.join(configDir, ".env");
  const exampleFile = path.join(PROJECT_ROOT, ".env.example");

  fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
  if (fs.existsSync(envFile)) {
    fs.chmodSync(envFile, 0o600);
    console.log(`[EXISTS] ${envFile} (kept existing file)`);
  } else {
    fs.copyFileSync(exampleFile, envFile);
    fs.chmodSync(envFile, 0o600);
    console.log(`[CREATED] ${envFile}`);
  }

  console.log("\nNext steps:");
  console.log(`  1. Edit ${envFile}`);
  console.log("     - Set TELEGRAM_BOT_TOKEN (from @BotFather)");
  console.log("     - Set TELEGRAM_ALLOWED_USER_ID (numeric ID from @userinfobot)");
  console.log("  2. Verify: luvus-tg-bridge check");
  console.log("  3. Run:    luvus-tg-bridge");
  console.log("     (or on Linux systemd: luvus-tg-bridge install-service)");
}

function runInstallService() {
  if (process.platform === "linux") {
    const script = path.join(PROJECT_ROOT, "scripts", "install-service.sh");
    execFileSync("bash", [script], { stdio: "inherit" });
    return;
  }
  if (process.platform === "darwin") {
    const script = path.join(PROJECT_ROOT, "scripts", "install-launchd.sh");
    execFileSync("bash", [script], { stdio: "inherit" });
    return;
  }
  console.error(
    "Background service installer supports Linux (systemd --user) and macOS (launchd). On Windows, run inside WSL2."
  );
  process.exit(1);
}

const arg = process.argv[2] ?? "start";

switch (arg) {
  case "-h":
  case "--help":
  case "help":
    printHelp();
    break;
  case "-v":
  case "--version":
  case "version":
    console.log(readVersion());
    break;
  case "init":
    runInit();
    break;
  case "install-service":
    runInstallService();
    break;
  case "check":
  case "--check":
    runCheck().catch((err) => {
      console.error("[ERROR]", err.message);
      process.exit(1);
    });
    break;
  case "send":
    runSendFile(process.argv[3], process.argv.slice(4).join(" ")).catch((err) => {
      console.error("[ERROR]", err.message);
      process.exit(1);
    });
    break;
  case "start":
    runDaemon().catch((err) => {
      console.error("[FATAL]", err.message);
      process.exit(1);
    });
    break;
  default:
    console.error(`Unknown command: ${arg}`);
    printHelp();
    process.exit(1);
}
