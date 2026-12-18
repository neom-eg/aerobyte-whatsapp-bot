function num(name, def) {
  const v = Number(process.env[name])
  return Number.isFinite(v) && v > 0 ? v : def
}

export const config = {
  // The business number this bot answers on: digits only, international format.
  phoneNumber: (process.env.PHONE_NUMBER || '').replace(/\D/g, ''),
  geminiApiKey: process.env.GEMINI_API_KEY || '',
  geminiModel: process.env.GEMINI_MODEL === undefined ? 'gemini-3.6-flash' : process.env.GEMINI_MODEL,
  // Tried only when the current model refuses (quota, outage, model error).
  geminiFallbackModel: process.env.GEMINI_FALLBACK_MODEL || '',
  // Second provider, used only when every Gemini model has failed.
  groqApiKey: process.env.GROQ_API_KEY || '',
  groqModel: process.env.GROQ_MODEL || 'openai/gpt-oss-120b',
  groqUrl: 'https://api.groq.com/openai/v1/chat/completions',
  adminToken: process.env.ADMIN_TOKEN || '',
  port: Number(process.env.PORT) || 10000,
  selfUrl: process.env.SELF_URL || process.env.RENDER_EXTERNAL_URL || '',
  authDir: process.env.AUTH_DIR || './auth',
  allowGroups: process.env.ALLOW_GROUPS === 'true',
  // Reply timing: answer 30s after the customer's message, keep a full minute
  // between finishing one customer and starting the next, and apologise for the
  // wait when the queue pushed them past that.
  replyDelayMs: num('REPLY_DELAY_MS', 30000),
  replyGapMs: num('REPLY_GAP_MS', 60000),
  apologyAfterMs: num('APOLOGY_AFTER_MS', 90000),
  chatCooldownMs: num('CHAT_COOLDOWN_MS', 20000),
  chatHourlyCap: num('CHAT_HOURLY_CAP', 12),
  globalHourlyCap: num('GLOBAL_HOURLY_CAP', 40),
  dailyCap: num('DAILY_CAP', 150),
  maxBacklogAgeMs: num('MAX_BACKLOG_AGE_MS', 180000),
  maxReplyChars: num('MAX_REPLY_CHARS', 600),
  keepAliveMs: num('KEEP_ALIVE_MS', 480000),
  ownerName: process.env.OWNER_NAME || 'the owner',
  // The only number this bot may ever message on its own: the owner's personal
  // chat, where lead notifications go. Leave it empty to turn notifications off.
  ownerNumber: (process.env.OWNER_NUMBER || '').replace(/\D/g, ''),
  notifyHourlyCap: num('NOTIFY_HOURLY_CAP', 10),
  leadDedupeMs: num('LEAD_DEDUPE_HOURS', 6) * 3600 * 1000,
  handoverPauseMs: num('HANDOVER_PAUSE_HOURS', 12) * 3600 * 1000,
  // Optional store for the session and the lead history. Without it the bot
  // still runs, it just forgets history on restart.
  storeUrl: process.env.STORE_URL || '',
  storeToken: process.env.STORE_TOKEN || '',
  // Local testing: never open a WhatsApp socket.
  disableWa: process.env.DISABLE_WA === '1'
}

config.ownerJid = config.ownerNumber ? `${config.ownerNumber}@s.whatsapp.net` : ''
