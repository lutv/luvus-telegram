import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { authorizeUpdate } from "../src/auth.mjs";
import { loadConfig, parseEnvFile } from "../src/config.mjs";

const VALID_ENV = {
  TELEGRAM_BOT_TOKEN: "123456789:ABCdefGHIjklMNOpqrsTUVwxyz123456",
  TELEGRAM_ALLOWED_USER_ID: "99887766",
};

test("loadConfig fails closed when token or allowed user ID is missing or invalid", () => {
  assert.throws(() => loadConfig({}, { loadFile: false }), /TELEGRAM_BOT_TOKEN/);
  assert.throws(
    () => loadConfig({ TELEGRAM_BOT_TOKEN: "bad-token", TELEGRAM_ALLOWED_USER_ID: "123" }, { loadFile: false }),
    /TELEGRAM_BOT_TOKEN/
  );
  assert.throws(
    () => loadConfig({ TELEGRAM_BOT_TOKEN: VALID_ENV.TELEGRAM_BOT_TOKEN }, { loadFile: false }),
    /TELEGRAM_ALLOWED_USER_ID/
  );
  assert.throws(
    () =>
      loadConfig(
        { TELEGRAM_BOT_TOKEN: VALID_ENV.TELEGRAM_BOT_TOKEN, TELEGRAM_ALLOWED_USER_ID: "abc" },
        { loadFile: false }
      ),
    /TELEGRAM_ALLOWED_USER_ID/
  );
});

test("loadConfig defaults allowedChatId to allowedUserId and parses env file", () => {
  const parsed = parseEnvFile(`
    # comment
    TELEGRAM_BOT_TOKEN="${VALID_ENV.TELEGRAM_BOT_TOKEN}"
    export TELEGRAM_ALLOWED_USER_ID='99887766'
  `);
  const cfg = loadConfig(parsed, { loadFile: false });
  assert.equal(cfg.allowedUserId, "99887766");
  assert.equal(cfg.allowedChatId, "99887766");
  assert.equal(cfg.pollIntervalMs, 4000);
  assert.equal(cfg.onlyAgy, true);

  const cfgAll = loadConfig({ ...parsed, ONLY_AGY: "false" }, { loadFile: false });
  assert.equal(cfgAll.onlyAgy, false);
});

test("authorizeUpdate allows only exact matching user and chat ID", () => {
  const cfg = loadConfig(VALID_ENV, { loadFile: false });

  assert.deepEqual(
    authorizeUpdate(
      { message: { from: { id: 99887766 }, chat: { id: 99887766 }, text: "/agents" } },
      cfg
    ),
    { allowed: true, userId: "99887766", chatId: "99887766" }
  );

  // Wrong user
  assert.equal(
    authorizeUpdate(
      { message: { from: { id: 111111 }, chat: { id: 99887766 }, text: "/agents" } },
      cfg
    ).allowed,
    false
  );

  // Right user in unauthorized group chat
  assert.equal(
    authorizeUpdate(
      { message: { from: { id: 99887766 }, chat: { id: -100999888 }, text: "/agents" } },
      cfg
    ).allowed,
    false
  );

  // Missing sender (channel post)
  assert.equal(
    authorizeUpdate({ message: { chat: { id: 99887766 }, text: "hi" } }, cfg).allowed,
    false
  );

  // Callback query spoofing from wrong user
  assert.equal(
    authorizeUpdate(
      {
        callback_query: {
          id: "cq1",
          from: { id: 55555 },
          message: { chat: { id: 99887766 } },
          data: "use:16",
        },
      },
      cfg
    ).allowed,
    false
  );

  // Valid callback query
  assert.equal(
    authorizeUpdate(
      {
        callback_query: {
          id: "cq2",
          from: { id: 99887766 },
          message: { chat: { id: 99887766 } },
          data: "use:16",
        },
      },
      cfg
    ).allowed,
    true
  );
});

test("loadConfig supports LUVUS_SETTING_* env vars with proper precedence", () => {
  const cfg = loadConfig(
    {
      LUVUS_SETTING_BOT_TOKEN: VALID_ENV.TELEGRAM_BOT_TOKEN,
      LUVUS_SETTING_ALLOWED_USER_ID: "55667788",
      LUVUS_SETTING_ALLOWED_CHAT_ID: "-100112233",
      LUVUS_SETTING_ONLY_AGY: "false",
      LUVUS_SETTING_AUTO_PUSH_ARTIFACTS: "false",
      LUVUS_SETTING_PROJECTS_DIR: "/tmp/custom-projects",
      LUVUS_BIN_PATH: "/usr/local/bin/luvus-custom",
    },
    { loadFile: false }
  );
  assert.equal(cfg.botToken, VALID_ENV.TELEGRAM_BOT_TOKEN);
  assert.equal(cfg.allowedUserId, "55667788");
  assert.equal(cfg.allowedChatId, "-100112233");
  assert.equal(cfg.onlyAgy, false);
  assert.equal(cfg.autoPushArtifacts, false);
  assert.equal(cfg.projectsDir, "/tmp/custom-projects");
  assert.equal(cfg.luvusBin, "/usr/local/bin/luvus-custom");

  // Precedence: explicit standard env > LUVUS_SETTING_* > .env file, and empty LUVUS_SETTING_* does not clobber .env
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tg-cfg-precedence-"));
  const envFile = path.join(tmpDir, ".env");
  fs.writeFileSync(
    envFile,
    [
      "TELEGRAM_BOT_TOKEN=111111111:FROM_ENV_FILE_SECRET_VALUE_999",
      "TELEGRAM_ALLOWED_USER_ID=11223344",
      "PROJECTS_DIR=/tmp/from-env-file",
    ].join("\n")
  );

  const merged = loadConfig(
    {
      LUVUS_TG_ENV_FILE: envFile,
      TELEGRAM_ALLOWED_USER_ID: "99990000",
      LUVUS_SETTING_BOT_TOKEN: "",
      LUVUS_SETTING_ALLOWED_USER_ID: "77778888",
      LUVUS_SETTING_PROJECTS_DIR: "/tmp/from-luvus-setting",
    },
    { loadFile: true }
  );
  assert.equal(merged.botToken, "111111111:FROM_ENV_FILE_SECRET_VALUE_999");
  assert.equal(merged.allowedUserId, "99990000");
  assert.equal(merged.projectsDir, "/tmp/from-luvus-setting");
});
