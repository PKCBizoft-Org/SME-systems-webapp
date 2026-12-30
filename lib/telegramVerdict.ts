// What an admin's reply to a payment check means. "Not received" and "invalid" must never count as received,
// so the NOT patterns are tested first and every word is matched whole.
const NOT_FOUND =
  /\b(not\s*found|notfound|wala|hindi|dili|none|missing|absent|invalid|unverified|unconfirmed|fake)\b|\b(not|never|di|haven'?t|hasn'?t|didn'?t)\b(\s+\w+){0,2}\s+(receiv\w*|confirm\w*|found|verified|ok|okay|nakuha|legit|valid)\b/i
const RECEIVED = /\b(received?|confirm(ed)?|found|verified|ok|okay|yes|oo|opo|got\s*it|nakuha|legit|valid)\b/i

export function telegramVerdict(text: string): 'Received' | 'NotFound' | null {
  const t = text.replace(/[\u2018\u2019]/g, "'")
  if (NOT_FOUND.test(t)) return 'NotFound'
  return RECEIVED.test(t) ? 'Received' : null
}

// Only replies from our own group count. Without this, anybody who messages the bot could answer a payment check.
export function isOurChat(chatId: unknown, ourChatId: string | null | undefined) {
  return Boolean(ourChatId) && chatId !== undefined && chatId !== null && String(chatId) === String(ourChatId).trim()
}
