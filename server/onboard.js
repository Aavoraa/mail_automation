// Company questionnaire (shown before login on the main PC, once; the owner can run it again from Settings).
// It asks about the company, what it sells and which leads it wants, then the AI asks a few follow-up questions that fit
// that business, and turns all answers into the app's setup: offer, targets, daily leads and the dashboard type
// (sales = products: deals and order value; booking = services: bookings; consult = leads -> calls -> qualified clients).
const ai = require('./ai');
const store = require('./store');
const config = require('./config');
const MOCK = process.env.AAVORAA_MOCK === '1';
const str = (v, n = 600) => String(v == null ? '' : v).replace(/\s+\n/g, '\n').trim().slice(0, n);

// answers already known (an app that was set up before the questionnaire existed)
async function prefill() {
  const c = config.get();
  if (c.onboarding && c.onboarding.answers) return { ...c.onboarding.answers };
  if (!config.isConfigured()) return {};
  const s = await store.settings().catch(() => ({}));
  return { company: s.COMPANY || '', website: s.WEBSITE || '', tagline: s.TAGLINE || '', senderName: s.SENDER_NAME || '', senderTitle: s.SENDER_TITLE || '', about: s.COMPANY_DESCRIPTION || '', base: s.COMPANY_ADDRESS || '', offerType: s.OFFER_TYPE || 'service', market: 'B2B',
    sells: s.SERVICES || '', details: s.OFFER_DETAILS || '', howBuy: '', priceRange: '', ideal: s.IDEAL_CUSTOMER || '', industries: s.INDUSTRIES || '', locations: s.CITIES || '', size: 'any',
    leadsPerDay: s.LEADS_PER_DAY || '200', channels: ['Email', 'LinkedIn', 'WhatsApp'], bookingLink: s.BOOKING_LINK || '',
    industry: s.BUSINESS_INDUSTRY || '', bizEmail: s.BUSINESS_EMAIL || '', bizPhone: s.BUSINESS_PHONE || '', bizLinkedin: s.BUSINESS_LINKEDIN || '', bizInstagram: s.BUSINESS_INSTAGRAM || '', bizFacebook: s.BUSINESS_FACEBOOK || '',
    titles: s.TARGET_TITLES || 'Founder, CEO, Owner, Managing Director', rules: (() => { try { return JSON.parse(s.QUAL_RULES || '{}'); } catch (e) { return {}; } })(), onlyQualified: s.PITCH_ONLY_QUALIFIED || 'no',
    sources: String(s.LEAD_SOURCES || 'maps,websearch,website,linkedin').split(','), pitchMode: s.PITCH_MODE || 'auto', language: s.EMAIL_LANGUAGE || 'auto', tone: s.TONE || 'Warm & friendly', format: s.PITCH_FORMAT || 'short',
    fu1: s.FOLLOWUP_1_DAYS || '3', fu2: s.FOLLOWUP_2_DAYS || '7', maxFollowups: s.MAX_FOLLOWUPS || '2' };
}

const BASIC = {
  product: [['Which products sell best, and what is their price range?', 'e.g. 3 bestsellers, Rs 200-1,500'], ['Do you sell wholesale, retail or both? Any minimum order?', 'e.g. wholesale from 500 units'], ['Which areas do you deliver to, and how fast?', 'e.g. all of South India in 3 days'], ['What makes your product better than others?', 'quality, price, certification, warranty...'], ['Can you offer a free sample, demo or launch discount?', 'the AI offers it as the next step']],
  service: [['Which services do customers book most, and at what price?', 'e.g. website Rs 25,000, SEO Rs 15,000 / month'], ['Do customers come to you, or do you go to them? Which areas?', 'e.g. online for all of India, on-site in Chennai'], ['How do customers book: online link, phone or WhatsApp?', 'paste your booking link if you have one'], ['How soon can a new customer get started or get an appointment?', 'e.g. within 48 hours'], ['What results can you honestly promise?', 'no made-up numbers: the AI only uses true facts']],
};
function fallbackQuestions(a) {
  const t = a.offerType === 'product' ? BASIC.product : a.offerType === 'both' ? [...BASIC.product.slice(0, 3), ...BASIC.service.slice(0, 2)] : BASIC.service;
  return t.map(([q, hint]) => ({ q, hint }));
}
async function questions(a, s) {
  if (!MOCK && ai.canUse && ai.canUse('reply')) {
    try {
      const r = await ai.gemini(`You are setting up a lead generation and sales outreach app for a company. Their answers so far:
${JSON.stringify(a).slice(0, 2500)}
Ask exactly 5 short, specific follow-up questions that this kind of business must answer so the app can (1) find the RIGHT customers and (2) pitch them well by email, LinkedIn and WhatsApp. Make them fit THIS business (${a.offerType === 'product' ? 'it sells products: think price, order size, delivery, samples, stockists' : a.offerType === 'both' ? 'products and services' : 'it sells services: think bookings, service area, timing, price, proof'}). Do not repeat what they already answered. Plain, friendly English.
Return ONLY JSON: {"questions": [{"q": "question", "hint": "short example answer"}]}`, (s && s.GEMINI_MODEL) || 'auto', { priority: 'reply', fast: true });
      const list = (r && Array.isArray(r.questions) ? r.questions : []).filter(x => x && x.q).slice(0, 6).map(x => ({ q: str(x.q, 200), hint: str(x.hint, 160) }));
      if (list.length >= 3) return { questions: list, ai: true };
    } catch (e) {}
  }
  return { questions: fallbackQuestions(a), ai: false };
}

// a setup built without the AI (always works)
function basicPlan(a) {
  const mode = a.offerType === 'product' ? 'sales' : a.offerType === 'both' ? (/(book|appointment|slot|visit)/i.test(a.howBuy || '') ? 'booking' : 'sales') : 'booking';
  return { company_description: a.about, offer_type: a.offerType || 'service', what_we_sell: a.sells, details: [a.details, a.priceRange ? 'Price range: ' + a.priceRange : ''].filter(Boolean).join('; '),
    ideal_customer: a.ideal, industries: a.industries || a.ideal, cities: a.locations, cta: mode === 'booking' ? (a.bookingLink ? 'booking a slot online' : 'a short call to book') : 'a free sample or a quick quote',
    app_mode: mode, leads_per_day: Number(a.leadsPerDay) || 200, quality_score: 7, notes: '' };
}
async function plan(a, extra, s) {
  let p = basicPlan(a);
  if (!MOCK && ai.canUse && ai.canUse('reply')) {
    try {
      const r = await ai.gemini(`You are setting up a lead generation app for this company. Their questionnaire:
${JSON.stringify({ ...a, followUp: extra }).slice(0, 5000)}
Build their setup. Use ONLY facts they gave (never invent prices, numbers or clients).
- industries: ALWAYS build a new list (ignore any old list in the answers if it does not fit this offer): 8-15 short search words for the kinds of businesses/organisations that would BUY this (used on Google Maps and LinkedIn), comma separated. For B2C offers, use the local businesses through which their buyers can be reached (e.g. shops, clinics, schools, gyms) if direct consumers cannot be searched.
- cities: the cities/regions to search, comma separated (from their locations).
- app_mode: "sales" for product selling (deals, orders), "booking" for services that customers book, "consult" for high-value B2B services sold after a call.
Return ONLY JSON: {"company_description": "one line: what the company is", "offer_type": "product|service|both", "what_we_sell": "one line list", "details": "key true benefits and facts, ; separated", "ideal_customer": "who buys", "industries": "...", "cities": "...", "cta": "the low-pressure next step to offer in every pitch", "app_mode": "sales|booking|consult", "leads_per_day": number, "notes": "one or two tips for this company's outreach"}`, (s && s.GEMINI_MODEL) || 'auto', { priority: 'reply' });
      if (r && r.what_we_sell && r.industries) p = { ...p, ...Object.fromEntries(Object.entries(r).filter(([, v]) => v !== '' && v != null)) };
    } catch (e) {}
  }
  if (!['sales', 'booking', 'consult'].includes(p.app_mode)) p.app_mode = basicPlan(a).app_mode;
  if (!['product', 'service', 'both'].includes(p.offer_type)) p.offer_type = a.offerType || 'service';
  p.leads_per_day = Math.max(0, Math.min(2000, Number(p.leads_per_day) || 200));
  return p;
}
// what is saved in Settings
function toSettings(p, a) {
  const out = { COMPANY: str(a.company, 80), WEBSITE: str(a.website, 120), COMPANY_DESCRIPTION: str(p.company_description, 200), OFFER_TYPE: p.offer_type, SERVICES: str(p.what_we_sell), OFFER_DETAILS: str(p.details, 1500),
    IDEAL_CUSTOMER: str(p.ideal_customer, 300), INDUSTRIES: str(p.industries, 1500), CITIES: str(p.cities, 1500), CTA: str(p.cta, 200), APP_MODE: p.app_mode, LEADS_PER_DAY: String(p.leads_per_day) };
  if (a.base) out.COMPANY_ADDRESS = str(a.base, 200);
  out.TAGLINE = str(a.tagline, 120); // empty is allowed (another company has its own or none)
  if (a.senderName) out.SENDER_NAME = str(a.senderName, 60);
  if (a.senderTitle) out.SENDER_TITLE = str(a.senderTitle, 80);
  if (a.bookingLink) out.BOOKING_LINK = str(a.bookingLink, 300);
  // business details, targets, qualification rules, sources and pitching preferences
  const map = { industry: 'BUSINESS_INDUSTRY', bizEmail: 'BUSINESS_EMAIL', bizPhone: 'BUSINESS_PHONE', bizLinkedin: 'BUSINESS_LINKEDIN', bizInstagram: 'BUSINESS_INSTAGRAM', bizFacebook: 'BUSINESS_FACEBOOK', titles: 'TARGET_TITLES', size: 'TARGET_COMPANY_SIZE', language: 'EMAIL_LANGUAGE', tone: 'TONE', format: 'PITCH_FORMAT' };
  for (const [k, v] of Object.entries(map)) if (a[k] !== undefined && String(a[k]).trim()) out[v] = str(a[k], 400);
  if (a.rules && typeof a.rules === 'object') out.QUAL_RULES = JSON.stringify(Object.fromEntries(Object.entries(a.rules).filter(([k]) => ['email', 'website', 'phone', 'industry', 'location', 'decisionMaker', 'active', 'minFit'].includes(k))));
  if (a.onlyQualified) out.PITCH_ONLY_QUALIFIED = a.onlyQualified === 'yes' ? 'yes' : 'no';
  if (Array.isArray(a.sources) && a.sources.length) out.LEAD_SOURCES = a.sources.filter(x => ['maps', 'websearch', 'website', 'linkedin'].includes(x)).join(',');
  if (['auto', 'approve', 'draft', 'generate'].includes(a.pitchMode)) out.PITCH_MODE = a.pitchMode;
  if (Number(a.fu1) > 0) out.FOLLOWUP_1_DAYS = String(Math.round(Number(a.fu1)));
  if (Number(a.fu2) > 0) out.FOLLOWUP_2_DAYS = String(Math.max(Number(a.fu2), Number(a.fu1 || 0) + 1));
  if (['0', '1', '2'].includes(String(a.maxFollowups))) out.MAX_FOLLOWUPS = String(a.maxFollowups);
  for (const k of Object.keys(out)) if (out[k] === '' && !['COMPANY_DESCRIPTION', 'TAGLINE'].includes(k)) delete out[k];
  return out;
}
async function finish(a, extra, p) {
  const set = toSettings(p, a);
  config.set({ onboarded: true, onboarding: { answers: a, followUp: extra, plan: p, at: new Date().toISOString() }, onboardPending: set });
  return { saved: await apply(), settings: set };
}
// settings are written when the storage is ready (right away, or after the first-time setup connects it)
async function apply() {
  const c = config.get();
  if (!c.onboardPending || !config.isConfigured()) return false;
  try { await store.saveSettings(c.onboardPending); config.set({ onboardPending: null }); return true; } catch (e) { return false; }
}
// "Analyze my website": the AI reads the company's own website and fills the questionnaire (the owner checks it)
async function analyzeSite(url, s) {
  const web = require('./web');
  url = String(url || '').trim(); if (!url) throw new Error('Type your website first.');
  if (!/^https?:\/\//i.test(url)) url = 'https://' + url;
  const site = MOCK ? { html: '<title>GreenCup</title> eco paper cups for cafes, Chennai. hello@greencup.test +91 90000 00000', contactHtml: '', emails: ['hello@greencup.test'] } : await web.findEmails(url);
  const text = web.strip(String(site.html || '') + ' ' + String(site.contactHtml || '')).slice(0, 9000);
  if (text.length < 40) throw new Error('Could not read that website (it may block robots or need JavaScript). Fill the answers yourself.');
  const phone = (text.match(/\+?\d[\d\s().-]{8,16}\d/) || [''])[0];
  const r = MOCK ? { name: 'GreenCup', industry: 'Packaging manufacturing', about: 'Eco-friendly paper cups', offer_type: 'product', products: 'paper cups', services: '', audience: 'cafes', location: 'Chennai', usp: 'compostable', value: 'eco cups at low cost' }
    : await ai.gemini(`Read this company's own website text and describe the company. Use ONLY what the text says; leave a field empty when it is not clear.\nWebsite: ${url}\nText: [[[${text}]]]\nReturn ONLY JSON: {"name": "", "industry": "", "about": "one line: what the company does", "offer_type": "product|service|both", "products": "comma list", "services": "comma list", "audience": "who their customers are", "location": "city, country", "usp": "what makes them different", "value": "their main value for customers"}`, (s && s.GEMINI_MODEL) || 'auto', { priority: 'reply' });
  if (!r) throw new Error('The AI did not answer. Try again in a minute, or fill the answers yourself.');
  return { company: r.name || '', industry: r.industry || '', about: r.about || '', offerType: ['product', 'service', 'both'].includes(r.offer_type) ? r.offer_type : '', sells: [r.products, r.services].filter(Boolean).join(', '),
    ideal: r.audience || '', base: r.location || '', details: [r.usp, r.value].filter(Boolean).join('; '), bizEmail: (site.emails || [])[0] || '', bizPhone: phone.trim(), website: url.replace(/^https?:\/\//, '').replace(/\/$/, '') };
}
// a brochure / company profile (PDF): products, facts and customers for the pitch
async function readBrochure(b64, mime) {
  const r = await ai.readDocument(b64, mime || 'application/pdf', 'This is a company brochure or profile. Extract ONLY what it says. Return ONLY JSON: {"products": "comma list of products and/or services", "details": "key facts, benefits, prices, certifications, ; separated", "audience": "who they sell to"}');
  return { sells: str(r.products, 600), details: str(r.details, 1500), ideal: str(r.audience, 300) };
}
module.exports = { analyzeSite, readBrochure, prefill, questions, plan, finish, apply, basicPlan, toSettings };
