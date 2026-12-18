// Abuse guard.
//
// The rule: junk must never become a lead or wake the owner up, and an insult is
// not a service enquiry. But going silent on a troll reads as broken, so an
// insult gets one short, sharp, dismissive line in the customer's own language
// and then the conversation carries on normally. Never a lecture, never a
// threat, never a slur, nothing that would embarrass the company in public.

const INSULT_AR = [
  'كسمك', 'كسك', 'كسم', 'شرموط', 'شرموطه', 'عرص', 'خول', 'قحبه', 'قحبة',
  'طيز', 'لبوه', 'لبوة', 'عاهر', 'عاهره', 'عاهرة', 'غبي', 'حمار', 'خره',
  'زباله', 'حقير', 'تافه'
]

const HARASS_AR = [
  'انيكك', 'نيكك', 'انيك', 'نياك', 'متناك', 'ناكك', 'زبك', 'منيوك', 'منيوكه',
  'سكس', 'سيكس', 'نودز'
]

// "جنس" only counts as its own word, so nationality and similar words pass.
const HARASS_AR_WORD = /(^|\s)جنس(ي|ية)?(\s|$)/

const INSULT_EN = [
  'fuck', 'fucking', 'fucked', 'shit', 'bitch', 'bastard', 'cunt', 'dick',
  'asshole', 'idiot', 'stupid', 'moron', 'loser', 'trash'
]

const HARASS_EN = ['pussy', 'whore', 'slut', 'motherfucker', 'screw you', 'sleep with', 'nude', 'nudes', 'naked', 'sexting', 'horny', 'send pics', 'send nudes']

// Arabic glues prefixes and suffixes onto the stem (يا كسمك، وكسمك، كسمكم), so
// the stems are matched anywhere. Latin words are whole-word matched so
// "classic", "assess" and "shift" never trip it.
const AR_INSULT_RE = new RegExp(INSULT_AR.join('|'))
const AR_HARASS_RE = new RegExp(HARASS_AR.join('|'))
const EN_INSULT_RE = new RegExp(`\\b(${INSULT_EN.join('|')})\\b`, 'i')
const EN_HARASS_RE = new RegExp(`\\b(${HARASS_EN.join('|')})\\b`, 'i')

export function normalizeArabic(raw) {
  return String(raw || '')
    .toLowerCase()
    .replace(/[\u064B-\u0652\u0640]/g, '')
    .replace(/[أإآ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

export function abuseKind(raw) {
  const text = normalizeArabic(raw)
  if (!text) return null
  if (AR_HARASS_RE.test(text) || EN_HARASS_RE.test(text) || HARASS_AR_WORD.test(text)) return 'harass'
  if (AR_INSULT_RE.test(text) || EN_INSULT_RE.test(text)) return 'insult'
  return null
}

export function looksAbusive(raw) {
  return abuseKind(raw) !== null
}

export function isArabic(raw) {
  return /[\u0600-\u06FF]/.test(String(raw || ''))
}

// Short and dismissive. Nothing here insults the person, threatens them, or
// would look bad screenshotted out of context.
const COMEBACK = {
  insult: {
    ar: [
      'واضح إن الشتيمة أسهل حاجة عندك. لو عندك شغل حقيقي، أنا هنا.',
      'الشتيمة دي مش هتعمل موقع ولا هتدفع فاتورة. عندك طلب؟',
      'شكلك فتحت يومك على الغلط. روق وابعت اللي محتاجه.',
      'خدت اللقطة. أنا بتكلم في مواقع وبرامج، مش في الشتايم.',
      'لو الكلام ده كل اللي عندك، مفيش حاجة أقدر أساعدك بيها. لو عندك مشروع، قوله.'
    ],
    en: [
      'That is a lot of feeling for someone with no brief. What do you need?',
      'You came to win an argument I am not in. Got a project or not?',
      'I have had scarier feedback from a broken link.',
      'Big energy, no project. Try again with a question.',
      'Noted, filed, ignored. Ready to talk about actual work?'
    ]
  },
  harass: {
    ar: [
      'لا، ومش هينفع. أنا هنا للشغل بس.',
      'ده مش هيكمل. عندك شغل ولا لأ؟',
      'الموضوع ده مقفول. لو محتاج خدمة من ايروبايت أنا موجود.'
    ],
    en: [
      'No. I am here for work only.',
      'That is not happening. Got a project or not?',
      'That subject is closed. Need something built?'
    ]
  }
}

// Rotate rather than repeat the same line back to back on the same chat.
const lastUsed = new Map()

export function comebackFor(raw, kind = abuseKind(raw)) {
  const k = kind === 'harass' ? 'harass' : 'insult'
  const lang = isArabic(raw) ? 'ar' : 'en'
  const pool = COMEBACK[k][lang]
  const key = `${lang}:${k}`
  const prev = lastUsed.get(key)
  let idx = Math.floor(Math.random() * pool.length)
  if (pool.length > 1 && idx === prev) idx = (idx + 1) % pool.length
  lastUsed.set(key, idx)
  return pool[idx]
}

export const ABUSE_REPLY = COMEBACK.insult.ar[0]
