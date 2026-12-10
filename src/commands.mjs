import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { extractOutboundFiles } from "./artifacts.mjs";
import {
  chunkText,
  escapeHtml,
  extractLastAgyReply,
  formatChatMarkdownToHtml,
  formatChatMessages,
  parseScheduleSpec,
} from "./format.mjs";
import { resolveAgentTarget, resolveWorkspace } from "./luvus.mjs";
import { listAvailableSkills } from "./skills.mjs";
import {
  extractTurns,
  getLatestReply,
  getTopicPreview,
  listRecentBrainTranscripts,
  readTranscriptTail,
  resolvePaneConversation,
} from "./transcript.mjs";

const TUI_SLASH_COMMANDS = new Set([
  "/context",
  "/compact",
  "/model",
  "/mode",
  "/mcp",
  "/clear",
]);

const PROMPT_SLASH_COMMANDS = new Set([
  "/plan",
  "/goal",
  "/grill-me",
  "/boost",
  "/teamwork",
  "/learn",
  "/schedule",
]);

const STATUS_ICON = {
  working: "🟢",
  blocked: "🔴",
  done: "✅",
  idle: "⚪",
  error: "💥",
  failed: "💥",
};

function statusIcon(status) {
  return STATUS_ICON[String(status ?? "").toLowerCase()] ?? "❔";
}

function agentLabel(agent) {
  const ws = agent.workspace_name || agent.project || agent.cwd || "unknown";
  const namePart = agent.name ? ` (${agent.name})` : "";
  return `${ws}${namePart} #${agent.pane}`;
}

function buildTuiControlKeyboard(pane) {
  return {
    inline_keyboard: [
      [
        { text: "⬆️", callback_data: `key:${pane}:up` },
        { text: "⬇️", callback_data: `key:${pane}:down` },
        { text: "✅ Enter", callback_data: `key:${pane}:enter` },
        { text: "🛑 Esc", callback_data: `key:${pane}:esc` },
      ],
      [
        { text: "🖥 Raw", callback_data: `raw:${pane}` },
        { text: "📖 Reply", callback_data: `read:${pane}` },
      ],
    ],
  };
}

function resolveDirectoryPath(query, { workspaces = [], projectsDir = "" } = {}) {
  const q = String(query ?? "").trim();
  if (!q) return null;

  const tryDir = (candidate) => {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
        const resolved = path.resolve(candidate);
        return { dir: resolved, label: path.basename(resolved) || resolved };
      }
    } catch {
      // ignore stat failure
    }
    return null;
  };

  if (q === "~" || q.startsWith("~/") || q.startsWith("/")) {
    const expanded = q === "~" ? os.homedir() : q.startsWith("~/") ? path.join(os.homedir(), q.slice(2)) : q;
    return tryDir(expanded);
  }

  const wsRes = resolveWorkspace(workspaces, q);
  if (wsRes.workspace?.cwd) {
    return tryDir(wsRes.workspace.cwd) ?? { dir: wsRes.workspace.cwd, label: wsRes.workspace.name };
  }

  if (projectsDir) {
    const underProjects = tryDir(path.join(projectsDir, q));
    if (underProjects) return underProjects;
  }

  return null;
}

function formatResetTimestamp(isoStr, timezone) {
  if (!isoStr) return "";
  const dt = new Date(isoStr);
  if (Number.isNaN(dt.getTime())) return isoStr;
  try {
    const formatted = new Intl.DateTimeFormat("id-ID", {
      timeZone: timezone || "Asia/Jakarta",
      day: "2-digit",
      month: "short",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(dt);
    return timezone === "Asia/Jakarta" ? `${formatted} WIB` : formatted;
  } catch {
    return isoStr;
  }
}

function formatUsageHtml(rows, timezone) {
  if (!rows || rows.length === 0) {
    return "📊 <b>Antigravity Quota Usage</b>\n<i>Tidak ada data quota.</i>";
  }
  const lines = rows.map((r) => {
    const resetText = r.resetAt ? ` (reset ${escapeHtml(formatResetTimestamp(r.resetAt, timezone))})` : "";
    return `• <b>${escapeHtml(r.group)}</b> — ${escapeHtml(r.metric)}: <b>${escapeHtml(
      r.remaining
    )}</b>${resetText}`;
  });
  return `📊 <b>Antigravity Quota Usage</b>\n\n${lines.join("\n")}`;
}

function buildNavKeyboard() {
  return {
    inline_keyboard: [
      [
        { text: "📋 Agents", callback_data: "nav:agents" },
        { text: "📊 Status", callback_data: "nav:status" },
        { text: "⏰ Automations", callback_data: "nav:auto" },
      ],
    ],
  };
}

function buildAgentPickerKeyboard(agents, activePane) {
  const rows = [];
  for (let i = 0; i < agents.length; i += 2) {
    const pair = agents.slice(i, i + 2).map((a) => {
      const activeMark = String(a.pane) === String(activePane) ? "★ " : "";
      const label = `${activeMark}${statusIcon(a.status)} ${a.workspace_name || a.project || "pane"} #${a.pane}`;
      return {
        text: label.slice(0, 32),
        callback_data: `use:${a.pane}`,
      };
    });
    rows.push(pair);
  }
  return { inline_keyboard: rows };
}

function buildPaneActionsKeyboard(pane, status, activePane = null) {
  const isActive =
    activePane !== null &&
    activePane !== undefined &&
    String(pane) === String(activePane);
  const switchBtn = isActive
    ? { text: "🔄 Ganti Agent", callback_data: "nav:agents" }
    : { text: "🎯 Use", callback_data: `use:${pane}` };

  const rows = [
    [
      { text: "📖 Reply", callback_data: `read:${pane}` },
      { text: "🖥 Raw", callback_data: `raw:${pane}` },
      { text: "🧾 Diff", callback_data: `diff:${pane}` },
    ],
    [
      { text: "📜 History", callback_data: `hist:${pane}` },
      switchBtn,
    ],
  ];
  if (String(status ?? "").toLowerCase() === "blocked") {
    rows.push([
      { text: "✅ Enter", callback_data: `key:${pane}:enter` },
      { text: "👍 y + Enter", callback_data: `key:${pane}:y:enter` },
      { text: "🛑 Esc", callback_data: `key:${pane}:esc` },
    ]);
  }
  return { inline_keyboard: rows };
}

function buildAgentsListPayload(agents, activePane, { brainDir = "", cachedSessions = {} } = {}) {
  const active = agents.find((a) => String(a.pane) === String(activePane));
  const activeLine = active
    ? `🎯 <b>Target chat aktif:</b> <b>${escapeHtml(agentLabel(active))}</b>`
    : `🎯 <b>Target chat aktif:</b> <i>belum dipilih</i>`;

  const lines = agents.map((a) => {
    const activeTag = String(a.pane) === String(activePane) ? " <b>[ACTIVE]</b>" : "";
    const branch = a.branch ? ` <i>(${escapeHtml(a.branch)})</i>` : "";
    let previewLine = "";
    if (brainDir) {
      const conv = resolvePaneConversation({
        pane: a.pane,
        reportedSession: a.session,
        brainDir,
        cachedSessions,
      });
      const preview = getTopicPreview(conv.turns, "", 58);
      if (preview) {
        previewLine = `\n   <i>💬 ${escapeHtml(preview)}</i>`;
      }
    }
    return `${statusIcon(a.status)} <code>#${escapeHtml(a.pane)}</code> <b>${escapeHtml(
      a.workspace_name || a.project || "pane"
    )}</b>${a.name ? ` [${escapeHtml(a.name)}]` : ""}${branch} — <code>${escapeHtml(
      a.status
    )}</code>${activeTag}${previewLine}`;
  });

  return {
    text:
      `<b>Live Luvus Agents (${agents.length})</b>\n` +
      `${activeLine}\n` +
      `Tap tombol di bawah untuk ganti target chat:\n\n${lines.join("\n")}`,
    replyMarkup: buildAgentPickerKeyboard(agents, activePane),
  };
}

/**
 * Resolve the cleanest latest reply for a pane, preferring the resolved Antigravity
 * transcript (recovering from stale Luvus session UUIDs) and falling back to terminal screen extraction.
 */
export async function resolveAgentChatReply({
  luvus,
  stateStore,
  brainDir = "",
  agent,
  promptHint = "",
  promptSentAtMs = 0,
  lines = 80,
}) {
  const readRes = await luvus.readAgent(agent.pane, lines).catch(() => null);
  const screenText = readRes?.text ?? "";
  const cachedSessions = stateStore.get().paneSessions ?? {};

  const conv = resolvePaneConversation({
    pane: agent.pane,
    reportedSession: agent.session,
    brainDir,
    cachedSessions,
    promptHint,
    promptSentAtMs,
    screenText,
  });

  if (conv.conversationId && cachedSessions[String(agent.pane)] !== conv.conversationId) {
    stateStore.update({
      paneSessions: { ...cachedSessions, [String(agent.pane)]: conv.conversationId },
    });
  }

  const transcriptReply = getLatestReply(conv.turns);
  const screenReply = extractLastAgyReply(screenText);
  return {
    replyText: transcriptReply || screenReply || screenText,
    screenText,
    conv,
  };
}

/**
 * Format a proactive alert or direct chat reply for Telegram HTML + action buttons.
 * @param {{ kind: string, agent?: object, run?: object }} event
 * @param {string} [snippet]
 * @param {string | null} [activePane]
 * @param {{ isDirectReply?: boolean }} [options]
 */
export function formatProactiveNotification(
  event,
  snippet = "",
  activePane = null,
  { isDirectReply = false } = {}
) {
  if (event.kind === "automation_finished") {
    const run = event.run ?? {};
    const status = String(run.status ?? run.state ?? "done");
    const name = run.automation_name ?? run.name ?? run.automation_id ?? "automation";
    const summary = run.summary ?? run.output ?? run.error ?? "";
    let text =
      `⏰ <b>Automation ${escapeHtml(status.toUpperCase())}</b>: <code>${escapeHtml(name)}</code>\n` +
      (run.id || run.run_id ? `Run: <code>${escapeHtml(run.run_id ?? run.id)}</code>\n` : "");
    if (summary) {
      text += `<pre>${escapeHtml(String(summary).slice(0, 1200))}</pre>`;
    }
    return {
      text,
      replyMarkup: {
        inline_keyboard: [[{ text: "⏰ Automations", callback_data: "nav:auto" }]],
      },
    };
  }

  const agent = event.agent ?? {};
  const branch = agent.branch ? ` (<code>${escapeHtml(agent.branch)}</code>)` : "";
  const isActive =
    activePane !== null &&
    activePane !== undefined &&
    String(agent.pane) === String(activePane);
  const cleanSnippet = String(snippet ?? "").trim();

  if (event.kind === "agent_done") {
    const header = isDirectReply
      ? ""
      : `✅ <b>${escapeHtml(agentLabel(agent))}</b>${branch} selesai${
          isActive ? " · 🎯 <b>TARGET AKTIF</b>" : ""
        }:\n\n`;
    const messages = cleanSnippet
      ? formatChatMessages(cleanSnippet, { headerHtml: header })
      : [`${header}<i>(selesai tanpa output teks)</i>`];
    return {
      messages,
      text: messages.join("\n\n"),
      replyMarkup: buildPaneActionsKeyboard(agent.pane, agent.status, activePane),
    };
  }

  const titleMap = {
    agent_blocked: "🔴 <b>Agent BLOCKED / butuh perhatian</b>",
    agent_error: "💥 <b>Agent ERROR</b>",
  };
  const header = titleMap[event.kind] ?? `🔔 <b>Agent update</b>`;
  const activeTag = isActive ? " · 🎯 <b>TARGET AKTIF</b>" : "";
  let text =
    `${header}\n` +
    `Target: <b>${escapeHtml(agentLabel(agent))}</b>${branch}\n` +
    `Status: <code>${escapeHtml(agent.status ?? "")}</code>${activeTag}`;

  if (cleanSnippet) {
    const tail = cleanSnippet.split("\n").slice(-20).join("\n").slice(-2000);
    text += `\n<pre>${escapeHtml(tail)}</pre>`;
  }

  return {
    messages: [text],
    text,
    replyMarkup: buildPaneActionsKeyboard(agent.pane, agent.status, activePane),
  };
}

/**
 * Format an active `ask_question` tool call from an `agy` agent into a Telegram HTML card
 * with interactive option buttons (`1..N`, `Other`, `Submit`, `Esc`, and TUI arrow fallbacks).
 *
 * @param {object} agent
 * @param {{ stepIndex: number, introText?: string, questions: Array<{ question: string, options: string[], isMultiSelect: boolean }> }} ask
 * @param {string | null} [activePane]
 */
export function formatAskQuestionMessage(agent, ask, activePane = null) {
  const isActive =
    activePane !== null &&
    activePane !== undefined &&
    String(agent.pane) === String(activePane);
  const activeTag = isActive ? " · 🎯 <b>TARGET AKTIF</b>" : "";
  const lines = [
    `❓ <b>Agent bertanya</b> — <b>${escapeHtml(agentLabel(agent))}</b>${activeTag}`,
  ];

  if (ask.introText) {
    lines.push("", formatChatMarkdownToHtml(ask.introText));
  }

  for (let qi = 0; qi < ask.questions.length; qi += 1) {
    const q = ask.questions[qi];
    const multiNote = q.isMultiSelect ? " <i>(bisa pilih &gt;1 lalu tap ✅ Submit)</i>" : "";
    lines.push("", `<b>Q${qi + 1}: ${escapeHtml(q.question)}</b>${multiNote}`);
    for (let oi = 0; oi < q.options.length; oi += 1) {
      lines.push(`${oi + 1}. ${escapeHtml(q.options[oi])}`);
    }
  }

  const q0 = ask.questions[0];
  const keyboard = [];
  for (let i = 0; i < q0.options.length; i += 2) {
    keyboard.push(
      q0.options.slice(i, i + 2).map((opt, offset) => {
        const idx = i + offset;
        const prefix = q0.isMultiSelect ? "☑️ " : "";
        const shortOpt = opt.replace(/\s+/g, " ").slice(0, 20);
        return {
          text: `${prefix}${idx + 1}. ${shortOpt}`,
          callback_data: `ask_pick:${agent.pane}:${idx}:${q0.isMultiSelect ? 1 : 0}`,
        };
      })
    );
  }

  const actionRow = [
    { text: "✍️ Other (ketik)", callback_data: `ask_other:${agent.pane}:${q0.options.length}` },
  ];
  if (q0.isMultiSelect || ask.questions.length > 1) {
    actionRow.push({ text: "✅ Submit", callback_data: `key:${agent.pane}:enter` });
  }
  actionRow.push({ text: "🛑 Esc", callback_data: `key:${agent.pane}:esc` });
  keyboard.push(actionRow);

  keyboard.push([
    { text: "⬆️", callback_data: `key:${agent.pane}:up` },
    { text: "⬇️", callback_data: `key:${agent.pane}:down` },
    { text: "␣ Space", callback_data: `key:${agent.pane}:space` },
    { text: "✅ Enter", callback_data: `key:${agent.pane}:enter` },
    { text: "🖥 Raw", callback_data: `raw:${agent.pane}` },
  ]);

  const text = lines.join("\n");
  return {
    messages: [text],
    text,
    replyMarkup: { inline_keyboard: keyboard },
  };
}

function extractMessageAttachment(message) {
  if (Array.isArray(message.photo) && message.photo.length > 0) {
    const largest = message.photo[message.photo.length - 1];
    return {
      fileId: largest.file_id,
      suggestedName: "photo.jpg",
      mimeType: "image/jpeg",
    };
  }
  if (message.document?.file_id) {
    return {
      fileId: message.document.file_id,
      suggestedName: message.document.file_name || "document",
      mimeType: message.document.mime_type || "application/octet-stream",
    };
  }
  if (message.voice?.file_id) {
    return {
      fileId: message.voice.file_id,
      suggestedName: "voice.ogg",
      mimeType: message.voice.mime_type || "audio/ogg",
    };
  }
  if (message.audio?.file_id) {
    return {
      fileId: message.audio.file_id,
      suggestedName: message.audio.file_name || "audio.mp3",
      mimeType: message.audio.mime_type || "audio/mpeg",
    };
  }
  if (message.video?.file_id) {
    return {
      fileId: message.video.file_id,
      suggestedName: message.video.file_name || "video.mp4",
      mimeType: message.video.mime_type || "video/mp4",
    };
  }
  return null;
}

/**
 * Record `Telegram message_id -> Luvus pane` with bounded capacity (200 entries).
 * @param {Map<string, string>} map
 * @param {number | string | undefined} messageId
 * @param {number | string | undefined} pane
 */
export function rememberMessagePane(map, messageId, pane) {
  if (!map || !messageId || !pane) return;
  map.set(String(messageId), String(pane));
  if (map.size > 200) {
    const oldest = map.keys().next().value;
    map.delete(oldest);
  }
}

function buildReplyQuotedPrompt(message, userPrompt) {
  const reply = message?.reply_to_message;
  if (!reply) return userPrompt;
  const rawReply = String(reply.text ?? reply.caption ?? "").trim();
  if (!rawReply) return userPrompt;
  const snippet = rawReply.length > 800 ? `${rawReply.slice(0, 799)}…` : rawReply;
  const quoted = snippet
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");
  return `[Membalas pesan sebelumnya:]\n${quoted}\n\n${userPrompt}`;
}

function resolveRepliedPane(message, liveAgents, messagePaneMap) {
  const reply = message?.reply_to_message;
  if (!reply) return "";
  const liveSet = new Set((liveAgents ?? []).map((a) => String(a.pane)));

  if (reply.message_id && messagePaneMap?.has(String(reply.message_id))) {
    const mapped = messagePaneMap.get(String(reply.message_id));
    if (liveSet.has(mapped)) return mapped;
  }

  const replyText = String(reply.text ?? reply.caption ?? "");
  const hashMatch = replyText.match(/#(\d+)\b/);
  if (hashMatch && liveSet.has(hashMatch[1])) {
    return hashMatch[1];
  }
  return "";
}

/**
 * Telegram slash command, plain-text prompt, and inline-callback router.
 */
export function createCommandHandler({
  luvus,
  stateStore,
  tracker,
  telegram,
  config,
  pendingPrompts = new Map(),
  activeAskMessages = new Map(),
  messagePaneMap = new Map(),
  tuiWaitMs = 1500,
}) {
  const pendingOtherInput = new Set();

  async function sendHtml(chatId, html, replyMarkup, pane = null) {
    const sent = await telegram.sendMessage(chatId, html, { replyMarkup });
    if (pane && sent?.message_id) {
      rememberMessagePane(messagePaneMap, sent.message_id, pane);
    }
    return sent;
  }

  async function sendHtmlMessages(chatId, htmlMessages, replyMarkup, pane = null) {
    if (telegram.sendMessages) {
      return telegram.sendMessages(chatId, htmlMessages, {
        replyMarkup,
        onSent: pane ? (res) => rememberMessagePane(messagePaneMap, res?.message_id, pane) : undefined,
      });
    }
    const list = Array.isArray(htmlMessages) ? htmlMessages.filter(Boolean) : [htmlMessages];
    let last = null;
    for (let i = 0; i < list.length; i += 1) {
      last = await telegram.sendMessage(chatId, list[i], {
        replyMarkup: i === list.length - 1 ? replyMarkup : undefined,
      });
      if (pane && last?.message_id) {
        rememberMessagePane(messagePaneMap, last.message_id, pane);
      }
    }
    return last;
  }

  async function deleteActiveAskMessage(pane, fallbackChatId = null, fallbackMsgId = null) {
    const key = String(pane);
    const tracked = activeAskMessages.get(key);
    activeAskMessages.delete(key);
    if (!telegram.deleteMessage) return;
    const targetChatId = tracked?.chatId ?? fallbackChatId;
    const targetMsgId = tracked?.messageId ?? fallbackMsgId;
    if (targetChatId && targetMsgId) {
      await telegram.deleteMessage(targetChatId, targetMsgId).catch(() => {});
    }
  }

  async function syncPinnedTarget(chatId, agent) {
    const text =
      `🎯 <b>Target chat aktif:</b> <b>${escapeHtml(agentLabel(agent))}</b> (<code>${escapeHtml(
        agent.status ?? ""
      )}</code>)\n` +
      `<i>Semua pesan teks biasa langsung masuk ke agent ini.</i>`;
    const replyMarkup = buildPaneActionsKeyboard(agent.pane, agent.status, agent.pane);
    const { pinnedStatusMsgId } = stateStore.get();

    if (pinnedStatusMsgId && telegram.editMessageText) {
      try {
        await telegram.editMessageText(chatId, pinnedStatusMsgId, text, { replyMarkup });
        return;
      } catch {
        // Message was deleted or uneditable; recreate below.
      }
    }

    const sentMsg = await sendHtml(chatId, text, replyMarkup);
    const msgId = sentMsg?.message_id;
    if (msgId) {
      stateStore.update({ pinnedStatusMsgId: msgId });
      if (telegram.pinChatMessage) {
        await telegram.pinChatMessage(chatId, msgId, { disableNotification: true }).catch(() => {});
      }
    }
  }

  function formatContextBadge(agents, target) {
    const activePane = stateStore.get().activePane;
    if (String(target.pane) === String(activePane)) {
      return "🎯 <b>TARGET AKTIF</b>";
    }
    const activeAgent = agents.find((a) => String(a.pane) === String(activePane));
    const activeText = activeAgent
      ? agentLabel(activeAgent)
      : activePane
        ? `#${activePane}`
        : "belum ada";
    return `⚠️ <i>chat aktif masih di ${escapeHtml(activeText)}</i>`;
  }

  async function renderAgents(chatId) {
    const agents = await luvus.listAgents();
    const { activePane, paneSessions } = stateStore.get();

    if (agents.length === 0) {
      await sendHtml(chatId, "Belum ada agent aktif di Luvus saat ini.", buildNavKeyboard());
      return;
    }

    const payload = buildAgentsListPayload(agents, activePane, {
      brainDir: config?.brainDir ?? "",
      cachedSessions: paneSessions ?? {},
    });
    await sendHtml(chatId, payload.text, payload.replyMarkup);
  }

  async function renderStatus(chatId) {
    const [agents, health] = await Promise.all([
      luvus.listAgents(),
      luvus.automationHealth().catch(() => ({ summary: null })),
    ]);
    const st = stateStore.get();
    const active = agents.find((a) => String(a.pane) === String(st.activePane));

    const counts = {};
    for (const a of agents) {
      const k = String(a.status ?? "unknown");
      counts[k] = (counts[k] ?? 0) + 1;
    }
    const countStr =
      Object.entries(counts)
        .map(([k, v]) => `${statusIcon(k)} ${k}: ${v}`)
        .join(" · ") || "none";

    const sum = health?.summary;
    const autoLine = sum
      ? `⏰ Automations: ${sum.enabled}/${sum.definitions} enabled · running: ${sum.running} · review: ${sum.review} · failed: ${sum.failed}`
      : "⏰ Automations: unavailable";

    const text =
      `<b>Luvus Bridge Status</b>\n` +
      `🎯 Active target: ${
        active ? `<b>${escapeHtml(agentLabel(active))}</b>` : "<i>belum dipilih (/agents)</i>"
      }\n` +
      `🔔 Proactive push: <b>${tracker.isMuted() ? "MUTED" : "ON"}</b>\n` +
      `🤖 Agents (${agents.length}): ${escapeHtml(countStr)}\n` +
      `${escapeHtml(autoLine)}`;

    await sendHtml(chatId, text, buildNavKeyboard());
  }

  async function resolveTargetWithAgents(chatId, explicitQuery) {
    const agents = await luvus.listAgents();
    const st = stateStore.get();

    if (explicitQuery) {
      const res = resolveAgentTarget(agents, explicitQuery);
      if (res.agent) return { target: res.agent, agents };
      if (res.error === "ambiguous") {
        await sendHtml(
          chatId,
          `Target <code>${escapeHtml(explicitQuery)}</code> ambigu. Pilih salah satu pane:`,
          buildAgentPickerKeyboard(res.matches, st.activePane)
        );
        return null;
      }
      await sendHtml(
        chatId,
        `Target <code>${escapeHtml(explicitQuery)}</code> nggak ketemu. Pilih dari daftar:`,
        buildAgentPickerKeyboard(agents, st.activePane)
      );
      return null;
    }

    if (!st.activePane) {
      await sendHtml(
        chatId,
        "Belum ada target aktif. Pilih pane dulu lewat tombol di bawah atau <code>/use &lt;nama|pane&gt;</code>:",
        buildAgentPickerKeyboard(agents, null)
      );
      return null;
    }

    const active = agents.find((a) => String(a.pane) === String(st.activePane));
    if (!active) {
      await sendHtml(
        chatId,
        `Pane aktif <code>#${escapeHtml(st.activePane)}</code> udah nggak ada. Pilih target baru:`,
        buildAgentPickerKeyboard(agents, null)
      );
      return null;
    }
    return { target: active, agents };
  }

  async function handleRead(chatId, args) {
    const targetQuery = args[0] && !/^\d+$/.test(args[0]) ? args[0] : args[0] ?? "";
    const resolved = await resolveTargetWithAgents(chatId, targetQuery);
    if (!resolved) return;
    const { target, agents } = resolved;
    const activePane = stateStore.get().activePane;
    const contextBadge = formatContextBadge(agents, target);

    const { replyText } = await resolveAgentChatReply({
      luvus,
      stateStore,
      brainDir: config?.brainDir ?? "",
      agent: target,
      lines: 80,
    });

    const { cleanedText } = extractOutboundFiles(replyText, {
      cwd: target.cwd ?? "",
      autoPushLinks: false,
    });
    const header = `💬 <b>${escapeHtml(agentLabel(target))}</b> (${escapeHtml(target.status)}) · ${contextBadge}\n\n`;
    const messages = cleanedText
      ? formatChatMessages(cleanedText, { headerHtml: header })
      : [`${header}<i>(belum ada balasan teks)</i>`];
    await sendHtmlMessages(
      chatId,
      messages,
      buildPaneActionsKeyboard(target.pane, target.status, activePane),
      target.pane
    );
  }

  async function handleRaw(chatId, args) {
    let targetQuery = "";
    let lines = 45;
    if (args.length === 1) {
      if (/^\d+$/.test(args[0]) && Number(args[0]) > 40) {
        lines = Number(args[0]);
      } else {
        targetQuery = args[0];
      }
    } else if (args.length >= 2) {
      targetQuery = args[0];
      if (/^\d+$/.test(args[1])) lines = Number(args[1]);
    }

    const resolved = await resolveTargetWithAgents(chatId, targetQuery);
    if (!resolved) return;
    const { target, agents } = resolved;
    const activePane = stateStore.get().activePane;
    const contextBadge = formatContextBadge(agents, target);

    const res = await luvus.readAgent(target.pane, lines);
    const body = res.text || "(empty output)";
    const chunks = chunkText(body, 3600);
    for (let i = 0; i < chunks.length; i += 1) {
      const header =
        i === 0
          ? `🖥 <b>Raw: ${escapeHtml(agentLabel(target))}</b> (${escapeHtml(target.status)}) · ${contextBadge}\n`
          : "";
      const markup =
        i === chunks.length - 1
          ? buildPaneActionsKeyboard(target.pane, target.status, activePane)
          : undefined;
      await sendHtml(
        chatId,
        `${header}<pre>${escapeHtml(chunks[i])}</pre>`,
        markup,
        target.pane
      );
    }
  }

  async function handleHistory(chatId, args) {
    let targetQuery = "";
    let turnLimit = 4;
    if (args.length === 1) {
      if (/^\d+$/.test(args[0]) && Number(args[0]) <= 20) {
        turnLimit = Number(args[0]);
      } else {
        targetQuery = args[0];
      }
    } else if (args.length >= 2) {
      targetQuery = args[0];
      if (/^\d+$/.test(args[1])) {
        turnLimit = Math.max(1, Math.min(10, Number(args[1])));
      }
    }

    const resolved = await resolveTargetWithAgents(chatId, targetQuery);
    if (!resolved) return;
    const { target, agents } = resolved;
    const activePane = stateStore.get().activePane;
    const contextBadge = formatContextBadge(agents, target);

    const { conv, screenText } = await resolveAgentChatReply({
      luvus,
      stateStore,
      brainDir: config?.brainDir ?? "",
      agent: target,
      lines: 80,
    });

    if (conv.turns.length === 0) {
      const fallback = extractLastAgyReply(screenText) || screenText || "(riwayat tidak ditemukan)";
      await sendHtml(
        chatId,
        `📜 <b>History: ${escapeHtml(agentLabel(target))}</b> · ${contextBadge}\n<i>(fallback terminal snapshot)</i>\n\n${formatChatMarkdownToHtml(
          fallback.slice(-2800)
        )}`,
        buildPaneActionsKeyboard(target.pane, target.status, activePane)
      );
      return;
    }

    const recentTurns = conv.turns.slice(-(turnLimit * 2));
    const blocks = recentTurns.map((t) => {
      const prefix = t.role === "user" ? "🧑 <b>You:</b>" : "🤖 <b>Agy:</b>";
      const snippet = t.text.length > 1000 ? `${t.text.slice(0, 999)}…` : t.text;
      return `${prefix}\n${formatChatMarkdownToHtml(snippet)}`;
    });

    await sendHtml(
      chatId,
      `📜 <b>History: ${escapeHtml(agentLabel(target))}</b> · ${contextBadge}\n\n${blocks.join(
        "\n\n"
      )}`,
      buildPaneActionsKeyboard(target.pane, target.status, activePane),
      target.pane
    );
  }

  async function handleDiff(chatId, args) {
    const resolved = await resolveTargetWithAgents(chatId, args[0] ?? "");
    if (!resolved) return;
    const { target, agents } = resolved;
    const activePane = stateStore.get().activePane;
    const contextBadge = formatContextBadge(agents, target);

    const { status, diffStat } = await luvus.gitDiffSummary(target.cwd);
    const combined = [
      status ? `=== git status ===\n${status}` : "=== git status ===\n(clean)",
      diffStat ? `=== git diff --stat ===\n${diffStat}` : "",
    ]
      .filter(Boolean)
      .join("\n\n");

    await sendHtml(
      chatId,
      `🧾 <b>Diff: ${escapeHtml(agentLabel(target))}</b> · ${contextBadge}\n<pre>${escapeHtml(
        combined.slice(0, 3600)
      )}</pre>`,
      buildPaneActionsKeyboard(target.pane, target.status, activePane),
      target.pane
    );
  }

  async function renderAutomations(chatId) {
    const [autos, health] = await Promise.all([
      luvus.listAutomations(),
      luvus.automationHealth().catch(() => ({ summary: null })),
    ]);

    if (autos.length === 0) {
      await sendHtml(
        chatId,
        "⏰ Belum ada automation terdaftar.\nContoh buat baru:\n<code>/auto add my-app every:30m Cek git status dan test</code>",
        buildNavKeyboard()
      );
      return;
    }

    const lines = autos.map((a) => {
      const id = a.id ?? a.automation_id ?? a.name;
      const enabled = a.enabled !== false;
      const icon = enabled ? "▶️" : "⏸";
      const nextAt = a.next_run_at ?? a.next_deadline_utc ?? "-";
      return `${icon} <code>${escapeHtml(id)}</code> — <b>${escapeHtml(
        a.title ?? a.name ?? id
      )}</b>\n   next: <code>${escapeHtml(nextAt)}</code>`;
    });

    const buttons = autos.slice(0, 6).map((a) => {
      const id = String(a.id ?? a.automation_id ?? a.name);
      const enabled = a.enabled !== false;
      return [
        { text: `▶️ Run ${id}`.slice(0, 20), callback_data: `auto_run:${id}` },
        {
          text: enabled ? "⏸ Pause" : "▶️ Resume",
          callback_data: `auto_toggle:${id}:${enabled ? "disable" : "enable"}`,
        },
        { text: "🗑 Del", callback_data: `auto_del_ask:${id}` },
      ];
    });

    const sum = health?.summary;
    const sumLine = sum
      ? `\n<i>enabled ${sum.enabled}/${sum.definitions} · running ${sum.running} · failed ${sum.failed}</i>`
      : "";

    await sendHtml(
      chatId,
      `⏰ <b>Luvus Automations</b>${sumLine}\n\n${lines.join("\n")}`,
      { inline_keyboard: buttons }
    );
  }

  async function handleAutoCommand(chatId, args) {
    const sub = (args[0] ?? "list").toLowerCase();
    const rest = args.slice(1);

    if (sub === "list") {
      await renderAutomations(chatId);
      return;
    }

    if (sub === "health") {
      const health = await luvus.automationHealth();
      await sendHtml(
        chatId,
        `⏰ <b>Automation Health</b>\n<pre>${escapeHtml(JSON.stringify(health.summary ?? health, null, 2))}</pre>`,
        buildNavKeyboard()
      );
      return;
    }

    if (sub === "history") {
      const runs = await luvus.automationHistory(rest[0], 10);
      if (runs.length === 0) {
        await sendHtml(chatId, "Belum ada riwayat automation.", buildNavKeyboard());
        return;
      }
      const lines = runs.map((r) => {
        const st = r.status ?? r.state ?? "?";
        const name = r.automation_name ?? r.automation_id ?? r.name ?? "-";
        const at = r.finished_at ?? r.started_at ?? r.created_at ?? "";
        return `• <code>${escapeHtml(st)}</code> — <b>${escapeHtml(name)}</b> ${escapeHtml(at)}`;
      });
      await sendHtml(chatId, `📜 <b>Automation History</b>\n${lines.join("\n")}`);
      return;
    }

    if (sub === "run") {
      const id = rest[0];
      if (!id) throw new Error("Usage: /auto run <id>");
      await luvus.runAutomation(id);
      await sendHtml(chatId, `▶️ Automation <code>${escapeHtml(id)}</code> dijalankan.`);
      return;
    }

    if (sub === "enable") {
      const id = rest[0];
      if (!id) throw new Error("Usage: /auto enable <id>");
      await luvus.enableAutomation(id);
      await sendHtml(chatId, `▶️ Automation <code>${escapeHtml(id)}</code> diaktifkan.`);
      return;
    }

    if (sub === "disable") {
      const id = rest[0];
      if (!id) throw new Error("Usage: /auto disable <id>");
      await luvus.disableAutomation(id);
      await sendHtml(chatId, `⏸ Automation <code>${escapeHtml(id)}</code> dijeda.`);
      return;
    }

    if (sub === "del" || sub === "delete") {
      const id = rest[0];
      if (!id) throw new Error("Usage: /auto del <id>");
      await sendHtml(chatId, `Yakin hapus automation <code>${escapeHtml(id)}</code>?`, {
        inline_keyboard: [
          [
            { text: "🗑 Ya, hapus", callback_data: `auto_del_confirm:${id}` },
            { text: "Batal", callback_data: "nav:auto" },
          ],
        ],
      });
      return;
    }

    if (sub === "add") {
      let writeMode = false;
      let forceNew = false;
      const tokens = [...rest];
      while (tokens[0] === "--write" || tokens[0] === "--new") {
        if (tokens[0] === "--write") writeMode = true;
        if (tokens[0] === "--new") forceNew = true;
        tokens.shift();
      }
      if (tokens.length < 3) {
        throw new Error(
          "Usage: /auto add [--write] [--new] <workspace|pane> <schedule> <prompt...>\nContoh: /auto add my-app every:30m Cek git status dan lint"
        );
      }
      const targetQuery = tokens[0];
      const schedSpec = tokens[1];
      const prompt = tokens.slice(2).join(" ");
      const scheduleArgs = parseScheduleSpec(schedSpec);

      let workspaceId = "";
      let workspaceName = targetQuery;
      let targetMode = "new-worker";
      let pane;
      let terminalId;

      if (!forceNew) {
        const agents = await luvus.listAgents();
        const liveRes = resolveAgentTarget(agents, targetQuery);
        if (
          liveRes.agent &&
          liveRes.agent.workspace_id &&
          liveRes.agent.pane &&
          liveRes.agent.terminal_id
        ) {
          workspaceId = liveRes.agent.workspace_id;
          workspaceName =
            liveRes.agent.workspace_name || liveRes.agent.project || targetQuery;
          targetMode = "active-agent";
          pane = liveRes.agent.pane;
          terminalId = liveRes.agent.terminal_id;
        }
      }

      if (!workspaceId) {
        const workspaces = await luvus.listWorkspaces();
        const wsRes = resolveWorkspace(workspaces, targetQuery);
        if (!wsRes.workspace) {
          const msg =
            wsRes.error === "ambiguous"
              ? `Workspace '${targetQuery}' ambigu: ${wsRes.matches.map((w) => w.name).join(", ")}`
              : `Workspace '${targetQuery}' nggak ketemu.`;
          throw new Error(msg);
        }
        workspaceId = wsRes.workspace.workspace_id;
        workspaceName = wsRes.workspace.name;
      }

      const slug = `${workspaceName}-${Date.now().toString(36).slice(-4)}`
        .toLowerCase()
        .replace(/[^a-z0-9._-]+/g, "-");
      const created = await luvus.createAutomation({
        name: slug,
        title: prompt.slice(0, 60),
        prompt,
        agent: "antigravity",
        workspaceId,
        scheduleArgs,
        timezone: config.timezone,
        mode: writeMode ? "worktree" : "workspace",
        access: writeMode ? "workspace" : "read-only",
        targetMode,
        pane,
        terminalId,
        ifBusy: "wait",
      });

      const createdId = created?.automation?.id ?? created?.id ?? slug;
      const targetInfo =
        targetMode === "active-agent"
          ? `active-agent #${pane} (nyambung konteks)`
          : "new-worker";
      await sendHtml(
        chatId,
        `✅ Automation dibuat: <code>${escapeHtml(createdId)}</code>\n` +
          `Workspace: <b>${escapeHtml(workspaceName)}</b>\n` +
          `Target: <code>${escapeHtml(targetInfo)}</code>\n` +
          `Schedule: <code>${escapeHtml(schedSpec)}</code> (${escapeHtml(config.timezone)})\n` +
          `Mode: <code>${writeMode ? "worktree / workspace" : "workspace / read-only"}</code>`
      );
      return;
    }

    throw new Error(
      `Subcommand '/auto ${sub}' tidak dikenal. Pakai: list, health, history, run, enable, disable, add, del.`
    );
  }

  async function sendPromptToTarget(chatId, targetQuery, promptText, { messageId = null, isDirectActive = false } = {}) {
    const resolved = await resolveTargetWithAgents(chatId, targetQuery);
    if (!resolved) return;
    const { target } = resolved;
    const activePane = stateStore.get().activePane;
    const now = Date.now();
    await luvus.promptAgent(target.pane, promptText);

    pendingPrompts.set(String(target.pane), {
      text: promptText,
      sentAt: now,
      lastTypingAt: now,
      chatId,
      isActiveTarget: isDirectActive || String(target.pane) === String(activePane),
      sawWorking: false,
    });

    if (telegram.sendChatAction) {
      await telegram.sendChatAction(chatId, "typing").catch(() => {});
    }

    if (isDirectActive) {
      if (messageId && telegram.setMessageReaction) {
        await telegram.setMessageReaction(chatId, messageId, "👀").catch(() => {});
      }
      return;
    }

    await sendHtml(
      chatId,
      `↪️ Dikirim ke <b>${escapeHtml(agentLabel(target))}</b>`,
      buildPaneActionsKeyboard(target.pane, target.status, activePane),
      target.pane
    );
  }

  async function handleTuiSlash(chatId, rawSlashCmd) {
    const resolved = await resolveTargetWithAgents(chatId, "");
    if (!resolved) return;
    const { target } = resolved;

    await luvus.promptAgent(target.pane, rawSlashCmd);
    if (tuiWaitMs > 0) {
      await new Promise((r) => setTimeout(r, tuiWaitMs));
    }

    const res = await luvus.readAgent(target.pane, 45);
    const body = res.text || "(belum ada output terminal — tap Raw/Reply sebentar lagi)";
    await sendHtml(
      chatId,
      `⚙️ <b>${escapeHtml(rawSlashCmd)}</b> · <b>${escapeHtml(
        agentLabel(target)
      )}</b>\n<pre>${escapeHtml(body.slice(-3400))}</pre>`,
      buildTuiControlKeyboard(target.pane)
    );
  }

  async function collectSessions() {
    const [recentBrain, luvusSessions] = await Promise.all([
      Promise.resolve(listRecentBrainTranscripts(config?.brainDir ?? "", 10)),
      luvus.listAgentSessions().catch(() => []),
    ]);

    const cwdById = new Map();
    for (const s of luvusSessions) {
      if (s?.session_id) cwdById.set(String(s.session_id), s.cwd ?? "");
    }

    const combined = [];
    const seen = new Set();

    for (const b of recentBrain) {
      seen.add(b.id);
      const turns = extractTurns(readTranscriptTail(b.filePath, 32768));
      const preview = getTopicPreview(turns, "", 48);
      combined.push({
        id: b.id,
        cwd: cwdById.get(b.id) ?? "",
        preview,
        mtimeMs: b.mtimeMs,
      });
    }

    for (const s of luvusSessions) {
      const id = String(s?.session_id ?? "");
      if (!id || seen.has(id)) continue;
      seen.add(id);
      combined.push({
        id,
        cwd: s.cwd ?? "",
        preview: "",
        mtimeMs: 0,
      });
    }

    return combined;
  }

  async function renderSessions(chatId) {
    const sessions = (await collectSessions()).slice(0, 8);
    if (sessions.length === 0) {
      await sendHtml(chatId, "Belum ada session `agy` yang tersimpan.", buildNavKeyboard());
      return;
    }

    const lines = sessions.map((s) => {
      const shortId = s.id.slice(0, 8);
      const dirName = s.cwd ? path.basename(s.cwd) || s.cwd : "(dir default/pilih manual)";
      const topic = s.preview ? `\n   <i>💬 ${escapeHtml(s.preview)}</i>` : "";
      return `• <code>${escapeHtml(shortId)}</code> — <b>${escapeHtml(dirName)}</b>${topic}`;
    });

    const rows = [];
    for (let i = 0; i < sessions.length; i += 2) {
      rows.push(
        sessions.slice(i, i + 2).map((s) => {
          const shortId = s.id.slice(0, 8);
          const dirName = s.cwd ? path.basename(s.cwd) : "resume";
          return {
            text: `▶️ ${shortId} (${dirName})`.slice(0, 32),
            callback_data: `resume:${shortId}`,
          };
        })
      );
    }

    await sendHtml(
      chatId,
      `🗂 <b>Recent Antigravity Sessions</b>\nTap tombol atau pakai <code>/resume &lt;id&gt; [dir]</code>:\n\n${lines.join(
        "\n"
      )}`,
      { inline_keyboard: rows }
    );
  }

  async function resumeSessionByPrefix(chatId, idPrefix, dirQuery = "") {
    const q = String(idPrefix ?? "").trim().toLowerCase();
    if (!q) throw new Error("Usage: /resume <id_prefix> [dir_or_workspace]");

    const sessions = await collectSessions();
    const matches = sessions.filter((s) => s.id.toLowerCase().startsWith(q));
    if (matches.length > 1) {
      throw new Error(
        `ID '${idPrefix}' cocok ke beberapa session: ${matches
          .slice(0, 4)
          .map((m) => m.id.slice(0, 8))
          .join(", ")}`
      );
    }

    let fullId = matches[0]?.id ?? "";
    let sessionCwd = matches[0]?.cwd ?? "";
    if (!fullId) {
      if (q.length >= 32) {
        fullId = idPrefix.trim();
      } else {
        throw new Error(`Session '${idPrefix}' nggak ketemu. Cek daftar lewat /sessions.`);
      }
    }

    const workspaces = await luvus.listWorkspaces();
    let targetDir = "";
    let dirLabel = "";

    if (dirQuery) {
      const resolvedDir = resolveDirectoryPath(dirQuery, {
        workspaces,
        projectsDir: config?.projectsDir ?? "",
      });
      if (!resolvedDir) {
        throw new Error(`Direktori/workspace '${dirQuery}' nggak ditemukan.`);
      }
      targetDir = resolvedDir.dir;
      dirLabel = resolvedDir.label;
    } else if (sessionCwd && fs.existsSync(sessionCwd)) {
      targetDir = sessionCwd;
      dirLabel = path.basename(sessionCwd) || sessionCwd;
    } else {
      const agents = await luvus.listAgents();
      const active = agents.find((a) => String(a.pane) === String(stateStore.get().activePane));
      targetDir = active?.cwd || os.homedir();
      dirLabel = path.basename(targetDir) || targetDir;
    }

    await luvus.openWorkspace(targetDir);
    const paneAlias = `${dirLabel}-r${fullId.slice(0, 4)}`
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-");
    const started = await luvus.startAgy(paneAlias, {
      extraArgs: ["--resume", fullId],
    });
    const newPane = started?.pane ? String(started.pane) : "";
    if (newPane) {
      const prevSessions = stateStore.get().paneSessions ?? {};
      stateStore.update({
        activePane: newPane,
        paneSessions: { ...prevSessions, [newPane]: fullId },
      });
      await syncPinnedTarget(chatId, {
        pane: newPane,
        workspace_name: dirLabel,
        name: paneAlias,
        status: "idle",
      });
    }

    await sendHtml(
      chatId,
      `▶️ Session <code>${escapeHtml(fullId.slice(0, 8))}</code> di-resume di <b>${escapeHtml(
        dirLabel
      )}</b>${newPane ? ` (pane <code>#${escapeHtml(newPane)}</code>, target aktif)` : ""}.`,
      newPane ? buildPaneActionsKeyboard(newPane, "idle", newPane) : buildNavKeyboard()
    );
  }

  async function handleAttachmentMessage(message, att) {
    const chatId = message.chat.id;
    const caption = String(message.caption ?? "").trim();
    let targetQuery = "";
    let captionBody = caption;
    let isDirectActive = true;

    if (caption.startsWith("=")) {
      const m = caption.match(/^=(\S+)\s*([\s\S]*)$/);
      if (m) {
        targetQuery = m[1];
        captionBody = m[2].trim();
        isDirectActive = false;
      }
    } else if (message.reply_to_message) {
      const liveAgents = await luvus.listAgents().catch(() => []);
      const repliedPane = resolveRepliedPane(message, liveAgents, messagePaneMap);
      if (repliedPane) {
        targetQuery = repliedPane;
        isDirectActive = String(repliedPane) === String(stateStore.get().activePane);
      }
    }

    const resolved = await resolveTargetWithAgents(chatId, targetQuery);
    if (!resolved) return;
    const { target } = resolved;

    const downloaded = await telegram.downloadFile(
      att.fileId,
      config?.uploadDir ?? "/tmp/luvus-tg-uploads",
      {
        suggestedName: att.suggestedName,
        maxBytes: config?.maxUploadBytes ?? 20 * 1024 * 1024,
      }
    );

    const kb = Math.max(1, Math.round(downloaded.sizeBytes / 1024));
    const instruction = buildReplyQuotedPrompt(
      message,
      captionBody || "Tolong baca dan analisa lampiran ini."
    );
    const promptText =
      `[Lampiran dari Telegram: ${downloaded.localPath} (${att.mimeType}, ${kb} KB)]\n` +
      `Gunakan tool read_file pada path absolut di atas untuk melihat isinya.\n\n` +
      instruction;

    await sendPromptToTarget(chatId, String(target.pane), promptText, {
      messageId: message.message_id ?? null,
      isDirectActive,
    });
  }

  async function handleMessage(message) {
    const chatId = message.chat.id;
    try {
      const attachment = extractMessageAttachment(message);
      if (attachment) {
        await handleAttachmentMessage(message, attachment);
        return;
      }

      const rawText = String(message.text ?? "").trim();
      if (!rawText) return;
      // Explicit =target delegation syntax matching Luvus skill convention
      if (rawText.startsWith("=")) {
        const match = rawText.match(/^=(\S+)\s+([\s\S]+)$/);
        if (!match) {
          await sendHtml(chatId, "Format: <code>=&lt;target&gt; &lt;pesan&gt;</code>");
          return;
        }
        await sendPromptToTarget(chatId, match[1], match[2].trim());
        return;
      }

      if (rawText.startsWith("/")) {
        const parts = rawText.split(/\s+/);
        const cmd = parts[0].split("@")[0].toLowerCase();
        const args = parts.slice(1);

        switch (cmd) {
          case "/start":
          case "/help": {
            const helpText =
              `<b>Luvus Telegram Bridge (agy-only)</b>\n\n` +
              `<b>Chat & Lifecycle → agy</b>\n` +
              `• <code>/agents</code> — lihat semua pane agy & pilih target\n` +
              `• <code>/use &lt;target&gt;</code> — set target aktif (pane/nama/workspace)\n` +
              `• <code>/new &lt;repo|path&gt; [alias]</code> — buka folder & spawn agy baru\n` +
              `• <code>/sessions</code> · <code>/resume &lt;id&gt; [dir]</code> — resume obrolan lama\n` +
              `• <code>/close [target]</code> — tutup pane agy (dengan konfirmasi)\n` +
              `• <i>Teks biasa</i> — kirim prompt ke target aktif\n` +
              `• <code>=&lt;target&gt; &lt;pesan&gt;</code> — kirim langsung tanpa ubah target aktif\n` +
              `• <code>/read [target]</code> · <code>/history [target]</code> · <code>/raw [target]</code>\n` +
              `• <code>/name [target] &lt;alias&gt;</code> · <code>/diff [target]</code> · <code>/keys</code>\n` +
              `• <i>Kirim foto/file/PDF</i> → otomatis diteruskan ke agy · <code>/get &lt;path&gt;</code> — tarik file ke Telegram\n\n` +
              `<b>Agy Slash Commands</b>\n` +
              `• <code>/usage</code> — cek sisa kuota agy\n` +
              `• <code>/skill [nama prompt]</code> — list skill atau jalankan /skill\n` +
              `• <code>/context</code> · <code>/compact</code> · <code>/model</code> · <code>/mode</code> · <code>/mcp</code>\n` +
              `• <code>/agy &lt;/cmd ...&gt;</code> — passthrough slash command agy lainnya\n\n` +
              `<b>Proactive & Scheduler</b>\n` +
              `• <code>/status</code> · <code>/mute</code> · <code>/unmute</code> · <code>/auto</code>`;
            await sendHtml(chatId, helpText, buildNavKeyboard());
            return;
          }
          case "/new": {
            if (args.length === 0) {
              throw new Error("Usage: /new <dir|workspace|nama> [alias]");
            }
            const workspaces = await luvus.listWorkspaces();
            const dirInfo = resolveDirectoryPath(args[0], {
              workspaces,
              projectsDir: config?.projectsDir ?? "",
            });

            let paneAlias = args[0];
            let workspaceLabel = args[0];
            let started;

            if (dirInfo) {
              await luvus.openWorkspace(dirInfo.dir);
              paneAlias = args[1] || dirInfo.label;
              workspaceLabel = dirInfo.label;
              started = await luvus.startAgy(paneAlias);
            } else {
              const anchorPane = args[1] ?? stateStore.get().activePane ?? undefined;
              started = await luvus.startAgy(paneAlias, { anchorPane });
            }

            const newPane = started?.pane ? String(started.pane) : "";
            if (newPane) {
              stateStore.update({ activePane: newPane });
              await syncPinnedTarget(chatId, {
                pane: newPane,
                workspace_name: workspaceLabel,
                name: paneAlias === workspaceLabel ? null : paneAlias,
                status: "idle",
              });
            }
            await sendHtml(
              chatId,
              `✨ Pane <code>agy</code> baru siap: <b>${escapeHtml(workspaceLabel)}</b>${
                newPane ? ` (<code>#${escapeHtml(newPane)}</code>, diset jadi target aktif)` : ""
              }.`,
              newPane ? buildPaneActionsKeyboard(newPane, "idle", newPane) : buildNavKeyboard()
            );
            return;
          }
          case "/close":
          case "/del": {
            const resolved = await resolveTargetWithAgents(chatId, args[0] ?? "");
            if (!resolved) return;
            const { target } = resolved;
            await sendHtml(
              chatId,
              `Yakin tutup pane <b>${escapeHtml(agentLabel(target))}</b> (${escapeHtml(
                target.status
              )})?`,
              {
                inline_keyboard: [
                  [
                    {
                      text: `🗑 Ya, tutup #${target.pane}`,
                      callback_data: `pane_close_confirm:${target.pane}`,
                    },
                    { text: "Batal", callback_data: "nav:agents" },
                  ],
                ],
              }
            );
            return;
          }
          case "/sessions":
            await renderSessions(chatId);
            return;
          case "/resume":
            await resumeSessionByPrefix(chatId, args[0], args[1]);
            return;
          case "/usage": {
            const rows = await luvus.getAgyUsage(config?.agyBin);
            await sendHtml(chatId, formatUsageHtml(rows, config?.timezone), buildNavKeyboard());
            return;
          }
          case "/skill":
          case "/skills": {
            if (args.length === 0) {
              const agents = await luvus.listAgents().catch(() => []);
              const activeAgent = agents.find(
                (a) => String(a.pane) === String(stateStore.get().activePane)
              );
              const skills = listAvailableSkills({ cwd: activeAgent?.cwd ?? "" });
              if (skills.length === 0) {
                await sendHtml(chatId, "Belum ada skill Antigravity terdeteksi.", buildNavKeyboard());
                return;
              }
              const lines = skills.map(
                (s) =>
                  `• <code>/${escapeHtml(s.name)}</code> <i>(${escapeHtml(s.scope)})</i>${
                    s.description ? ` — ${escapeHtml(s.description)}` : ""
                  }`
              );
              await sendHtml(
                chatId,
                `🧩 <b>Available Agy Skills (${skills.length})</b>\nPakai: <code>/skill &lt;nama&gt; [prompt]</code>\n\n${lines.join(
                  "\n"
                )}`,
                buildNavKeyboard()
              );
              return;
            }
            const skillName = args[0].replace(/^\/+/, "");
            const restText = args.slice(1).join(" ").trim();
            const forwarded = restText ? `/${skillName} ${restText}` : `/${skillName}`;
            await sendPromptToTarget(chatId, "", forwarded, {
              messageId: message.message_id ?? null,
              isDirectActive: true,
            });
            return;
          }
          case "/agy": {
            if (args.length === 0) {
              throw new Error("Usage: /agy </command [args...]> (contoh: /agy /model atau /agy /plan ...)");
            }
            const forwarded = args.join(" ").trim();
            const firstTok = forwarded.split(/\s+/)[0].toLowerCase();
            if (TUI_SLASH_COMMANDS.has(firstTok)) {
              await handleTuiSlash(chatId, forwarded);
              return;
            }
            await sendPromptToTarget(chatId, "", forwarded, {
              messageId: message.message_id ?? null,
              isDirectActive: true,
            });
            return;
          }
          case "/agents":
          case "/ls":
            await renderAgents(chatId);
            return;
          case "/status":
            await renderStatus(chatId);
            return;
          case "/use": {
            const query = args.join(" ").trim();
            if (!query) {
              await renderAgents(chatId);
              return;
            }
            const resolved = await resolveTargetWithAgents(chatId, query);
            if (!resolved) return;
            const { target } = resolved;
            stateStore.update({ activePane: String(target.pane) });
            await syncPinnedTarget(chatId, target);
            await sendHtml(
              chatId,
              `🎯 Target aktif diubah ke <b>${escapeHtml(agentLabel(target))}</b> (${escapeHtml(
                target.status
              )}). Sekarang chat biasa langsung masuk ke sini.`,
              buildPaneActionsKeyboard(target.pane, target.status, target.pane)
            );
            return;
          }
          case "/read":
            await handleRead(chatId, args);
            return;
          case "/raw":
            await handleRaw(chatId, args);
            return;
          case "/history":
          case "/hist":
            await handleHistory(chatId, args);
            return;
          case "/name": {
            if (args.length === 0) {
              throw new Error("Usage: /name [target] <alias|--clear>");
            }
            const agents = await luvus.listAgents();
            let targetQuery = "";
            let aliasTokens = args;
            if (args.length >= 2) {
              const maybeTarget = resolveAgentTarget(agents, args[0]);
              if (maybeTarget.agent) {
                targetQuery = args[0];
                aliasTokens = args.slice(1);
              }
            }
            const alias = aliasTokens.join("-").trim();
            if (!alias) {
              throw new Error("Usage: /name [target] <alias|--clear>");
            }
            const resolved = await resolveTargetWithAgents(chatId, targetQuery);
            if (!resolved) return;
            const { target } = resolved;
            await luvus.namePane(target.pane, alias);
            const updatedTarget = {
              ...target,
              name: alias === "--clear" ? null : alias,
            };
            if (String(target.pane) === String(stateStore.get().activePane)) {
              await syncPinnedTarget(chatId, updatedTarget);
            }
            await sendHtml(
              chatId,
              alias === "--clear"
                ? `🏷 Alias pane <code>#${escapeHtml(target.pane)}</code> dihapus.`
                : `🏷 Pane <code>#${escapeHtml(target.pane)}</code> dinamai <b>${escapeHtml(alias)}</b>.`,
              buildPaneActionsKeyboard(target.pane, target.status, stateStore.get().activePane)
            );
            return;
          }
          case "/diff":
            await handleDiff(chatId, args);
            return;
          case "/get":
          case "/file": {
            const rawFilePath = args.join(" ").trim();
            if (!rawFilePath) {
              throw new Error("Usage: /get <path_file> (contoh: /get README.md atau /get /tmp/out.pdf)");
            }
            const agents = await luvus.listAgents().catch(() => []);
            const activeAgent = agents.find(
              (a) => String(a.pane) === String(stateStore.get().activePane)
            );
            const baseCwd = activeAgent?.cwd || os.homedir();
            const expanded =
              rawFilePath === "~"
                ? os.homedir()
                : rawFilePath.startsWith("~/")
                  ? path.join(os.homedir(), rawFilePath.slice(2))
                  : rawFilePath;
            const resolvedPath = path.isAbsolute(expanded)
              ? expanded
              : path.resolve(baseCwd, expanded);
            if (!fs.existsSync(resolvedPath) || !fs.statSync(resolvedPath).isFile()) {
              throw new Error(`File tidak ditemukan: ${resolvedPath}`);
            }
            await telegram.sendDocument(chatId, resolvedPath, {
              caption: path.basename(resolvedPath),
            });
            return;
          }
          case "/keys": {
            if (args.length === 0) {
              throw new Error("Usage: /keys [target] <enter|esc|ctrl+c|y|n>");
            }
            const agents = await luvus.listAgents();
            let targetQuery = "";
            let keys = args;
            if (args.length >= 2) {
              const maybeTarget = resolveAgentTarget(agents, args[0]);
              if (maybeTarget.agent) {
                targetQuery = args[0];
                keys = args.slice(1);
              }
            }
            const resolved = await resolveTargetWithAgents(chatId, targetQuery);
            if (!resolved) return;
            const { target } = resolved;
            await luvus.sendKeys(target.pane, keys);
            await sendHtml(
              chatId,
              `⌨️ Keys <code>${escapeHtml(keys.join(" "))}</code> terkirim ke <b>${escapeHtml(
                agentLabel(target)
              )}</b>.`
            );
            return;
          }
          case "/mute":
            tracker.setMuted(true);
            stateStore.update({ muted: true });
            await sendHtml(chatId, "🔕 Proactive push notification di-<b>MUTE</b>.");
            return;
          case "/unmute":
            tracker.setMuted(false);
            stateStore.update({ muted: false });
            await sendHtml(chatId, "🔔 Proactive push notification di-<b>AKTIFKAN</b> lagi.");
            return;
          case "/auto":
            await handleAutoCommand(chatId, args);
            return;
          default:
            if (TUI_SLASH_COMMANDS.has(cmd)) {
              await handleTuiSlash(chatId, rawText);
              return;
            }
            if (PROMPT_SLASH_COMMANDS.has(cmd)) {
              await sendPromptToTarget(chatId, "", rawText, {
                messageId: message.message_id ?? null,
                isDirectActive: true,
              });
              return;
            }
            await sendHtml(
              chatId,
              `Command <code>${escapeHtml(cmd)}</code> tidak dikenal. Ketik <code>/help</code> atau pakai <code>/agy ${escapeHtml(
                rawText
              )}</code> kalau mau terusin ke agy.`
            );
            return;
        }
      }

      // Plain text -> active target or swipe-replied pane (natural chat UX; also completes pending `ask_other`)
      let targetQuery = "";
      let isDirectActive = true;
      if (message.reply_to_message) {
        const liveAgents = await luvus.listAgents().catch(() => []);
        const repliedPane = resolveRepliedPane(message, liveAgents, messagePaneMap);
        if (repliedPane) {
          targetQuery = repliedPane;
          isDirectActive = String(repliedPane) === String(stateStore.get().activePane);
        }
      }
      const targetPaneToClear = targetQuery || stateStore.get().activePane;
      if (targetPaneToClear && pendingOtherInput.has(String(targetPaneToClear))) {
        pendingOtherInput.delete(String(targetPaneToClear));
      }
      const finalPrompt = buildReplyQuotedPrompt(message, rawText);
      await sendPromptToTarget(chatId, targetQuery, finalPrompt, {
        messageId: message.message_id ?? null,
        isDirectActive,
      });
    } catch (err) {
      await sendHtml(chatId, `⚠️ <b>Error:</b> ${escapeHtml(err.message)}`).catch((sendErr) => {
        console.error("[warn] Failed to send error reply:", sendErr.message);
      });
    }
  }

  async function handleCallbackQuery(cq) {
    const chatId = cq.message?.chat?.id;
    const data = String(cq.data ?? "");
    if (!chatId) return;

    try {
      if (data === "nav:agents") {
        await telegram.answerCallbackQuery(cq.id);
        await renderAgents(chatId);
        return;
      }
      if (data === "nav:status") {
        await telegram.answerCallbackQuery(cq.id);
        await renderStatus(chatId);
        return;
      }
      if (data === "nav:auto") {
        await telegram.answerCallbackQuery(cq.id);
        await renderAutomations(chatId);
        return;
      }

      if (data.startsWith("use:")) {
        const pane = data.slice(4);
        const agents = await luvus.listAgents();
        const found = agents.find((a) => String(a.pane) === pane);
        if (!found) {
          await telegram.answerCallbackQuery(cq.id, `Pane #${pane} tidak aktif`);
          return;
        }
        const wasAlreadyActive = String(stateStore.get().activePane) === pane;
        stateStore.update({ activePane: pane });

        if (cq.message?.text?.includes("Live Luvus Agents") && telegram.editMessageText) {
          const payload = buildAgentsListPayload(agents, pane, {
            brainDir: config?.brainDir ?? "",
            cachedSessions: stateStore.get().paneSessions ?? {},
          });
          await telegram
            .editMessageText(chatId, cq.message.message_id, payload.text, {
              replyMarkup: payload.replyMarkup,
            })
            .catch(() => {});
        } else if (cq.message?.message_id && telegram.editMessageReplyMarkup) {
          await telegram
            .editMessageReplyMarkup(
              chatId,
              cq.message.message_id,
              buildPaneActionsKeyboard(pane, found.status, pane)
            )
            .catch(() => {});
        }

        await syncPinnedTarget(chatId, found);
        await telegram.answerCallbackQuery(
          cq.id,
          wasAlreadyActive ? `Sudah aktif: ${agentLabel(found)}` : `Aktif: ${agentLabel(found)}`
        );
        return;
      }

      if (data.startsWith("read:")) {
        const pane = data.slice(5);
        await telegram.answerCallbackQuery(cq.id);
        await handleRead(chatId, [pane]);
        return;
      }

      if (data.startsWith("raw:")) {
        const pane = data.slice(4);
        await telegram.answerCallbackQuery(cq.id);
        await handleRaw(chatId, [pane]);
        return;
      }

      if (data.startsWith("hist:")) {
        const pane = data.slice(5);
        await telegram.answerCallbackQuery(cq.id);
        await handleHistory(chatId, [pane]);
        return;
      }

      if (data.startsWith("diff:")) {
        const pane = data.slice(5);
        await telegram.answerCallbackQuery(cq.id);
        await handleDiff(chatId, [pane]);
        return;
      }

      if (data.startsWith("key:")) {
        const parts = data.split(":");
        const pane = parts[1];
        const keys = parts.slice(2);
        await luvus.sendKeys(pane, keys);
        const trackedAsk = activeAskMessages.get(String(pane));
        if (
          trackedAsk &&
          cq.message?.message_id === trackedAsk.messageId &&
          (keys.includes("enter") || keys.includes("esc"))
        ) {
          await deleteActiveAskMessage(pane, chatId, cq.message.message_id);
        }
        await telegram.answerCallbackQuery(cq.id, `Terkirim: ${keys.join(" ")}`);
        return;
      }

      if (data.startsWith("auto_run:")) {
        const id = data.slice(9);
        await luvus.runAutomation(id);
        await telegram.answerCallbackQuery(cq.id, `Running ${id}`);
        await sendHtml(chatId, `▶️ Automation <code>${escapeHtml(id)}</code> dijalankan.`);
        return;
      }

      if (data.startsWith("auto_toggle:")) {
        const [, id, action] = data.split(":");
        if (action === "disable") {
          await luvus.disableAutomation(id);
          await telegram.answerCallbackQuery(cq.id, `Paused ${id}`);
        } else {
          await luvus.enableAutomation(id);
          await telegram.answerCallbackQuery(cq.id, `Resumed ${id}`);
        }
        await renderAutomations(chatId);
        return;
      }

      if (data.startsWith("auto_del_ask:")) {
        const id = data.slice(13);
        await telegram.answerCallbackQuery(cq.id);
        await sendHtml(chatId, `Yakin hapus automation <code>${escapeHtml(id)}</code>?`, {
          inline_keyboard: [
            [
              { text: "🗑 Ya, hapus", callback_data: `auto_del_confirm:${id}` },
              { text: "Batal", callback_data: "nav:auto" },
            ],
          ],
        });
        return;
      }

      if (data.startsWith("auto_del_confirm:")) {
        const id = data.slice(17);
        await luvus.deleteAutomation(id);
        await telegram.answerCallbackQuery(cq.id, `Deleted ${id}`);
        await renderAutomations(chatId);
        return;
      }

      if (data.startsWith("pane_close_confirm:")) {
        const pane = data.slice(19);
        await luvus.closePane(pane);
        const st = stateStore.get();
        const nextPaneSessions = { ...(st.paneSessions ?? {}) };
        delete nextPaneSessions[pane];
        stateStore.update({
          activePane: String(st.activePane) === pane ? null : st.activePane,
          paneSessions: nextPaneSessions,
        });
        await telegram.answerCallbackQuery(cq.id, `Pane #${pane} ditutup`);
        await sendHtml(chatId, `🗑 Pane <code>#${escapeHtml(pane)}</code> sudah ditutup.`);
        await renderAgents(chatId);
        return;
      }

      if (data.startsWith("resume:")) {
        const shortId = data.slice(7);
        await telegram.answerCallbackQuery(cq.id, `Resuming ${shortId}...`);
        await resumeSessionByPrefix(chatId, shortId);
        return;
      }

      if (data.startsWith("ask_pick:")) {
        const [, pane, idxStr, isMulti] = data.split(":");
        const idx = Math.max(0, Number(idxStr) || 0);
        const keys = [...Array(idx).fill("down"), isMulti === "1" ? "space" : "enter"];
        await luvus.sendKeys(pane, keys);
        if (pendingPrompts.has(pane)) {
          const p = pendingPrompts.get(pane);
          p.waitingForAsk = false;
          p.lastTypingAt = 0;
        }
        const trackedAsk = activeAskMessages.get(String(pane));
        if (isMulti !== "1" && (!trackedAsk || trackedAsk.questionCount <= 1)) {
          await deleteActiveAskMessage(pane, chatId, cq.message?.message_id);
        }
        await telegram.answerCallbackQuery(
          cq.id,
          isMulti === "1"
            ? `Toggle opsi #${idx + 1} (tap ✅ Submit jika selesai)`
            : `Dipilih opsi #${idx + 1}`
        );
        return;
      }

      if (data.startsWith("ask_other:")) {
        const [, pane, countStr] = data.split(":");
        const count = Math.max(0, Number(countStr) || 0);
        const keys = [...Array(count).fill("down"), "enter"];
        await luvus.sendKeys(pane, keys);
        pendingOtherInput.add(pane);
        stateStore.update({ activePane: pane });
        await telegram.answerCallbackQuery(cq.id, `Mode Other dibuka di #${pane}`);
        await sendHtml(
          chatId,
          `✍️ Mode <b>Other</b> terbuka di pane <code>#${escapeHtml(
            pane
          )}</code>. Ketik jawaban custom kamu sekarang.`
        );
        return;
      }

      await telegram.answerCallbackQuery(cq.id);
    } catch (err) {
      await telegram.answerCallbackQuery(cq.id, "Gagal").catch(() => {});
      await sendHtml(chatId, `⚠️ <b>Error:</b> ${escapeHtml(err.message)}`).catch((sendErr) => {
        console.error("[warn] Failed to send callback error reply:", sendErr.message);
      });
    }
  }

  return {
    handleUpdate(update) {
      if (update.callback_query) {
        return handleCallbackQuery(update.callback_query);
      }
      if (update.message) {
        return handleMessage(update.message);
      }
      return Promise.resolve();
    },
  };
}
