import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { authorizeUpdate } from "./auth.mjs";
import { extractOutboundFiles } from "./artifacts.mjs";
import {
  createCommandHandler,
  formatAskQuestionMessage,
  formatProactiveNotification,
  rememberMessagePane,
  resolveAgentChatReply,
} from "./commands.mjs";
import { expandHome, loadConfig } from "./config.mjs";
import { createLuvusClient, startEventStream } from "./luvus.mjs";
import {
  createLuvusHealthMonitor,
  createOutboxQueue,
  isRetryableTelegramError,
  retryWithBackoff,
} from "./resilience.mjs";
import { createStateStore } from "./state.mjs";
import { createTelegramClient, redactToken } from "./telegram.mjs";
import { createStateTracker } from "./tracker.mjs";
import { extractPendingAskQuestion, resolvePaneConversation } from "./transcript.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");

const BOT_COMMANDS = [
  { command: "agents", description: "List live agy panes and switch active target" },
  { command: "use", description: "Set active target by pane, name, or workspace" },
  { command: "new", description: "Open directory and spawn a new agy pane" },
  { command: "close", description: "Close an agy pane (with confirmation)" },
  { command: "sessions", description: "List resumable Antigravity conversations" },
  { command: "resume", description: "Resume an old agy conversation by ID" },
  { command: "usage", description: "Check Antigravity model quota usage" },
  { command: "context", description: "Inspect active agy context usage" },
  { command: "skill", description: "List or run an Antigravity skill" },
  { command: "agy", description: "Forward any slash command to active agy" },
  { command: "read", description: "Read latest clean reply from an agy pane" },
  { command: "history", description: "Read recent chat turns from an agy pane" },
  { command: "raw", description: "Read raw terminal snapshot from an agy pane" },
  { command: "name", description: "Set a friendly alias for a pane" },
  { command: "diff", description: "Show git status and diff stat for active workspace" },
  { command: "get", description: "Download a file/artifact from laptop to Telegram" },
  { command: "keys", description: "Send control keys (enter, esc, ctrl+c, y, n)" },
  { command: "status", description: "Show active target, agents, and automation health" },
  { command: "auto", description: "Manage Luvus proactive automations" },
  { command: "mute", description: "Mute proactive push notifications" },
  { command: "unmute", description: "Resume proactive push notifications" },
  { command: "help", description: "Show bridge command guide" },
];

export async function runCheck() {
  const cfg = loadConfig(process.env, { requireTelegram: false, projectRoot: PROJECT_ROOT });
  const luvus = createLuvusClient({
    bin: cfg.luvusBin,
    session: cfg.luvusSession,
    onlyAgy: cfg.onlyAgy,
  });

  const [pingRes, agents, health] = await Promise.all([
    luvus.ping(),
    luvus.listAgents(),
    luvus.automationHealth(),
  ]);

  let tgConfigStatus = "missing/incomplete";
  try {
    loadConfig(process.env, { requireTelegram: true, projectRoot: PROJECT_ROOT });
    tgConfigStatus = "valid";
  } catch (err) {
    tgConfigStatus = `incomplete (${err.message})`;
  }

  console.log("[OK] Luvus ping:", JSON.stringify(pingRes));
  console.log(`[OK] Live agents: ${agents.length}`);
  for (const a of agents) {
    console.log(
      `  - pane #${a.pane} | ${a.workspace_name || a.project} | ${a.agent} | ${a.status}${
        a.focused ? " [focused]" : ""
      }`
    );
  }
  console.log("[OK] Automation summary:", JSON.stringify(health?.summary ?? {}));
  console.log(`[INFO] Env file: ${cfg.loadedEnvPath ?? "(none found yet)"}`);
  console.log(`[INFO] Telegram config: ${tgConfigStatus}`);
}

export async function runSendFile(rawPath, caption = "") {
  if (!String(rawPath ?? "").trim()) {
    throw new Error("Usage: luvus-tg-bridge send <path> [caption...]");
  }
  const cfg = loadConfig(process.env, { requireTelegram: true, projectRoot: PROJECT_ROOT });
  const expanded = expandHome(String(rawPath).trim());
  const resolvedPath = path.isAbsolute(expanded)
    ? expanded
    : path.resolve(process.cwd(), expanded);
  if (!fs.existsSync(resolvedPath) || !fs.statSync(resolvedPath).isFile()) {
    throw new Error(`File not found: ${resolvedPath}`);
  }
  const telegram = createTelegramClient({ botToken: cfg.botToken });
  await telegram.sendDocument(cfg.allowedChatId, resolvedPath, {
    caption: caption || path.basename(resolvedPath),
  });
  console.log(`[OK] Sent ${path.basename(resolvedPath)} to Telegram.`);
}

export async function runDaemon() {
  const cfg = loadConfig(process.env, { requireTelegram: true, projectRoot: PROJECT_ROOT });
  const luvus = createLuvusClient({
    bin: cfg.luvusBin,
    session: cfg.luvusSession,
    onlyAgy: cfg.onlyAgy,
  });
  const stateStore = createStateStore(cfg.stateFile);
  const initialState = stateStore.load();

  const tracker = createStateTracker({ workingIdleMinMs: cfg.workingIdleMinMs });
  tracker.setMuted(initialState.muted);

  const telegram = createTelegramClient({ botToken: cfg.botToken });
  const pendingPrompts = new Map();
  const activeAskMessages = new Map();
  const messagePaneMap = new Map();
  const handler = createCommandHandler({
    luvus,
    stateStore,
    tracker,
    telegram,
    config: cfg,
    pendingPrompts,
    activeAskMessages,
    messagePaneMap,
  });

  const pollAbort = new AbortController();
  let pollTimer = null;
  let debounceTimer = null;
  let eventStream = null;
  let cleanedUp = false;

  const onSigInt = () => shutdown("SIGINT");
  const onSigTerm = () => shutdown("SIGTERM");
  const onUnhandledRejection = (reason) => {
    const msg = reason instanceof Error ? reason.message : String(reason);
    console.error("[warn] Unhandled rejection:", redactToken(msg, cfg.botToken));
  };
  const onUncaughtException = (err) => {
    console.error("[FATAL] Uncaught exception:", redactToken(err?.message ?? String(err), cfg.botToken));
    process.exitCode = 1;
    shutdown("uncaughtException");
  };

  function cleanupHandlers() {
    if (cleanedUp) return;
    cleanedUp = true;
    process.off("SIGINT", onSigInt);
    process.off("SIGTERM", onSigTerm);
    process.off("unhandledRejection", onUnhandledRejection);
    process.off("uncaughtException", onUncaughtException);
  }

  function shutdown(sig) {
    console.log(`[luvus-tg-bridge] Shutting down (${sig})...`);
    if (pollTimer) clearInterval(pollTimer);
    if (debounceTimer) clearTimeout(debounceTimer);
    eventStream?.stop();
    pollAbort.abort();
    cleanupHandlers();
  }

  process.on("SIGINT", onSigInt);
  process.on("SIGTERM", onSigTerm);
  process.on("unhandledRejection", onUnhandledRejection);
  process.on("uncaughtException", onUncaughtException);

  try {
    let me;
    try {
      me = await retryWithBackoff(() => telegram.getMe(), {
        signal: pollAbort.signal,
        initialDelayMs: 1000,
        maxDelayMs: 30000,
        shouldRetry: isRetryableTelegramError,
        onRetry: (err, attempt, delayMs) => {
          console.error(
            `[warn] Telegram getMe failed (attempt ${attempt}, retry in ${Math.round(delayMs / 1000)}s):`,
            redactToken(err.message, cfg.botToken)
          );
        },
      });
    } catch (err) {
      if (pollAbort.signal.aborted) return;
      throw err;
    }

    console.log(
      `[luvus-tg-bridge] Connected as @${me.username} (allowed user: ${cfg.allowedUserId})`
    );
    await telegram.setMyCommands(BOT_COMMANDS).catch((err) => {
      console.error("[warn] setMyCommands failed:", redactToken(err.message, cfg.botToken));
    });

    const outbox = createOutboxQueue({
      initialItems: initialState.outbox ?? [],
      onChange: (items) => {
        try {
          stateStore.update({ outbox: items });
        } catch (err) {
          console.error("[warn] Failed persisting outbox state:", err.message);
        }
      },
      onDrop: (item, reason) => {
        console.error(
          "[warn] Dropped outbox item:",
          item.id,
          redactToken(reason?.message ?? String(reason), cfg.botToken)
        );
      },
    });

    async function deliverOutboxItem(item) {
      if (item.kind === "messages") {
        const lastRes = await telegram.sendMessages(item.chatId, item.messages, {
          replyMarkup: item.replyMarkup,
          startIndex: item.sentCount || 0,
          onSent: (res) => {
            item.sentCount = (item.sentCount || 0) + 1;
            if (item.pane && res?.message_id) {
              rememberMessagePane(messagePaneMap, res.message_id, item.pane);
            }
          },
        });
        if (item.askMeta && lastRes?.message_id) {
          activeAskMessages.set(String(item.askMeta.pane), {
            chatId: item.chatId,
            messageId: lastRes.message_id,
            ...item.askMeta,
          });
        }
        return lastRes;
      }

      if (item.kind === "document") {
        const docRes = await telegram.sendDocument(item.chatId, item.filePath, {
          caption: item.caption,
        });
        if (item.pane && docRes?.message_id) {
          rememberMessagePane(messagePaneMap, docRes.message_id, item.pane);
        }
        return docRes;
      }

      return null;
    }

    const luvusHealth = createLuvusHealthMonitor({
      ensureServer: () => luvus.ensureServer(),
      threshold: 3,
      cooldownMs: 30000,
      onHeal: (ok, err) => {
        if (ok) {
          console.log("[luvus-tg-bridge] Auto-healed Luvus server");
        } else {
          console.error("[warn] Luvus auto-heal failed:", err?.message ?? err);
        }
      },
    });

    const notifiedAskKeys = new Set();

    function rememberAskKey(key) {
      notifiedAskKeys.add(key);
      if (notifiedAskKeys.size > 200) {
        const oldest = notifiedAskKeys.values().next().value;
        notifiedAskKeys.delete(oldest);
      }
    }

    async function resolveWorkingTranscript(agent, pending) {
      const pane = String(agent.pane);
      const cachedSessions = stateStore.get().paneSessions ?? {};
      let conv = resolvePaneConversation({
        pane,
        reportedSession: agent.session,
        brainDir: cfg.brainDir,
        cachedSessions,
        promptHint: pending?.text ?? "",
        promptSentAtMs: pending?.sentAt ?? 0,
      });

      if (!conv.conversationId) {
        const readRes = await luvus.readAgent(pane, 25).catch(() => null);
        if (readRes?.text) {
          conv = resolvePaneConversation({
            pane,
            reportedSession: agent.session,
            brainDir: cfg.brainDir,
            cachedSessions,
            promptHint: pending?.text ?? "",
            promptSentAtMs: pending?.sentAt ?? 0,
            screenText: readRes.text,
          });
        }
      }

      if (conv.conversationId && cachedSessions[pane] !== conv.conversationId) {
        stateStore.update({
          paneSessions: { ...cachedSessions, [pane]: conv.conversationId },
        });
      }
      return conv;
    }

    // Ensure Luvus background server is up after a reboot, then prime initial snapshot
    try {
      await luvus.ensureServer();
      const [agents, runs] = await Promise.all([
        luvus.listAgents(),
        luvus.automationHistory(undefined, 50).catch(() => []),
      ]);
      tracker.reconcileAgents(agents);
      tracker.reconcileAutomationHistory(runs);
      for (const a of agents) {
        if (String(a.status ?? "").toLowerCase() !== "working") continue;
        const conv = await resolveWorkingTranscript(a, null);
        const ask = extractPendingAskQuestion(conv.entries);
        if (ask && conv.conversationId) {
          rememberAskKey(`${conv.conversationId}:${ask.stepIndex}`);
        }
      }
    } catch (err) {
      console.error("[warn] Initial Luvus snapshot failed:", err.message);
    }

    let reconciling = false;
    let reconcileQueued = false;

    async function deliverAgentDoneWithArtifacts({
      targetChatId,
      agent,
      replyText,
      isDirectReply = false,
      dedupePrefix = "",
    }) {
      const { cleanedText, files } = extractOutboundFiles(replyText, {
        cwd: agent.cwd ?? "",
        autoPushLinks: cfg.autoPushArtifacts,
      });
      const msg = formatProactiveNotification(
        { kind: "agent_done", agent },
        cleanedText,
        stateStore.get().activePane,
        { isDirectReply }
      );
      const paneStr = String(agent.pane);
      const keyBase = dedupePrefix || `done:${paneStr}:${agent.session || Date.now()}`;
      await outbox.deliverOrEnqueue(
        {
          kind: "messages",
          dedupeKey: `${keyBase}:msg`,
          chatId: targetChatId,
          messages: msg.messages ?? [msg.text],
          replyMarkup: msg.replyMarkup,
          pane: paneStr,
        },
        deliverOutboxItem
      );

      for (const filePath of files) {
        await outbox.deliverOrEnqueue(
          {
            kind: "document",
            dedupeKey: `${keyBase}:doc:${filePath}`,
            chatId: targetChatId,
            filePath,
            caption: path.basename(filePath),
            pane: paneStr,
          },
          deliverOutboxItem
        );
      }
    }

    async function reconcileNow() {
      if (reconciling) {
        reconcileQueued = true;
        return;
      }
      reconciling = true;
      try {
        if (outbox.size() > 0) {
          await outbox.flush(deliverOutboxItem);
        }

        let agents;
        let runs;
        try {
          [agents, runs] = await Promise.all([
            luvus.listAgents(),
            luvus.automationHistory(undefined, 25).catch(() => []),
          ]);
          luvusHealth.recordSuccess();
        } catch (err) {
          console.error("[warn] Luvus poll error:", err.message);
          await luvusHealth.recordFailure(err);
          return;
        }

        const agentAlerts = tracker.reconcileAgents(agents);
        const runAlerts = tracker.reconcileAutomationHistory(runs);
        const handledPendingPanes = new Set();
        const now = Date.now();

        for (const [pane, pending] of pendingPrompts.entries()) {
          if (now - pending.sentAt > 20 * 60 * 1000) {
            pendingPrompts.delete(pane);
            continue;
          }
          const agent = agents.find((a) => String(a.pane) === pane);
          if (!agent) {
            pendingPrompts.delete(pane);
            continue;
          }
          const st = String(agent.status ?? "").toLowerCase();
          if (st === "working") {
            pending.sawWorking = true;
            if (!pending.waitingForAsk && now - pending.lastTypingAt >= 3500) {
              pending.lastTypingAt = now;
              await telegram.sendChatAction(pending.chatId, "typing").catch(() => {});
            }
            continue;
          }
          if (st === "blocked" || st === "error" || st === "failed") {
            pendingPrompts.delete(pane);
            continue;
          }

          const trackerDidEmitDone = agentAlerts.some(
            (a) => a.kind === "agent_done" && String(a.agent?.pane) === pane
          );
          let fastTranscriptReplyReady = false;
          if (!trackerDidEmitDone && (st === "done" || st === "idle") && now - pending.sentAt >= 1500) {
            if (pending.sawWorking || st === "done") {
              fastTranscriptReplyReady = true;
            } else {
              const conv = resolvePaneConversation({
                pane,
                reportedSession: agent.session,
                brainDir: cfg.brainDir,
                cachedSessions: stateStore.get().paneSessions ?? {},
                promptHint: pending.text,
                promptSentAtMs: pending.sentAt,
              });
              if (conv.conversationId) {
                const lastTurn = conv.turns[conv.turns.length - 1];
                const lastTs = lastTurn?.createdAt ? Date.parse(lastTurn.createdAt) : 0;
                if (lastTurn?.role === "assistant" && (!lastTs || lastTs >= pending.sentAt - 2000)) {
                  fastTranscriptReplyReady = true;
                }
              }
            }
          }

          if (trackerDidEmitDone || fastTranscriptReplyReady) {
            handledPendingPanes.add(pane);
            const { replyText } = await resolveAgentChatReply({
              luvus,
              stateStore,
              brainDir: cfg.brainDir,
              agent,
              promptHint: pending.text,
              promptSentAtMs: pending.sentAt,
              lines: 90,
            });
            await deliverAgentDoneWithArtifacts({
              targetChatId: pending.chatId,
              agent,
              replyText,
              isDirectReply: pending.isActiveTarget,
              dedupePrefix: `pending:${pane}:${pending.sentAt}`,
            });
            pendingPrompts.delete(pane);
          }
        }

        // Auto-delete ask_question cards whose pane stopped working or moved past that question
        for (const [askPane, info] of activeAskMessages.entries()) {
          const ag = agents.find((a) => String(a.pane) === askPane);
          if (!ag || String(ag.status ?? "").toLowerCase() !== "working") {
            activeAskMessages.delete(askPane);
            if (info?.messageId) {
              await telegram.deleteMessage(info.chatId, info.messageId).catch(() => {});
            }
          }
        }

        for (const agent of agents) {
          if (String(agent.status ?? "").toLowerCase() !== "working") continue;
          const pane = String(agent.pane);
          const pending = pendingPrompts.get(pane);
          const conv = await resolveWorkingTranscript(agent, pending);
          const ask = extractPendingAskQuestion(conv.entries);
          const currentAskKey = ask && conv.conversationId ? `${conv.conversationId}:${ask.stepIndex}` : null;

          const existingAsk = activeAskMessages.get(pane);
          if (existingAsk && existingAsk.askKey !== currentAskKey) {
            activeAskMessages.delete(pane);
            if (existingAsk.messageId) {
              await telegram.deleteMessage(existingAsk.chatId, existingAsk.messageId).catch(() => {});
            }
          }

          if (!ask || !currentAskKey) continue;
          if (notifiedAskKeys.has(currentAskKey)) continue;

          if (pending) {
            pending.waitingForAsk = true;
          }
          if (!tracker.isMuted()) {
            const targetChatId = pending?.chatId ?? cfg.allowedChatId;
            const askMsg = formatAskQuestionMessage(agent, ask, stateStore.get().activePane);
            await outbox.deliverOrEnqueue(
              {
                kind: "messages",
                dedupeKey: `ask:${currentAskKey}`,
                chatId: targetChatId,
                messages: askMsg.messages,
                replyMarkup: askMsg.replyMarkup,
                pane,
                askMeta: {
                  pane,
                  askKey: currentAskKey,
                  isMultiSelect: Boolean(ask.questions[0]?.isMultiSelect),
                  questionCount: ask.questions.length,
                },
              },
              deliverOutboxItem
            );
          }
          rememberAskKey(currentAskKey);
        }

        const alerts = [
          ...agentAlerts.filter(
            (a) => !(a.kind === "agent_done" && handledPendingPanes.has(String(a.agent?.pane)))
          ),
          ...runAlerts,
        ];

        for (const alert of alerts) {
          if (alert.agent?.pane && alert.kind === "agent_done") {
            const resolved = await resolveAgentChatReply({
              luvus,
              stateStore,
              brainDir: cfg.brainDir,
              agent: alert.agent,
              lines: 80,
            });
            await deliverAgentDoneWithArtifacts({
              targetChatId: cfg.allowedChatId,
              agent: alert.agent,
              replyText: resolved.replyText,
              isDirectReply: false,
            });
            continue;
          }

          let snippet = "";
          if (alert.agent?.pane) {
            const readRes = await luvus.readAgent(alert.agent.pane, 40).catch(() => null);
            snippet = readRes?.text ?? "";
          }
          const msg = formatProactiveNotification(alert, snippet, stateStore.get().activePane);
          const alertDedupeKey = `alert:${alert.kind}:${alert.agent?.pane ?? "none"}:${
            alert.run?.id ?? alert.agent?.status ?? "na"
          }`;
          await outbox.deliverOrEnqueue(
            {
              kind: "messages",
              dedupeKey: alertDedupeKey,
              chatId: cfg.allowedChatId,
              messages: msg.messages ?? [msg.text],
              replyMarkup: msg.replyMarkup,
              pane: alert.agent?.pane != null ? String(alert.agent.pane) : undefined,
            },
            deliverOutboxItem
          );
        }
      } catch (err) {
        console.error("[warn] Reconcile error:", redactToken(err.message, cfg.botToken));
      } finally {
        reconciling = false;
        if (reconcileQueued) {
          reconcileQueued = false;
          setImmediate(reconcileNow);
        }
      }
    }

    function scheduleReconcile() {
      if (debounceTimer) return;
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        reconcileNow();
      }, 350);
    }

    eventStream = startEventStream({
      bin: cfg.luvusBin,
      session: cfg.luvusSession,
      onEvent: () => scheduleReconcile(),
      onError: (err) => console.error("[warn] luvus events:", err.message),
    });

    pollTimer = setInterval(reconcileNow, cfg.pollIntervalMs);

    let offset = initialState.lastUpdateId ? initialState.lastUpdateId + 1 : 0;
    let retryDelayMs = 1000;

    while (!pollAbort.signal.aborted) {
      try {
        const updates = await telegram.getUpdates({
          offset,
          timeout: 25,
          signal: pollAbort.signal,
        });
        retryDelayMs = 1000;

        if (outbox.size() > 0) {
          await outbox.flush(deliverOutboxItem).catch(() => {});
        }

        for (const update of updates) {
          offset = update.update_id + 1;
          stateStore.update({ lastUpdateId: update.update_id });

          const auth = authorizeUpdate(update, cfg);
          if (!auth.allowed) {
            console.warn(`[auth] Dropped update ${update.update_id}: ${auth.reason}`);
            continue;
          }
          try {
            await handler.handleUpdate(update);
          } catch (err) {
            console.error(
              `[warn] Failed handling update ${update.update_id}:`,
              redactToken(err?.message ?? String(err), cfg.botToken)
            );
          }
        }
      } catch (err) {
        if (pollAbort.signal.aborted) break;
        console.error("[warn] Polling error:", redactToken(err.message, cfg.botToken));
        const waitMs =
          Number.isFinite(err?.retryAfterSec) && err.retryAfterSec > 0
            ? err.retryAfterSec * 1000
            : retryDelayMs;
        await new Promise((r) => setTimeout(r, waitMs));
        retryDelayMs = Math.min(30000, retryDelayMs * 2);
      }
    }
  } finally {
    cleanupHandlers();
  }
}

const isDirectMain =
  process.argv[1] &&
  fs.existsSync(process.argv[1]) &&
  fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectMain) {
  if (process.argv.includes("--check")) {
    runCheck().catch((err) => {
      console.error("[ERROR]", err.message);
      process.exit(1);
    });
  } else {
    runDaemon().catch((err) => {
      console.error("[FATAL]", err.message);
      process.exit(1);
    });
  }
}
