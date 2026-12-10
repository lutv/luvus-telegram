import fs from "node:fs";
import path from "node:path";
import { chunkText } from "./format.mjs";

const TELEGRAM_API_ROOT = "https://api.telegram.org";

/**
 * Redact bot token from any error message before logging or rethrowing.
 * @param {string} msg
 * @param {string} token
 * @returns {string}
 */
export function redactToken(msg, token) {
  if (!token) return String(msg ?? "");
  return String(msg ?? "").split(token).join("[REDACTED]");
}

function combineSignals(signal, timeoutMs) {
  const timeoutSignal =
    Number.isFinite(timeoutMs) && timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined;
  if (signal && timeoutSignal) {
    return AbortSignal.any([signal, timeoutSignal]);
  }
  return timeoutSignal ?? signal;
}

/**
 * Zero-dependency Telegram Bot API client powered by Node 24 native `fetch`.
 * @param {{ botToken: string, fetchImpl?: typeof fetch, apiTimeoutMs?: number, fileTimeoutMs?: number }} options
 */
export function createTelegramClient({
  botToken,
  fetchImpl = fetch,
  apiTimeoutMs = 20000,
  fileTimeoutMs = 60000,
} = {}) {
  async function callApi(method, payload = {}, { signal, timeoutMs = apiTimeoutMs } = {}) {
    const url = `${TELEGRAM_API_ROOT}/bot${botToken}/${method}`;
    let res;
    try {
      res = await fetchImpl(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
        signal: combineSignals(signal, timeoutMs),
      });
    } catch (err) {
      const wrapped = new Error(
        redactToken(`Telegram network error on ${method}: ${err.message}`, botToken)
      );
      wrapped.isTimeout = err?.name === "TimeoutError";
      wrapped.isAborted = Boolean(signal?.aborted) || err?.name === "AbortError";
      wrapped.isNetwork = true;
      wrapped.isRetryable = !signal?.aborted;
      throw wrapped;
    }

    let data;
    try {
      data = await res.json();
    } catch {
      const err = new Error(`Telegram HTTP ${res.status} on ${method}`);
      err.status = res.status;
      err.isRetryable = res.status === 429 || res.status >= 500;
      throw err;
    }

    if (!res.ok || !data?.ok) {
      const desc = redactToken(data?.description ?? `HTTP ${res.status}`, botToken);
      const err = new Error(`Telegram API ${method} failed: ${desc}`);
      err.status = res.status;
      err.telegramDescription = desc;
      err.isRetryable = res.status === 429 || res.status >= 500;
      const retryAfter = Number(data?.parameters?.retry_after);
      if (Number.isFinite(retryAfter) && retryAfter > 0) {
        err.retryAfterSec = retryAfter;
      }
      throw err;
    }
    return data.result;
  }

  async function sendSingle(chatId, text, { parseMode = "HTML", replyMarkup } = {}) {
    const payload = {
      chat_id: chatId,
      text,
      disable_web_page_preview: true,
    };
    if (parseMode) payload.parse_mode = parseMode;
    if (replyMarkup) payload.reply_markup = replyMarkup;

    try {
      return await callApi("sendMessage", payload);
    } catch (err) {
      // Fallback to plain text if Telegram rejects HTML entities in edge cases
      if (parseMode && err.status === 400) {
        const plainText = text
          .replace(/<[^>]+>/g, "")
          .replace(/&lt;/g, "<")
          .replace(/&gt;/g, ">")
          .replace(/&amp;/g, "&");
        const plainPayload = {
          chat_id: chatId,
          text: plainText,
          disable_web_page_preview: true,
        };
        if (replyMarkup) plainPayload.reply_markup = replyMarkup;
        return callApi("sendMessage", plainPayload);
      }
      throw err;
    }
  }

  return {
    getMe() {
      return callApi("getMe", {});
    },

    setMyCommands(commands) {
      return callApi("setMyCommands", { commands });
    },

    async sendMessage(chatId, htmlText, { replyMarkup } = {}) {
      const chunks = chunkText(htmlText, 3900);
      let lastResult = null;
      for (let i = 0; i < chunks.length; i += 1) {
        const isLast = i === chunks.length - 1;
        lastResult = await sendSingle(chatId, chunks[i], {
          parseMode: "HTML",
          replyMarkup: isLast ? replyMarkup : undefined,
        });
      }
      return lastResult;
    },

    async sendMessages(chatId, htmlMessages, { replyMarkup, onSent, startIndex = 0 } = {}) {
      const list = Array.isArray(htmlMessages) ? htmlMessages.filter(Boolean) : [htmlMessages];
      const start = Math.max(0, Number(startIndex) || 0);
      let lastResult = null;
      for (let i = start; i < list.length; i += 1) {
        const isLast = i === list.length - 1;
        lastResult = await this.sendMessage(chatId, list[i], {
          replyMarkup: isLast ? replyMarkup : undefined,
        });
        if (onSent && lastResult) onSent(lastResult);
      }
      return lastResult;
    },

    answerCallbackQuery(callbackQueryId, text) {
      const payload = { callback_query_id: callbackQueryId };
      if (text) payload.text = String(text).slice(0, 180);
      return callApi("answerCallbackQuery", payload);
    },

    async editMessageText(chatId, messageId, htmlText, { replyMarkup } = {}) {
      const payload = {
        chat_id: chatId,
        message_id: messageId,
        text: htmlText,
        parse_mode: "HTML",
        disable_web_page_preview: true,
      };
      if (replyMarkup) payload.reply_markup = replyMarkup;
      try {
        return await callApi("editMessageText", payload);
      } catch (err) {
        if (err.status === 400 && String(err.telegramDescription ?? "").includes("message is not modified")) {
          return null;
        }
        throw err;
      }
    },

    async editMessageReplyMarkup(chatId, messageId, replyMarkup) {
      const payload = {
        chat_id: chatId,
        message_id: messageId,
        reply_markup: replyMarkup,
      };
      try {
        return await callApi("editMessageReplyMarkup", payload);
      } catch (err) {
        if (err.status === 400 && String(err.telegramDescription ?? "").includes("message is not modified")) {
          return null;
        }
        throw err;
      }
    },

    pinChatMessage(chatId, messageId, { disableNotification = true } = {}) {
      return callApi("pinChatMessage", {
        chat_id: chatId,
        message_id: messageId,
        disable_notification: disableNotification,
      });
    },

    sendChatAction(chatId, action = "typing") {
      return callApi("sendChatAction", {
        chat_id: chatId,
        action,
      });
    },

    setMessageReaction(chatId, messageId, emoji = "👀") {
      return callApi("setMessageReaction", {
        chat_id: chatId,
        message_id: messageId,
        reaction: [{ type: "emoji", emoji }],
      });
    },

    deleteMessage(chatId, messageId) {
      return callApi("deleteMessage", {
        chat_id: chatId,
        message_id: messageId,
      });
    },

    getFile(fileId) {
      return callApi("getFile", { file_id: fileId });
    },

    async downloadFile(
      fileId,
      destDir,
      { suggestedName = "", maxBytes = 20 * 1024 * 1024, timeoutMs = fileTimeoutMs } = {}
    ) {
      const info = await this.getFile(fileId);
      if (!info?.file_path) {
        throw new Error("Telegram did not return a file_path.");
      }
      if (info.file_size && info.file_size > maxBytes) {
        throw new Error(`File terlalu besar (${Math.round(info.file_size / 1048576)}MB > limit ${Math.round(maxBytes / 1048576)}MB).`);
      }

      const fileUrl = `${TELEGRAM_API_ROOT}/file/bot${botToken}/${info.file_path}`;
      const signal = combineSignals(undefined, timeoutMs);
      let res;
      try {
        res = await fetchImpl(fileUrl, { signal });
      } catch (err) {
        const wrapped = new Error(redactToken(`Telegram file download failed: ${err.message}`, botToken));
        wrapped.isTimeout = err?.name === "TimeoutError";
        wrapped.isNetwork = true;
        wrapped.isRetryable = true;
        throw wrapped;
      }
      if (!res.ok) {
        const err = new Error(`Telegram file download HTTP ${res.status}`);
        err.status = res.status;
        err.isRetryable = res.status === 429 || res.status >= 500;
        throw err;
      }

      let rawBuf;
      try {
        rawBuf = await res.arrayBuffer();
      } catch (err) {
        const wrapped = new Error(redactToken(`Telegram file download failed: ${err.message}`, botToken));
        wrapped.isTimeout = err?.name === "TimeoutError";
        wrapped.isNetwork = true;
        wrapped.isRetryable = true;
        throw wrapped;
      }
      const buf = Buffer.from(rawBuf);
      if (buf.length > maxBytes) {
        throw new Error(`File terlalu besar (${Math.round(buf.length / 1048576)}MB > limit ${Math.round(maxBytes / 1048576)}MB).`);
      }

      const baseRaw = path.basename(suggestedName || info.file_path || "attachment");
      const safeBase = baseRaw.replace(/[^a-zA-Z0-9._-]/g, "_") || "attachment";
      const fileName = `${Date.now()}-${safeBase}`;
      fs.mkdirSync(destDir, { recursive: true, mode: 0o700 });
      const localPath = path.join(destDir, fileName);
      fs.writeFileSync(localPath, buf, { mode: 0o600 });

      return { localPath, fileName, sizeBytes: buf.length };
    },

    async sendDocument(chatId, filePath, { caption = "", timeoutMs = fileTimeoutMs } = {}) {
      const stat = fs.statSync(filePath);
      if (!stat.isFile()) {
        throw new Error(`Path bukan file: ${filePath}`);
      }
      if (stat.size > 50 * 1024 * 1024) {
        throw new Error("File terlalu besar (>50MB Telegram Bot API limit).");
      }

      const form = new FormData();
      form.append("chat_id", String(chatId));
      if (caption) form.append("caption", String(caption).slice(0, 1024));
      const data = fs.readFileSync(filePath);
      form.append("document", new Blob([data]), path.basename(filePath));

      const url = `${TELEGRAM_API_ROOT}/bot${botToken}/sendDocument`;
      let res;
      try {
        res = await fetchImpl(url, {
          method: "POST",
          body: form,
          signal: combineSignals(undefined, timeoutMs),
        });
      } catch (err) {
        const wrapped = new Error(redactToken(`Telegram sendDocument error: ${err.message}`, botToken));
        wrapped.isTimeout = err?.name === "TimeoutError";
        wrapped.isNetwork = true;
        wrapped.isRetryable = true;
        throw wrapped;
      }
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.ok) {
        const desc = redactToken(json?.description ?? `HTTP ${res.status}`, botToken);
        const err = new Error(`Telegram sendDocument failed: ${desc}`);
        err.status = res.status;
        err.telegramDescription = desc;
        err.isRetryable = res.status === 429 || res.status >= 500;
        const retryAfter = Number(json?.parameters?.retry_after);
        if (Number.isFinite(retryAfter) && retryAfter > 0) {
          err.retryAfterSec = retryAfter;
        }
        throw err;
      }
      return json.result;
    },

    getUpdates({ offset = 0, timeout = 25, signal } = {}) {
      return callApi(
        "getUpdates",
        {
          offset,
          timeout,
          allowed_updates: ["message", "callback_query"],
        },
        {
          signal,
          timeoutMs: (Math.max(1, Number(timeout) || 25) + 15) * 1000,
        }
      );
    },
  };
}
