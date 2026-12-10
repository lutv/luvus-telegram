import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  createCommandHandler,
  formatAskQuestionMessage,
  formatProactiveNotification,
  rememberMessagePane,
} from "../src/commands.mjs";
import { chunkText, cleanAgyOutput, parseScheduleSpec, stripAnsi } from "../src/format.mjs";
import { createLuvusClient, resolveAgentTarget } from "../src/luvus.mjs";
import { createStateStore } from "../src/state.mjs";
import { createStateTracker } from "../src/tracker.mjs";

const SAMPLE_AGENTS = [
  {
    pane: "1",
    agent: "antigravity",
    name: null,
    workspace_name: "acme-erp",
    project: "acme-erp",
    cwd: "/home/dev/Projects/acme-erp",
    branch: "feat/x",
    status: "idle",
  },
  {
    pane: "13",
    agent: "antigravity",
    name: null,
    workspace_name: "Downloads",
    project: "Downloads",
    cwd: "/home/dev/Downloads",
    branch: null,
    status: "done",
  },
  {
    pane: "14",
    agent: "antigravity",
    name: null,
    workspace_name: "Downloads",
    project: "Downloads",
    cwd: "/home/dev/Downloads",
    branch: null,
    status: "idle",
  },
  {
    pane: "16",
    agent: "antigravity",
    name: "orch",
    workspace_id: "ws_123",
    workspace_name: "demo-app",
    project: "demo-app",
    cwd: "/home/dev/Projects/demo-app",
    branch: "main",
    status: "working",
    terminal_id: "term_16",
  },
  {
    pane: "99",
    agent: "codex",
    name: "other",
    workspace_id: "ws_999",
    workspace_name: "codex-ws",
    project: "codex-ws",
    cwd: "/tmp/codex",
    branch: "main",
    status: "idle",
    terminal_id: "term_99",
  },
];

test("resolveAgentTarget resolves pane, name, unique workspace, and flags ambiguity", () => {
  assert.equal(resolveAgentTarget(SAMPLE_AGENTS, "16").agent.pane, "16");
  assert.equal(resolveAgentTarget(SAMPLE_AGENTS, "orch").agent.pane, "16");
  assert.equal(resolveAgentTarget(SAMPLE_AGENTS, "demo-app").agent.pane, "16");
  assert.equal(resolveAgentTarget(SAMPLE_AGENTS, "acme").agent.pane, "1");

  const ambig = resolveAgentTarget(SAMPLE_AGENTS, "Downloads");
  assert.equal(ambig.error, "ambiguous");
  assert.equal(ambig.matches.length, 2);

  assert.equal(resolveAgentTarget(SAMPLE_AGENTS, "nonexistent").error, "not_found");
});

test("parseScheduleSpec converts shorthands and rejects invalid specs", () => {
  assert.deepEqual(parseScheduleSpec("every:30m"), ["--every", "1800"]);
  assert.deepEqual(parseScheduleSpec("every:2h"), ["--every", "7200"]);
  assert.deepEqual(parseScheduleSpec("daily:09:30"), ["--daily", "09:30"]);
  assert.deepEqual(parseScheduleSpec("weekdays:08:00"), [
    "--weekly",
    "mon,tue,wed,thu,fri",
    "--at",
    "08:00",
  ]);
  assert.deepEqual(parseScheduleSpec("weekly:mon,fri@18:15"), [
    "--weekly",
    "mon,fri",
    "--at",
    "18:15",
  ]);

  assert.throws(() => parseScheduleSpec("every:10s"), /Minimum/);
  assert.throws(() => parseScheduleSpec("daily:25:00"), /Invalid time/);
  assert.throws(() => parseScheduleSpec("cron:* * * * *"), /Unsupported/);
});

test("format helpers strip ANSI, clean agy TUI chrome, and chunk safely", () => {
  assert.equal(stripAnsi("\x1b[32mhello\x1b[0m\r\nworld"), "hello\nworld");

  const agyCapture = [
    "  Digest Pagi Ini:",
    "  ---",
    "  • Item 1\tok",
    "└ Tip: Press ctrl+r to review pending artifacts.",
    "────────────────────────────────────────────────────",
    ">",
    "────────────────────────────────────────────────────",
    "? for shortcuts      accept-edits · Orchestrator · Gemini 4 Neon · high",
  ].join("\n");

  const cleaned = cleanAgyOutput(agyCapture);
  assert.equal(cleaned, "  Digest Pagi Ini:\n  ---\n  • Item 1 ok");

  const big = Array.from({ length: 100 }, (_, i) => `line-${i}-${"x".repeat(50)}`).join("\n");
  const chunks = chunkText(big, 500);
  assert.ok(chunks.length > 1);
  assert.ok(chunks.every((c) => c.length <= 500));
});

test("listAgents filters strictly to antigravity by default", async () => {
  const client = createLuvusClient({
    bin: "luvus",
    runner: async () => ({
      stdout: JSON.stringify({ id: "1", result: { agents: SAMPLE_AGENTS } }),
    }),
  });
  const agyOnly = await client.listAgents();
  assert.equal(agyOnly.length, 4);
  assert.ok(agyOnly.every((a) => a.agent === "antigravity"));
});

test("luvusClient passes shell metacharacters as raw argv without interpolation", async () => {
  const calls = [];
  const client = createLuvusClient({
    bin: "/usr/bin/luvus",
    runner: async (bin, args) => {
      calls.push({ bin, args });
      return { stdout: JSON.stringify({ id: "1", result: { ok: true } }) };
    },
  });

  const payload = "fix $(id) && `whoami`; rm -rf /";
  await client.promptAgent("16", payload);
  assert.deepEqual(calls[0], {
    bin: "/usr/bin/luvus",
    args: ["agent", "prompt", "16", payload],
  });

  await assert.rejects(() => client.sendKeys("16", ["enter; id"]), /Unsupported key/);
});

test("command handler routes /use, plain text, =target, and /auto add", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "luvus-tg-test-"));
  const stateFile = path.join(tmpDir, "state.json");
  const stateStore = createStateStore(stateFile);
  stateStore.load();

  const runnerCalls = [];
  const luvus = createLuvusClient({
    bin: "luvus",
    runner: async (_bin, args) => {
      runnerCalls.push(args);
      if (args[0] === "agent" && args[1] === "list") {
        return { stdout: JSON.stringify({ id: "1", result: { agents: SAMPLE_AGENTS } }) };
      }
      if (args[0] === "workspace" && args[1] === "list") {
        return {
          stdout: JSON.stringify({
            id: "1",
            result: {
              workspaces: [{ workspace_id: "ws_123", name: "demo-app" }],
            },
          }),
        };
      }
      if (args[0] === "automation" && args[1] === "create") {
        return { stdout: JSON.stringify({ id: "1", result: { id: "auto_1" } }) };
      }
      if (args[0] === "agent" && args[1] === "start") {
        return { stdout: JSON.stringify({ id: "1", result: { pane: "25", status: "idle" } }) };
      }
      return { stdout: JSON.stringify({ id: "1", result: { ok: true } }) };
    },
  });

  const sent = [];
  const telegram = {
    async sendMessage(chatId, text, opts) {
      sent.push({ chatId, text, opts });
    },
    async answerCallbackQuery() {},
  };

  const handler = createCommandHandler({
    luvus,
    stateStore,
    tracker: createStateTracker(),
    telegram,
    config: { timezone: "Asia/Jakarta" },
  });

  const msg = (text) => ({ message: { from: { id: 1 }, chat: { id: 1 }, text } });

  await handler.handleUpdate(msg("/use demo-app"));
  assert.equal(stateStore.get().activePane, "16");

  await handler.handleUpdate(msg("cek test suite"));
  assert.ok(
    runnerCalls.some(
      (a) => a[0] === "agent" && a[1] === "prompt" && a[2] === "16" && a[3] === "cek test suite"
    )
  );

  await handler.handleUpdate(msg("=1 git status"));
  assert.ok(
    runnerCalls.some(
      (a) => a[0] === "agent" && a[1] === "prompt" && a[2] === "1" && a[3] === "git status"
    )
  );

  await handler.handleUpdate(msg("/auto add demo-app every:30m Cek lint"));
  const liveCreateCall = runnerCalls.find((a) => a[0] === "automation" && a[1] === "create");
  assert.ok(liveCreateCall);
  assert.ok(liveCreateCall.includes("--workspace-id"));
  assert.ok(liveCreateCall.includes("ws_123"));
  assert.ok(liveCreateCall.includes("--every"));
  assert.ok(liveCreateCall.includes("1800"));
  assert.ok(liveCreateCall.includes("read-only"));
  assert.ok(liveCreateCall.includes("--target"));
  assert.ok(liveCreateCall.includes("active-agent"));
  assert.ok(liveCreateCall.includes("term_16"));

  runnerCalls.length = 0;
  await handler.handleUpdate(msg("/auto add --new --write demo-app daily:09:00 Update docs"));
  const newWorkerCall = runnerCalls.find((a) => a[0] === "automation" && a[1] === "create");
  assert.ok(newWorkerCall);
  assert.ok(newWorkerCall.includes("new-worker"));
  assert.ok(newWorkerCall.includes("worktree"));
  assert.ok(!newWorkerCall.includes("active-agent"));

  await handler.handleUpdate(msg("/new ops-agent"));
  const startCall = runnerCalls.find((a) => a[0] === "agent" && a[1] === "start");
  assert.ok(startCall);
  assert.ok(startCall.includes("antigravity"));
  assert.equal(stateStore.get().activePane, "25");

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("active pane hides Use button, updates pinned banner in-place, and clarifies read target", async () => {
  const activeNotif = formatProactiveNotification(
    { kind: "agent_done", agent: SAMPLE_AGENTS[3] },
    "done!",
    "16"
  );
  assert.deepEqual(activeNotif.replyMarkup.inline_keyboard[0], [
    { text: "📖 Reply", callback_data: "read:16" },
    { text: "🖥 Raw", callback_data: "raw:16" },
    { text: "🧾 Diff", callback_data: "diff:16" },
  ]);
  assert.deepEqual(activeNotif.replyMarkup.inline_keyboard[1], [
    { text: "📜 History", callback_data: "hist:16" },
    { text: "🔄 Ganti Agent", callback_data: "nav:agents" },
  ]);
  assert.match(activeNotif.text, /TARGET AKTIF/);

  const inactiveNotif = formatProactiveNotification(
    { kind: "agent_done", agent: SAMPLE_AGENTS[0] },
    "done!",
    "16"
  );
  assert.deepEqual(inactiveNotif.replyMarkup.inline_keyboard[1][1], {
    text: "🎯 Use",
    callback_data: "use:1",
  });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "luvus-tg-ux-"));
  const stateStore = createStateStore(path.join(tmpDir, "state.json"));
  stateStore.load();

  const runnerCalls = [];
  const luvus = createLuvusClient({
    bin: "luvus",
    runner: async (_bin, args) => {
      runnerCalls.push(args);
      if (args[0] === "agent" && args[1] === "list") {
        return { stdout: JSON.stringify({ id: "1", result: { agents: SAMPLE_AGENTS } }) };
      }
      if (args[0] === "agent" && args[1] === "read") {
        return { stdout: JSON.stringify({ id: "1", result: { text: "hello output" } }) };
      }
      return { stdout: JSON.stringify({ id: "1", result: { ok: true } }) };
    },
  });

  let nextMsgId = 100;
  const sent = [];
  const edited = [];
  const pinned = [];
  const reactions = [];
  const chatActions = [];
  const pendingPrompts = new Map();
  const telegram = {
    async sendMessage(chatId, text, opts) {
      const msg = { message_id: nextMsgId++, chatId, text, opts };
      sent.push(msg);
      return msg;
    },
    async editMessageText(chatId, messageId, text, opts) {
      edited.push({ kind: "text", chatId, messageId, text, opts });
    },
    async editMessageReplyMarkup(chatId, messageId, replyMarkup) {
      edited.push({ kind: "markup", chatId, messageId, replyMarkup });
    },
    async pinChatMessage(chatId, messageId) {
      pinned.push({ chatId, messageId });
    },
    async sendChatAction(chatId, action) {
      chatActions.push({ chatId, action });
    },
    async setMessageReaction(chatId, messageId, emoji) {
      reactions.push({ chatId, messageId, emoji });
    },
    async answerCallbackQuery() {},
  };

  const handler = createCommandHandler({
    luvus,
    stateStore,
    tracker: createStateTracker(),
    telegram,
    config: { timezone: "Asia/Jakarta" },
    pendingPrompts,
  });

  // 1. Open /agents -> tap pane #16
  await handler.handleUpdate({ message: { from: { id: 1 }, chat: { id: 1 }, text: "/agents" } });
  const agentsMsg = sent[0];
  await handler.handleUpdate({
    callback_query: {
      id: "cq1",
      from: { id: 1 },
      message: { message_id: agentsMsg.message_id, chat: { id: 1 }, text: agentsMsg.text },
      data: "use:16",
    },
  });

  assert.equal(stateStore.get().activePane, "16");
  assert.equal(pinned.length, 1);
  assert.equal(stateStore.get().pinnedStatusMsgId, pinned[0].messageId);
  // Edited /agents list in place with [ACTIVE] on #16
  assert.ok(
    edited.some(
      (e) => e.kind === "text" && e.messageId === agentsMsg.message_id && e.text.includes("#16") && e.text.includes("[ACTIVE]")
    )
  );

  // 2. Tap use:1 from another message -> edits existing pinned banner in-place, no second pin!
  const sentBefore = sent.length;
  await handler.handleUpdate({
    callback_query: {
      id: "cq2",
      from: { id: 1 },
      message: { message_id: 999, chat: { id: 1 }, text: "Target aktif" },
      data: "use:1",
    },
  });
  assert.equal(pinned.length, 1);
  assert.equal(sent.length, sentBefore);
  assert.ok(
    edited.some((e) => e.kind === "text" && e.messageId === pinned[0].messageId && e.text.includes("#1"))
  );
  assert.ok(
    edited.some(
      (e) =>
        e.kind === "markup" &&
        e.messageId === 999 &&
        e.replyMarkup.inline_keyboard[1][1].text === "🔄 Ganti Agent"
    )
  );

  // 3. /read active vs inactive pane (chat mode) + /raw + /name + natural plain-text prompt
  await handler.handleUpdate({ message: { from: { id: 1 }, chat: { id: 1 }, text: "/read 1" } });
  const readActiveMsg = sent.at(-1);
  assert.match(readActiveMsg.text, /TARGET AKTIF/);
  assert.equal(readActiveMsg.opts.replyMarkup.inline_keyboard[1][1].text, "🔄 Ganti Agent");

  await handler.handleUpdate({ message: { from: { id: 1 }, chat: { id: 1 }, text: "/read 16" } });
  const readOtherMsg = sent.at(-1);
  assert.match(readOtherMsg.text, /chat aktif masih di acme-erp #1/);
  assert.equal(readOtherMsg.opts.replyMarkup.inline_keyboard[1][1].text, "🎯 Use");

  await handler.handleUpdate({ message: { from: { id: 1 }, chat: { id: 1 }, text: "/raw 16" } });
  const rawMsg = sent.at(-1);
  assert.match(rawMsg.text, /<pre>hello output<\/pre>/);

  await handler.handleUpdate({ message: { from: { id: 1 }, chat: { id: 1 }, text: "/name 1 erp-utama" } });
  assert.ok(
    runnerCalls.some((a) => a[0] === "pane" && a[1] === "name" && a[2] === "erp-utama" && a[4] === "1")
  );

  const sentCountBeforeChat = sent.length;
  await handler.handleUpdate({
    message: { message_id: 777, from: { id: 1 }, chat: { id: 1 }, text: "halo agy cek branch" },
  });
  // Natural chat: no "📨 Terkirim" clutter, sets 👀 reaction, typing action, and pendingPrompts
  assert.equal(sent.length, sentCountBeforeChat);
  assert.deepEqual(reactions.at(-1), { chatId: 1, messageId: 777, emoji: "👀" });
  assert.deepEqual(chatActions.at(-1), { chatId: 1, action: "typing" });
  assert.equal(pendingPrompts.get("1")?.isActiveTarget, true);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("ensureServer starts luvus server when ping fails, and lifecycle + agy slash commands work", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "luvus-tg-life-"));
  const brainDir = path.join(tmpDir, "brain");
  const targetDir = path.join(tmpDir, "my-app");
  const fullSessId = "12345678-aaaa-bbbb-cccc-1234567890ab";
  fs.mkdirSync(targetDir, { recursive: true });
  fs.mkdirSync(path.join(brainDir, fullSessId, ".system_generated", "logs"), { recursive: true });
  fs.writeFileSync(
    path.join(brainDir, fullSessId, ".system_generated", "logs", "transcript.jsonl"),
    JSON.stringify({
      step_index: 1,
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      created_at: "2026-12-10T04:00:00Z",
      content: "<USER_REQUEST>\nbuatkan endpoint login\n</USER_REQUEST>",
    }) + "\n"
  );

  // 1. ensureServer starts server on initial ping failure
  const serverCalls = [];
  let pingAttempts = 0;
  const bootClient = createLuvusClient({
    bin: "luvus",
    runner: async (_bin, args) => {
      serverCalls.push(args);
      if (args[0] === "ping") {
        pingAttempts += 1;
        if (pingAttempts === 1) throw new Error("connection refused");
        return { stdout: JSON.stringify({ id: "1", result: { type: "pong" } }) };
      }
      return { stdout: JSON.stringify({ id: "1", result: { ok: true } }) };
    },
  });
  await bootClient.ensureServer();
  assert.deepEqual(serverCalls, [["ping"], ["server", "start"], ["ping"]]);

  // 2. Lifecycle (/new <dir>, /close, /resume) & slash commands (/usage, /context, /skill, /agy)
  const stateStore = createStateStore(path.join(tmpDir, "state.json"));
  stateStore.load();

  const runnerCalls = [];
  const luvus = createLuvusClient({
    bin: "luvus",
    runner: async (bin, args) => {
      runnerCalls.push({ bin, args });
      if (bin === "/fake/agy" && args[0] === "usage") {
        return {
          stdout: [
            "Gemini Models\tWeekly Limit Remaining\t12%\t2026-12-14T02:17:01Z",
            "Claude and GPT models\tFive Hour Limit Remaining\t100%\t",
          ].join("\n"),
        };
      }
      if (args[0] === "agent" && args[1] === "list") {
        return { stdout: JSON.stringify({ id: "1", result: { agents: SAMPLE_AGENTS } }) };
      }
      if (args[0] === "workspace" && args[1] === "list") {
        return {
          stdout: JSON.stringify({
            id: "1",
            result: { workspaces: [{ workspace_id: "ws_123", name: "demo-app", cwd: targetDir }] },
          }),
        };
      }
      if (args[0] === "agent" && args[1] === "start") {
        return { stdout: JSON.stringify({ id: "1", result: { pane: "42", status: "idle" } }) };
      }
      if (args[0] === "agent" && args[1] === "sessions") {
        return {
          stdout: JSON.stringify({
            id: "1",
            result: { sessions: [{ session_id: fullSessId, cwd: targetDir }] },
          }),
        };
      }
      if (args[0] === "agent" && args[1] === "read") {
        return { stdout: JSON.stringify({ id: "1", result: { text: "Context: 42k / 1M tokens" } }) };
      }
      return { stdout: JSON.stringify({ id: "1", result: { ok: true } }) };
    },
  });

  let nextId = 200;
  const sent = [];
  const pendingPrompts = new Map();
  const telegram = {
    async sendMessage(chatId, text, opts) {
      const m = { message_id: nextId++, chatId, text, opts };
      sent.push(m);
      return m;
    },
    async editMessageText() {},
    async pinChatMessage() {},
    async sendChatAction() {},
    async setMessageReaction() {},
    async answerCallbackQuery() {},
  };

  const handler = createCommandHandler({
    luvus,
    stateStore,
    tracker: createStateTracker(),
    telegram,
    config: {
      timezone: "Asia/Jakarta",
      brainDir,
      agyBin: "/fake/agy",
      projectsDir: tmpDir,
    },
    pendingPrompts,
    tuiWaitMs: 0,
  });

  const msg = (text, id = 1) => ({ message: { message_id: id, from: { id: 1 }, chat: { id: 1 }, text } });

  // /new <dir> opens workspace and spawns agy
  await handler.handleUpdate(msg(`/new ${targetDir}`));
  assert.ok(runnerCalls.some((c) => c.args[0] === "workspace" && c.args[1] === "open" && c.args[2] === targetDir));
  assert.ok(runnerCalls.some((c) => c.args[0] === "agent" && c.args[1] === "start" && c.args[2] === "my-app"));
  assert.equal(stateStore.get().activePane, "42");

  // /resume <prefix> <dir> passes -- --resume <fullId> and caches paneSessions
  runnerCalls.length = 0;
  await handler.handleUpdate(msg(`/resume 12345678 ${targetDir}`));
  const resumeCall = runnerCalls.find((c) => c.args[0] === "agent" && c.args[1] === "start");
  assert.ok(resumeCall);
  assert.ok(resumeCall.args.includes("--resume"));
  assert.ok(resumeCall.args.includes(fullSessId));
  assert.equal(stateStore.get().paneSessions["42"], fullSessId);

  // /usage parses agy usage
  await handler.handleUpdate(msg("/usage"));
  assert.match(sent.at(-1).text, /Gemini Models.*12%.*WIB/s);

  // /skill (list) vs /skill spock check spec
  await handler.handleUpdate(msg("/skill"));
  assert.match(sent.at(-1).text, /Available Agy Skills/);

  stateStore.update({ activePane: "16" });
  runnerCalls.length = 0;
  await handler.handleUpdate(msg("/skill spock check model.spock"));
  assert.ok(
    runnerCalls.some(
      (c) => c.args[0] === "agent" && c.args[1] === "prompt" && c.args[2] === "16" && c.args[3] === "/spock check model.spock"
    )
  );

  // /context sends /context and attaches TUI controls
  await handler.handleUpdate(msg("/context"));
  assert.ok(
    runnerCalls.some(
      (c) => c.args[0] === "agent" && c.args[1] === "prompt" && c.args[2] === "16" && c.args[3] === "/context"
    )
  );
  assert.match(sent.at(-1).text, /Context: 42k/);
  assert.equal(sent.at(-1).opts.replyMarkup.inline_keyboard[0][2].callback_data, "key:16:enter");

  // /agy /model passthrough
  runnerCalls.length = 0;
  await handler.handleUpdate(msg("/agy /model"));
  assert.ok(
    runnerCalls.some(
      (c) => c.args[0] === "agent" && c.args[1] === "prompt" && c.args[2] === "16" && c.args[3] === "/model"
    )
  );

  // /close 16 -> confirm -> pane close + clears activePane
  await handler.handleUpdate(msg("/close 16"));
  assert.equal(sent.at(-1).opts.replyMarkup.inline_keyboard[0][0].callback_data, "pane_close_confirm:16");
  await handler.handleUpdate({
    callback_query: {
      id: "cq_close",
      from: { id: 1 },
      message: { message_id: 300, chat: { id: 1 } },
      data: "pane_close_confirm:16",
    },
  });
  assert.ok(runnerCalls.some((c) => c.args[0] === "pane" && c.args[1] === "close" && c.args[2] === "16"));
  assert.equal(stateStore.get().activePane, null);

  // formatProactiveNotification splits long fenced draft into separate copyable <pre> message
  const notif = formatProactiveNotification(
    { kind: "agent_done", agent: SAMPLE_AGENTS[1] },
    "Intro:\n\n```text\nBaris 1 [tag]\nBaris 2 & <ok>\nBaris 3\n```\n\nPenutup.",
    "1"
  );
  assert.equal(notif.messages.length, 3);
  assert.ok(notif.messages[1].startsWith('<pre><code class="language-text">'));
  assert.ok(notif.messages[1].endsWith("</code></pre>"));
  assert.ok(notif.replyMarkup);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("ask_question formatting, choice callbacks, Telegram upload, and /get artifact work", async () => {
  const singleAsk = formatAskQuestionMessage(
    SAMPLE_AGENTS[3],
    {
      stepIndex: 5,
      introText: "Sebentar bro:",
      questions: [
        {
          question: "Lanjut ke branch mana?",
          options: ["main", "staging", "dev"],
          isMultiSelect: false,
        },
      ],
    },
    "16"
  );
  assert.match(singleAsk.text, /Agent bertanya/);
  assert.match(singleAsk.text, /1\. main/);
  assert.equal(singleAsk.replyMarkup.inline_keyboard[0][0].callback_data, "ask_pick:16:0:0");
  assert.equal(singleAsk.replyMarkup.inline_keyboard[2][0].callback_data, "ask_other:16:3");

  const multiAsk = formatAskQuestionMessage(
    SAMPLE_AGENTS[3],
    {
      stepIndex: 6,
      introText: "",
      questions: [
        {
          question: "Pilih fitur:",
          options: ["Auth", "Diff"],
          isMultiSelect: true,
        },
      ],
    },
    "16"
  );
  assert.equal(multiAsk.replyMarkup.inline_keyboard[0][1].callback_data, "ask_pick:16:1:1");
  assert.equal(multiAsk.replyMarkup.inline_keyboard[1][1].callback_data, "key:16:enter");

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "luvus-tg-art-"));
  const sampleArtifact = path.join(tmpDir, "report.md");
  fs.writeFileSync(sampleArtifact, "# Artifact\nOK\n", "utf8");

  const stateStore = createStateStore(path.join(tmpDir, "state.json"));
  stateStore.load();
  stateStore.update({ activePane: "16" });

  const runnerCalls = [];
  const luvus = createLuvusClient({
    bin: "luvus",
    runner: async (_bin, args) => {
      runnerCalls.push(args);
      if (args[0] === "agent" && args[1] === "list") {
        return { stdout: JSON.stringify({ id: "1", result: { agents: SAMPLE_AGENTS } }) };
      }
      return { stdout: JSON.stringify({ id: "1", result: { ok: true } }) };
    },
  });

  const downloadedCalls = [];
  const sentDocs = [];
  const sent = [];
  const deleted = [];
  const pendingPrompts = new Map([["16", { waitingForAsk: true, lastTypingAt: 999 }]]);
  const activeAskMessages = new Map([
    ["16", { chatId: 1, messageId: 888, askKey: "c1:5", isMultiSelect: false, questionCount: 1 }],
  ]);
  const messagePaneMap = new Map();
  rememberMessagePane(messagePaneMap, 901, "1");

  const telegram = {
    async sendMessage(chatId, text, opts) {
      const m = { message_id: 500, chatId, text, opts };
      sent.push(m);
      return m;
    },
    async deleteMessage(chatId, messageId) {
      deleted.push({ chatId, messageId });
    },
    async downloadFile(fileId, destDir, opts) {
      downloadedCalls.push({ fileId, destDir, opts });
      return {
        localPath: "/tmp/luvus-tg-uploads/123-photo.jpg",
        fileName: "123-photo.jpg",
        sizeBytes: 20480,
      };
    },
    async sendDocument(chatId, filePath, opts) {
      sentDocs.push({ chatId, filePath, opts });
      return { message_id: 501 };
    },
    async sendChatAction() {},
    async setMessageReaction() {},
    async answerCallbackQuery() {},
  };

  const handler = createCommandHandler({
    luvus,
    stateStore,
    tracker: createStateTracker(),
    telegram,
    config: {
      timezone: "Asia/Jakarta",
      uploadDir: "/tmp/luvus-tg-uploads",
      maxUploadBytes: 20 * 1024 * 1024,
    },
    pendingPrompts,
    activeAskMessages,
    messagePaneMap,
  });

  // 1. Single-select option index 2 -> down, down, enter AND deletes ask message 888
  await handler.handleUpdate({
    callback_query: {
      id: "cq_p1",
      from: { id: 1 },
      message: { message_id: 888, chat: { id: 1 } },
      data: "ask_pick:16:2:0",
    },
  });
  assert.deepEqual(runnerCalls.at(-1), ["agent", "keys", "16", "down", "down", "enter"]);
  assert.deepEqual(deleted, [{ chatId: 1, messageId: 888 }]);
  assert.equal(activeAskMessages.has("16"), false);

  // 2. Multi-select option index 1 -> down, space (keeps question until Submit)
  activeAskMessages.set("16", {
    chatId: 1,
    messageId: 889,
    askKey: "c1:6",
    isMultiSelect: true,
    questionCount: 1,
  });
  await handler.handleUpdate({
    callback_query: {
      id: "cq_p2",
      from: { id: 1 },
      message: { message_id: 889, chat: { id: 1 } },
      data: "ask_pick:16:1:1",
    },
  });
  assert.deepEqual(runnerCalls.at(-1), ["agent", "keys", "16", "down", "space"]);
  assert.equal(activeAskMessages.has("16"), true);

  // Submitting multi-select (key:16:enter) deletes 889
  await handler.handleUpdate({
    callback_query: {
      id: "cq_submit",
      from: { id: 1 },
      message: { message_id: 889, chat: { id: 1 } },
      data: "key:16:enter",
    },
  });
  assert.deepEqual(deleted.at(-1), { chatId: 1, messageId: 889 });
  assert.equal(activeAskMessages.has("16"), false);

  // 3. Other option (3 options) -> down, down, down, enter + next plain text fills Other
  await handler.handleUpdate({
    callback_query: {
      id: "cq_other",
      from: { id: 1 },
      message: { message_id: 500, chat: { id: 1 } },
      data: "ask_other:16:3",
    },
  });
  assert.deepEqual(runnerCalls.at(-1), ["agent", "keys", "16", "down", "down", "down", "enter"]);
  await handler.handleUpdate({
    message: { message_id: 502, from: { id: 1 }, chat: { id: 1 }, text: "pakai cabang release" },
  });
  assert.deepEqual(runnerCalls.at(-1), ["agent", "prompt", "16", "pakai cabang release"]);

  // 4. Photo upload from Telegram -> downloads and prompts active pane with path + caption
  await handler.handleUpdate({
    message: {
      message_id: 503,
      from: { id: 1 },
      chat: { id: 1 },
      photo: [
        { file_id: "small_id", width: 90, height: 90 },
        { file_id: "big_id", width: 1280, height: 720 },
      ],
      caption: "tolong cek screenshot error ini",
    },
  });
  assert.equal(downloadedCalls[0].fileId, "big_id");
  const photoPrompt = runnerCalls.at(-1);
  assert.equal(photoPrompt[0], "agent");
  assert.equal(photoPrompt[1], "prompt");
  assert.equal(photoPrompt[2], "16");
  assert.match(photoPrompt[3], /\/tmp\/luvus-tg-uploads\/123-photo\.jpg/);
  assert.match(photoPrompt[3], /tolong cek screenshot error ini/);

  // 5. Document upload with =target routing
  await handler.handleUpdate({
    message: {
      message_id: 504,
      from: { id: 1 },
      chat: { id: 1 },
      document: { file_id: "doc_id", file_name: "spec.pdf", mime_type: "application/pdf" },
      caption: "=1 review kontrak ini",
    },
  });
  assert.equal(downloadedCalls[1].fileId, "doc_id");
  const docPrompt = runnerCalls.at(-1);
  assert.equal(docPrompt[2], "1");
  assert.match(docPrompt[3], /review kontrak ini/);

  // 6. /get <absolute_path> sends document to Telegram
  await handler.handleUpdate({
    message: { message_id: 505, from: { id: 1 }, chat: { id: 1 }, text: `/get ${sampleArtifact}` },
  });
  assert.deepEqual(sentDocs[0], {
    chatId: 1,
    filePath: sampleArtifact,
    opts: { caption: "report.md" },
  });

  // 7. Swipe-to-reply to message 901 (pane #1) quotes context & routes to pane #1 even though #16 is active
  await handler.handleUpdate({
    message: {
      message_id: 506,
      from: { id: 1 },
      chat: { id: 1 },
      text: "tolong lanjutin poin kedua",
      reply_to_message: {
        message_id: 901,
        text: "1. Setup DB\n2. Tambah validasi invoice",
      },
    },
  });
  const replyPromptCall = runnerCalls.at(-1);
  assert.equal(replyPromptCall[0], "agent");
  assert.equal(replyPromptCall[1], "prompt");
  assert.equal(replyPromptCall[2], "1");
  assert.match(replyPromptCall[3], /\[Membalas pesan sebelumnya:\]/);
  assert.match(replyPromptCall[3], /> 2\. Tambah validasi invoice/);
  assert.match(replyPromptCall[3], /tolong lanjutin poin kedua/);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});
