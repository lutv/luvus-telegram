import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { extractLastAgyReply, formatChatMarkdownToHtml, formatChatMessages } from "../src/format.mjs";
import {
  extractPendingAskQuestion,
  extractTurns,
  getLatestReply,
  getTopicPreview,
  readTranscriptTail,
  resolvePaneConversation,
} from "../src/transcript.mjs";

function writeBrainTranscript(brainDir, id, entries, mtimeMs) {
  const logDir = path.join(brainDir, id, ".system_generated", "logs");
  fs.mkdirSync(logDir, { recursive: true });
  const filePath = path.join(logDir, "transcript.jsonl");
  const content = entries.map((e) => JSON.stringify(e)).join("\n") + "\n";
  fs.writeFileSync(filePath, content, "utf8");
  if (mtimeMs) {
    const sec = mtimeMs / 1000;
    fs.utimesSync(filePath, sec, sec);
  }
  return filePath;
}

test("extractLastAgyReply strips Thought/Ran/spinner traces and preserves reply", () => {
  const sample = [
    "○ Thought for 9.7s (Checking things...)",
    "● Ran (npm test)",
    "○ Running (sleep 1)",
    "",
    "Beres bro! Ini ringkasannya:",
    "1. Semua test lulus.",
    "2. Service udah nyala.",
  ].join("\n");

  assert.equal(
    extractLastAgyReply(sample),
    "Beres bro! Ini ringkasannya:\n1. Semua test lulus.\n2. Service udah nyala."
  );
});

test("formatChatMarkdownToHtml converts prose, bold, code, and file:// links safely", () => {
  const md = [
    "### Ringkasan <v1>",
    "Lihat [file](file:///home/dev/test.js) & [docs](https://example.com?a=1&b=2).",
    "Status **aman** pakai `node --test`.",
    "```js",
    "const x = a < b && c > d;",
    "```",
  ].join("\n");

  const html = formatChatMarkdownToHtml(md);
  assert.match(html, /<b>Ringkasan &lt;v1&gt;<\/b>/);
  assert.match(html, /<code>file<\/code>/);
  assert.match(html, /<a href="https:\/\/example\.com\?a=1&amp;b=2">docs<\/a>/);
  assert.match(html, /<b>aman<\/b>/);
  assert.match(html, /<code>node --test<\/code>/);
  assert.match(html, /<pre>const x = a &lt; b &amp;&amp; c &gt; d;<\/pre>/);
});

test("readTranscriptTail & extractTurns strip USER_REQUEST and empty model steps", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "luvus-tr-tail-"));
  const fp = writeBrainTranscript(tmpDir, "conv-1", [
    {
      step_index: 1,
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      created_at: "2026-12-10T03:00:00Z",
      content: "<USER_REQUEST>\ncek status repo demo-app\n</USER_REQUEST>",
    },
    {
      step_index: 2,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      created_at: "2026-12-10T03:00:02Z",
      content: "",
    },
    {
      step_index: 3,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      created_at: "2026-12-10T03:00:10Z",
      content: "Repo **demo-app** bersih, branch main up-to-date.",
    },
  ]);

  const entries = readTranscriptTail(fp, 4096);
  const turns = extractTurns(entries);
  assert.equal(turns.length, 2);
  assert.deepEqual(turns[0], {
    role: "user",
    text: "cek status repo demo-app",
    createdAt: "2026-12-10T03:00:00Z",
    stepIndex: 1,
  });
  assert.equal(getLatestReply(turns), "Repo **demo-app** bersih, branch main up-to-date.");
  assert.equal(getTopicPreview(turns), "cek status repo demo-app");

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("resolvePaneConversation recovers from stale Luvus session UUID via prompt & screen fingerprint", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "luvus-tr-stale-"));
  const now = Date.now();

  writeBrainTranscript(
    tmpDir,
    "old-stale-uuid",
    [
      {
        step_index: 1,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        created_at: new Date(now - 3600_000).toISOString(),
        content: "<USER_REQUEST>\nobrolan lama minggu lalu\n</USER_REQUEST>",
      },
      {
        step_index: 2,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: new Date(now - 3599_000).toISOString(),
        content: "Jawaban lama yang tidak boleh muncul.",
      },
    ],
    now - 3600_000
  );

  writeBrainTranscript(
    tmpDir,
    "fresh-real-uuid",
    [
      {
        step_index: 1,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        created_at: new Date(now - 5000).toISOString(),
        content: "<USER_REQUEST>\ntolong cek migrasi auth demo-app sekarang\n</USER_REQUEST>",
      },
      {
        step_index: 2,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: new Date(now - 1000).toISOString(),
        content: "Migrasi auth demo-app sudah aman dan semua test hijau.",
      },
    ],
    now
  );

  // 1. Recover via screen fingerprint even though reportedSession is stale
  const byScreen = resolvePaneConversation({
    pane: "16",
    reportedSession: "old-stale-uuid",
    brainDir: tmpDir,
    cachedSessions: {},
    screenText: "○ Thought for 2s\nMigrasi auth demo-app sudah aman dan semua test hijau.",
  });
  assert.equal(byScreen.conversationId, "fresh-real-uuid");
  assert.equal(byScreen.matchedBy, "scan");
  assert.equal(
    getLatestReply(byScreen.turns),
    "Migrasi auth demo-app sudah aman dan semua test hijau."
  );

  // 2. Recover via prompt match
  const byPrompt = resolvePaneConversation({
    pane: "16",
    reportedSession: "old-stale-uuid",
    brainDir: tmpDir,
    cachedSessions: {},
    promptHint: "tolong cek migrasi auth demo-app sekarang",
    promptSentAtMs: now - 6000,
  });
  assert.equal(byPrompt.conversationId, "fresh-real-uuid");
  assert.equal(byPrompt.matchedBy, "prompt");

  // 3. Do NOT return stale session if screen shows completely unrelated unknown text
  const mismatch = resolvePaneConversation({
    pane: "16",
    reportedSession: "old-stale-uuid",
    brainDir: tmpDir,
    cachedSessions: {},
    screenText: "Percakapan baru yang belum tersimpan di disk sama sekali.",
  });
  assert.equal(mismatch.conversationId, null);
  assert.equal(mismatch.matchedBy, "none");

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("formatChatMessages isolates copyable fenced drafts into dedicated <pre> containers", () => {
  const longDraft = [
    "Hello Team Acme Corp.",
    "3. Address: [FILL FULL ADDRESS], Example City & Region <check>",
    ...Array.from({ length: 45 }, (_, i) => `${i + 1}. Detailed experience & metrics item #${i + 1}`),
  ].join("\n");

  const fullReply = [
    "Mantap bro! Ini draf balasan WhatsApp lengkap:",
    "",
    "```text",
    longDraft,
    "```",
    "",
    "*(Catatan: angka `10–13` silakan disesuaikan ya!)*",
  ].join("\n");

  const msgs = formatChatMessages(fullReply, { headerHtml: "💬 <b>Downloads #13</b>\n\n" });
  assert.equal(msgs.length, 3);
  assert.match(msgs[0], /^💬 <b>Downloads #13<\/b>/);
  assert.doesNotMatch(msgs[0], /<pre>/);
  assert.ok(msgs[1].startsWith('<pre><code class="language-text">Hello Team Acme Corp.'));
  assert.ok(msgs[1].endsWith("</code></pre>"));
  assert.match(msgs[1], /\[FILL FULL ADDRESS\]/);
  assert.match(msgs[1], /&amp; Region &lt;check&gt;/);
  assert.doesNotMatch(msgs[1], /Mantap bro|Catatan/);
  assert.match(msgs[2], /Catatan: angka <code>10–13<\/code>/);

  // Oversized 6500-char fenced block splits cleanly with valid <pre>...</pre> in every bubble
  const hugeCode = Array.from({ length: 120 }, (_, i) => `line-${i}: ${"x".repeat(48)}`).join("\n");
  const hugeMsgs = formatChatMessages("```text\n" + hugeCode + "\n```", { maxLen: 3850 });
  assert.ok(hugeMsgs.length >= 2);
  for (const m of hugeMsgs) {
    assert.ok(m.length <= 3850);
    assert.ok(m.startsWith('<pre><code class="language-text">'));
    assert.ok(m.endsWith("</code></pre>"));
  }

  // Tiny 1-line fenced block stays inline inside a single bubble
  const shortMsgs = formatChatMessages("Jalankan:\n```bash\nnpm test\n```\nLalu cek.");
  assert.equal(shortMsgs.length, 1);
  assert.match(shortMsgs[0], /<pre>npm test<\/pre>/);
});

test("extractPendingAskQuestion detects unanswered ask_question and clears once answered", () => {
  const pendingEntries = [
    {
      step_index: 10,
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      content: "<USER_REQUEST>\nbantu pilih opsi\n</USER_REQUEST>",
    },
    {
      step_index: 11,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      content: "Pilih dulu ya bro:",
      tool_calls: [
        {
          name: "ask_question",
          args: {
            questions: JSON.stringify([
              {
                question: "Mau pakai mode apa?",
                is_multi_select: false,
                options: ["Opsi A", "Opsi B"],
              },
            ]),
          },
        },
      ],
    },
  ];

  const ask = extractPendingAskQuestion(pendingEntries);
  assert.ok(ask);
  assert.equal(ask.stepIndex, 11);
  assert.equal(ask.introText, "Pilih dulu ya bro:");
  assert.equal(ask.questions.length, 1);
  assert.deepEqual(ask.questions[0].options, ["Opsi A", "Opsi B"]);
  assert.equal(ask.questions[0].isMultiSelect, false);

  // Once a GENERIC tool result arrives after step 11, it is no longer pending
  const answeredEntries = [
    ...pendingEntries,
    {
      step_index: 12,
      source: "MODEL",
      type: "GENERIC",
      content: "A1: Opsi A",
    },
  ];
  assert.equal(extractPendingAskQuestion(answeredEntries), null);
});
