const HOUR = 3600 * 1000
const DAY = 24 * HOUR

export function createLimiter(cfg) {
  const chats = new Map()
  const global = []
  const day = []

  const prune = (arr, windowMs) => {
    const cut = Date.now() - windowMs
    while (arr.length && arr[0] < cut) arr.shift()
    return arr
  }

  return {
    allow(jid) {
      const now = Date.now()
      let c = chats.get(jid)
      if (!c) { c = { last: 0, times: [] }; chats.set(jid, c) }
      prune(c.times, HOUR)
      prune(global, HOUR)
      prune(day, DAY)
      if (now - c.last < cfg.chatCooldownMs) return { ok: false, reason: 'chat_cooldown' }
      if (c.times.length >= cfg.chatHourlyCap) return { ok: false, reason: 'chat_hourly_cap' }
      if (global.length >= cfg.globalHourlyCap) return { ok: false, reason: 'global_hourly_cap' }
      if (day.length >= cfg.dailyCap) return { ok: false, reason: 'daily_cap' }
      return { ok: true }
    },
    record(jid) {
      const now = Date.now()
      let c = chats.get(jid)
      if (!c) { c = { last: 0, times: [] }; chats.set(jid, c) }
      c.last = now
      c.times.push(now)
      global.push(now)
      day.push(now)
    },
    stats() {
      prune(global, HOUR)
      prune(day, DAY)
      return { lastHour: global.length, lastDay: day.length, chats: chats.size }
    }
  }
}

export function humanDelay(text) {
  const base = 1400 + 28 * (text ? text.length : 0)
  const jitter = Math.floor(Math.random() * 900)
  return Math.max(2200, Math.min(9000, base)) + jitter
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
