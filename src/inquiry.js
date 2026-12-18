// Decides whether a customer message is a real service enquiry.
// The model also sets is_lead, but a greeting or random chatter must never
// wake the owner up, so the flag is confirmed here before any lead is stored or
// any owner notification goes out.

import { config } from './config.js'

const TOPIC = [
  /موقع|مواقع|مشروع|مشاريع|برمج|تطبيق|ابليكيشن|أبليكيشن|متجر|تصميم|استضاف|دومين|حماي|سيو|سوشيال|تسويق|نظام|بوت|سيرفر|قاعدة بيانات|واجهة|لاندنج|خدمة|خدمات/,
  /\b(website|web site|site|web|app|application|store|shop|design|hosting|domain|security|secure|protect|protection|ddos|seo|marketing|landing|system|bot|software|backend|database|server|api|dashboard|platform|ecommerce|e-commerce|service|services)\b/
]

const PRICE = [
  /سعر|أسعار|اسعار|بكام|تكلفة|تكلفه|ميزانية|ميزانيه|فلوس|جنيه|دولار|عرض سعر/,
  /\b(price|pricing|cost|costs|budget|quote|rate|fees?|how much|usd|egp)\b/
]

const HANDOVER = [
  /أكلم|اكلم|كلمني|أتكلم|اتكلم|اتواصل|أتواصل/,
  /\b(human|real person|agent|representative|talk to|speak to)\b/
]

// The owner's own name counts as a handover word, so "I want to talk to <owner>"
// works without hardcoding anyone's name in this file.
function ownerWords() {
  const name = String(config.ownerName || '').trim().toLowerCase()
  if (!name || name === 'the owner') return []
  return name.split(/\s+/).filter((w) => w.length > 2)
}

export function looksLikeInquiry(raw) {
  const text = String(raw || '')
    .toLowerCase()
    .replace(/[\u064B-\u0652\u0640]/g, '')
    .trim()
  if (text.replace(/[^\p{L}\p{N}]/gu, '').length < 3) return false
  if ([...TOPIC, ...PRICE, ...HANDOVER].some((re) => re.test(text))) return true
  return ownerWords().some((w) => text.includes(w))
}
