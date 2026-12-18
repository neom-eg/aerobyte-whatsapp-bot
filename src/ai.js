import { SYSTEM_PROMPT } from './prompt.js'
import { sleep } from './limits.js'

const URL_FOR = (model) =>
  `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`

const POSITIVE_UPTIME_PROMISE = [
  /(إحنا|احنا|نحن|we)\s*(بنضمن|نضمن|guarantee)/i,
  /(بنضمنلك|نضمنلك)/,
  /\b100\s*%\s*(uptime|up|availability|online)\b/i,
  /(guaranteed|مضمون)\s*(uptime|إن الموقع|ان الموقع)/i
]

export function sanitize(text, maxChars) {
  let t = String(text || '').trim()
  t = t.replace(/^["'«»\s]+|["'«»\s]+$/g, '')
  t = t.replace(/\r/g, '')
  t = t.replace(/\n{3,}/g, '\n\n')
  if (POSITIVE_UPTIME_PROMISE.some((re) => re.test(t))) return null
  if (t.length > maxChars) {
    const cut = t.slice(0, maxChars)
    const lastStop = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('؟ '), cut.lastIndexOf('! '))
    t = lastStop > 60 ? cut.slice(0, lastStop + 1) : cut
  }
  return t
}

// One AI call at a time, spaced out: keeps us inside the free-tier rate limits
// and never looks like a burst to WhatsApp or Google.
let chain = Promise.resolve()
let lastCallAt = 0
const MIN_GAP_MS = 1200

function enqueue(fn) {
  const run = chain.then(async () => {
    const wait = Math.max(0, MIN_GAP_MS - (Date.now() - lastCallAt))
    if (wait) await sleep(wait)
    lastCallAt = Date.now()
    return fn()
  })
  chain = run.then(() => {}, () => {})
  return run
}

async function callModel({ apiKey, model, body }) {
  let lastErr
  for (let attempt = 0; attempt < 4; attempt++) {
    const res = await fetch(URL_FOR(model), {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(32000)
    })

    if (res.status === 429 || res.status >= 500) {
      const detail = (await res.text()).slice(0, 400)
      lastErr = new Error(`gemini_http_${res.status}: ${detail}`)
      const hinted = Number((detail.match(/"retryDelay":\s*"(\d+)s"/) || [])[1])
      const wait = hinted ? hinted * 1000 : 1500 * 2 ** attempt
      await sleep(Math.min(12000, wait))
      continue
    }
    if (!res.ok) {
      const detail = (await res.text()).slice(0, 300)
      throw new Error(`gemini_http_${res.status}: ${detail}`)
    }
    return res.json()
  }
  throw lastErr
}

function parseTurn(raw) {
  const cleaned = String(raw || '').trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim()
  const first = cleaned.indexOf('{')
  const last = cleaned.lastIndexOf('}')
  if (first === -1 || last === -1) return { reply: cleaned, is_lead: false, wants_human: false, needs_owner: false }
  try {
    const obj = JSON.parse(cleaned.slice(first, last + 1))
    return {
      reply: typeof obj.reply === 'string' ? obj.reply : '',
      wants_human: obj.wants_human === true,
      needs_owner: obj.needs_owner === true,
      unknown_question: typeof obj.unknown_question === 'string' ? obj.unknown_question.trim() : '',
      is_lead: obj.is_lead === true,
      summary: typeof obj.summary === 'string' ? obj.summary.trim() : '',
      project_type: typeof obj.project_type === 'string' ? obj.project_type.trim() : '',
      budget: typeof obj.budget === 'string' ? obj.budget.trim() : '',
      asked_for_details: obj.asked_for_details === true,
      ready_for_owner: obj.ready_for_owner === true
    }
  } catch {
    return { reply: cleaned, is_lead: false, wants_human: false, needs_owner: false }
  }
}

function buildUserText({ customerText, displayName, waitNote, flowNote }) {
  const flow = flowNote ? `\n${flowNote}` : ''
  return `New WhatsApp message from a customer (saved name: ${displayName || 'unknown'}).${waitNote ? `\n${waitNote}` : ''}${flow} Answer with the JSON object only.\n<<<MESSAGE\n${customerText}\nMESSAGE>>>`
}

// Same turn, different provider: OpenAI-compatible chat completions (Groq).
export async function generateTurnCompat({ provider, url, apiKey, model, customerText, displayName, maxChars, systemPrompt, waitNote, flowNote }) {
  if (!apiKey) throw new Error(`missing_${provider}_key`)
  return enqueue(async () => {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: systemPrompt || SYSTEM_PROMPT },
          { role: 'user', content: buildUserText({ customerText, displayName, waitNote, flowNote }) }
        ],
        temperature: 0.6,
        max_tokens: 900
      }),
      signal: AbortSignal.timeout(30000)
    })
    if (!res.ok) throw new Error(`${provider}_http_${res.status}: ${(await res.text()).slice(0, 200)}`)
    const data = await res.json()
    const raw = String(data?.choices?.[0]?.message?.content || '').trim()
    if (!raw) throw new Error(`${provider}_empty_reply`)
    const turn = parseTurn(raw)
    const safe = turn.reply ? sanitize(turn.reply, maxChars) : null
    if (turn.reply && safe === null) {
      turn.reply = ''
      turn.blocked = true
    } else {
      turn.reply = safe || ''
    }
    return turn
  })
}

export function generateTurn({ apiKey, model, customerText, displayName, maxChars, systemPrompt, waitNote, flowNote }) {
  if (!apiKey) return Promise.reject(new Error('missing_gemini_api_key'))
  return enqueue(async () => {
    const body = {
      systemInstruction: { parts: [{ text: systemPrompt || SYSTEM_PROMPT }] },
      contents: [{
        role: 'user',
        parts: [{
          text: buildUserText({ customerText, displayName, waitNote, flowNote })
        }]
      }],
      generationConfig: {
        temperature: 0.6,
        topP: 0.9,
        maxOutputTokens: 900,
        responseMimeType: 'application/json',
        thinkingConfig: { thinkingBudget: 0 }
      }
    }

    let data
    try {
      data = await callModel({ apiKey, model, body })
    } catch (err) {
      if (/gemini_http_400|thinking|responseMimeType|response_mime/i.test(String(err.message))) {
        delete body.generationConfig.thinkingConfig
        data = await callModel({ apiKey, model, body })
      } else {
        throw err
      }
    }

    const raw = (data?.candidates?.[0]?.content?.parts || [])
      .map((p) => p.text || '')
      .join('')
      .trim()
    if (!raw) throw new Error(`gemini_empty_reply:${data?.candidates?.[0]?.finishReason || 'unknown'}`)

    const turn = parseTurn(raw)
    const safe = turn.reply ? sanitize(turn.reply, maxChars) : null
    if (turn.reply && safe === null) {
      // Guard tripped: keep the flags but replace the words with the safe handover line.
      turn.reply = ''
      turn.blocked = true
    } else {
      turn.reply = safe || ''
    }
    return turn
  })
}

async function ping({ apiKey, model }) {
  const send = (thinking) =>
    fetch(URL_FOR(model), {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: 'Reply with {"ok":true} as JSON.' }] }],
        generationConfig: thinking
          ? { maxOutputTokens: 60, responseMimeType: 'application/json', thinkingConfig: { thinkingBudget: 0 } }
          : { maxOutputTokens: 60, responseMimeType: 'application/json' }
      }),
      signal: AbortSignal.timeout(25000)
    })

  let res = await send(true)
  // The -lite aliases reject thinkingConfig with a bare 400, so the same ping is
  // repeated without it instead of writing the model off as dead.
  if (res.status === 400) res = await send(false)
  if (!res.ok) throw new Error(`ping_${model}_${res.status}`)
  return true
}

export async function probeModel({ apiKey, preferred, exclude = [] }) {
  const res = await fetch('https://generativelanguage.googleapis.com/v1beta/models?pageSize=200', {
    headers: { 'x-goog-api-key': apiKey },
    signal: AbortSignal.timeout(15000)
  })
  if (!res.ok) throw new Error(`models_list_${res.status}`)
  const data = await res.json()
  const names = (data.models || [])
    .filter((m) => (m.supportedGenerationMethods || []).includes('generateContent'))
    .map((m) => String(m.name || '').replace(/^models\//, ''))

  const score = (n) => {
    const m = n.match(/^gemini-(\d+(?:\.\d+)?)-flash(-lite)?$/)
    if (!m) return -1
    const version = parseFloat(m[1])
    // Retired families (2.5 and older) still show up in the list but 404 when
    // called, so they are never candidates.
    if (!(version >= 3)) return -1
    return version * 10 - (m[2] ? 1 : 0)
  }

  const skip = new Set(exclude.filter(Boolean))
  const candidates = []
  if (preferred && names.includes(preferred) && !skip.has(preferred)) candidates.push(preferred)
  names
    .map((n) => ({ n, s: score(n) }))
    .filter((x) => x.s > 0 && !skip.has(x.n))
    .sort((a, b) => b.s - a.s)
    .forEach((x) => { if (!candidates.includes(x.n)) candidates.push(x.n) })
  for (const n of ['gemini-flash-latest', 'gemini-flash-lite-latest']) {
    if (names.includes(n) && !candidates.includes(n) && !skip.has(n)) candidates.push(n)
  }

  let lastErr
  const tryPing = async (model, attempts) => {
    let err
    for (let i = 0; i < attempts; i++) {
      try {
        await ping({ apiKey, model })
        return true
      } catch (e) {
        err = e
        if (i < attempts - 1) await sleep(3000)
      }
    }
    throw err
  }
  for (const model of candidates.slice(0, 4)) {
    try {
      // The model we actually want gets a few tries: a single 503 from Google
      // must not push the bot onto a model that invents words.
      await tryPing(model, model === preferred ? 3 : 1)
      return model
    } catch (err) {
      lastErr = err
    }
  }
  throw lastErr || new Error('no_usable_gemini_model')
}
