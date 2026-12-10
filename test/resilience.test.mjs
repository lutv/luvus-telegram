import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createCommandHandler } from "../src/commands.mjs";
import {
  createLuvusHealthMonitor,
  createOutboxQueue,
  isRetryableTelegramError,
  retryWithBackoff,
} from "../src/resilience.mjs";
import { createStateStore } from "../src/state.mjs";
import { createTelegramClient } from "../src/telegram.mjs";
import { createStateTracker } from "../src/tracker.mjs";

function makeHangingFetch(tokenHint = "SECRET_BOT_TOKEN") {
  return async (_url, init = {}) =>
    new Promise((_resolve, reject) => {
      const sig = init.signal;
      if (!sig) return;
      const fail = () => {
        const reason = sig.reason;
        const err =
          reason instanceof Error
            ? new Error(`${reason.message} (${tokenHint})`)
            : new Error(`Aborted (${tokenHint})`);
        err.name = reason?.name || "TimeoutError";
        reject(err);
      };
      if (sig.aborted) {
        fail();
      } else {
        sig.addEventListener("abort", fail, { once: true });
      }
    });
}

test("telegram client enforces timeouts on callApi, getUpdates, downloadFile, and sendDocument with redaction", async () => {
  const token = "12345:SECRET_BOT_TOKEN_XYZ";
  const client = createTelegramClient({
    botToken: token,
    fetchImpl: makeHangingFetch(token),
    apiTimeoutMs: 35,
    fileTimeoutMs: 35,
  });

  await assert.rejects(
    () => client.getMe(),
    (err) => {
      assert.equal(err.isTimeout, true);
      assert.equal(err.isNetwork, true);
      assert.equal(err.isRetryable, true);
      assert.equal(err.message.includes(token), false);
      assert.equal(err.message.includes("[REDACTED]"), true);
      return true;
    }
  );

  // getUpdates honors short timeout signal override
  await assert.rejects(
    () => client.getUpdates({ offset: 1, timeout: 0.01 }),
    (err) => {
      assert.equal(err.isNetwork, true);
      return true;
    }
  );

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tg-timeout-doc-"));
  const filePath = path.join(tmpDir, "sample.txt");
  fs.writeFileSync(filePath, "hello");

  await assert.rejects(
    () => client.sendDocument(999, filePath, { timeoutMs: 35 }),
    (err) => {
      assert.equal(err.isTimeout, true);
      assert.equal(err.isNetwork, true);
      assert.equal(err.isRetryable, true);
      assert.equal(err.message.includes(token), false);
      return true;
    }
  );

  // downloadFile: mock getFile returning metadata, then hang on file bytes fetch
  const downloadClient = createTelegramClient({
    botToken: token,
    apiTimeoutMs: 500,
    fileTimeoutMs: 35,
    fetchImpl: async (url, init) => {
      if (String(url).includes("/getFile")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, result: { file_path: "docs/a.txt", file_size: 5 } }),
        };
      }
      return makeHangingFetch(token)(url, init);
    },
  });

  await assert.rejects(
    () => downloadClient.downloadFile("file-1", tmpDir, { timeoutMs: 35 }),
    (err) => {
      assert.equal(err.isTimeout, true);
      assert.equal(err.isRetryable, true);
      assert.equal(err.message.includes(token), false);
      return true;
    }
  );
});

test("isRetryableTelegramError distinguishes transient vs permanent errors", () => {
  assert.equal(isRetryableTelegramError({ isTimeout: true }), true);
  assert.equal(isRetryableTelegramError({ isNetwork: true }), true);
  assert.equal(isRetryableTelegramError({ status: 429 }), true);
  assert.equal(isRetryableTelegramError({ status: 500 }), true);
  assert.equal(isRetryableTelegramError({ status: 503 }), true);
  assert.equal(isRetryableTelegramError(new Error("fetch failed: ECONNRESET")), true);

  assert.equal(isRetryableTelegramError({ status: 400 }), false);
  assert.equal(isRetryableTelegramError({ status: 401 }), false);
  assert.equal(isRetryableTelegramError({ status: 403 }), false);
  assert.equal(isRetryableTelegramError({ isAborted: true, isNetwork: true }), false);
});

test("retryWithBackoff recovers from transient failures, stops fast on 401, and respects abort", async () => {
  let calls = 0;
  const delays = [];
  const res = await retryWithBackoff(
    async () => {
      calls += 1;
      if (calls < 3) {
        const err = new Error("offline");
        err.isNetwork = true;
        throw err;
      }
      return { username: "ok_bot" };
    },
    {
      initialDelayMs: 5,
      maxDelayMs: 20,
      shouldRetry: isRetryableTelegramError,
      onRetry: (_err, _attempt, delayMs) => delays.push(delayMs),
      sleepImpl: async () => {},
    }
  );
  assert.deepEqual(res, { username: "ok_bot" });
  assert.deepEqual(delays, [5, 10]);

  let authAttempts = 0;
  await assert.rejects(
    () =>
      retryWithBackoff(
        async () => {
          authAttempts += 1;
          const err = new Error("Unauthorized");
          err.status = 401;
          throw err;
        },
        {
          shouldRetry: isRetryableTelegramError,
          sleepImpl: async () => {},
        }
      ),
    (err) => err.status === 401
  );
  assert.equal(authAttempts, 1);

  const ac = new AbortController();
  let abortedCalls = 0;
  await assert.rejects(
    () =>
      retryWithBackoff(
        async () => {
          abortedCalls += 1;
          const err = new Error("temporary");
          err.isNetwork = true;
          throw err;
        },
        {
          signal: ac.signal,
          initialDelayMs: 1000,
          shouldRetry: isRetryableTelegramError,
          onRetry: () => ac.abort(),
        }
      ),
    (err) => err.isAborted === true || err.name === "AbortError"
  );
  assert.equal(abortedCalls, 1);
});

test("outbox queue buffers while offline, dedupes, preserves FIFO, and resumes multi-bubble delivery without duplicates", async () => {
  let now = 1000;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tg-outbox-state-"));
  const statePath = path.join(tmpDir, "state.json");
  const store = createStateStore(statePath);
  store.load();

  const outbox = createOutboxQueue({
    nowFn: () => now,
    baseDelayMs: 100,
    maxDelayMs: 1000,
    onChange: (items) => store.update({ outbox: items }),
  });

  const sentBubbles = [];
  let failBubbleAt = 1; // Bubble 0 succeeds, bubble 1 fails offline
  const client = createTelegramClient({
    botToken: "test-token",
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      if (failBubbleAt > 0 && sentBubbles.length === failBubbleAt) {
        throw new Error("ECONNRESET");
      }
      sentBubbles.push(body.text);
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, result: { message_id: sentBubbles.length } }),
      };
    },
  });

  const deliverFn = async (item) => {
    if (item.kind === "messages") {
      return client.sendMessages(item.chatId, item.messages, {
        replyMarkup: item.replyMarkup,
        startIndex: item.sentCount || 0,
        onSent: () => {
          item.sentCount = (item.sentCount || 0) + 1;
        },
      });
    }
    return null;
  };

  // First delivery fails on bubble #1 -> queued with sentCount=1
  const firstRes = await outbox.deliverOrEnqueue(
    {
      kind: "messages",
      dedupeKey: "reply:pane1:100",
      chatId: 12345,
      messages: ["bubble-0", "bubble-1"],
    },
    deliverFn
  );
  assert.equal(firstRes.delivered, false);
  assert.equal(firstRes.queued, true);
  assert.equal(outbox.size(), 1);
  assert.deepEqual(sentBubbles, ["bubble-0"]);

  // Duplicate dedupeKey is ignored
  const dupRes = await outbox.deliverOrEnqueue(
    {
      kind: "messages",
      dedupeKey: "reply:pane1:100",
      chatId: 12345,
      messages: ["bubble-0", "bubble-1"],
    },
    deliverFn
  );
  assert.equal(dupRes.duplicate, true);
  assert.equal(outbox.size(), 1);

  // Second distinct message queues behind first
  await outbox.deliverOrEnqueue(
    {
      kind: "messages",
      dedupeKey: "reply:pane1:200",
      chatId: 12345,
      messages: ["follow-up"],
    },
    deliverFn
  );
  assert.equal(outbox.size(), 2);

  // Simulate process restart by reloading persisted state into a fresh outbox
  const reloadedStore = createStateStore(statePath);
  const reloadedState = reloadedStore.load();
  assert.equal(reloadedState.outbox.length, 2);
  assert.equal(reloadedState.outbox[0].sentCount, 1);

  const restoredOutbox = createOutboxQueue({
    initialItems: reloadedState.outbox,
    nowFn: () => now,
    onChange: (items) => reloadedStore.update({ outbox: items }),
  });

  // Still inside backoff window -> skipped
  now = 1050;
  const skipped = await restoredOutbox.flush(deliverFn);
  assert.equal(skipped.sent, 0);
  assert.equal(restoredOutbox.size(), 2);

  // Internet returns after backoff -> sends ONLY bubble-1 then follow-up, zero duplicate bubble-0
  failBubbleAt = -1;
  now = 1200;
  const flushed = await restoredOutbox.flush(deliverFn);
  assert.equal(flushed.sent, 2);
  assert.equal(restoredOutbox.size(), 0);
  assert.equal(reloadedStore.load().outbox.length, 0);
  assert.deepEqual(sentBubbles, ["bubble-0", "bubble-1", "follow-up"]);
});

test("outbox queue drops permanent 400 errors, expired TTL items, and enforces maxItems cap", async () => {
  let now = 1000;
  const dropped = [];
  const outbox = createOutboxQueue({
    maxItems: 2,
    ttlMs: 5000,
    nowFn: () => now,
    onDrop: (item, err) => dropped.push([item.dedupeKey, err.message]),
  });

  outbox.enqueue({ kind: "messages", dedupeKey: "k1", chatId: 1, messages: ["m1"] });
  outbox.enqueue({ kind: "messages", dedupeKey: "k2", chatId: 1, messages: ["m2"] });
  outbox.enqueue({ kind: "messages", dedupeKey: "k3", chatId: 1, messages: ["m3"] });
  assert.equal(outbox.size(), 2);
  assert.deepEqual(
    outbox.snapshot().map((i) => i.dedupeKey),
    ["k2", "k3"]
  );

  // Permanent 400 on k2 drops it immediately without blocking k3
  const res = await outbox.flush(async (item) => {
    if (item.dedupeKey === "k2") {
      const err = new Error("Bad Request");
      err.status = 400;
      throw err;
    }
    return { message_id: 99 };
  });
  assert.equal(res.dropped, 1);
  assert.equal(res.sent, 1);
  assert.equal(outbox.size(), 0);

  // TTL expiry pruning
  now = 2000;
  outbox.enqueue({ kind: "messages", dedupeKey: "old", chatId: 1, messages: ["stale"] });
  now = 10000;
  const ttlRes = await outbox.flush(async () => ({ message_id: 1 }));
  assert.equal(ttlRes.dropped, 1);
  assert.equal(ttlRes.sent, 0);
  assert.ok(dropped.length >= 3);
});

test("luvus health monitor triggers ensureServer on 3rd failure, honors cooldown, and resets after success", async () => {
  let now = 1000;
  let healCalls = 0;
  const monitor = createLuvusHealthMonitor({
    threshold: 3,
    cooldownMs: 30000,
    nowFn: () => now,
    ensureServer: async () => {
      healCalls += 1;
    },
  });

  assert.equal((await monitor.recordFailure()).healed, false);
  assert.equal((await monitor.recordFailure()).healed, false);
  assert.equal(healCalls, 0);

  const third = await monitor.recordFailure();
  assert.equal(third.healed, true);
  assert.equal(healCalls, 1);

  // Success resets consecutive count; immediate subsequent failures within cooldown don't spam ensureServer
  monitor.recordSuccess();
  now = 5000;
  await monitor.recordFailure();
  await monitor.recordFailure();
  const withinCooldown = await monitor.recordFailure();
  assert.equal(withinCooldown.healed, false);
  assert.equal(healCalls, 1);

  now = 40000;
  const afterCooldown = await monitor.recordFailure();
  assert.equal(afterCooldown.healed, true);
  assert.equal(healCalls, 2);
});

test("command handler does not throw when both Luvus and Telegram error reply fail", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tg-cmd-double-fail-"));
  const stateStore = createStateStore(path.join(tmpDir, "state.json"));
  stateStore.load();
  const tracker = createStateTracker();

  const handler = createCommandHandler({
    luvus: {
      listAgents: async () => {
        throw new Error("luvus daemon down");
      },
    },
    stateStore,
    tracker,
    telegram: {
      sendMessage: async () => {
        throw new Error("Telegram unreachable");
      },
      sendMessages: async () => {
        throw new Error("Telegram unreachable");
      },
      answerCallbackQuery: async () => {
        throw new Error("Telegram unreachable");
      },
    },
    config: {
      projectsDir: tmpDir,
      brainDir: tmpDir,
      uploadDir: tmpDir,
      timezone: "UTC",
      autoPushArtifacts: true,
    },
  });

  await assert.doesNotReject(() =>
    handler.handleUpdate({
      update_id: 1,
      message: {
        message_id: 10,
        chat: { id: 123, type: "private" },
        from: { id: 123 },
        text: "/agents",
      },
    })
  );

  await assert.doesNotReject(() =>
    handler.handleUpdate({
      update_id: 2,
      callback_query: {
        id: "cq-1",
        from: { id: 123 },
        message: { chat: { id: 123, type: "private" }, message_id: 11 },
        data: "nav:agents",
      },
    })
  );
});
