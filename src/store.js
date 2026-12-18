import fs from 'node:fs/promises'
import path from 'node:path'

// Durable storage for the bot, through an optional server-side store API
// (any small key-value service you point it at). The bot never talks to a
// database directly and never holds a database credential.
//
// Two things are saved:
//   1. the WhatsApp session (a bundle of the auth folder) - one row, rewritten
//      on a debounce, so keystore churn cannot cost a write each time;
//   2. the dashboard data (settings, leads, conversations, messages, reply log)
//      as structured rows, written straight through when a lead arrives.

const MAX_BUNDLE_BYTES = 3_000_000
const SESSION_FLUSH_MS = 2 * 60 * 1000
const STATE_FLUSH_MS = 30 * 1000

export function createStore(cfg) {
  const base = String(cfg.storeUrl || '').replace(/\/$/, '')
  const token = String(cfg.storeToken || '')
  const enabled = Boolean(base && token)
  const head = () => ({ 'x-store-token': token })

  async function call(pathname, { method = 'GET', body = null, raw = false } = {}) {
    if (!enabled) throw new Error('store_disabled')
    const res = await fetch(`${base}${pathname}`, {
      method,
      headers: { ...head(), ...(body ? { 'content-type': 'text/plain; charset=utf-8' } : {}) },
      body: body || undefined,
      signal: AbortSignal.timeout(25000)
    })
    if (res.status === 404) return null
    if (!res.ok) {
      const err = new Error(`store_${res.status}`)
      err.status = res.status
      throw err
    }
    return raw ? res.text() : res.json()
  }

  return {
    enabled,
    call,
    // legacy per-key access, used once to import the old KV layout
    getKey: (key) => call(`/api/store/${encodeURIComponent(key)}`, { raw: true }),
    listKeys: async (prefix) => {
      const out = await call(`/api/store?prefix=${encodeURIComponent(prefix)}`)
      return Array.isArray(out?.keys) ? out.keys : []
    },
    saveSession: (bundle) => call('/api/store/session', { method: 'PUT', body: bundle }),
    loadSession: () => call('/api/store/session', { raw: true }),
    syncState: (payload) => call('/api/store/sync', { method: 'POST', body: JSON.stringify(payload) }),
    loadState: () => call('/api/store/state'),
    status: () => call('/api/store/status')
  }
}

async function readAuthFiles(dir) {
  const files = {}
  let total = 0
  for (const name of await fs.readdir(dir).catch(() => [])) {
    if (!name.endsWith('.json')) continue
    const buf = await fs.readFile(path.join(dir, name)).catch(() => null)
    if (!buf) continue
    total += buf.length
    if (total > MAX_BUNDLE_BYTES) break
    files[name] = buf.toString('base64')
  }
  return files
}

/**
 * Session sync: one row, one write per flush window, immediate flush when asked.
 */
export function createSessionSync({ store, dir, log = () => {}, flushMs = SESSION_FLUSH_MS }) {
  let dirty = false
  let timer = null
  let busy = false
  let writes = 0

  function markDirty() {
    if (!store.enabled) return
    dirty = true
    if (timer) return
    timer = setTimeout(() => { timer = null; flush().catch(() => {}) }, flushMs)
  }

  async function flush({ force = false } = {}) {
    if (!store.enabled || busy) return false
    if (!dirty && !force) return false
    busy = true
    try {
      const files = await readAuthFiles(dir)
      const payload = JSON.stringify({ at: new Date().toISOString(), files })
      if (payload.length > MAX_BUNDLE_BYTES * 2) throw new Error('session_too_large')
      await store.saveSession(payload)
      writes += 1
      dirty = false
      log({ writes }, 'session_saved')
      return true
    } catch (err) {
      log({ err: String(err?.message || err).slice(0, 120) }, 'session_save_failed')
      return false
    } finally {
      busy = false
    }
  }

  async function restore() {
    if (!store.enabled) return false
    await fs.mkdir(dir, { recursive: true })
    let raw = null
    try { raw = await store.loadSession() } catch (err) {
      log({ err: String(err?.message || err).slice(0, 120) }, 'session_load_failed')
    }
    if (raw) {
      let snap = null
      try { snap = JSON.parse(raw) } catch {}
      if (snap?.files) {
        await fs.rm(dir, { recursive: true, force: true })
        await fs.mkdir(dir, { recursive: true })
        let n = 0
        for (const [name, b64] of Object.entries(snap.files)) {
          if (!/^[\w.\-]+\.json$/.test(name)) continue
          await fs.writeFile(path.join(dir, name), Buffer.from(b64, 'base64'))
          n += 1
        }
        log({ files: n }, 'session_restored')
        return true
      }
    }
    // One-time import from the old per-file KV layout.
    const keys = await store.listKeys('creds/').catch(() => [])
    if (!keys.length) return false
    let n = 0
    for (const key of keys) {
      const name = String(key).split('/').pop()
      if (!/^[\w.\-]+\.json$/.test(name)) continue
      const b64 = await store.getKey(key).catch(() => null)
      if (!b64) continue
      await fs.writeFile(path.join(dir, name), Buffer.from(b64, 'base64'))
      n += 1
    }
    if (n) {
      log({ files: n }, 'legacy_session_imported')
      dirty = true
      flush().catch(() => {})
    }
    return n > 0
  }

  return { markDirty, flush, restore, stats: () => ({ writes, dirty }) }
}

/**
 * Dashboard state sync: debounced batch, plus immediate write-through so a lead
 * is stored the moment it is captured.
 */
export function createStateSync({ store, getState, log = () => {}, flushMs = STATE_FLUSH_MS }) {
  let dirty = false
  let timer = null
  let busy = false
  let writes = 0
  let lastError = null
  // A failed sync used to leave the state dirty with no retry scheduled, so an
  // idle bot could sit on unsaved messages until someone wrote again. Retry
  // with a growing delay instead.
  let retryMs = 5000

  function scheduleRetry() {
    if (timer) return
    timer = setTimeout(() => { timer = null; flush().catch(() => {}) }, retryMs)
    retryMs = Math.min(120000, retryMs * 2)
  }

  function markDirty() {
    if (!store.enabled) return
    dirty = true
    if (timer) return
    timer = setTimeout(() => { timer = null; flush().catch(() => {}) }, flushMs)
  }

  async function flush({ force = false } = {}) {
    if (!store.enabled || busy) return false
    if (!dirty && !force) return false
    busy = true
    try {
      const out = await store.syncState(getState())
      writes += 1
      dirty = false
      lastError = null
      retryMs = 5000
      log({ writes, store: out?.store }, 'state_saved')
      return true
    } catch (err) {
      lastError = String(err?.message || err).slice(0, 160)
      log({ err: lastError }, 'state_save_failed')
      scheduleRetry()
      return false
    } finally {
      busy = false
    }
  }

  return { markDirty, flush, stats: () => ({ writes, dirty, lastError }) }
}
