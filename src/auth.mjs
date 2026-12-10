/**
 * Fail-closed single-user authorization gate for Telegram updates.
 * Accepts only private/matching updates where BOTH `from.id` and `chat.id`
 * strictly equal the configured allowlisted IDs.
 *
 * @param {object} update
 * @param {{ allowedUserId: string, allowedChatId: string }} config
 * @returns {{ allowed: true, userId: string, chatId: string } | { allowed: false, reason: string }}
 */
export function authorizeUpdate(update, config) {
  if (!config?.allowedUserId || !config?.allowedChatId) {
    return { allowed: false, reason: "bridge_auth_unconfigured" };
  }
  if (!update || typeof update !== "object") {
    return { allowed: false, reason: "invalid_update" };
  }

  let fromObj = null;
  let chatObj = null;

  if (update.message) {
    fromObj = update.message.from ?? null;
    chatObj = update.message.chat ?? null;
  } else if (update.callback_query) {
    fromObj = update.callback_query.from ?? null;
    chatObj = update.callback_query.message?.chat ?? null;
  } else {
    return { allowed: false, reason: "unsupported_update_type" };
  }

  if (!fromObj?.id || !chatObj?.id) {
    return { allowed: false, reason: "missing_sender_or_chat" };
  }

  const userId = String(fromObj.id);
  const chatId = String(chatObj.id);

  if (userId !== String(config.allowedUserId)) {
    return { allowed: false, reason: "unauthorized_user" };
  }
  if (chatId !== String(config.allowedChatId)) {
    return { allowed: false, reason: "unauthorized_chat" };
  }

  return { allowed: true, userId, chatId };
}
