const ANSI_CSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const ANSI_OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const ANSI_SINGLE_RE = /\x1b[@-Z\\-_]/g;

/**
 * Strip ANSI escape sequences and normalize line endings.
 * @param {string} text
 * @returns {string}
 */
export function stripAnsi(text) {
  if (!text) return "";
  return String(text)
    .replace(ANSI_OSC_RE, "")
    .replace(ANSI_CSI_RE, "")
    .replace(ANSI_SINGLE_RE, "")
    .replace(/\r\n?/g, "\n")
    .trimEnd();
}

const AGY_DIVIDER_RE = /^[─━]{10,}$/;
const AGY_FOOTER_HINT_RE =
  /^(?:>\s*.*|\?\s+for\s+shortcuts|esc\s+to\s+cancel|.*(?:accept-edits|Orchestrator|Gemini|Claude|plan\s+mode).*)$/i;

/**
 * Clean Antigravity (`agy`) terminal output by removing the bottom TUI composer box
 * (box-drawing dividers, `>` prompt line, shortcut/status footer, and `└ Tip:` lines)
 * and normalizing TUI layout tabs into spaces.
 *
 * @param {string} text
 * @returns {string}
 */
export function cleanAgyOutput(text) {
  const plain = stripAnsi(text);
  if (!plain) return "";

  const lines = plain.split("\n");
  const windowStart = Math.max(0, lines.length - 15);
  const dividerIndices = [];

  for (let i = windowStart; i < lines.length; i += 1) {
    if (AGY_DIVIDER_RE.test(lines[i].trim())) {
      dividerIndices.push(i);
    }
  }

  let cutIndex = lines.length;
  if (dividerIndices.length >= 2) {
    const topDivider = dividerIndices[dividerIndices.length - 2];
    const tailText = lines.slice(topDivider + 1).join("\n");
    if (lines.slice(topDivider + 1).some((l) => AGY_FOOTER_HINT_RE.test(l.trim())) || tailText.includes(">")) {
      cutIndex = topDivider;
    }
  } else if (dividerIndices.length === 1) {
    const onlyDivider = dividerIndices[0];
    if (lines.slice(onlyDivider + 1).some((l) => AGY_FOOTER_HINT_RE.test(l.trim()))) {
      cutIndex = onlyDivider;
    }
  }

  let cleaned = lines.slice(0, cutIndex);

  while (cleaned.length > 0 && cleaned[cleaned.length - 1].trim() === "") {
    cleaned.pop();
  }
  while (cleaned.length > 0 && cleaned[cleaned.length - 1].trim().startsWith("└ Tip:")) {
    cleaned.pop();
  }
  while (cleaned.length > 0 && cleaned[cleaned.length - 1].trim() === "") {
    cleaned.pop();
  }
  while (cleaned.length > 0 && cleaned[0].trim() === "") {
    cleaned.shift();
  }

  return cleaned
    .map((line) => line.replace(/\t+/g, " ").trimEnd())
    .join("\n");
}

/**
 * Escape HTML special characters for Telegram HTML parse mode.
 * @param {string} text
 * @returns {string}
 */
export function escapeHtml(text) {
  return String(text ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/**
 * Split text into chunks under `maxLen`, preferring newline boundaries.
 * @param {string} text
 * @param {number} [maxLen=3900]
 * @returns {string[]}
 */
export function chunkText(text, maxLen = 3900) {
  const input = String(text ?? "");
  if (!input) return [""];
  if (input.length <= maxLen) return [input];

  const chunks = [];
  let remaining = input;
  while (remaining.length > maxLen) {
    let splitIdx = remaining.lastIndexOf("\n", maxLen);
    if (splitIdx <= 0) {
      splitIdx = maxLen;
    }
    chunks.push(remaining.slice(0, splitIdx));
    remaining = remaining.slice(splitIdx);
    if (remaining.startsWith("\n")) {
      remaining = remaining.slice(1);
    }
  }
  if (remaining.length > 0) {
    chunks.push(remaining);
  }
  return chunks;
}

const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const EVERY_RE = /^every:(\d+)(s|m|h)$/i;
const VALID_DAYS = new Set(["mon", "tue", "wed", "thu", "fri", "sat", "sun"]);

/**
 * Parse a concise schedule shorthand into `luvus automation create` flags.
 * Supported:
 *   - every:<N>s|m|h          (min 60s)
 *   - daily:<HH:MM>
 *   - weekdays:<HH:MM>
 *   - weekly:<days>@<HH:MM>   (e.g. weekly:mon,wed,fri@09:00)
 *
 * @param {string} spec
 * @returns {string[]}
 */
export function parseScheduleSpec(spec) {
  const raw = String(spec ?? "").trim();
  if (!raw) {
    throw new Error("Schedule spec is required (e.g., every:30m, daily:09:00, weekdays:09:00).");
  }

  const everyMatch = raw.match(EVERY_RE);
  if (everyMatch) {
    const qty = Number(everyMatch[1]);
    const unit = everyMatch[2].toLowerCase();
    const mult = unit === "h" ? 3600 : unit === "m" ? 60 : 1;
    const seconds = qty * mult;
    if (seconds < 60) {
      throw new Error("Minimum 'every:' interval is 60s.");
    }
    return ["--every", String(seconds)];
  }

  if (raw.toLowerCase().startsWith("daily:")) {
    const time = raw.slice(6);
    if (!TIME_RE.test(time)) {
      throw new Error(`Invalid time '${time}' in daily:<HH:MM>. Expected 00:00-23:59.`);
    }
    return ["--daily", time];
  }

  if (raw.toLowerCase().startsWith("weekdays:")) {
    const time = raw.slice(9);
    if (!TIME_RE.test(time)) {
      throw new Error(`Invalid time '${time}' in weekdays:<HH:MM>. Expected 00:00-23:59.`);
    }
    return ["--weekly", "mon,tue,wed,thu,fri", "--at", time];
  }

  if (raw.toLowerCase().startsWith("weekly:")) {
    const rest = raw.slice(7);
    const atIdx = rest.indexOf("@");
    if (atIdx <= 0) {
      throw new Error("Invalid weekly spec. Expected weekly:<days>@<HH:MM> (e.g. weekly:mon,fri@09:00).");
    }
    const days = rest
      .slice(0, atIdx)
      .toLowerCase()
      .split(",")
      .map((d) => d.trim())
      .filter(Boolean);
    const time = rest.slice(atIdx + 1);
    if (days.length === 0 || days.some((d) => !VALID_DAYS.has(d))) {
      throw new Error("Invalid day name in weekly:<days>@<HH:MM>. Use mon,tue,wed,thu,fri,sat,sun.");
    }
    if (!TIME_RE.test(time)) {
      throw new Error(`Invalid time '${time}' in weekly:<days>@<HH:MM>. Expected 00:00-23:59.`);
    }
    return ["--weekly", days.join(","), "--at", time];
  }

  throw new Error(
    `Unsupported schedule '${raw}'. Use every:<N>m|h, daily:<HH:MM>, weekdays:<HH:MM>, or weekly:<days>@<HH:MM>.`
  );
}

const TRACE_LINE_RE =
  /^\s*(?:[○●]\s+(?:Thought|Ran|Running|Read|Edited|Wrote|Searched|Listed|Checked|Updated|Created|Deleted|Calling|Waiting)|[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏⣟⣯⣷⣾⣽⣻⢿⡿]\s+)/;

/**
 * Extract only the final assistant reply from cleaned `agy` terminal text,
 * dropping `○ Thought`, `● Ran`, and spinner trace lines.
 *
 * @param {string} cleanedText
 * @returns {string}
 */
export function extractLastAgyReply(cleanedText) {
  const input = String(cleanedText ?? "").trim();
  if (!input) return "";

  const lines = input.split("\n");
  let lastTraceIdx = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (TRACE_LINE_RE.test(lines[i])) {
      lastTraceIdx = i;
    }
  }

  const candidateLines =
    lastTraceIdx >= 0 && lastTraceIdx < lines.length - 1
      ? lines.slice(lastTraceIdx + 1)
      : lines;

  const filtered = candidateLines.filter((l) => !TRACE_LINE_RE.test(l)).join("\n").trim();
  if (filtered) return filtered;

  return lines.filter((l) => !TRACE_LINE_RE.test(l)).join("\n").trim();
}

/**
 * Safely convert Markdown chat replies into Telegram-compatible HTML.
 * Converts `file://` links to `<code>` since Telegram rejects non-HTTP hrefs.
 *
 * @param {string} text
 * @returns {string}
 */
export function formatChatMarkdownToHtml(text) {
  const input = String(text ?? "").replace(/\r\n?/g, "\n").trim();
  if (!input) return "";

  const codeBlocks = [];
  const inlineCodes = [];

  let work = input.replace(/```[^\n]*\n([\s\S]*?)```/g, (_m, code) => {
    const idx = codeBlocks.length;
    codeBlocks.push(code.replace(/\n+$/, ""));
    return `\uE000CODEBLOCK_${idx}\uE001`;
  });

  work = work.replace(/`([^`\n]+)`/g, (_m, code) => {
    const idx = inlineCodes.length;
    inlineCodes.push(code);
    return `\uE000INLINECODE_${idx}\uE001`;
  });

  work = escapeHtml(work);

  work = work.replace(/^#{1,4}\s+(.+)$/gm, "<b>$1</b>");
  work = work.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2">$1</a>');
  work = work.replace(/\[([^\]]+)\]\((file:\/\/[^\s)]+)\)/g, "<code>$1</code>");
  work = work.replace(/\*\*([^*\n]+)\*\*/g, "<b>$1</b>");

  work = work.replace(/\uE000INLINECODE_(\d+)\uE001/g, (_m, idx) => {
    return `<code>${escapeHtml(inlineCodes[Number(idx)] ?? "")}</code>`;
  });

  work = work.replace(/\uE000CODEBLOCK_(\d+)\uE001/g, (_m, idx) => {
    return `<pre>${escapeHtml(codeBlocks[Number(idx)] ?? "")}</pre>`;
  });

  return work.trim();
}

function wrapPreBlock(escapedCode, lang) {
  if (lang) {
    return `<pre><code class="language-${lang}">${escapedCode}</code></pre>`;
  }
  return `<pre>${escapedCode}</pre>`;
}

function splitCodeIntoPreMessages(rawCode, lang, maxLen = 3850) {
  const cleanCode = String(rawCode ?? "").replace(/\r\n?/g, "\n").replace(/\n+$/, "");
  const overhead = lang ? 38 + lang.length : 11;
  const escapedBudget = Math.max(400, maxLen - overhead);

  if (escapeHtml(cleanCode).length <= escapedBudget) {
    return [wrapPreBlock(escapeHtml(cleanCode), lang)];
  }

  const lines = cleanCode.split("\n");
  const messages = [];
  let currentEscaped = "";

  for (const line of lines) {
    const escapedLine = escapeHtml(line);
    if (escapedLine.length > escapedBudget) {
      if (currentEscaped) {
        messages.push(wrapPreBlock(currentEscaped, lang));
        currentEscaped = "";
      }
      // Split unusually long single line safely on raw char boundaries
      let slice = "";
      for (const ch of line) {
        const nextSlice = slice + ch;
        if (escapeHtml(nextSlice).length > escapedBudget) {
          messages.push(wrapPreBlock(escapeHtml(slice), lang));
          slice = ch;
        } else {
          slice = nextSlice;
        }
      }
      if (slice) currentEscaped = escapeHtml(slice);
      continue;
    }

    const candidate = currentEscaped ? `${currentEscaped}\n${escapedLine}` : escapedLine;
    if (candidate.length > escapedBudget) {
      messages.push(wrapPreBlock(currentEscaped, lang));
      currentEscaped = escapedLine;
    } else {
      currentEscaped = candidate;
    }
  }

  if (currentEscaped) {
    messages.push(wrapPreBlock(currentEscaped, lang));
  }
  return messages.length > 0 ? messages : [wrapPreBlock("", lang)];
}

function splitProseIntoHtmlMessages(rawProse, prefixHtml = "", maxLen = 3850) {
  const cleanProse = String(rawProse ?? "").trim();
  if (!cleanProse) {
    return prefixHtml.trim() ? [prefixHtml.trim()] : [];
  }

  const fullHtml = `${prefixHtml}${formatChatMarkdownToHtml(cleanProse)}`;
  if (fullHtml.length <= maxLen) {
    return [fullHtml];
  }

  const results = [];
  let isFirst = true;
  const rawChunks = chunkText(cleanProse, Math.max(600, maxLen - 500));
  for (const rawChunk of rawChunks) {
    const pfx = isFirst ? prefixHtml : "";
    isFirst = false;
    const html = `${pfx}${formatChatMarkdownToHtml(rawChunk)}`;
    if (html.length <= maxLen) {
      results.push(html);
    } else {
      const subChunks = chunkText(rawChunk, Math.max(300, Math.floor(rawChunk.length / 2)));
      for (let i = 0; i < subChunks.length; i += 1) {
        const subPfx = i === 0 ? pfx : "";
        results.push(`${subPfx}${formatChatMarkdownToHtml(subChunks[i])}`);
      }
    }
  }
  return results;
}

/**
 * Format a Markdown chat reply into an array of valid Telegram HTML messages.
 * Long or multi-line fenced blocks (`>= 3` lines or `>= 120` chars) are emitted in
 * their own dedicated `<pre>` message so users get a pure 1-tap Copy container.
 *
 * @param {string} markdownText
 * @param {{ headerHtml?: string, maxLen?: number }} [options]
 * @returns {string[]}
 */
export function formatChatMessages(markdownText, { headerHtml = "", maxLen = 3850 } = {}) {
  const input = String(markdownText ?? "").replace(/\r\n?/g, "\n").trim();
  if (!input) {
    return headerHtml.trim() ? [headerHtml.trim()] : [];
  }

  const fenceRe = /```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g;
  const rawSegments = [];
  let lastIdx = 0;
  let match;

  while ((match = fenceRe.exec(input)) !== null) {
    if (match.index > lastIdx) {
      rawSegments.push({ type: "prose", text: input.slice(lastIdx, match.index) });
    }
    rawSegments.push({
      type: "code",
      lang: match[1] || "",
      text: match[2].replace(/\n+$/, ""),
      rawMatch: match[0],
    });
    lastIdx = match.index + match[0].length;
  }
  if (lastIdx < input.length) {
    rawSegments.push({ type: "prose", text: input.slice(lastIdx) });
  }

  // Only keep tiny 1-2 line fenced snippets inline if the whole message fits under maxLen
  const totalEstimatedLen = headerHtml.length + escapeHtml(input).length + 64;
  const segments = [];
  for (const seg of rawSegments) {
    let normalizedSeg = seg;
    if (seg.type === "code") {
      const lineCount = seg.text ? seg.text.split("\n").length : 1;
      const shouldSeparate =
        lineCount >= 3 || seg.text.length >= 120 || totalEstimatedLen > maxLen;
      if (!shouldSeparate) {
        normalizedSeg = { type: "prose", text: seg.rawMatch };
      }
    }

    const prev = segments[segments.length - 1];
    if (normalizedSeg.type === "prose" && prev && prev.type === "prose") {
      prev.text = `${prev.text}${normalizedSeg.text}`;
    } else {
      segments.push(normalizedSeg);
    }
  }

  const messages = [];
  let headerPending = headerHtml;

  for (const seg of segments) {
    if (seg.type === "prose") {
      if (!seg.text.trim()) continue;
      const proseMsgs = splitProseIntoHtmlMessages(seg.text, headerPending, maxLen);
      headerPending = "";
      messages.push(...proseMsgs);
    } else {
      if (headerPending.trim()) {
        messages.push(headerPending.trim());
        headerPending = "";
      }
      messages.push(...splitCodeIntoPreMessages(seg.text, seg.lang, maxLen));
    }
  }

  if (headerPending.trim()) {
    messages.push(headerPending.trim());
  }

  return messages;
}
