import crypto from "node:crypto";

const TRANSIENT_ERROR_RE =
  /network error|timeout|timed out|ECONNRESET|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|ECONNREFUSED|fetch failed|socket/i;

function makeAbortError() {
  const err = new Error("Aborted");
  err.name = "AbortError";
  err.isAborted = true;
  return err;
}

function defaultSleep(ms, signal) {
  if (signal?.aborted) return Promise.reject(makeAbortError());
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(makeAbortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Determine whether an error represents a transient network/rate-limit/server failure.
 * @param {unknown} err
 * @returns {boolean}
 */
export function isRetryableTelegramError(err) {
  if (!err || typeof err !== "object") return false;
  if (err.isAborted) return false;
  if (err.isTimeout || err.isNetwork || err.isRetryable) return true;
  if (typeof err.status === "number") {
    return err.status === 429 || err.status >= 500;
  }
  return TRANSIENT_ERROR_RE.test(String(err.message ?? ""));
}

/**
 * Retry an async operation with exponential backoff while respecting AbortSignal.
 */
export async function retryWithBackoff(
  fn,
  {
    signal,
    initialDelayMs = 1000,
    maxDelayMs = 30000,
    maxAttempts = Infinity,
    shouldRetry = () => true,
    onRetry,
    sleepImpl = defaultSleep,
  } = {}
) {
  let attempt = 0;
  let delayMs = Math.max(1, Number(initialDelayMs) || 1000);

  while (true) {
    if (signal?.aborted) throw makeAbortError();
    attempt += 1;
    try {
      return await fn();
    } catch (err) {
      if (signal?.aborted || err?.isAborted) throw err;
      if (attempt >= maxAttempts || !shouldRetry(err)) {
        throw err;
      }
      const waitMs =
        Number.isFinite(err?.retryAfterSec) && err.retryAfterSec > 0
          ? err.retryAfterSec * 1000
          : delayMs;
      onRetry?.(err, attempt, waitMs);
      await sleepImpl(waitMs, signal);
      if (signal?.aborted) throw makeAbortError();
      delayMs = Math.min(maxDelayMs, delayMs * 2);
    }
  }
}

/**
 * Bounded, persistent FIFO outbox queue for proactive Telegram deliveries.
 */
export function createOutboxQueue({
  initialItems = [],
  maxItems = 25,
  maxAttempts = 12,
  ttlMs = 30 * 60 * 1000,
  baseDelayMs = 2000,
  maxDelayMs = 60000,
  nowFn = () => Date.now(),
  onChange,
  onDrop,
  onDelivered,
} = {}) {
  function normalizeItem(raw, now) {
    if (!raw || typeof raw !== "object") return null;
    const kind = raw.kind === "document" ? "document" : raw.kind === "messages" ? "messages" : null;
    if (!kind || raw.chatId == null) return null;
    const messages =
      kind === "messages"
        ? (Array.isArray(raw.messages) ? raw.messages : [raw.messages]).filter(Boolean).map(String)
        : undefined;
    if (kind === "messages" && messages.length === 0) return null;
    if (kind === "document" && !raw.filePath) return null;

    const createdAt = Number.isFinite(Number(raw.createdAt)) ? Number(raw.createdAt) : now;
    return {
      id: raw.id ? String(raw.id) : crypto.randomUUID(),
      dedupeKey: raw.dedupeKey ? String(raw.dedupeKey) : "",
      kind,
      chatId: raw.chatId,
      messages,
      replyMarkup: raw.replyMarkup ?? undefined,
      sentCount: Math.max(0, Number(raw.sentCount) || 0),
      filePath: kind === "document" ? String(raw.filePath) : undefined,
      caption: kind === "document" && raw.caption ? String(raw.caption) : undefined,
      pane: raw.pane != null ? String(raw.pane) : undefined,
      askMeta: raw.askMeta && typeof raw.askMeta === "object" ? { ...raw.askMeta } : undefined,
      createdAt,
      attempts: Math.max(0, Number(raw.attempts) || 0),
      nextAttemptAt: Number.isFinite(Number(raw.nextAttemptAt)) ? Number(raw.nextAttemptAt) : 0,
    };
  }

  const initNow = nowFn();
  const queue = (Array.isArray(initialItems) ? initialItems : [])
    .map((item) => normalizeItem(item, initNow))
    .filter((item) => item && initNow - item.createdAt <= ttlMs && item.attempts < maxAttempts)
    .slice(-maxItems);

  let flushing = false;

  function snapshot() {
    return queue.map((item) => ({
      ...item,
      messages: item.messages ? [...item.messages] : undefined,
      askMeta: item.askMeta ? { ...item.askMeta } : undefined,
    }));
  }

  function persist() {
    onChange?.(snapshot());
  }

  function size() {
    return queue.length;
  }

  function enqueue(rawItem) {
    const now = nowFn();
    const item = normalizeItem(rawItem, now);
    if (!item) return { queued: false, invalid: true };
    if (item.dedupeKey && queue.some((existing) => existing.dedupeKey === item.dedupeKey)) {
      return { queued: false, duplicate: true };
    }
    while (queue.length >= maxItems) {
      const evicted = queue.shift();
      if (evicted) onDrop?.(evicted, new Error("Outbox capacity reached"));
    }
    queue.push(item);
    persist();
    return { queued: true, item };
  }

  function computeNextDelay(attempts, err) {
    if (Number.isFinite(err?.retryAfterSec) && err.retryAfterSec > 0) {
      return err.retryAfterSec * 1000;
    }
    return Math.min(maxDelayMs, baseDelayMs * 2 ** Math.max(0, attempts - 1));
  }

  async function flush(deliverFn) {
    if (flushing) {
      return { sent: 0, failed: 0, dropped: 0 };
    }
    flushing = true;
    let sent = 0;
    let failed = 0;
    let dropped = 0;

    try {
      const pruneNow = nowFn();
      let pruned = false;
      for (let i = queue.length - 1; i >= 0; i -= 1) {
        const item = queue[i];
        const expired = pruneNow - item.createdAt > ttlMs;
        const exhausted = item.attempts >= maxAttempts;
        if (expired || exhausted) {
          queue.splice(i, 1);
          dropped += 1;
          pruned = true;
          onDrop?.(item, new Error(expired ? "Outbox item expired" : "Max delivery attempts reached"));
        }
      }
      if (pruned) persist();

      let i = 0;
      while (i < queue.length) {
        const item = queue[i];
        const now = nowFn();
        if (item.nextAttemptAt > now) {
          i += 1;
          continue;
        }

        try {
          const result = await deliverFn(item);
          queue.splice(i, 1);
          sent += 1;
          persist();
          onDelivered?.(item, result);
        } catch (err) {
          const missingDoc = item.kind === "document" && err?.code === "ENOENT";
          if (!isRetryableTelegramError(err) || missingDoc) {
            queue.splice(i, 1);
            dropped += 1;
            persist();
            onDrop?.(item, err);
            continue;
          }

          item.attempts += 1;
          item.nextAttemptAt = now + computeNextDelay(item.attempts, err);
          failed += 1;
          persist();
          break;
        }
      }
    } finally {
      flushing = false;
    }

    return { sent, failed, dropped };
  }

  async function deliverOrEnqueue(rawItem, deliverFn) {
    const now = nowFn();
    const item = normalizeItem(rawItem, now);
    if (!item) return { delivered: false, queued: false, invalid: true };

    if (queue.length > 0) {
      const res = enqueue(item);
      if (res.queued) {
        await flush(deliverFn);
      }
      return { delivered: false, ...res };
    }

    try {
      const result = await deliverFn(item);
      onDelivered?.(item, result);
      return { delivered: true, queued: false, result };
    } catch (err) {
      const missingDoc = item.kind === "document" && err?.code === "ENOENT";
      if (!isRetryableTelegramError(err) || missingDoc) {
        onDrop?.(item, err);
        return { delivered: false, queued: false, dropped: true, error: err };
      }

      item.attempts = 1;
      item.nextAttemptAt = now + computeNextDelay(item.attempts, err);
      const enq = enqueue(item);
      return { delivered: false, ...enq, error: err };
    }
  }

  return {
    size,
    snapshot,
    enqueue,
    flush,
    deliverOrEnqueue,
  };
}

/**
 * Track consecutive Luvus daemon failures and trigger `ensureServer()` after threshold.
 */
export function createLuvusHealthMonitor({
  ensureServer,
  threshold = 3,
  cooldownMs = 30000,
  nowFn = () => Date.now(),
  onHeal,
} = {}) {
  let consecutiveFailures = 0;
  let lastHealAt = -Infinity;

  function recordSuccess() {
    consecutiveFailures = 0;
  }

  async function recordFailure() {
    consecutiveFailures += 1;
    const now = nowFn();
    if (consecutiveFailures < threshold || now - lastHealAt < cooldownMs) {
      return { healed: false, consecutiveFailures };
    }

    lastHealAt = now;
    try {
      await ensureServer();
      consecutiveFailures = 0;
      onHeal?.(true);
      return { healed: true, consecutiveFailures: 0 };
    } catch (healErr) {
      onHeal?.(false, healErr);
      return { healed: false, error: healErr, consecutiveFailures };
    }
  }

  return {
    recordSuccess,
    recordFailure,
    getFailures: () => consecutiveFailures,
  };
}
