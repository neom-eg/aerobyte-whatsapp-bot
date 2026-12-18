// Editable bot settings, changeable from the dashboard without touching code.
// Everything the bot is allowed to say about the business lives here.

export const DEFAULT_SETTINGS = {
  botEnabled: true,
  // Example content, from the deployment these files come from. Replace it.
  brand: 'AeroByte',
  facts: `- AeroByte builds full-stack websites, custom programs and tools.
- Services: DDoS protection, and database hardening (caching, indexes and other load-reducing systems so a database holds up under heavy request load).
- Pitch: the client brings the idea, AeroByte handles the rest.
- Website: https://example.com`,
  prices: `Prices depend on the project. The owner agrees the final price with the client himself.`,
  extraRules: '',
  updatedAt: null
}

const LIMITS = { brand: 80, facts: 4000, prices: 2000, extraRules: 4000 }

export function sanitizeSettings(input, current = DEFAULT_SETTINGS) {
  const out = { ...current }
  for (const k of Object.keys(LIMITS)) {
    if (typeof input?.[k] === 'string') out[k] = input[k].slice(0, LIMITS[k])
  }
  if (typeof input?.botEnabled === 'boolean') out.botEnabled = input.botEnabled
  out.updatedAt = new Date().toISOString()
  return out
}

export function normalizeLoadedSettings(raw) {
  const out = { ...DEFAULT_SETTINGS }
  if (!raw || typeof raw !== 'object') return out
  for (const k of Object.keys(LIMITS)) {
    if (typeof raw[k] === 'string' && raw[k].trim()) out[k] = raw[k].slice(0, LIMITS[k])
  }
  if (typeof raw.botEnabled === 'boolean') out.botEnabled = raw.botEnabled
  out.updatedAt = raw.updatedAt || null
  return out
}
