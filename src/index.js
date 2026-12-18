import http from 'node:http'
import fs from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'
import pino from 'pino'
import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  Browsers,
  fetchLatestBaileysVersion,
  normalizeMessageContent,
  getContentType
} from '@whiskeysockets/baileys'

import { config } from './config.js'
import { FALLBACK_REPLY, HANDOVER_REPLY, buildSystemPrompt } from './prompt.js'
import { DEFAULT_SETTINGS, sanitizeSettings, normalizeLoadedSettings } from './settings.js'
import { generateTurn, generateTurnCompat, probeModel } from './ai.js'
import { looksLikeInquiry } from './inquiry.js'
import { HANDOFF_LINE, flowDecision, buildFlowNote } from './flow.js'
import { looksAbusive, abuseKind, comebackFor } from './abuse.js'
import { createLimiter, humanDelay, sleep } from './limits.js'
import { createStore, createSessionSync, createStateSync } from './store.js'

const log = pino({ level: process.env.LOG_LEVEL || 'info', base: undefined })
const waLog = pino({ level: 'error' })
const limiter = createLimiter(config)
const store = createStore(config)
const sessionSync = createSessionSync({ store, dir: config.authDir, log: (o, m) => log.info(o, m) })
const stateSync = createStateSync({ store, getState: () => statePayload(), log: (o, m) => log.info(o, m) })

const MAX_THREADS = 300
const MAX_MESSAGES = 80
const MAX_LEADS = 500
const MAX_LOG = 500

const state = {
  startedAt: Date.now(),
  status: 'starting',
  connected: false,
  pairingCode: null,
  pairingRequestedAt: null,
  lastDisconnectCode: null,
  lastError: null,
  replies: 0,
  lastReplyAt: null,
  model: config.geminiModel,
  aiOk: null
}

const mem = {
  settings: { ...DEFAULT_SETTINGS },
  leads: [],
  log: [],
  threads: new Map()
}

let sock = null
let reconnectAttempts = 0
let stopping = false
const seen = new Set()
const seenOrder = []
const fallbackSentAt = new Map()
const handoverUntil = new Map()
const leadNotifiedAt = new Map()
const ownerNotifyTimes = []

// ---------------------------------------------------------------- persistence

// Writes go through an optional key-value store API. The WhatsApp session is
// one row rewritten on a debounce; the dashboard data is a batched upsert,
// written immediately when a lead arrives.

const safeJson = (v, fallback = null) => {
  if (v === null || v === undefined) return fallback
  if (typeof v === 'object') return v
  try { return JSON.parse(v) } catch { return fallback }
}

function scheduleSave() {
  stateSync.markDirty()
}

function statePayload() {
  const threads = [...mem.threads.values()]
    .sort((a, b) => b.lastAt - a.lastAt)
    .slice(0, MAX_THREADS)
  const messages = []
  for (const t of threads) {
    for (const m of t.messages.slice(-40)) {
      messages.push({
        jid: t.jid,
        direction: m.dir,
        text: m.text,
        at: Date.parse(m.at) || Date.now(),
        meta: { id: m.id, ai: Boolean(m.ai) },
        uniq: `${t.jid}:${m.id}`
      })
    }
  }
  return {
    settings: mem.settings,
    leads: mem.leads.slice(0, MAX_LEADS).map((l) => ({
      id: l.id,
      jid: l.jid,
      name: l.name,
      phone: l.phone,
      at: l.at,
      projectType: l.projectType,
      budget: l.budget,
      summary: l.summary,
      question: l.question,
      status: l.kind || 'new',
      notified: true,
      raw: { kind: l.kind, message: l.message }
    })),
    conversations: threads.map((t) => ({
      jid: t.jid, name: t.name, lastAt: t.lastAt, lastText: t.lastText, unread: t.unread
    })),
    messages,
    log: mem.log.slice(0, 200).map((r) => ({
      jid: r.jid,
      name: r.name,
      customerText: r.inText,
      reply: r.reply,
      flags: { blocked: r.blocked, wantsHuman: r.wantsHuman, isLead: r.isLead },
      at: Date.parse(r.at) || Date.now(),
      uniq: `${r.jid}:${r.at}`
    }))
  }
}

function applyLoadedState(snap) {
  if (!snap || typeof snap !== 'object') return false
  if (snap.settings) mem.settings = normalizeLoadedSettings(snap.settings)
  mem.leads = (snap.leads || []).map((r) => {
    const raw = safeJson(r.raw, {}) || {}
    return {
      id: r.id,
      kind: raw.kind || r.status || 'lead',
      jid: r.jid,
      name: r.name || '',
      phone: r.phone || '',
      at: r.at || new Date().toISOString(),
      summary: r.summary || '',
      projectType: r.project_type || '',
      budget: r.budget || '',
      question: r.question || '',
      message: raw.message || ''
    }
  }).slice(0, MAX_LEADS)
  mem.log = (snap.log || []).map((r) => {
    const flags = safeJson(r.flags, {}) || {}
    return {
      at: new Date(Number(r.at) || Date.now()).toISOString(),
      jid: r.jid,
      name: r.name || '',
      inText: r.customer_text || '',
      reply: r.reply || '',
      blocked: Boolean(flags.blocked),
      wantsHuman: Boolean(flags.wantsHuman),
      isLead: Boolean(flags.isLead)
    }
  }).slice(0, MAX_LOG)
  const byJid = new Map()
  for (const row of (snap.messages || []).slice().sort((a, b) => (Number(a.at) || 0) - (Number(b.at) || 0))) {
    if (!row.jid) continue
    let list = byJid.get(row.jid)
    if (!list) { list = []; byJid.set(row.jid, list) }
    const meta = safeJson(row.meta, {}) || {}
    list.push({ id: meta.id || crypto.randomUUID(), dir: row.direction, text: row.text || '', at: new Date(Number(row.at) || Date.now()).toISOString() })
  }
  for (const c of snap.conversations || []) {
    if (!c.jid) continue
    mem.threads.set(c.jid, {
      jid: c.jid,
      name: c.name || '',
      lastAt: Number(c.last_at) || 0,
      lastText: c.last_text || '',
      unread: Number(c.unread) || 0,
      messages: (byJid.get(c.jid) || []).slice(-MAX_MESSAGES)
    })
  }
  log.info({ threads: mem.threads.size, leads: mem.leads.length, store: snap.store || 'store' }, 'state_loaded')
  return true
}

// ------------------------------------------------------------------- records

function threadFor(jid, name) {
  let t = mem.threads.get(jid)
  if (!t) {
    t = { jid, name: name || '', lastAt: 0, lastText: '', unread: 0, messages: [] }
    mem.threads.set(jid, t)
    if (mem.threads.size > MAX_THREADS) {
      const oldest = [...mem.threads.values()].sort((a, b) => a.lastAt - b.lastAt)
      for (const x of oldest.slice(0, mem.threads.size - MAX_THREADS)) mem.threads.delete(x.jid)
    }
  }
  if (name && !t.name) t.name = String(name).slice(0, 80)
  return t
}

function pushMessage(jid, name, dir, text, extra = {}) {
  if (!jid) return
  const t = threadFor(jid, name)
  const body = String(text || '').slice(0, 2000)
  t.messages.push({ id: extra.id || crypto.randomUUID(), dir, text: body, at: new Date().toISOString(), ...extra })
  if (t.messages.length > MAX_MESSAGES) t.messages.splice(0, t.messages.length - MAX_MESSAGES)
  t.lastAt = Date.now()
  t.lastText = body.slice(0, 160)
  if (dir === 'in') t.unread = Math.min(999, t.unread + 1)
  scheduleSave()
}

function addLead(jid, name, turn, text) {
  const kind = turn.needs_owner && !turn.is_lead ? 'question' : 'lead'
  mem.leads.unshift({
    id: crypto.randomUUID(),
    kind,
    jid,
    name: name || '',
    phone: '+' + String(jid).split('@')[0],
    at: new Date().toISOString(),
    summary: turn.summary || '',
    projectType: turn.project_type || '',
    budget: turn.budget || '',
    question: turn.needs_owner ? (turn.unknown_question || '') : '',
    message: String(text || '').slice(0, 500)
  })
  if (mem.leads.length > MAX_LEADS) mem.leads.length = MAX_LEADS
  scheduleSave()
}

function addLog(jid, name, inText, reply, turn) {
  mem.log.unshift({
    at: new Date().toISOString(),
    jid,
    name: name || '',
    inText: String(inText || '').slice(0, 600),
    reply: String(reply || '').slice(0, 900),
    blocked: Boolean(turn?.blocked),
    wantsHuman: Boolean(turn?.wants_human),
    isLead: Boolean(turn?.is_lead)
  })
  if (mem.log.length > MAX_LOG) mem.log.length = MAX_LOG
  scheduleSave()
}

// ------------------------------------------------------------- owner notices

function canNotifyOwner(jid) {
  const now = Date.now()
  while (ownerNotifyTimes.length && ownerNotifyTimes[0] < now - 3600 * 1000) ownerNotifyTimes.shift()
  if (ownerNotifyTimes.length >= config.notifyHourlyCap) return false
  const last = leadNotifiedAt.get(jid) || 0
  if (now - last < config.leadDedupeMs) return false
  return true
}

async function notifyOwner(jid, turn, customerText, pushName) {
  if (!config.ownerJid) return
  if (!canNotifyOwner(jid)) { log.info('owner_notify_suppressed'); return }
  const phone = '+' + String(jid).split('@')[0]
  const lines = []
  lines.push(turn.needs_owner && !turn.is_lead ? '❓ سؤال محتاج ردك على رقم الشركة' : '🔔 عميل جديد على رقم الشركة')
  if (pushName) lines.push('الاسم: ' + pushName)
  lines.push('الرقم: ' + phone)
  if (turn.summary) lines.push('ملخص: ' + turn.summary)
  if (turn.project_type) lines.push('المشروع: ' + turn.project_type)
  if (turn.budget) lines.push('الميزانية: ' + turn.budget)
  if (turn.needs_owner && turn.unknown_question) lines.push('سؤاله: ' + turn.unknown_question)
  lines.push('رسالته: ' + String(customerText).slice(0, 400))
  const body = lines.join('\n')
  leadNotifiedAt.set(jid, Date.now())
  ownerNotifyTimes.push(Date.now())
  try {
    await sock.sendMessage(config.ownerJid, { text: body })
    log.info({ kind: turn.needs_owner ? 'question' : 'lead' }, 'owner_notified')
  } catch (err) {
    log.error({ err: String(err?.message || err).slice(0, 120) }, 'owner_notify_failed')
  }
}

// ---------------------------------------------------------------- whatsapp io

function rememberSeen(id) {
  seen.add(id)
  seenOrder.push(id)
  if (seenOrder.length > 800) seen.delete(seenOrder.shift())
}

function maskPhone(p) {
  const s = String(p || '')
  return s.length > 4 ? s.slice(0, 3) + '*'.repeat(Math.max(0, s.length - 5)) + s.slice(-2) : '****'
}

function extractText(message) {
  if (!message) return ''
  const m = normalizeMessageContent(message) || message
  const type = getContentType(m)
  if (!type) return ''
  switch (type) {
    case 'conversation': return m.conversation || ''
    case 'extendedTextMessage': return m.extendedTextMessage?.text || ''
    case 'imageMessage': return m.imageMessage?.caption || ''
    case 'videoMessage': return m.videoMessage?.caption || ''
    case 'documentMessage': return m.documentMessage?.caption || ''
    default: return ''
  }
}

async function sendReply(jid, text) {
  try { await sock.sendPresenceUpdate('composing', jid) } catch {}
  await sleep(700 + Math.floor(Math.random() * 1500))
  try { await sock.sendPresenceUpdate('paused', jid) } catch {}
  await sock.sendMessage(jid, { text })
  limiter.record(jid)
  state.replies += 1
  state.lastReplyAt = new Date().toISOString()
}

async function manualReply(jid, text) {
  if (!sock || !state.connected) throw new Error('not_connected')
  const body = String(text || '').trim()
  if (!body) throw new Error('empty_text')
  await sock.sendMessage(jid, { text: body.slice(0, 4000) })
  // The owner took over this chat: keep the bot quiet here for the handover window.
  handoverUntil.set(jid, Date.now() + config.handoverPauseMs)
  pushMessage(jid, '', 'manual', body)
  state.replies += 1
  state.lastReplyAt = new Date().toISOString()
  log.info({ jid: maskPhone(jid) }, 'manual_reply_sent')
  return true
}

async function handleMessage(msg) {
  if (!msg?.message || !msg.key) return
  if (msg.key.fromMe) return

  const jid = msg.key.remoteJid || ''
  if (!jid) return
  if (jid === 'status@broadcast') return
  if (jid.endsWith('@broadcast') || jid.endsWith('@newsletter')) return
  const isGroup = jid.endsWith('@g.us')
  if (isGroup && !config.allowGroups) return

  const id = msg.key.id
  if (id) {
    if (seen.has(id)) return
    rememberSeen(id)
  }

  const ts = Number(msg.messageTimestamp || 0) * 1000
  if (ts && Date.now() - ts > config.maxBacklogAgeMs) {
    log.info({ ageSec: Math.round((Date.now() - ts) / 1000) }, 'skip_backlog')
    return
  }

  let text = extractText(msg.message).trim()
  if (!text) return
  if (text.length > 2000) text = text.slice(0, 2000)

  const pushName = msg.pushName || ''
  pushMessage(jid, pushName, 'in', text, { id: id || undefined })

  if (!mem.settings.botEnabled) {
    log.info('bot_disabled_skip')
    return
  }

  if (Date.now() < (handoverUntil.get(jid) || 0)) {
    log.info('handover_pause_skip')
    return
  }

  enqueueReply(jid, pushName, text)
}

// ---------------------------------------------------------------- reply queue
// Timing rules: answer a customer 30 seconds after their message, and
// leave a full minute between finishing one customer and starting the next.
// This spaces replies out; it does not cap how many customers the bot serves.
// Messages from the same customer while they are waiting are merged into one job.

const REPLY_DELAY_MS = config.replyDelayMs
const GAP_MS = config.replyGapMs
const APOLOGY_AFTER_MS = config.apologyAfterMs
const MAX_QUEUE = 500

const replyQueue = []
let queueBusy = false
let lastFinishedAt = 0

function enqueueReply(jid, pushName, text) {
  const pending = replyQueue.find((j) => j.jid === jid)
  if (pending) {
    pending.texts.push(text)
    pending.pushName = pushName || pending.pushName
    log.info({ jid: maskPhone(jid), parts: pending.texts.length }, 'reply_queued_merged')
  } else {
    if (replyQueue.length >= MAX_QUEUE) {
      log.warn({ size: replyQueue.length }, 'reply_queue_full')
      return
    }
    replyQueue.push({ jid, pushName, texts: [text], receivedAt: Date.now() })
    log.info({ jid: maskPhone(jid), queued: replyQueue.length }, 'reply_queued')
  }
  drainQueue().catch((e) => log.error({ err: String(e?.message || e) }, 'queue_error'))
}

async function drainQueue() {
  if (queueBusy) return
  queueBusy = true
  try {
    while (replyQueue.length && !stopping) {
      const job = replyQueue[0]
      // The minute-long gap only applies once a previous reply has finished.
      const gapFrom = lastFinishedAt ? lastFinishedAt + GAP_MS : 0
      const target = Math.max(gapFrom, job.receivedAt + REPLY_DELAY_MS)
      while (Date.now() < target && !stopping) {
        await sleep(Math.min(1000, target - Date.now()))
      }
      if (Date.now() < (handoverUntil.get(job.jid) || 0)) {
        replyQueue.shift()
        log.info('handover_pause_skip')
        continue
      }
      try {
        await answerCustomer(job)
      } catch (err) {
        log.error({ err: String(err?.message || err) }, 'reply_job_failed')
      }
      replyQueue.shift()
      lastFinishedAt = Date.now()
    }
  } finally {
    queueBusy = false
  }
}

// One closing line, said once per conversation, then the bot goes quiet here.
async function sendHandoff(jid, pushName, customerText, reason, turn = null) {
  const thread = threadFor(jid, pushName)
  const already = thread.messages.some(
    (m) => m.dir === 'out' && (m.handoff === true || String(m.text || '').trim() === HANDOFF_LINE)
  )
  if (already) {
    log.info({ jid: maskPhone(jid) }, 'handoff_already_sent_skip')
    return
  }
  await sendReply(jid, HANDOFF_LINE)
  pushMessage(jid, pushName, 'out', HANDOFF_LINE, { ai: false, handoff: true })
  addLog(jid, pushName, customerText, HANDOFF_LINE, { is_lead: true })
  handoverUntil.set(jid, Date.now() + config.handoverPauseMs)
  const flow = flowDecision(thread.messages)
  log.info({ jid: maskPhone(jid), reason, customerMsgs: flow.customerMsgs, botTurns: flow.botTurns }, 'handoff_sent')
  if (jid !== config.ownerJid) {
    const summaryTurn = {
      is_lead: true,
      needs_owner: false,
      summary: turn?.summary || `المحادثة اتقفلت بعد ${flow.customerMsgs} رسالة من العميل، محتاج ردك`,
      project_type: turn?.project_type || '',
      budget: turn?.budget || ''
    }
    addLead(jid, pushName, summaryTurn, customerText)
    stateSync.flush({ force: true }).catch(() => {})
    await notifyOwner(jid, summaryTurn, customerText, pushName)
  }
}

async function answerCustomer(job) {
  const jid = job.jid
  const pushName = job.pushName
  const text = job.texts.join('\n')
  const waitedMs = Date.now() - job.receivedAt
  const waitNote = waitedMs > APOLOGY_AFTER_MS
    ? `The customer has been waiting about ${Math.max(1, Math.round(waitedMs / 60000))} minutes because several customers wrote at once. Start the reply with ONE short, natural apology for the wait in the customer's own dialect (fresh wording every time, never a template), then answer their message fully and normally.`
    : ''

  const thread = threadFor(jid, pushName)

  // Insults and harassment get one short dismissive line in the customer's own
  // language, and then the conversation carries on normally. A thread that has
  // abuse in it is flagged as a troll: it still gets answered, but it never
  // becomes a lead, never gets the handoff line, and never pings the owner.
  const priorAbuse = thread.messages
    .slice(0, Math.max(0, thread.messages.length - 1))
    .some((m) => m.dir === 'in' && looksAbusive(m.text))
  const kind = abuseKind(text)
  if (kind) {
    const line = comebackFor(text, kind)
    await sendReply(jid, line)
    pushMessage(jid, pushName, 'out', line, { ai: false })
    addLog(jid, pushName, text, line, { is_lead: false })
    log.warn({ jid: maskPhone(jid), kind }, 'abuse_comeback_sent')
    return
  }
  const trollThread = priorAbuse

  // The owner's own number is exempt: he tests the bot from it, and a handoff there
  // would only leave him talking to a bot that went quiet on him.
  const isOwnerChat = Boolean(config.ownerJid) && jid === config.ownerJid
  let flow = isOwnerChat
    ? { action: 'answer', customerMsgs: 0, botTurns: 0, quiet: false, long: false }
    : flowDecision(thread.messages)
  // A troll chat keeps getting answered, but never gets the closing handoff line.
  if (trollThread && flow.action === 'handoff') flow = { ...flow, action: 'answer' }

  // The handoff already happened: the owner owns this chat, so the bot stays quiet
  // until the customer comes back after the reset window.
  if (flow.action === 'quiet') {
    log.info({ jid: maskPhone(jid), msgs: flow.customerMsgs }, 'handoff_quiet_skip')
    return
  }

  // The conversation has run its course by count: close it with the handoff
  // line, once, and let the owner take it from here.
  if (flow.action === 'handoff') {
    await sendHandoff(jid, pushName, text, `long_conversation_${flow.customerMsgs}_msgs_${flow.botTurns}_replies`)
    return
  }

  const turnArgs = {
    apiKey: config.geminiApiKey,
    customerText: text,
    displayName: pushName,
    maxChars: config.maxReplyChars,
    systemPrompt: buildSystemPrompt(mem.settings),
    waitNote,
    flowNote: buildFlowNote({ messages: thread.messages, action: flow.action })
  }
  let turn = null
  // If we could not get the configured (clean) model, Groq answers first: a
  // model that invents words is the last resort, not the default.
  const preferGroq = Boolean(config.groqApiKey) && state.model !== config.geminiModel
  if (preferGroq) {
    try {
      turn = await generateTurnCompat({
        provider: 'groq',
        url: config.groqUrl,
        apiKey: config.groqApiKey,
        model: config.groqModel,
        ...turnArgs
      })
      state.aiOk = true
      state.lastError = null
      log.info({ provider: 'groq', model: config.groqModel }, 'answered_by_groq_first')
    } catch (groqErr) {
      log.warn({ err: String(groqErr?.message || groqErr).slice(0, 120) }, 'groq_first_failed')
    }
  }
  try {
    if (!turn) turn = await generateTurn({ ...turnArgs, model: state.model })
    state.aiOk = true
    state.lastError = null
  } catch (err) {
    const firstErr = String(err?.message || err).slice(0, 200)
    log.warn({ model: state.model, err: firstErr.slice(0, 140) }, 'ai_failed_trying_next_model')
    // A demand spike on one model usually clears in seconds: retry the same
    // model once before spending time walking other models.
    let switched = false
    try {
      await sleep(4000)
      turn = await generateTurn({ ...turnArgs, model: state.model })
      state.aiOk = true
      state.lastError = null
      switched = true
      log.info({ model: state.model }, 'ai_retry_same_model_ok')
    } catch (retryErr) {
      log.warn({ model: state.model, err: String(retryErr?.message || retryErr).slice(0, 120) }, 'ai_retry_same_model_failed')
    }
    // Then Groq, ahead of the bigger Gemini models: a model that invents words
    // must never answer a customer while a clean one is available.
    if (!switched && config.groqApiKey) {
      try {
        turn = await generateTurnCompat({
          provider: 'groq',
          url: config.groqUrl,
          apiKey: config.groqApiKey,
          model: config.groqModel,
          ...turnArgs
        })
        state.aiOk = true
        state.lastError = null
        switched = true
        log.warn({ provider: 'groq', model: config.groqModel }, 'provider_switched')
      } catch (err3) {
        state.lastError = String(err3?.message || err3).slice(0, 200)
      }
    }
    // Last: any other live Gemini model.
    if (!switched) {
      try {
        const alt = await probeModel({
          apiKey: config.geminiApiKey,
          preferred: config.geminiFallbackModel,
          exclude: [state.model]
        })
        if (alt && alt !== state.model) {
          const from = state.model
          turn = await generateTurn({ ...turnArgs, model: alt })
          state.model = alt
          state.aiOk = true
          state.lastError = null
          switched = true
          log.warn({ from, to: alt, reason: firstErr.slice(0, 100) }, 'model_switched')
        }
      } catch (err2) {
        state.lastError = String(err2?.message || err2).slice(0, 200)
      }
    }
    if (!switched) {
      state.aiOk = false
      state.lastError = state.lastError || firstErr
      log.error({ err: state.lastError }, 'ai_failed')
    }
  }

  // The model says it now has what the owner needs: close with the handoff line
  // instead of another answer, so the lead waits for the owner.
  if (turn?.ready_for_owner && !isOwnerChat && !trollThread) {
    await sendHandoff(jid, pushName, text, 'essentials_gathered', turn)
    return
  }

  let reply = turn?.reply || ''
  if (!reply && state.aiOk === false) {
    // AI unreachable: one safe holding message per chat, at most every 6h.
    const last = fallbackSentAt.get(jid) || 0
    if (Date.now() - last < 6 * 3600 * 1000) return
    fallbackSentAt.set(jid, Date.now())
    reply = FALLBACK_REPLY
  } else if (!reply) {
    // Guard tripped or empty answer: safe handover line.
    reply = HANDOVER_REPLY
  }

  if (turn?.wants_human) handoverUntil.set(jid, Date.now() + config.handoverPauseMs)

  await sendReply(jid, reply)
  pushMessage(jid, pushName, 'out', reply, { ai: true })
  addLog(jid, pushName, text, reply, turn)

  // A greeting, a joke or random characters must never become a lead or wake the owner,
  // whatever the model said about it.
  const inquiry = looksLikeInquiry(text)
  if (!inquiry && turn) {
    turn.is_lead = false
    turn.needs_owner = false
  }
  if (jid !== config.ownerJid && inquiry && !trollThread && (turn?.is_lead || turn?.needs_owner)) {
    addLead(jid, pushName, turn, text)
    // Write the lead through immediately: storage must never lose a customer.
    stateSync.flush({ force: true }).catch(() => {})
    await notifyOwner(jid, turn, text, pushName)
  }

  log.info({ chars: reply.length, replies: state.replies }, 'replied')
}

async function requestPairingCode() {
  if (!config.phoneNumber) return null
  if (!sock) return null
  for (let i = 0; i < 6; i++) {
    try {
      const code = await sock.requestPairingCode(config.phoneNumber)
      state.pairingCode = code
      state.pairingRequestedAt = new Date().toISOString()
      state.status = 'pairing'
      log.info({ phone: maskPhone(config.phoneNumber), code }, 'pairing_code_ready')
      return code
    } catch (err) {
      log.warn({ attempt: i + 1, err: String(err?.message || err).slice(0, 120) }, 'pairing_code_retry')
      await sleep(3000)
    }
  }
  log.error('pairing_code_failed')
  return null
}

async function checkAi() {
  if (!config.geminiApiKey) {
    state.aiOk = false
    state.lastError = 'missing_gemini_api_key'
    return
  }
  try {
    state.model = await probeModel({ apiKey: config.geminiApiKey, preferred: config.geminiModel })
    state.aiOk = true
    state.lastError = null
    log.info({ model: state.model }, 'gemini_model_ready')
  } catch (err) {
    state.aiOk = false
    state.lastError = String(err?.message || err).slice(0, 200)
    log.error({ err: state.lastError }, 'gemini_probe_failed')
  }
}

function scheduleReconnect(ms) {
  setTimeout(() => {
    start().catch((e) => {
      log.error({ err: String(e?.message || e) }, 'restart_failed')
      scheduleReconnect(Math.min(60000, ms * 2))
    })
  }, ms)
}

async function start() {
  if (config.disableWa) {
    state.status = 'wa_disabled'
    log.warn('wa_disabled_local_mode')
    return
  }
  const { state: authState, saveCreds } = await useMultiFileAuthState(config.authDir)
  let version
  try { ({ version } = await fetchLatestBaileysVersion()) } catch { version = undefined }

  sock = makeWASocket({
    auth: authState,
    version,
    logger: waLog,
    browser: Browsers?.ubuntu ? Browsers.ubuntu('Chrome') : undefined,
    markOnlineOnConnect: false,
    syncFullHistory: false,
    printQRInTerminal: false,
    defaultQueryTimeoutMs: 60000,
    keepAliveIntervalMs: 25000
  })

  sock.ev.on('creds.update', () => {
    saveCreds()
    sessionSync.markDirty()
  })
  sock.ev.on('messages.upsert', ({ messages, type }) => {
    if (type !== 'notify') return
    for (const m of messages || []) {
      handleMessage(m).catch((e) => log.error({ err: String(e?.message || e) }, 'handler_error'))
    }
  })
  sock.ev.on('connection.update', (update) => {
    onConnectionUpdate(update).catch((e) => log.error({ err: String(e?.message || e) }, 'conn_update_error'))
  })

  if (!authState.creds.registered) {
    await sleep(1500)
    await requestPairingCode()
  }
}

async function onConnectionUpdate({ connection, lastDisconnect, qr }) {
  if (qr) {
    state.status = 'pairing'
    log.info('qr_available')
  }
  if (connection === 'open') {
    state.connected = true
    state.status = 'connected'
    state.pairingCode = null
    reconnectAttempts = 0
    log.info({ self: maskPhone(sock?.user?.id || '') }, 'whatsapp_connected')
    sessionSync.markDirty()
    stateSync.markDirty()
    checkAi()
  }
  if (connection === 'close') {
    state.connected = false
    const code = lastDisconnect?.error?.output?.statusCode
    state.lastDisconnectCode = code ?? null
    log.warn({ code, msg: String(lastDisconnect?.error?.message || '').slice(0, 120) }, 'connection_closed')
    if (stopping) return

    if (code === DisconnectReason?.loggedOut || code === 401 || code === 403) {
      state.status = 'needs_pairing'
      log.error({ code }, 'logged_out_no_reconnect')
      return
    }
    if (code === DisconnectReason?.restartRequired || code === 515) {
      scheduleReconnect(800)
      return
    }
    reconnectAttempts += 1
    state.status = 'reconnecting'
    scheduleReconnect(Math.min(60000, 3000 * 2 ** Math.min(reconnectAttempts, 5)))
  }
}

// ------------------------------------------------------------------ http api

async function readBody(req, maxBytes = 200_000) {
  const chunks = []
  let total = 0
  for await (const c of req) {
    total += c.length
    if (total > maxBytes) throw new Error('body_too_large')
    chunks.push(c)
  }
  return Buffer.concat(chunks).toString('utf8')
}

function overview() {
  const threads = [...mem.threads.values()]
  return {
    ok: true,
    status: state.status,
    connected: state.connected,
    botEnabled: Boolean(mem.settings.botEnabled),
    number: maskPhone(config.phoneNumber),
    pairingCode: state.pairingCode,
    pairingRequestedAt: state.pairingRequestedAt,
    lastDisconnectCode: state.lastDisconnectCode,
    model: state.model,
    aiOk: state.aiOk,
    lastError: state.lastError,
    replies: state.replies,
    lastReplyAt: state.lastReplyAt,
    uptimeSec: Math.floor((Date.now() - state.startedAt) / 1000),
    limits: limiter.stats(),
    storage: { session: sessionSync.stats(), state: stateSync.stats() },
    counts: {
      leads: mem.leads.length,
      threads: threads.length,
      unread: threads.reduce((n, t) => n + (t.unread || 0), 0),
      log: mem.log.length
    }
  }
}

async function adminRoute(url, req) {
  const p = url.pathname
  const q = url.searchParams

  if (p === '/admin/overview' && req.method === 'GET') {
    return { code: 200, body: overview() }
  }
  if (p === '/admin/bot' && req.method === 'POST') {
    const body = JSON.parse((await readBody(req)) || '{}')
    if (typeof body.enabled !== 'boolean') return { code: 400, body: { error: 'enabled_required' } }
    mem.settings.botEnabled = body.enabled
    mem.settings.updatedAt = new Date().toISOString()
    scheduleSave(500)
    log.info({ botEnabled: body.enabled }, 'bot_toggled')
    return { code: 200, body: { ok: true, botEnabled: mem.settings.botEnabled } }
  }
  if (p === '/admin/settings' && req.method === 'GET') {
    return { code: 200, body: { settings: mem.settings, defaults: DEFAULT_SETTINGS } }
  }
  if (p === '/admin/preview' && req.method === 'GET') {
    return { code: 200, body: { prompt: buildSystemPrompt(mem.settings) } }
  }
  if (p === '/admin/settings' && req.method === 'PUT') {
    const body = JSON.parse((await readBody(req)) || '{}')
    mem.settings = sanitizeSettings(body, mem.settings)
    scheduleSave(500)
    log.info('settings_updated')
    return { code: 200, body: { ok: true, settings: mem.settings } }
  }
  if (p === '/admin/leads' && req.method === 'GET') {
    const limit = Math.min(500, Number(q.get('limit')) || 100)
    return { code: 200, body: { leads: mem.leads.slice(0, limit), total: mem.leads.length } }
  }
  if (p === '/admin/log' && req.method === 'GET') {
    const limit = Math.min(500, Number(q.get('limit')) || 100)
    return { code: 200, body: { log: mem.log.slice(0, limit), total: mem.log.length } }
  }
  if (p === '/admin/threads' && req.method === 'GET') {
    const list = [...mem.threads.values()]
      .sort((a, b) => b.lastAt - a.lastAt)
      .slice(0, 200)
      .map((t) => ({
        jid: t.jid,
        name: t.name,
        phone: '+' + String(t.jid).split('@')[0],
        lastAt: t.lastAt,
        lastText: t.lastText,
        unread: t.unread || 0,
        count: t.messages.length
      }))
    return { code: 200, body: { threads: list } }
  }
  if (p === '/admin/thread' && req.method === 'GET') {
    const jid = q.get('jid') || ''
    const t = mem.threads.get(jid)
    if (!t) return { code: 404, body: { error: 'thread_not_found' } }
    t.unread = 0
    scheduleSave()
    return { code: 200, body: { jid, name: t.name, phone: '+' + String(jid).split('@')[0], messages: t.messages } }
  }
  if (p === '/admin/reply' && req.method === 'POST') {
    const body = JSON.parse((await readBody(req)) || '{}')
    if (!body.jid || !body.text) return { code: 400, body: { error: 'jid_and_text_required' } }
    try {
      await manualReply(String(body.jid), String(body.text))
      return { code: 200, body: { ok: true } }
    } catch (err) {
      return { code: 409, body: { error: String(err?.message || err) } }
    }
  }
  // Read-only probe: what would the running bot actually send back right now.
  // Used to confirm a deploy is live rather than trusting the files on disk.
  if (p === '/admin/comeback' && req.method === 'GET') {
    const text = url.searchParams.get('text') || ''
    const kind = abuseKind(text)
    return {
      code: 200,
      body: { text, kind, line: kind ? comebackFor(text, kind) : null, abusive: looksAbusive(text) }
    }
  }
  if (p === '/admin/pair' && req.method === 'POST') {
    const code = state.pairingCode || (await requestPairingCode())
    return { code: 200, body: { pairingCode: code, requestedAt: state.pairingRequestedAt } }
  }
  return null
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://localhost:${config.port}`)
  const json = (code, obj) => {
    res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' })
    res.end(JSON.stringify(obj))
  }
  const authorized = () => {
    if (!config.adminToken) return false
    const t = url.searchParams.get('token') || String(req.headers['x-admin-token'] || '')
    return t === config.adminToken
  }

  try {
    if (url.pathname === '/' || url.pathname === '/health') {
      return json(200, {
        ok: true,
        status: state.status,
        connected: state.connected,
        uptimeSec: Math.floor((Date.now() - state.startedAt) / 1000),
        replies: state.replies
      })
    }
    if (url.pathname === '/status') {
      if (!authorized()) return json(401, { error: 'unauthorized' })
      return json(200, overview())
    }
    if (url.pathname.startsWith('/admin/')) {
      if (!authorized()) return json(401, { error: 'unauthorized' })
      const out = await adminRoute(url, req)
      if (!out) return json(404, { error: 'not_found' })
      return json(out.code, out.body)
    }
    if (url.pathname === '/pair') {
      if (!authorized()) return json(401, { error: 'unauthorized' })
      const code = state.pairingCode || (await requestPairingCode())
      return json(200, { pairingCode: code, requestedAt: state.pairingRequestedAt })
    }
    if (url.pathname === '/session' && req.method === 'GET') {
      if (!authorized()) return json(401, { error: 'unauthorized' })
      const dir = config.authDir
      const files = {}
      let total = 0
      for (const name of await fs.readdir(dir).catch(() => [])) {
        if (!name.endsWith('.json')) continue
        const buf = await fs.readFile(path.join(dir, name))
        total += buf.length
        if (total > 3_000_000) break
        files[name] = buf.toString('base64')
      }
      return json(200, { files })
    }
    if (url.pathname === '/session' && req.method === 'POST') {
      if (!authorized()) return json(401, { error: 'unauthorized' })
      const body = JSON.parse((await readBody(req, 8_000_000)) || '{}')
      const dir = config.authDir
      await fs.rm(dir, { recursive: true, force: true })
      await fs.mkdir(dir, { recursive: true })
      for (const [name, b64] of Object.entries(body.files || {})) {
        if (!/^[\w.\-]+\.json$/.test(name)) continue
        await fs.writeFile(path.join(dir, name), Buffer.from(b64, 'base64'))
      }
      try { sock?.end?.(undefined) } catch {}
      await sleep(1000)
      await start()
      return json(200, { restored: true })
    }
    return json(404, { error: 'not_found' })
  } catch (err) {
    log.error({ err: String(err?.message || err) }, 'http_error')
    return json(500, { error: 'internal' })
  }
})

function startKeepAlive() {
  const base = (config.selfUrl || '').replace(/\/$/, '')
  if (!base) return
  const ping = async () => {
    try {
      await fetch(`${base}/health`, { signal: AbortSignal.timeout(15000) })
    } catch (err) {
      log.warn({ err: String(err?.message || err).slice(0, 80) }, 'keepalive_ping_failed')
    }
  }
  setInterval(ping, config.keepAliveMs)
  setTimeout(ping, 30000)
}

async function shutdown(sig) {
  stopping = true
  log.info({ sig }, 'shutting_down')
  try { await stateSync.flush({ force: true }) } catch {}
  try { await sessionSync.flush({ force: true }) } catch {}
  try { sock?.end?.(undefined) } catch {}
  server.close(() => process.exit(0))
  setTimeout(() => process.exit(0), 5000)
}

process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('SIGINT', () => shutdown('SIGINT'))
process.on('unhandledRejection', (e) => log.error({ err: String(e?.message || e) }, 'unhandled_rejection'))
process.on('uncaughtException', (e) => log.error({ err: String(e?.message || e) }, 'uncaught_exception'))

server.listen(config.port, () => log.info({ port: config.port, store: store.enabled }, 'http_listening'))
startKeepAlive()

async function boot() {
  const restoredSession = await sessionSync.restore().catch((e) => {
    log.warn({ err: String(e?.message || e) }, 'session_restore_failed')
    return false
  })
  if (restoredSession) log.info('session_restored_from_store')
  const saved = await store.loadState().catch((e) => {
    log.warn({ err: String(e?.message || e) }, 'state_load_failed')
    return null
  })
  if (saved) applyLoadedState(saved)
  await start()
}

boot().catch((e) => {
  log.error({ err: String(e?.message || e) }, 'start_failed')
  scheduleReconnect(5000)
})
