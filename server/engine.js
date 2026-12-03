// The agent: scheduled jobs that find, pitch, follow up, read replies and qualify.
const store = require('./store');
const config = require('./config');
const mail = require('./mail');
const web = require('./web');
const ai = require('./ai');
const { gemini, P, clean, fill, leadVars, aiUnavailable } = ai;
const meter = require('./usage');

// ---------------------------------------------------------------- helpers
const today = () => new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);
const istHour = () => new Date(Date.now() + 5.5 * 3600e3).getUTCHours();
const istMinutes = () => { const d = new Date(Date.now() + 5.5 * 3600e3); return d.getUTCHours() * 60 + d.getUTCMinutes(); };
const toISO = v => { const s = String(v || '').trim(); let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/); if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`; m = s.match(/^(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{4})$/); return m ? `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}` : ''; };
const days = (a, b) => { const x = new Date(toISO(a)), y = new Date(toISO(b)); return (isNaN(x) || isNaN(y)) ? 0 : Math.floor((y - x) / 86400000); };
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---- the lead's own working hours: emails land when they are at their desk (more opens, more replies)
const TZ = [
  [/india|^in$|bharat/, 'Asia/Kolkata'], [/united states|^usa?$|america/, 'America/Chicago'], [/united kingdom|^uk$|england|scotland|wales|britain|northern ireland/, 'Europe/London'],
  [/ireland/, 'Europe/Dublin'], [/canada/, 'America/Toronto'], [/australia/, 'Australia/Sydney'], [/new zealand/, 'Pacific/Auckland'], [/united arab emirates|^uae$|dubai|abu dhabi|sharjah/, 'Asia/Dubai'],
  [/saudi|ksa/, 'Asia/Riyadh'], [/qatar/, 'Asia/Qatar'], [/kuwait/, 'Asia/Kuwait'], [/oman/, 'Asia/Muscat'], [/bahrain/, 'Asia/Bahrain'], [/singapore/, 'Asia/Singapore'], [/malaysia/, 'Asia/Kuala_Lumpur'],
  [/sri lanka/, 'Asia/Colombo'], [/nepal/, 'Asia/Kathmandu'], [/bangladesh/, 'Asia/Dhaka'], [/pakistan/, 'Asia/Karachi'], [/philippines/, 'Asia/Manila'], [/indonesia/, 'Asia/Jakarta'], [/thailand/, 'Asia/Bangkok'],
  [/vietnam/, 'Asia/Ho_Chi_Minh'], [/hong kong/, 'Asia/Hong_Kong'], [/japan/, 'Asia/Tokyo'], [/china/, 'Asia/Shanghai'], [/korea/, 'Asia/Seoul'], [/south africa/, 'Africa/Johannesburg'], [/nigeria/, 'Africa/Lagos'],
  [/kenya/, 'Africa/Nairobi'], [/egypt/, 'Africa/Cairo'], [/germany|deutschland/, 'Europe/Berlin'], [/france/, 'Europe/Paris'], [/spain/, 'Europe/Madrid'], [/italy/, 'Europe/Rome'], [/netherlands|holland/, 'Europe/Amsterdam'],
  [/belgium/, 'Europe/Brussels'], [/switzerland/, 'Europe/Zurich'], [/austria/, 'Europe/Vienna'], [/sweden/, 'Europe/Stockholm'], [/norway/, 'Europe/Oslo'], [/denmark/, 'Europe/Copenhagen'], [/finland/, 'Europe/Helsinki'],
  [/poland/, 'Europe/Warsaw'], [/portugal/, 'Europe/Lisbon'], [/greece/, 'Europe/Athens'], [/turkey|türkiye/, 'Europe/Istanbul'], [/brazil/, 'America/Sao_Paulo'], [/mexico/, 'America/Mexico_City'], [/argentina/, 'America/Argentina/Buenos_Aires'],
];
// big countries: the city says which side (a US lead in California is 2 hours behind Chicago)
const CITY_TZ = [
  [/los angeles|san francisco|san diego|san jose|seattle|portland|las vegas|sacramento|california|washington state|oregon|nevada/, 'America/Los_Angeles'], [/denver|phoenix|salt lake|colorado|arizona|utah/, 'America/Denver'],
  [/new york|boston|miami|atlanta|philadelphia|washington|orlando|tampa|charlotte|detroit|baltimore|pittsburgh|new jersey|florida|georgia|massachusetts|ohio|michigan/, 'America/New_York'],
  [/vancouver|british columbia/, 'America/Vancouver'], [/calgary|edmonton|alberta/, 'America/Edmonton'], [/perth/, 'Australia/Perth'], [/brisbane|queensland/, 'Australia/Brisbane'], [/adelaide/, 'Australia/Adelaide'],
];
function leadZone(lead) {
  const c = String(lead.Country || '').toLowerCase().trim(), city = String(lead.City || '').toLowerCase();
  if (!c && !city) return '';
  if (/united states|^usa?$|america|canada|australia/.test(c) || !c) { const z = CITY_TZ.find(([re]) => re.test(city)); if (z) return z[1]; }
  const z = TZ.find(([re]) => re.test(c)); return z ? z[1] : '';
}
// { hour, day (0 Sunday), zone } at the lead's place; India time when the place is unknown
function leadClock(lead, now = new Date()) {
  const zone = leadZone(lead) || 'Asia/Kolkata';
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: zone, hour: 'numeric', hourCycle: 'h23', weekday: 'short' }).formatToParts(now).map(x => [x.type, x.value]));
  return { hour: Number(p.hour) % 24, day: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(p.weekday), zone };
}
// true when it is a working day and inside LEAD_HOURS where the lead is (India works Saturdays; most other countries do not)
function leadAtWork(s, lead, now) {
  const [a, b] = String(s.LEAD_HOURS || '9-18').split('-').map(Number);
  const k = leadClock(lead, now);
  if (k.day === 0 || (k.day === 6 && !/Kolkata|Dubai|Riyadh|Qatar|Kuwait|Muscat|Bahrain|Karachi|Dhaka|Colombo|Kathmandu/.test(k.zone))) return false;
  return isNaN(a) || isNaN(b) ? true : k.hour >= a && k.hour < b;
}
const localTime = s => String(s.SEND_LOCAL_TIME || 'yes').toLowerCase() !== 'no';

// ---- subject-line testing: three styles take turns; once each has enough sends, the one with most real replies is used most
const SUBJECT_STYLES = {
  question: 'Subject: a short, curious question about their business (3-6 words, mostly lowercase, ends with "?"), no clickbait.',
  result: 'Subject: 2-5 words naming one concrete result they could get (e.g. "more bookings from google"), mostly lowercase, no clickbait.',
  name: 'Subject: 2-5 words that include their business name, mostly lowercase, personal, like a note from a person.',
};
const styleOf = r => { const m = String(r['Template Used'] || '').match(/· (\w+) subject$/); return m && SUBJECT_STYLES[m[1]] ? m[1] : ''; };
const realReply = r => !!r['Last Reply On'] && !['bounce', 'out_of_office', 'automatic'].includes(String(r['Reply Category'] || '').toLowerCase()) && r.Status !== 'Bounced';
function subjectStats(rows) {
  const since = new Date(Date.now() - 90 * 86400e3).toISOString().slice(0, 10), out = {};
  for (const k of Object.keys(SUBJECT_STYLES)) out[k] = { sent: 0, replied: 0 };
  for (const r of rows) { const k = styleOf(r); if (!k || String(r['Pitched On'] || '') < since) continue; out[k].sent++; if (realReply(r)) out[k].replied++; }
  return out;
}
const MIN_TEST = 40; // sends per style before the app trusts the numbers
function pickSubjectStyle(rows) {
  const st = subjectStats(rows), keys = Object.keys(st);
  const young = keys.filter(k => st[k].sent < MIN_TEST);
  if (young.length) return young.sort((a, b) => st[a].sent - st[b].sent)[0]; // still testing: the least-tried style goes next
  const rate = k => (st[k].replied + 1) / (st[k].sent + 2);
  const best = keys.sort((a, b) => rate(b) - rate(a))[0];
  return Math.random() < 0.8 ? best : pick(keys); // 80% the winner, 20% keeps testing (what works can change)
}
const newId = p => p + Date.now().toString(36).toUpperCase() + Math.random().toString(36).slice(2, 6).toUpperCase();
const list = s => String(s || '').split(',').map(x => x.trim()).filter(Boolean);
const pick = a => a[Math.floor(Math.random() * a.length)];
const yes = v => ['yes', 'on', 'true', '1'].includes(String(v || '').toLowerCase());
const validEmail = e => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(e || '').trim());
const signature = s => ['Warm regards,', s.SENDER_NAME, [s.SENDER_TITLE, s.COMPANY].filter(Boolean).join(' | '), s.SENDER_LINKEDIN ? 'LinkedIn: ' + s.SENDER_LINKEDIN : '', [s.WEBSITE, s.BUSINESS_PHONE, s.COMPANY_ADDRESS].filter(Boolean).join(' | ')].filter(Boolean).join('\n');
// Settings as seen by one inbox: each inbox can have its own sender (name, title, LinkedIn) for the email text, signature and From name
// the settings for one lead from one inbox: the lead's business profile + that inbox's sender
const forLead = (s, lead, user) => as(ai.withProfile(s, lead), user);
function as(s, user) {
  const a = mail.accounts().find(x => x.user === String(user || '').toLowerCase());
  if (!a || !(a.senderName || a.senderLinkedIn || a.senderTitle)) return s;
  return { ...s, SENDER_NAME: a.senderName || s.SENDER_NAME, SENDER_TITLE: a.senderTitle || s.SENDER_TITLE, SENDER_LINKEDIN: a.senderLinkedIn || (a.senderName ? '' : s.SENDER_LINKEDIN) };
}
const senderName = s => `${s.SENDER_NAME} | ${s.COMPANY}`;

function dailyLimit(s) {
  const start = toISO(s.START_DATE) || today();
  const weeks = Math.max(0, Math.floor(days(start, today()) / 7));
  const max = Math.min(500, Number(s.DAILY_MAX_LIMIT || 50)); // 500 a day is Gmail's own limit
  // warm-up off: the full daily maximum from day one
  if (String(s.EMAIL_WARMUP || 'yes').toLowerCase() === 'no') return { started: days(start, today()) >= 0, limit: max };
  return { started: days(start, today()) >= 0, limit: Math.min(max, Number(s.DAILY_START_LIMIT || 20) + weeks * Number(s.WEEKLY_INCREASE || 10)) };
}
function sentOn(rows, d) { return rows.filter(r => [r['Pitched On'], r['Follow-up 1 On'], r['Follow-up 2 On']].map(String).includes(d)).length; }

// ---------------------------------------------------------------- state + log
const state = Object.assign({ lastRun: {}, lastResult: {}, seen: [], reportDay: '', tries: {}, firstSeen: {} }, config.loadState());
state.tries = state.tries || {}; state.firstSeen = state.firstSeen || {}; state.rechecked = state.rechecked || {};
const running = {};
const logs = [];
function log(job, msg, level = 'info') {
  logs.unshift({ at: new Date().toISOString(), job, msg, level });
  if (logs.length > 400) logs.pop();
  if (level === 'error') console.error(`[${job}] ${msg}`); else console.log(`[${job}] ${msg}`);
}
const persist = () => { state.seen = state.seen.slice(-3000); config.saveState(state); };

// ---------------------------------------------------------------- alarms: problems the team must see at once
// (email not delivered / address not found, an inbox stopped working, a reply that could not be sent, AI out ...)
// They pop up with an alarm sound and a red badge on the Dashboard.
state.alarms = state.alarms || []; state.inboxHealth = state.inboxHealth || {};
function alarm(kind, title, text) {
  const id = 'A' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
  state.alarms.unshift({ id, at: new Date().toISOString(), kind, title: String(title).slice(0, 160), text: String(text || '').slice(0, 600) });
  state.alarms = state.alarms.slice(0, 200); persist();
  log('alarm', title + (text ? ' - ' + text : ''), 'warn');
}
// An inbox with a problem is paused and the others take over its emails.
function pauseInbox(user, hours, reason) {
  const h = state.inboxHealth[user] = state.inboxHealth[user] || {};
  h.pausedUntil = Date.now() + hours * 3600e3; h.lastPauseEnd = h.pausedUntil; h.reason = reason; h.fails = 0; persist();
  alarm('inbox', `Inbox paused: ${user}`, `${reason}. Paused for ${hours} hours; the other inboxes send its emails meanwhile.`);
}
const inboxOff = user => mail.accounts().some(a => a.user === user && a.off);
const inboxPaused = user => inboxOff(user) || ((state.inboxHealth[user] || {}).pausedUntil || 0) > Date.now();
// the agent's own emails (team alerts, daily report) go from an inbox that works, not the main one if it is paused or off
const workingInbox = () => (mail.accounts().find(a => !inboxPaused(a.user)) || mail.accounts()[0] || {}).user;
function sendProblem(user, err) {
  const m = String(err && err.message || err);
  if (/535|invalid login|username and password not accepted|authentication|application-specific password/i.test(m)) return pauseInbox(user, 6, 'Gmail did not accept the login (App Password changed or removed)'), true;
  if (/5\.4\.5|daily user sending (quota|limit)|sending limit exceeded|too many (messages|recipients)|4\.7\.0|rate limit|temporarily (rejected|blocked)|421/i.test(m)) return pauseInbox(user, 24, 'Gmail sending limit reached'), true;
  if (/suspended|disabled|account.*(locked|blocked)/i.test(m)) return pauseInbox(user, 48, 'Gmail account blocked or suspended'), true;
  const h = state.inboxHealth[user] = state.inboxHealth[user] || {};
  h.fails = (h.fails || 0) + 1; h.lastError = m.slice(0, 200); persist();
  if (h.fails >= 3) return pauseInbox(user, 2, '3 sends failed in a row: ' + m.slice(0, 120)), true;
  return false;
}
function inboxHealth(s) {
  return mail.accounts().map(a => { const h = state.inboxHealth[a.user] || {}, p = !a.off && inboxPaused(a.user); return { user: a.user, main: a.main, off: !!a.off, paused: !!a.off || p, pausedUntil: p ? new Date(h.pausedUntil).toISOString() : '', reason: a.off ? 'Turned off' : p ? h.reason : '', limit: inboxLimit(s, a).limit, cooling: (h.coolUntil || 0) > Date.now() ? new Date(h.coolUntil).toISOString() : '' }; });
}
ai.setProblemHandler((title, text) => { if (!state.alarms.some(x => x.title === title && Date.now() - new Date(x.at).getTime() < 6 * 3600e3)) alarm('ai', title, text); });
function resumeInbox(user) { if (state.inboxHealth[user]) { state.inboxHealth[user].pausedUntil = 0; state.inboxHealth[user].fails = 0; persist(); } }

async function templates(stage) {
  const all = await store.read('Templates');
  return all.filter(t => t.Stage === stage && yes(t.Active) && String(t.Body || '').trim());
}

// ---------------------------------------------------------------- 01 find leads
// Without the AI, a simple score from what we can see: website problems we can help with, an email, a phone, ratings.
function heuristicFit(L) {
  const c = L.checks || {}; let s = 4;
  if (c.websiteLoaded === false) return 3;
  for (const bad of [!c.usesHttps, !c.hasMobileViewportTag, !c.hasMetaDescription, c.footerLooksOutdated, !c.hasGoogleAnalytics, !c.hasOnlineBooking, !c.hasStructuredData]) if (bad) s += 0.7;
  if (Number(L.reviews) >= 20) s += 0.5; if (Number(L.rating) && Number(L.rating) < 4) s += 0.5;
  return Math.min(10, Math.round(s));
}
// Need check: what this business is missing online, from facts we can see (no AI, so every lead gets it).
// Used when the company sells digital services (website, SEO, marketing, software...). Returns a 1-10 need score,
// the reasons (shown on the lead and used in the pitch) and the services that fix them.
const sellsDigital = s => /website|web |seo|marketing|software|app development|digital|branding|social media|e-?commerce/i.test(String(s.SERVICES || '') + ' ' + String(s.COMPANY_DESCRIPTION || ''));
const BOOKING_KINDS = /clinic|dental|dentist|salon|spa|beauty|gym|fitness|yoga|physio|restaurant|cafe|hotel|resort|veterin|tutor|coaching|training|consult|law|lawyer|repair|photograph|wedding|event|therap|doctor|hospital/i;
function needAudit(L, socials = {}) {
  const c = L.checks || {}, reasons = [], fixes = new Set(), reviews = Number(L.reviews || 0), rating = Number(L.rating || 0);
  let score = 2;
  if (c.websiteLoaded === false) return { score: 8, reasons: ['website does not load or is very thin'], need: 'A working, modern website (Website & App Development)' };
  const add = (cond, pts, why, fix) => { if (cond) { score += pts; reasons.push(why); if (fix) fixes.add(fix); } };
  add(!c.hasMobileViewportTag, 1.6, 'not mobile-friendly', 'Website & App Development');
  add(c.footerLooksOutdated, 1.4, `website looks outdated (last updated ${c.footerYear})`, 'Website & App Development');
  add(!c.usesHttps, 1.2, 'site is not secure (no HTTPS)', 'Website & App Development');
  add(!c.hasMetaDescription || !c.hasPageTitle, 1, 'weak Google search listing (no page description)', 'SEO & AI Search Visibility');
  add(!c.hasStructuredData, 0.5, 'not set up for Google / AI search (no business data)', 'SEO & AI Search Visibility');
  add(BOOKING_KINDS.test(String(L.category || '')) && !c.hasOnlineBooking, 1, 'no online booking or enquiry form', 'Workflow & booking automation');
  add(!c.hasGoogleAnalytics && !c.hasMetaPixel, 0.6, 'no visitor tracking or ads pixel', 'Digital Marketing');
  add(!(socials.instagram || socials.facebook || socials.x || socials.tiktok), 0.8, 'no social media links on the site', 'Digital Marketing');
  add(reviews > 0 && reviews < 20, 1, `few Google reviews (${reviews}), likely a new or small business`, 'Digital Marketing');
  add(rating && rating < 4, 0.5, `Google rating ${rating}`, 'Digital Marketing');
  // a polished, well-reviewed site: they probably do not need us
  if (c.hasMobileViewportTag && c.usesHttps && c.hasMetaDescription && (c.hasGoogleAnalytics || c.hasMetaPixel) && c.hasStructuredData && reviews >= 100) score -= 1.5;
  score = Math.max(1, Math.min(10, Math.round(score)));
  return { score, reasons, need: fixes.size ? [...fixes].join(', ') + ': ' + reasons.slice(0, 3).join('; ') : 'Looks well set up online; low need' };
}
function heuristicHave(L) {
  const c = L.checks || {}, have = [c.builtWith && c.builtWith !== 'Other/Custom' ? `${c.builtWith} website` : 'website'];
  have.push(c.hasMobileViewportTag ? 'mobile-friendly' : 'not mobile-friendly');
  if (!c.usesHttps) have.push('no HTTPS'); if (c.footerLooksOutdated) have.push(`last updated ${c.footerYear}`);
  have.push(c.hasOnlineBooking ? 'online booking' : 'no online booking'); if (c.hasWhatsAppButton) have.push('WhatsApp button');
  if (!c.hasGoogleAnalytics) have.push('no analytics'); if (L.rating) have.push(`rating ${L.rating} (${L.reviews || 0} reviews)`);
  return have.join(', ');
}
// Leads found today (all sources), for the daily target
async function foundToday() { const d = today(); return (await store.read('Raw Leads')).filter(r => String(r['Date Found']) === d && !/^Import/i.test(String(r.Source || ''))).length; }
// The finder runs every 30 minutes until LEADS_PER_DAY is reached (each run searches a new industry + city)
async function findToTarget(s, opts = {}) {
  if (!String(s.LEAD_SOURCES || 'maps').toLowerCase().includes('maps') && !opts.profile) return 'Map / directory search is switched off (Settings → Lead finding → Lead sources)';
  const target = Number(s.LEADS_PER_DAY ?? 200);
  if (!(target > 0)) return findLeads(s, opts);
  const have = await foundToday();
  if (have >= target && !opts.force) return `Daily target reached: ${have}/${target} leads found today`;
  const max = Math.min(Number(s.LEADS_PER_SEARCH || 25), Math.max(1, target - have));
  return (await findLeads(s, { ...opts, max })) + ` (today ${have}+ of ${target})`;
}
const apifyEmails = p => [...(p.emails || []), ...((p.contactDetails && p.contactDetails.emails) || []), p.email].filter(Boolean).map(e => String(e).toLowerCase().trim());
// Best email for a business: what Apify found, then the site itself (home, contact, about pages, hidden addresses), then info@domain
async function discoverEmail(s, website, domain, fromApify = []) {
  const site = await web.findEmails(website);
  const pool = [...new Set([...fromApify.filter(e => web.emailsFrom(e).length), ...site.emails])];
  if (pool.length) return { email: web.bestEmail(pool, domain), all: pool, how: fromApify.length ? 'found in the business listing' : 'website', html: site.html, contactHtml: site.contactHtml };
  if (yes(s.GUESS_EMAILS ?? 'no')) { const g = await web.guessEmail(domain); if (g) return { email: g, how: 'guessed (info@ of their domain, which accepts email)', html: site.html, contactHtml: site.contactHtml }; }
  return { email: '', how: '', html: site.html, contactHtml: site.contactHtml };
}

// ---- business profiles (Products & services page)
let profTurn = 0;
async function loadProfiles() { try { ai.setProfiles(await store.read('Profiles')); } catch (e) {} return ai.profiles(); }
// the profile to find leads for: the one asked for, else the active profiles in turn (none = the base Settings)
function nextProfile(id) {
  const all = ai.profiles(); if (id) return all.find(p => p['Profile ID'] === id) || null;
  const act = all.filter(p => yes(p.Active ?? 'yes')); if (!act.length) return null;
  return act[(profTurn++) % act.length];
}
async function findLeads(s, opts = {}) {
  const prof = opts.noProfile ? null : nextProfile(opts.profile);
  if (prof) { s = ai.overlay(s, prof); log('find', `For "${prof.Name}"`); }
  const industries = list(s.INDUSTRIES), cities = list(s.CITIES);
  if (!industries.length || !cities.length) throw new Error('Add industries and cities in Settings.');
  // the advisor steers the search toward the industries and cities that reply (state.focus); new ones still get tried
  const industry = opts.industry || weightedPick(industries, (state.focus || {}).industries), city = opts.city || weightedPick(cities, (state.focus || {}).cities);
  const max = Number(opts.max || s.LEADS_PER_SEARCH || 10);
  log('find', `Searching ${web.useApify() ? 'Google Maps (Apify)' : 'free map + web search'}: "${industry}" in ${city}`);
  const places = await web.mapsSearch(industry, city, max, yes(s.APIFY_CONTACTS ?? 'yes'));
  const existing = await store.read('Raw Leads');
  const seen = new Set();
  for (const r of existing) { const d = web.domainOf(r.Website); if (d) seen.add(d); if (r['Business Name']) seen.add('n:' + String(r['Business Name']).toLowerCase().trim()); }
  const skip = ['facebook.com', 'instagram.com', 'linkedin.com', 'wa.me', 'whatsapp.com', 'google.com', 'youtube.com', 'twitter.com', 'x.com', 'linktr.ee', 'business.site', 'tiktok.com'];
  const rows = [], skipped = { kind: 0, big: 0, fit: 0 };
  for (const p of places) {
    if (rows.length >= max) break;
    if (!p || !p.title || !p.website) continue;
    const d = web.domainOf(p.website);
    if (!d || skip.some(x => d === x || d.endsWith('.' + x))) continue;
    const nk = 'n:' + String(p.title).toLowerCase().trim();
    if (seen.has(d) || seen.has(nk)) continue;
    seen.add(d); seen.add(nk);
    // not the kind of business we want: a skipped category (e.g. competitors) or too big / established (many reviews)
    const kind = [p.categoryName, ...(p.categories || []), p.title].filter(Boolean).join(' | ').toLowerCase();
    const badKind = list(s.SKIP_CATEGORIES).find(k => kind.includes(k.toLowerCase()));
    if (badKind) { skipped.kind++; continue; }
    if (Number(s.MAX_REVIEWS) > 0 && Number(p.reviewsCount || 0) > Number(s.MAX_REVIEWS)) { skipped.big++; continue; }
    const website = String(p.website).startsWith('http') ? p.website : 'https://' + p.website;
    // emails Apify found on the site (contact enrichment) + our own search of the site + info@ fallback
    const found = await discoverEmail(s, website, d, apifyEmails(p));
    const html = found.html, contact = found.contactHtml;
    const emails = found.email ? [found.email] : [];
    const L = { name: p.title, category: p.categoryName || industry, city: p.city || city, country: p.countryCode || '', website, rating: p.totalScore ?? '', reviews: p.reviewsCount ?? '', checks: web.checkSite(website, html), siteText: web.strip(html).slice(0, 2500) };
    let a = null;
    // lead analysis is "nice to have": it only uses the AI when enough is left for emails and customer replies
    if (ai.canUse('low')) { try { a = await gemini(P.analyse(s, L), s.GEMINI_MODEL, { priority: 'low' }); if (a) meter.add('leads', 'analysed'); } catch (e) { log('find', 'AI analysis skipped: ' + e.message, 'warn'); } }
    a = a || {};
    if (a.is_real_business === false) continue;
    const email = web.bestEmail(emails, d);
    const socials0 = web.socialLinks(html + ' ' + contact), audit = sellsDigital(s) ? needAudit(L, socials0) : null;
    // the score blends the AI's view with the facts we checked (the AI alone tends to rate everyone high)
    const fit = audit ? (Number(a.fit_score) ? Math.round(Number(a.fit_score) * 0.5 + audit.score * 0.5) : audit.score) : Number(a.fit_score || 0);
    if (Number(s.MIN_FIT_TO_ADD) > 0 && fit > 0 && fit < Number(s.MIN_FIT_TO_ADD)) { skipped.fit++; continue; } // the AI says they are not a good match
    rows.push({
      'Lead ID': newId('L'), 'Date Found': today(), Source: p.source || 'Google Maps', 'Business Name': p.title, Industry: L.category, City: L.city, Country: L.country,
      Website: website, Email: email, Phone: p.phone || p.phoneUnformatted || '', 'Contact Name': a.contact_name || '', LinkedIn: web.linkedinIn(html + contact) || (p.linkedIns || [])[0] || '',
      'Google Rating': L.rating, Reviews: L.reviews, 'Website Issues': a.website_issues || (audit ? audit.reasons.join(' ; ') : ''), 'Best Service': a.best_service || '', 'Pitch Angle': a.pitch_angle || '',
      // every lead with an email is emailed; the fit score only decides the order (best first)
      'Fit Score': fit || heuristicFit(L) || '', Status: email ? 'New' : 'No Email',
      'What They Have': clean(a.what_they_have || '').slice(0, 500) || heuristicHave(L), 'What They Need': clean(a.what_they_need || (audit ? audit.need : '')).slice(0, 500),
      Profile: prof ? prof['Profile ID'] : '', ...(sl => ({ Instagram: sl.instagram, Facebook: sl.facebook, 'X / Twitter': sl.x, TikTok: sl.tiktok }))(web.socialLinks(html + ' ' + contact)),
      Quality: email && (fit || heuristicFit(L)) >= Number(s.QUALITY_FIT_SCORE || 7) ? 'yes' : '',
      Notes: [`Found by: "${industry}" in ${city}`, a.language ? 'Site language: ' + a.language : '', found.how && found.how !== 'website' ? `Email ${found.how}` : ''].filter(Boolean).join(' | '),
    });
  }
  await store.append('Raw Leads', rows);
  meter.add('leads', 'found', rows.length); meter.add('leads', 'quality', rows.filter(r => r.Quality === 'yes').length);
  const msg = `Added ${rows.length} new leads (${rows.filter(r => r.Status === 'New').length} ready to email, ${rows.filter(r => r.Status === 'No Email').length} without any email) from "${industry}" in ${city}` + (skipped.kind + skipped.big + skipped.fit ? ` (skipped: ${[skipped.kind ? skipped.kind + ' not our kind of business' : '', skipped.big ? skipped.big + ' too big / established' : '', skipped.fit ? skipped.fit + ' low AI fit' : ''].filter(Boolean).join(', ')})` : '');
  log('find', msg); return msg;
}

// ---------------------------------------------------------------- 02 pitch + follow-ups
// Plain emails used when the AI is not available and the lead's template still has empty {{placeholders}}.
const PLAIN = [
  { Subject: 'quick idea for {{business}}', Body: 'Hi {{first_name}},\n\nI\'m {{sender}} from {{company}} ({{website}}). We help businesses like {{business}} get more enquiries through a sharper website, better Google and AI search visibility, and simple marketing that brings in customers.\n\nWould a free 10-minute review of your online presence be useful? Happy to send it over.\n\nIf this isn\'t relevant, just reply \'no\' and I won\'t email again.' },
  { Subject: '', Body: 'Hi {{first_name}}, just following up on my note. A quick review usually finds two or three easy wins on a website and Google listing that bring in more enquiries.\n\nWould it help if I sent a few ideas for {{business}}?' },
  { Subject: '', Body: 'Hi {{first_name}}, I don\'t want to fill your inbox, so this is my last note. If growing {{business}} online becomes a priority later, I\'m just a reply away. Wishing you a great season.' },
];
// "Marley Fans Bangalore | Industrial HVLS Fan Manufacturer" -> "Marley Fans Bangalore" (Google Maps names are often long)
const shortName = n => String(n || '').split(/\s+[|:–-]\s+/)[0].trim() || String(n || '').trim();
function fromTemplate(tpl, vars, stage) {
  vars = { ...vars, business: shortName(vars.business) };
  const subject = fill(tpl.Subject || (stage === 0 ? 'quick idea for {{business}}' : ''), vars);
  const body = fill(tpl.Body, vars).replace(/\{\{\s*\w+\s*\}\}/g, '').replace(/[ \t]+\n/g, '\n');
  return { subject, body, tpl };
}
const unfilled = (tpl, vars) => /\{\{\s*\w+\s*\}\}/.test(fill(String(tpl.Subject || '') + String(tpl.Body || ''), vars));

async function writeEmail(s, lead, stage, style) {
  const stageName = ['First email', 'Follow-up 1', 'Follow-up 2'][stage];
  const tpls = await templates(stageName);
  const tpl = tpls.length ? pick(tpls) : null;
  const vars = leadVars(lead, s);
  if (tpl && !yes(tpl['AI Personalise'])) return fromTemplate(tpl, vars, stage);
  try {
    const st = stage === 0 && SUBJECT_STYLES[style] ? style : '';
    const a = await gemini(P.email(s, lead, stage, tpl ? { ...tpl, Body: fill(tpl.Body, vars), Subject: fill(tpl.Subject, vars) } : null, st ? SUBJECT_STYLES[st] : ''), s.GEMINI_MODEL, { priority: 'send' });
    if (a && a.body) return { subject: clean(a.subject), body: clean(a.body), tpl, style: st };
    if (!a) throw new ai.AIUnavailable('AI answered but not as expected', 'bad_answer');
  } catch (e) {
    if (!aiUnavailable(e) || String(s.AI_FALLBACK || 'template').toLowerCase() === 'wait') throw e;
    // AI is out for now: send the template as written (or a plain, safe email) so pitching never stops
    const plain = { ...PLAIN[stage], Name: 'Plain (AI unavailable)' };
    const use = tpl && !unfilled(tpl, vars) ? tpl : plain;
    return { ...fromTemplate(use, vars, stage), tpl: use, noAI: true };
  }
  return null;
}

// The address a bounce notice is about. Taken from the notice's own fields ("wasn't delivered to X", Final-Recipient,
// X-Failed-Recipients) and never one of our own inboxes (a notice always contains our own address too).
function failedRecipient(text, own) {
  const t = String(text || ''), norm = x => String(x || '').toLowerCase().replace(/[.,;:>)\]]+$/, '').replace(/^[<(\[]+/, '');
  const pats = [/x-failed-recipients:\s*([^\s,;<>]+@[^\s,;<>]+)/i, /final-recipient:\s*rfc822;\s*<?([^\s<>]+@[^\s<>]+)/i, /original-recipient:\s*rfc822;\s*<?([^\s<>]+@[^\s<>]+)/i,
    /(?:wasn'?t|was not|could ?n[o']t be|not) delivered to\s*<?([^\s<>]+@[^\s<>]+)/i, /(?:delivery to the following recipients? failed[^@]*?|recipient address rejected[^@]*?|to these recipients[^@]*?)<?([^\s<>:]+@[^\s<>:]+)/i];
  for (const p of pats) { const m = t.match(p); if (m && !own.has(norm(m[1]))) return norm(m[1]); }
  return '';
}

// ---- lead stages from the owner's qualification rules (company questionnaire):
// Rejected (bounced, bad, do not contact, not interested, doubtful) / Raw (no working email) / Verified (working email + website)
// / Qualified (passes every rule) / High-Priority (qualified + strong fit, or already interested)
function qualRules(s) { try { return { email: true, website: true, ...JSON.parse(s.QUAL_RULES || '{}') }; } catch (e) { return { email: true, website: true }; } }
const termsOf = v => String(v || '').toLowerCase().split(/[,;\n]+/).map(x => x.trim()).filter(x => x.length > 1);
function leadStage(r, s, rules = qualRules(s)) {
  if (['Bad Email', 'Bounced', 'Do Not Contact', 'Not Interested', 'Rejected'].includes(r.Status) || /not emailed - /.test(String(r.Notes || ''))) return 'Rejected';
  if (!validEmail(r.Email)) return r.Phone && !rules.email ? 'Verified' : 'Raw';
  if (!r.Website && rules.website) return 'Raw';
  const fit = Number(r['Fit Score'] || 0), txt = (r.Industry + ' ' + r['Business Name']).toLowerCase(), place = (r.City + ' ' + r.Country).toLowerCase();
  const fails = [];
  if (rules.phone && !r.Phone) fails.push('phone');
  if (rules.industry && !termsOf(s.INDUSTRIES).some(t => txt.includes(t) || t.includes(String(r.Industry || '').toLowerCase().trim() || '#'))) fails.push('industry');
  if (rules.location && !termsOf(s.CITIES).some(t => place.includes(t))) fails.push('location');
  if (rules.decisionMaker && !r['Contact Name']) fails.push('decision-maker');
  if (rules.active && !(r['Google Rating'] || r.Reviews || r['Pitched On'])) fails.push('active');
  if (Number(rules.minFit) > 0 && fit && fit < Number(rules.minFit)) fails.push('fit');
  if (fails.length) return 'Verified';
  return fit >= 8 || r.Quality === 'yes' || ['Interested', 'Replied'].includes(r.Status) ? 'High-Priority' : 'Qualified';
}

// "Do not contact" list (Settings / the Don't contact button): exact emails or whole domains
function blockedBy(s, email) {
  const e = String(email || '').toLowerCase().trim(), dom = e.split('@')[1] || '';
  if (!e) return '';
  for (const raw of String(s.DO_NOT_CONTACT || '').split(/[\n,;]+/)) {
    const x = raw.trim().toLowerCase().replace(/^@/, ''); if (!x) continue;
    if (x.includes('@') ? x === e : (dom === x || dom.endsWith('.' + x))) return x;
  }
  return '';
}

// Addresses that often bounce: only guessed (info@ their domain), placeholders, image names, system senders.
// Bounces above about 5% make Gmail block the inbox, so these leads go to Call / WhatsApp instead.
function doubtfulEmail(email, lead, s) {
  const e = String(email || '').toLowerCase().trim(), [local = '', domain = ''] = e.split('@');
  if (mail.accounts().some(a => a.user === e)) return 'this is one of your own sending inboxes';
  if (!yes(s.GUESS_EMAILS ?? 'no') && /guessed \(info@/i.test(String(lead.Notes || ''))) return 'the email was only guessed (info@ their domain), not found anywhere';
  if (/\.(png|jpe?g|gif|webp|svg|css|js)$/.test(e) || /@\d+x\./.test(e)) return 'not a real address (image or file name)';
  if (/^(example|test|email|name|yourname|your\.?name|user|username|first\.?last|john\.?doe|someone|abc|xyz)$/.test(local) || /(^|\.)(example|domain|yourdomain|email|test|sentry|wixpress|sentry-next)\.(com|io|net|org)$/.test(domain)) return 'placeholder address';
  if (/^(no-?reply|do-?not-?reply|mailer-daemon|postmaster|bounce|abuse)(\b|$)/.test(local)) return 'system address that nobody reads';
  return '';
}

// Warm-up limit of one inbox: the main Gmail counts from START_DATE, an extra inbox from the day it was added
function inboxLimit(s, a) {
  const o = { ...s, START_DATE: a.main ? s.START_DATE : (a.added || today()) };
  if (Number(a.perDay) > 0) o.DAILY_MAX_LIMIT = String(a.perDay); // this inbox's own daily limit
  if (a.warmup) o.EMAIL_WARMUP = a.warmup; // 'no' = old account, full limit from day one
  const d = dailyLimit(o);
  return shield(s) ? { ...d, limit: shieldCap(s, a.user, d.limit), shielded: true } : d;
}
// ---- ban shield: keeps Gmail and LinkedIn IDs under the levels that get accounts limited or blocked
const shield = s => String(s.BAN_SHIELD || 'yes').toLowerCase() !== 'no';
const freeGmail = u => /@(gmail|googlemail)\.com$/i.test(String(u || ''));
// the most cold emails a day one inbox should send: free Gmail is watched closely, a business (Workspace) domain less
function shieldMax(s, user) { return freeGmail(user) ? Math.max(5, Number(s.GMAIL_SAFE_MAX) || 40) : Math.max(5, Number(s.WORKSPACE_SAFE_MAX) || 80); }
function shieldCap(s, user, limit) {
  let cap = Math.min(limit, shieldMax(s, user));
  const h = state.inboxHealth[user] || {};
  if ((h.coolUntil || 0) > Date.now()) cap = Math.max(5, Math.floor(cap / 2)); // cooling down after spam blocks or many bounces
  // a slightly different number every day (85-100%): a machine sends exactly the same amount daily, a person does not
  let x = 0; for (const c of user + today()) x = (x * 31 + c.charCodeAt(0)) % 1000;
  return Math.max(1, Math.round(cap * (0.85 + (x / 1000) * 0.15)));
}
// how many emails one button press ("Run now", "send all") may send at once; the regular 5-minute runs stay paced
const BURST = { all: 10, picked: 25 };
const sentFrom = (r, main) => String(r['Sent From'] || main || '').toLowerCase();
const mxCache = new Map();
async function domainTakesMail(email) {
  const d = String(email).split('@')[1] || '';
  if (!mxCache.has(d)) mxCache.set(d, process.env.AAVORAA_MOCK === '1' ? !/\.invalid$/.test(d) : await web.hasMx(d));
  return mxCache.get(d);
}

// Runs every 5 minutes. Each inbox sends at most one email per run and, with SEND_PACING = even, only as many
// as its daily limit allows "so far today", so the day's emails spread evenly over the sending hours.
async function sendEmails(s, opts = {}) {
  const [h1, h2] = String(s.SEND_HOURS || '8-20').split('-').map(Number);
  // opts.imports = the run started right after an import: only imported leads, straight away (no hours window, no pacing), daily limit still applies
  // with SEND_LOCAL_TIME each lead gets its email in ITS working hours, so the India-time window no longer applies
  const local = localTime(s) && !opts.force && !opts.imports;
  if (!local && !opts.force && !opts.imports && !isNaN(h1) && !isNaN(h2) && !(istHour() >= h1 && istHour() < h2)) return 'Outside sending hours, waiting';
  const accs = mail.accounts();
  if (!accs.length) throw new Error('Gmail is not connected (Connections page).');
  const main = accs[0].user;
  const rows = await store.read('Raw Leads', true);
  const day = today(), even = String(s.SEND_PACING || 'even').toLowerCase() !== 'fast';
  // pacing: share of the sending day gone by (local-time mode spreads over the whole day, since leads' hours are spread across time zones)
  const elapsed = isNaN(h1) || isNaN(h2) ? 1 : Math.min(1, Math.max(0, (istMinutes() - h1 * 60) / ((h2 - h1) * 60)));
  state.lastSendAt = state.lastSendAt || {};
  const cap = {}, info = [], rem = {};
  let total = 0, limitAll = 0, doneAll = 0;
  const oneByOne = String(s.SEND_ORDER || 'spread').toLowerCase() === 'one-by-one';
  for (const a of accs) {
    if (inboxPaused(a.user)) { cap[a.user] = 0; rem[a.user] = 0; info.push(`${a.user.split('@')[0]} paused`); continue; }
    const { started, limit } = inboxLimit(s, a);
    const done = rows.filter(r => sentFrom(r, main) === a.user && [r['Pitched On'], r['Follow-up 1 On'], r['Follow-up 2 On']].map(String).includes(day)).length;
    let allowed = started ? limit - done : 0;
    rem[a.user] = Math.max(0, allowed); doneAll += done;
    // local-time mode: leads' hours are spread over the clock, so pacing is a gap between this inbox's emails (the day's limit over ~10 hours)
    if (local && even && Date.now() - (state.lastSendAt[a.user] || 0) < Math.min(60, 600 / Math.max(1, limit)) * 60e3) allowed = 0;
    else if (!local && !opts.force && !opts.imports && even) allowed = Math.min(allowed, Math.ceil(limit * elapsed) + 1 - done);
    if (!opts.force && !opts.imports) allowed = Math.min(allowed, 1);
    cap[a.user] = Math.max(0, allowed); limitAll += started ? limit : 0;
    info.push(`${a.user.split('@')[0]} ${done}/${started ? limit : 0}`);
  }
  // one by one: the first inbox sends until its daily limit is used, then the next one takes over, and so on.
  // The day's total is still spread over the sending hours (a few emails every 5 minutes).
  let leftRun = 0;
  if (oneByOne) {
    for (const u of Object.keys(cap)) cap[u] = rem[u];
    leftRun = Object.values(rem).reduce((x, y) => x + y, 0);
    if (!opts.force && !opts.imports) { if (even && !local) leftRun = Math.min(leftRun, Math.ceil(limitAll * elapsed) + 1 - doneAll); if (local && even) leftRun = Date.now() - Math.max(0, ...Object.values(state.lastSendAt)) < Math.min(60, 600 / Math.max(1, limitAll)) * 60e3 ? 0 : Math.min(leftRun, 1); leftRun = Math.min(leftRun, 6); }
    if (opts.max) leftRun = Math.min(leftRun, opts.max);
    leftRun = Math.max(0, leftRun); total = leftRun;
  } else {
  if (opts.max) { let left = opts.max; for (const u of Object.keys(cap)) { cap[u] = Math.min(cap[u], left); left -= cap[u]; } }
  for (const u of Object.keys(cap)) total += cap[u];
  }
  if (total <= 0) return `Waiting (sent today: ${info.join(', ')})`;
  // ban shield: a button press sends a small batch, never the whole day's limit in one go
  if (shield(s) && (opts.force || opts.imports)) {
    let left = opts.ids ? BURST.picked : BURST.all;
    if (oneByOne) { leftRun = Math.min(leftRun, left); total = leftRun; }
    else { for (const u of Object.keys(cap)) { cap[u] = Math.min(cap[u], left); left -= cap[u]; } total = Object.values(cap).reduce((x, y) => x + y, 0); }
  }
  const f1 = Number(s.FOLLOWUP_1_DAYS || 3), f2 = Number(s.FOLLOWUP_2_DAYS || 7);
  const due = [];
  const only = opts.ids ? new Set(opts.ids) : null;
  const dncFix = [];
  for (const r of opts.imports || only ? [] : rows) {
    if (!validEmail(r.Email) || !r['Message ID'] || !r['Pitched On']) continue;
    if (['Pitched', 'Follow-up 1'].includes(r.Status) && blockedBy(s, r.Email)) { dncFix.push({ key: r['Lead ID'], set: { Status: 'Do Not Contact' } }); continue; }
    if (local && !leadAtWork(s, r)) continue; // follow-up waits for their working hours
    const age = days(r['Pitched On'], day);
    const maxFu = Number(s.MAX_FOLLOWUPS ?? 2);
    if (r.Status === 'Pitched' && age >= f1 && maxFu >= 1) due.push({ lead: r, stage: 1 });
    // follow-up 2: f2 days after the first email AND a few days after follow-up 1 (never two follow-ups in a row when one went out late)
    else if (r.Status === 'Follow-up 1' && maxFu >= 2 && age >= f2 && days(r['Follow-up 1 On'] || r['Pitched On'], day) >= Math.max(2, f2 - f1)) due.push({ lead: r, stage: 2 });
  }
  // leads that "failed" only because the AI was out of requests or offline (older versions) are tried again
  const retry = r => r.Status === 'Send Failed' && !r['Pitched On'] && /Gemini|ChatGPT|fetch failed|AI /i.test(String(r.Notes || '').split(' | ').pop());
  const waiting = r => r.Status === 'New' || r.Status === 'Low Fit' || retry(r); // low-fit leads are emailed too, just after the best ones
  const contacted = new Set(rows.filter(r => r.Status && !waiting(r)).map(r => String(r.Email || '').toLowerCase().trim()));
  const fresh = [], doubtFix = []; let offHours = 0;
  const pmode = String(s.PITCH_MODE || 'auto').toLowerCase(), onlyQ = yes(s.PITCH_ONLY_QUALIFIED || 'no'), rulesQ = qualRules(s);
  // pitches the owner approved on the Pitch approvals page: sent first, exactly as approved
  for (const r of rows.filter(r => r.Status === 'Approved' && validEmail(r.Email) && String(r['Pitch Draft'] || '').trim() && (!only || only.has(r['Lead ID'])) && (!local || leadAtWork(s, r)))) { contacted.add(String(r.Email).toLowerCase().trim()); fresh.push({ lead: r, stage: 0, pre: { subject: r['Pitch Subject'], body: r['Pitch Draft'] } }); }
  // your imported leads always go first, then the best-fitting ones
  const imported = r => /^Import/i.test(String(r.Source || ''));
  for (const r of rows.filter(r => waiting(r) && validEmail(r.Email) && (!opts.imports || imported(r)) && (!only || only.has(r['Lead ID']))).sort((a, b) => (imported(b) - imported(a)) || Number(b['Fit Score'] || 0) - Number(a['Fit Score'] || 0))) {
    const e = String(r.Email).toLowerCase().trim(); if (contacted.has(e)) continue; contacted.add(e);
    if (onlyQ && !['Qualified', 'High-Priority'].includes(leadStage(r, s, rulesQ))) continue; // waits: not qualified by your rules
    if (blockedBy(s, e)) { dncFix.push({ key: r['Lead ID'], set: { Status: 'Do Not Contact', Notes: [r.Notes, `${day}: on the Do not contact list`].filter(Boolean).join(' | ').slice(-1500) } }); continue; }
    const why = doubtfulEmail(e, r, s); if (why) { doubtFix.push({ key: r['Lead ID'], set: { Status: 'No Email', Notes: [r.Notes, `${day}: not emailed - ${why}`].filter(Boolean).join(' | ').slice(-1500) } }); continue; } // never takes a sending slot
    if (local && !leadAtWork(s, r)) { offHours++; continue; } // emailed later, when it is a working hour where they are
    fresh.push({ lead: r, stage: 0 });
  }
  if (dncFix.length) { await store.update('Raw Leads', 'Lead ID', dncFix).catch(() => {}); log('send', `${dncFix.length} lead(s) skipped: on the Do not contact list`); }
  if (doubtFix.length) { await store.update('Raw Leads', 'Lead ID', doubtFix).catch(() => {}); log('send', `${doubtFix.length} lead(s) not emailed (guessed, doubtful or our own address) - moved to Call / WhatsApp`, 'warn'); }
  if (local && !fresh.length && !due.length && offHours) return `Waiting: ${offHours} lead(s) are outside their working hours right now (sent today: ${info.join(', ')})`;
  // follow-ups go out from the inbox that sent the first email (same thread); new pitches from the inbox with most room left
  const jobs = [];
  if (oneByOne) {
    for (const j of due) { if (leftRun <= 0) break; const u = accs.some(a => a.user === sentFrom(j.lead, main)) ? sentFrom(j.lead, main) : main; if (cap[u] > 0) { cap[u]--; leftRun--; jobs.push({ ...j, from: u }); } }
    for (const j of fresh) { if (leftRun <= 0) break; const u = Object.keys(cap).find(x => cap[x] > 0); if (!u) break; cap[u]--; leftRun--; jobs.push({ ...j, from: u }); } // first inbox with room left, in order
  } else {
  for (const j of due) { const u = accs.some(a => a.user === sentFrom(j.lead, main)) ? sentFrom(j.lead, main) : main; if (cap[u] > 0) { cap[u]--; jobs.push({ ...j, from: u }); } }
  for (const j of fresh) { const u = Object.keys(cap).sort((a, b) => cap[b] - cap[a])[0]; if (!u || cap[u] <= 0) break; cap[u]--; jobs.push({ ...j, from: u }); }
  }
  let sent = 0;
  if (jobs.length) log('send', `Emailing ${jobs.length} lead(s) now (${due.length} follow-ups due, ${fresh.length} new waiting; sent today: ${info.join(', ')})`);
  for (const [i, { lead, stage, from }] of jobs.entries()) {
    if (jobs[i].skip || inboxPaused(from)) continue; // no room left today, or its inbox broke earlier in this run
    if (!yes((await store.settings()).AGENT_ON)) { log('send', 'Agent switched off, stopping'); break; }
    const to = String(lead.Email).trim();
    // check the address can receive email before using a send (bounces hurt the inbox's reputation)
    const doubt = stage === 0 && doubtfulEmail(to, lead, s);
    if (doubt) {
      log('send', `Not emailing ${lead['Business Name']}: ${doubt} (moved to Call / WhatsApp)`, 'warn');
      await store.update('Raw Leads', 'Lead ID', [{ key: lead['Lead ID'], set: { Status: 'No Email', Notes: [lead.Notes, `${day}: not emailed - ${doubt}`].filter(Boolean).join(' | ').slice(-1500) } }]).catch(() => {});
      continue;
    }
    if (stage === 0 && !(await domainTakesMail(to))) {
      log('send', `Skipped ${lead['Business Name']}: ${to.split('@')[1]} cannot receive email`, 'warn');
      await store.update('Raw Leads', 'Lead ID', [{ key: lead['Lead ID'], set: { Status: 'Bad Email', Notes: [lead.Notes, `${day}: ${to.split('@')[1]} has no mail server`].filter(Boolean).join(' | ') } }]).catch(() => {});
      continue;
    }
    log('send', `${i + 1}/${jobs.length}: writing ${['first email', 'follow-up 1', 'follow-up 2'][stage]} for ${lead['Business Name']}`);
    let e;
    const sx = forLead(s, lead, from);
    try { e = jobs[i].pre ? { subject: jobs[i].pre.subject, body: jobs[i].pre.body, tpl: { Name: 'Approved' } } : await writeEmail(sx, lead, stage, stage === 0 && yes(s.TEST_SUBJECTS || 'yes') ? pickSubjectStyle(rows) : ''); } catch (err) {
      if (aiUnavailable(err)) { log('send', `Waiting for the AI before emailing more leads: ${err.message}`, 'warn'); break; } // lead stays as it is and is tried next run
      log('send', `Could not write an email for ${lead['Business Name']}: ${err.message}, will retry later`, 'warn'); continue;
    }
    if (!e) { log('send', `AI could not write an email for ${lead['Business Name']}, will retry later`, 'warn'); continue; }
    if (e.noAI) log('send', `AI not available, using the "${e.tpl.Name || 'template'}" email for ${lead['Business Name']}`, 'warn');
    try {
      if (stage === 0 && !jobs[i].pre && (pmode === 'approve' || pmode === 'generate')) {
        // not sent: kept on the lead for the Pitch approvals page (approve) or for you to use (generate)
        await store.update('Raw Leads', 'Lead ID', [{ key: lead['Lead ID'], set: { 'Pitch Subject': e.subject || '', 'Pitch Draft': e.body, Status: pmode === 'approve' ? 'Awaiting Approval' : 'Pitch Ready', 'Sent From': from } }]);
        log('send', `Pitch written for ${lead['Business Name']} - ${pmode === 'approve' ? 'waiting for your approval' : 'ready to use'}`); sent++; continue;
      }
      if (stage === 0 && pmode === 'draft') {
        await mail.saveDraft({ to, from, subject: e.subject || ('quick idea for ' + lead['Business Name']), text: e.body + '\n\n' + signature(sx), fromName: senderName(sx) });
        await store.update('Raw Leads', 'Lead ID', [{ key: lead['Lead ID'], set: { 'Pitch Subject': e.subject || '', 'Pitch Draft': e.body, Status: 'Draft Saved', 'Sent From': from } }]);
        log('send', `Pitch for ${lead['Business Name']} saved as a Gmail draft in ${from}`); sent++; continue;
      }
      const text = e.body + '\n\n' + signature(sx);
      if (stage === 0) {
        const r = await mail.send({ to, from, subject: e.subject || ('quick idea for ' + lead['Business Name']), text, fromName: senderName(sx), unsub: true });
        await store.update('Raw Leads', 'Lead ID', [{ key: lead['Lead ID'], set: { Status: 'Pitched', 'Pitched On': day, 'Email Subject': e.subject, 'Message ID': r.messageId, 'Thread ID': r.messageId, 'Template Used': (e.tpl ? e.tpl.Name : 'AI') + (e.style ? ` · ${e.style} subject` : ''), 'Sent From': r.from || from } }]);
      } else {
        const subj = 'Re: ' + String(lead['Email Subject'] || '').replace(/^re:\s*/i, '');
        await mail.send({ to, from, subject: subj, text, fromName: senderName(sx), inReplyTo: lead['Message ID'], references: lead['Message ID'], unsub: true });
        const col = stage === 1 ? 'Follow-up 1 On' : 'Follow-up 2 On';
        await store.update('Raw Leads', 'Lead ID', [{ key: lead['Lead ID'], set: { Status: stage === 1 ? 'Follow-up 1' : 'Follow-up 2', [col]: day } }]);
      }
      sent++; meter.add('mail', 'sent'); state.lastSendAt[from] = Date.now(); if (state.inboxHealth[from]) state.inboxHealth[from].fails = 0;
      log('send', `${['Pitched', 'Follow-up 1 to', 'Follow-up 2 to'][stage]} ${lead['Business Name']} (${to}) from ${from}`);
    } catch (err) {
      log('send', `Could not email ${lead['Business Name']} from ${from}: ${err.message}`, 'error');
      const paused = sendProblem(from, err);
      // switch to another inbox that still has room today and try this lead again from there
      const other = stage === 0 && Object.keys(cap).find(u => u !== from && cap[u] > 0 && !inboxPaused(u));
      if (other) {
        cap[other]--;
        // the failed inbox is paused: move its other first emails to this inbox only while it has room today (never past its daily limit); the rest wait for the next run
        if (paused) for (const j of jobs.slice(i + 1)) if (j.from === from && j.stage === 0) { if (cap[other] > 0) { j.from = other; cap[other]--; } else j.skip = true; }
        try {
          const so = forLead(s, lead, other);
          if (so.SENDER_NAME !== sx.SENDER_NAME) { const e2 = await writeEmail(so, lead, 0).catch(() => null); if (e2 && e2.body) e = e2; } // the other inbox has its own sender: rewrite in their name
          const text = e.body + '\n\n' + signature(so);
          const r = await mail.send({ to, from: other, subject: e.subject || ('quick idea for ' + lead['Business Name']), text, fromName: senderName(so), unsub: true }); state.lastSendAt[other] = Date.now();
          await store.update('Raw Leads', 'Lead ID', [{ key: lead['Lead ID'], set: { Status: 'Pitched', 'Pitched On': day, 'Email Subject': e.subject, 'Message ID': r.messageId, 'Thread ID': r.messageId, 'Template Used': (e.tpl ? e.tpl.Name : 'AI') + (e.style ? ` · ${e.style} subject` : ''), 'Sent From': r.from || other } }]);
          sent++; meter.add('mail', 'sent'); log('send', `Switched inbox: pitched ${lead['Business Name']} (${to}) from ${other} instead of ${from}`);
          continue;
        } catch (err2) { sendProblem(other, err2); log('send', `Also failed from ${other}: ${err2.message}`, 'error'); }
      }
      await store.update('Raw Leads', 'Lead ID', [{ key: lead['Lead ID'], set: { Status: 'Send Failed', Notes: [lead.Notes, `${day}: ${err.message}`.slice(0, 200)].filter(Boolean).join(' | ') } }]).catch(() => {});
      if (mail.accounts().every(a => inboxPaused(a.user))) { alarm('inbox', 'All sending inboxes are paused', 'No emails can go out until an inbox works again (Dashboard -> Inboxes).'); break; }
    }
    if (i < jobs.length - 1) await sleep(opts.fast || process.env.AAVORAA_MOCK === '1' ? 50 : shield(s) ? 60000 + Math.random() * 60000 : 20000 + Math.random() * 25000); // 1-2 minutes apart, like a person
  }
  return `Sent ${sent} email(s) (today: ${info.join(', ')}; limit ${limitAll} across ${accs.length} inbox${accs.length > 1 ? 'es' : ''})`;
}

// ---------------------------------------------------------------- 03 replies
// Reply without AI: only safe, factual sentences. Never a pitch to someone who said stop, never an answer to an auto-reply.
function safeReply(s, lead, m, text) {
  const t = (String(m.subject || '') + '\n' + text).toLowerCase();
  const name = ai.firstName(lead['Contact Name'] || m.fromName || '');
  const base = { lead_score: 'Warm', safe: true, next_step: 'Answer them personally from Gmail' };
  if (/unsubscribe|remove (me|us)|take (me|us) off|stop (emailing|sending|contacting)|do ?n[o']t (contact|email|send)|^\s*(no|stop)\.?\s*$/.test(text.toLowerCase()) || /unsubscribe/.test(t))
    return { ...base, category: 'unsubscribe', reply: '', summary: 'Asked us to stop emailing' };
  if (/out of (the )?office|automatic reply|auto[- ]?reply|autoreply|on (annual |maternity |paternity )?leave|away (from|until)|vacation|limited access to (my )?e-?mail/.test(t))
    return { ...base, category: 'out_of_office', reply: '', summary: 'Automatic out-of-office reply' };
  if (/not interested|no,? thanks|no thank you|not (a )?(right )?fit|we('| a)re (all )?(set|good)|already (have|work with)|not (looking|needed)|no need/.test(t))
    return { ...base, category: 'not_interested', summary: 'Not interested', reply: `Hi ${name}, thank you for letting me know. I won't email again. Wishing you and ${shortName(lead['Business Name'])} all the best.` };
  const interested = /interest|yes|sure|call|meet|meeting|price|pricing|quote|cost|budget|details|more info|tell me more|send (me|over)|proposal|audit|demo|available|when can/.test(t);
  const booking = s.BOOKING_LINK ? `\n\nIf it's easier, you can pick a time for a short call here: ${s.BOOKING_LINK}` : '';
  return { ...base, category: interested ? 'interested' : 'question', summary: 'Replied while the AI was unavailable, holding reply sent, please answer personally',
    reply: `Hi ${name}, thank you for getting back to me. ${s.TEAM_LEADER_NAME ? s.TEAM_LEADER_NAME + ' from our team' : 'Someone from our team'} will reply to you personally with the details very shortly.${booking}` };
}

// Messages written by a machine (ticket systems, no-reply senders, "we received your message" confirmations):
// never answered, so the agent does not talk to a robot or open support tickets.
function isAutomatic(m, text) {
  const from = String(m.from || '').toLowerCase(), t = (String(m.subject || '') + '\n' + text).toLowerCase();
  if (m.auto) return true;
  if (/^(no-?reply|do-?not-?reply|donotreply|noreply-|notifications?|notify|mailer|bounces?|alerts?|news(letter)?|marketing|updates?|system|automated?)[@.+_-]/.test(from)) return true;
  const ticket = /type your reply above this line|reply above this line|ticket\s*(#|no\.?|number|id)|request\s*#\s*\d|case\s*#\s*\d|\(#\d{4,}\)|your (ticket|request|case) (has been|was) (received|created)|we('ve| have) received your (message|request|email|enquiry|inquiry)|thanks? (you )?for contacting|this is an automated|automatically generated|do not reply (to )?this|please do not reply|rate (our|your) (support|experience)|feedback on (your )?ticket|how did we do/;
  if (/no longer (with|at|works? (at|for|with)|employed)|ha(s|ve) (left|moved on from) (the|our) (company|business|organi[sz]ation|team)|your (e-?mail|message) (has been|was|will be) (passed|forwarded|redirected|sent) (on|to)|(this|the) (e-?mail( address)?|mailbox|inbox|account) is (no longer|not) (monitored|in use|active|checked)|is no longer (monitored|in use|active)|please (re)?direct (your|all|future)/.test(t)) return true;
  return ticket.test(t);
}

async function checkReplies(s) {
  const since = new Date(Date.now() - 3 * 86400000);
  const seen = new Set(state.seen);
  // every sending inbox is checked; an inbox that cannot be read is reported but does not stop the others
  const msgs = [];
  for (const a of mail.accounts().filter(x => !x.off)) { try { msgs.push(...await mail.fetchNew(since, seen, a.user)); } catch (e) { log('replies', `Could not read ${a.user}: ${e.message}`, 'error'); } }
  if (!msgs.length) { const later = await answerHeld(s).catch(e => { log('replies', 'AI follow-up: ' + e.message, 'warn'); return 0; }); return 'No new emails' + (later ? `, ${later} answered by AI after a holding reply` : ''); }
  const rows = await store.read('Raw Leads', true);
  const byEmail = {}, byMsg = {}, byDomain = {};
  const free = /^(gmail|googlemail|yahoo|ymail|hotmail|outlook|live|msn|icloud|me|aol|proton|protonmail|zoho|gmx|mail|yandex|rediffmail)\./;
  const domainOf = e => String(e || '').toLowerCase().trim().split('@')[1] || '';
  const subj = t => String(t || '').toLowerCase().replace(/^((re|fwd?|aw|sv)\s*:\s*)+/i, '').replace(/\s+/g, ' ').trim();
  const bySubject = {};
  for (const r of rows) if (r['Pitched On'] && subj(r['Email Subject']).length > 12) bySubject[subj(r['Email Subject'])] = r;
  state.savedReply = state.savedReply || {};
  for (const r of rows) {
    if (r.Email) { byEmail[String(r.Email).toLowerCase().trim()] = r; const d = domainOf(r.Email); if (d && !free.test(d) && r['Pitched On']) byDomain[d] = r; }
    if (r['Message ID']) byMsg[r['Message ID']] = r;
  }
  const mine = new Set(mail.accounts().map(a => a.user));
  const done = m => { state.seen.push(m.messageId); persist(); };
  let handled = 0, waiting = 0;
  for (const m of msgs) {
    const from = String(m.from || '').toLowerCase();
    if (!from || mine.has(from)) { done(m); continue; }
    if (/mailer-daemon|postmaster/.test(from)) {
      const low = String(m.text).toLowerCase();
      const failed = failedRecipient(m.text, mine);
      const lead = (failed && rows.find(r => String(r.Email || '').toLowerCase().trim() === failed)) || (!failed && rows.find(r => r.Email && !mine.has(String(r.Email).toLowerCase().trim()) && low.includes(String(r.Email).toLowerCase().trim())));
      if (lead) {
        await store.update('Raw Leads', 'Lead ID', [{ key: lead['Lead ID'], set: { Status: 'Bounced', 'Reply Category': 'bounce' } }]); log('replies', `Bounced: ${lead.Email}`); // a bounce is not a reply
        const why = (low.match(/address not found|user unknown|does not exist|no such user|mailbox (unavailable|full|not found)|recipient (address )?rejected|domain not found|message blocked|spam/) || ['not delivered'])[0];
        alarm('bounce', `Email not delivered (${why}): ${lead.Email}`, `${lead['Business Name']}. The lead is marked Bounced and gets no more emails.`);
        // too many bounces hurt the inbox: pause it before Gmail blocks it
        // counted from the last 7 days, or from when its last pause ended: old bounces never pause it again
        const inbox = sentFrom(lead, mail.accounts()[0] && mail.accounts()[0].user), h = state.inboxHealth[inbox] = state.inboxHealth[inbox] || {};
        const since = Math.max(Date.now() - 7 * 86400e3, h.lastPauseEnd || 0), sinceDay = new Date(since + 5.5 * 3600e3).toISOString().slice(0, 10);
        h.bounces = [...(h.bounces || []).filter(t => t > Date.now() - 7 * 86400e3), Date.now()]; persist();
        const bounced = h.bounces.filter(t => t >= since).length;
        const mine = rows.filter(r => sentFrom(r, mail.accounts()[0].user) === inbox && String(r['Pitched On']) >= sinceDay).length;
        // ban shield: "blocked / spam" bounces mean receiving servers distrust this inbox. 2 in 2 days = rest 48 h, then half speed for a week
        if (shield(s) && /message blocked|spam/.test(why)) {
          h.blocks = [...(h.blocks || []).filter(t => t > Date.now() - 2 * 86400e3), Date.now()]; persist();
          if (h.blocks.length >= 2 && !inboxPaused(inbox)) { h.coolUntil = Date.now() + 9 * 86400e3; h.blocks = []; pauseInbox(inbox, 48, `Receiving servers blocked 2 of its emails as spam in 2 days. Resting 48 hours, then half speed for a week (ban shield)`); }
        }
        if (shield(s) && bounced >= 3 && bounced / Math.max(1, mine) > 0.03 && !((h.coolUntil || 0) > Date.now())) { h.coolUntil = Date.now() + 7 * 86400e3; persist(); log('send', `${inbox}: bounces above 3%, sending at half speed for 7 days (ban shield)`, 'warn'); }
        if (bounced >= 3 && bounced / Math.max(1, mine) > 0.05 && !inboxPaused(inbox)) pauseInbox(inbox, 24, `${bounced} of its last ${mine} emails bounced (over 5%) - the app now skips guessed and doubtful addresses`);
      } else alarm('bounce', 'An email was not delivered', String(m.subject || '').slice(0, 120));
      done(m); continue;
    }
    // match by email thread first, then by their address, then by a colleague at the same company domain
    const lead = [m.inReplyTo, ...(m.references || [])].map(x => byMsg[x]).find(Boolean) || byEmail[from] || (!free.test(domainOf(from)) && byDomain[domainOf(from)]) || (/^\s*re\s*:/i.test(m.subject || '') && bySubject[subj(m.subject)]);
    if (!lead || lead.Status === 'Do Not Contact') { done(m); continue; }
    const text = String(m.text || '').split(/\n\s*On [^\n]{5,200}wrote:|\n-{2,}\s*Original Message|\nFrom: [^\n]*\n(?:Sent|Date): /i)[0].split('\n').filter(l => !l.trim().startsWith('>')).join('\n').trim().slice(0, 3000);
    if (isAutomatic(m, text)) {
      // keep it on the Replies page for reference, but never answer a machine
      await store.append('Replies', [{ 'Reply ID': newId('R'), 'Received On': new Date(m.date || Date.now()).toISOString().slice(0, 16).replace('T', ' '), 'Lead ID': lead['Lead ID'], 'Business Name': lead['Business Name'],
        'Contact Name': m.fromName || '', From: from, Inbox: m.inbox || '', Subject: m.subject || '', 'Their Message': text.slice(0, 4000), Category: 'automatic', Summary: 'Automatic message (ticket system / auto-response), not a person',
        'Our Reply': '', 'Reply Status': 'Automatic - no reply needed', 'Message ID': m.messageId || '', References: '' }]).catch(() => {});
      log('replies', `${lead['Business Name']}: automatic message from ${from}, not answered`);
      done(m); continue;
    }
    if (state.savedReply[m.messageId]) {
      const sr = (await store.read('Replies', true)).find(x => x['Reply ID'] === state.savedReply[m.messageId]);
      if (sr && sr['Answered By']) { done(m); delete state.savedReply[m.messageId]; delete state.firstSeen[m.messageId]; persist(); continue; }
    }
    {
      const norm = x => String(x || '').replace(/\s+/g, ' ').trim().toLowerCase().slice(0, 160);
      const prev = (await store.read('Replies', true)).filter(x => String(x.From || '').toLowerCase() === from && x['Message ID'] !== m.messageId && Date.now() - new Date(String(x['Received On'] || '').replace(' ', 'T') + ':00Z').getTime() < 48 * 3600e3);
      const again = prev.some(x => norm(x['Their Message']) === norm(text));
      const autoAnswered = prev.filter(x => /Agent replied|Draft saved|Holding reply/i.test(x['Reply Status'] || '')).length;
      if (again || autoAnswered >= 2) {
        await store.append('Replies', [{ 'Reply ID': newId('R'), 'Received On': new Date(m.date || Date.now()).toISOString().slice(0, 16).replace('T', ' '), 'Lead ID': lead['Lead ID'], 'Business Name': lead['Business Name'],
          'Contact Name': m.fromName || lead['Contact Name'] || '', From: from, Inbox: m.inbox || '', Subject: m.subject || '', 'Their Message': text.slice(0, 4000),
          Category: again ? 'automatic' : 'other', Summary: again ? 'The same message again (an auto-responder): not answered, so the agent never loops with a machine' : 'The agent already answered this address twice in 2 days: please answer personally',
          'Our Reply': '', 'Reply Status': again ? 'Automatic - no reply needed' : 'Please answer personally', 'Message ID': m.messageId || '', References: '' }]).catch(() => {});
        log('replies', `${lead['Business Name']}: ${again ? 'same message again (auto-responder), not answered' : 'already answered twice in 2 days, left for a person'}`, 'warn');
        done(m); continue;
      }
    }
    const tpls = await templates('Reply to interested lead');
    const sm = forLead(s, lead, m.inbox);
    const ask = () => gemini(P.reply(sm, { lead, subject: m.subject, text }, tpls.length ? pick(tpls) : null), s.GEMINI_MODEL, { priority: 'reply' });
    let a, aiFailed = false;
    // the Unsubscribe link in Gmail sends an email with just this subject: no AI needed, never answered
    if (/^\s*unsubscribe\s*$/i.test(String(m.subject || '')) && String(text || '').trim().length < 200) a = { category: 'unsubscribe', reply: '', summary: 'Clicked Unsubscribe in their email app', lead_score: 'Cold' };
    else try { a = (await ask()) || (await ask()); } catch (e) {
      if (aiUnavailable(e)) {
        // wait for the AI first (best answer); if it is still out after REPLY_FALLBACK_MINUTES, send a safe reply without it
        if (!state.firstSeen[m.messageId]) { state.firstSeen[m.messageId] = Date.now(); persist(); }
        const got = Math.min(state.firstSeen[m.messageId], new Date(m.date || Date.now()).getTime() || Date.now());
        const waited = (Date.now() - got) / 60000, limit = Number(s.REPLY_FALLBACK_MINUTES ?? 60);
        if (!(limit >= 0) || waited < limit) {
          // NOT marked as read: answered on a later check
          if (!state.savedReply[m.messageId]) {
            const rid = newId('R');
            await store.append('Replies', [{ 'Reply ID': rid, 'Received On': new Date(m.date || Date.now()).toISOString().slice(0, 16).replace('T', ' '), 'Lead ID': lead['Lead ID'], 'Business Name': lead['Business Name'],
              'Contact Name': m.fromName || lead['Contact Name'] || '', From: from, Inbox: m.inbox || '', Subject: m.subject || '', 'Their Message': text.slice(0, 4000), Category: 'new', Summary: 'New reply. The AI answers it as soon as it is available, or answer it yourself now.',
              'Our Reply': '', 'Reply Status': 'New - please answer (AI will answer soon)', 'Message ID': m.messageId || '', References: [...(m.references || []), m.messageId].filter(Boolean).join(' ').slice(0, 1500) }]).then(() => { state.savedReply[m.messageId] = rid; persist(); }).catch(() => {});
            await store.update('Raw Leads', 'Lead ID', [{ key: lead['Lead ID'], set: { 'Last Reply On': today() } }]).catch(() => {});
          }
          waiting++; log('replies', `Reply from ${lead['Business Name']} (${from}) is waiting for the AI${limit >= 0 ? ` (a short reply goes out after ${limit} min if the AI is still out)` : ''}: ${e.message}`, 'warn');
          continue;
        }
        log('replies', `AI still unavailable after ${Math.round(waited)} min, answering ${from} without it`, 'warn');
        a = safeReply(s, lead, m, text);
      } else { log('replies', 'AI error: ' + e.message, 'warn'); a = null; aiFailed = true; }
    }
    a = a || { category: 'other', reply: '', summary: 'AI could not read this reply - please check it in Gmail.' };
    const reply = clean(a.reply);
    const needsReply = !!reply && !['unsubscribe', 'out_of_office'].includes(a.category);
    const draft = String(s.REPLY_MODE || 'send').toLowerCase() === 'draft';
    let replied = false;
    if (needsReply) {
      const msg = { to: from, from: m.inbox, subject: 'Re: ' + String(m.subject || '').replace(/^re:\s*/i, ''), text: reply + '\n\n' + signature(sm), fromName: senderName(sm), inReplyTo: m.messageId, references: [...(m.references || []), m.messageId].join(' ') };
      try { if (draft) await mail.saveDraft(msg); else await mail.send(msg); replied = true; } catch (e) {
        const tries = state.tries[m.messageId] = (state.tries[m.messageId] || 0) + 1; persist();
        if (tries < 4) { log('replies', `Could not send the reply to ${from}: ${e.message}, will try again`, 'error'); waiting++; continue; } // retried on the next check
        log('replies', `Gave up replying to ${from} after ${tries} tries: ${e.message}. Please answer them from Gmail.`, 'error');
        alarm('reply', `Reply could not be sent to ${from}`, `${lead['Business Name']}: ${e.message}. Please answer them from the Replies page.`);
        a.summary = (a.summary || '') + ' (reply could not be sent, please answer from Gmail)';
      }
    }
    done(m); handled++; delete state.tries[m.messageId]; delete state.firstSeen[m.messageId];
    const map = { interested: 'Interested', question: 'Replied', referral: 'Replied', other: 'Replied', not_interested: 'Not Interested', unsubscribe: 'Do Not Contact' };
    // ready to buy: the AI says interested, or a question/referral that is Hot or shows buying signals (price, call, timing, proposal...)
    const sig = buyingSignals(text);
    const ready = a.category === 'interested' || (['question', 'referral', 'other'].includes(a.category) && !a.safe && (a.lead_score === 'Hot' || (sig.length >= 1 && a.lead_score !== 'Cold')));
    const set = { 'Last Reply On': today(), 'Reply Category': a.category, Notes: [lead.Notes, `${today()}: ${a.summary || a.category} (${replied ? (draft ? 'reply saved as draft' : 'agent replied') : 'no reply sent'})`].filter(Boolean).join(' | ').slice(0, 1500) };
    if (map[a.category]) set.Status = map[a.category];
    if (ready) set.Status = 'Interested';
    await store.update('Raw Leads', 'Lead ID', [{ key: lead['Lead ID'], set }]);
    // keep the full conversation for the Replies page: who wrote, what they said, what we answered
    const how = aiFailed ? 'Not sent - please answer' : !needsReply ? 'No reply needed' : !replied ? 'Not sent - please answer' : draft ? 'Draft saved in Gmail' : a.safe ? 'Holding reply sent - please answer' : 'Agent replied';
    const row = { 'Reply ID': state.savedReply[m.messageId] || newId('R'), 'Received On': new Date(m.date || Date.now()).toISOString().slice(0, 16).replace('T', ' '), 'Lead ID': lead['Lead ID'], 'Business Name': lead['Business Name'],
      'Contact Name': m.fromName || lead['Contact Name'] || '', From: from, Inbox: m.inbox || '', Subject: m.subject || '', 'Their Message': text.slice(0, 4000), Category: a.category, Summary: a.summary || '',
      'Our Reply': replied ? reply : '', 'Reply Status': how, 'Message ID': m.messageId || '', References: [...(m.references || []), m.messageId].filter(Boolean).join(' ').slice(0, 1500) };
    if (state.savedReply[m.messageId]) { const { 'Reply ID': rid, ...set } = row; await store.update('Replies', 'Reply ID', [{ key: rid, set }]).catch(e => log('replies', 'Could not update the Replies tab: ' + e.message, 'warn')); delete state.savedReply[m.messageId]; persist(); }
    else await store.append('Replies', [row]).catch(e => log('replies', 'Could not save to the Replies tab: ' + e.message, 'warn'));
    log('replies', `${lead['Business Name']}: ${a.category}${replied ? (draft ? ', draft saved' : ', replied') : ''}`);
    if (ready) {
      const alert = yes(s.ALERT_TEAM_FOR_EMAIL_LEADS) && s.TEAM_LEADER_EMAIL;
      const q = { 'Lead ID': lead['Lead ID'], 'Date Qualified': today(), Source: lead.Source || 'Email', 'Business Name': lead['Business Name'], 'Contact Name': lead['Contact Name'], Email: lead.Email, LinkedIn: lead.LinkedIn, Phone: lead.Phone, Website: lead.Website, Country: lead.Country, 'Service Needed': a.service_needed || (/@/.test(String(lead['Best Service'] || '')) ? '' : lead['Best Service']), Budget: a.budget || '', Timeline: a.timeline || '', 'Lead Score': a.lead_score || (sig.length >= 2 ? 'Hot' : 'Warm'), 'Their Message': text.slice(0, 1500), Summary: a.summary || '', 'Next Step': a.next_step || '', Owner: s.TEAM_LEADER_NAME || '', 'Team Alerted': alert ? today() : '' };
      await upsertQualified(q);
      if (alert) { const h = hotAlert(s, lead, { ...a, reply: replied ? reply : '' }, text, sig, 'email'); await alertTeam(s, h.subject, h.body); }
    } else if (a.safe && replied && a.category === 'question' && s.TEAM_LEADER_EMAIL) {
      // the AI could not answer properly: a person must follow up
      await alertTeam(s, `Lead replied, please answer: ${lead['Business Name']}`,
        `${lead['Business Name']} (${from}) replied while the AI was unavailable. The agent sent a short holding reply saying our team will get back to them.\n\nWhat they said:\n${text.slice(0, 1500)}\n\nPlease answer them personally from Gmail (aavoraa.marketing@gmail.com).`);
    }
  }
  const later = await answerHeld(s).catch(e => { log('replies', 'AI follow-up: ' + e.message, 'warn'); return 0; });
  return `Checked ${msgs.length} new emails, ${handled} from leads answered` + (waiting ? `, ${waiting} waiting to be answered` : '') + (later ? `, ${later} answered by AI after a holding reply` : '');
}
// Replies that only got a short holding reply (the AI was out) or could not be answered: once the AI is back,
// it writes the real answer and sends it in the same email thread. Machines are marked and skipped.
async function aiAnswerFor(s, r, extra = '') {
  const lead = (await store.read('Raw Leads')).find(x => x['Lead ID'] === r['Lead ID']) || { 'Business Name': r['Business Name'], 'Contact Name': r['Contact Name'], Website: '' };
  const tpls = await templates('Reply to interested lead');
  const note = r['Our Reply'] ? `\n(Our earlier message in this thread: [[[${String(r['Our Reply']).slice(-800)}]]]. Do not repeat it; now give the real, helpful answer.)` : '';
  return gemini(P.reply(as(s, r.Inbox), { lead, subject: r.Subject, text: String(r['Their Message'] || '') + note + extra }, tpls.length ? pick(tpls) : null), s.GEMINI_MODEL, { priority: 'reply' });
}
async function answerHeld(s, opts = {}) {
  if ((!opts.force && !yes(s.AI_FOLLOW_UP_HELD ?? 'yes')) || !ai.canUse('reply')) return 0;
  // opts.force = the one-click "Answer all with AI": also replies still marked New for more than 10 minutes
  const old = r => Date.now() - new Date(String(r['Received On'] || '').replace(' ', 'T') + ':00+05:30').getTime() > 10 * 60e3;
  const rows = (await store.read('Replies', true)).filter(r => (/Holding reply sent|Not sent - please answer/i.test(r['Reply Status'] || '') || (opts.force && /^New - please answer/i.test(r['Reply Status'] || '') && old(r))) && !r['Answered By']);
  const week = new Date(Date.now() - 14 * 86400e3).toISOString().slice(0, 10);
  let n = 0;
  for (const r of rows.filter(r => String(r['Received On']).slice(0, 10) >= week).slice(0, 5)) {
    if (isAutomatic({ from: r.From, subject: r.Subject }, String(r['Their Message'] || ''))) {
      await store.update('Replies', 'Reply ID', [{ key: r['Reply ID'], set: { Category: 'automatic', 'Reply Status': 'Automatic - no reply needed', Summary: 'Automatic message (ticket system / auto-response), not a person' } }]);
      continue;
    }
    let a;
    try { a = await aiAnswerFor(s, r); } catch (e) { if (aiUnavailable(e)) break; throw e; }
    const reply = clean((a || {}).reply);
    if (!reply) { await store.update('Replies', 'Reply ID', [{ key: r['Reply ID'], set: { 'Reply Status': 'No reply needed', Category: (a && a.category) || r.Category } }]); continue; }
    const draft = String(s.REPLY_MODE || 'send').toLowerCase() === 'draft';
    const msg = { to: r.From, from: r.Inbox || undefined, subject: 'Re: ' + String(r.Subject || '').replace(/^re:\s*/i, ''), text: reply + '\n\n' + signature(as(s, r.Inbox)), fromName: senderName(as(s, r.Inbox)), inReplyTo: r['Message ID'] || undefined, references: r.References || r['Message ID'] || undefined };
    if (draft) await mail.saveDraft(msg); else await mail.send(msg);
    const stamp = new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 16).replace('T', ' ');
    await store.update('Replies', 'Reply ID', [{ key: r['Reply ID'], set: { 'Our Reply': [r['Our Reply'], `[AI, ${stamp}] ${reply}`].filter(Boolean).join('\n\n').slice(0, 8000), 'Reply Status': draft ? 'Draft saved in Gmail' : 'Agent replied', 'Answered By': 'AI', Category: (a && a.category) || r.Category, Summary: (a && a.summary) || r.Summary } }]);
    log('replies', `AI answered ${r['Business Name'] || r.From} (after the holding reply)`); n++;
  }
  return n;
}
// AI-written answer for the Replies page; a person reads it, edits it and presses Send
async function replyDraft(id) {
  const r = (await store.read('Replies', true)).find(x => x['Reply ID'] === id);
  if (!r) throw new Error('Reply not found');
  if (r.Category === 'automatic') throw new Error('This is an automatic message (not a person), so it does not need an answer.');
  const s = await store.settings();
  let a;
  try { a = await aiAnswerFor(s, r); } catch (e) { if (aiUnavailable(e)) throw new Error('The AI is not available right now: ' + e.message); throw e; }
  const reply = clean((a || {}).reply);
  if (!reply) throw new Error('The AI thinks this message needs no answer' + (a && a.category ? ` (${String(a.category).replace(/_/g, ' ')})` : '') + '. You can still write one yourself.');
  return { text: reply };
}

// Interested (Hot / Warm) -> Qualified: a person confirms the lead after the call: they want to work with us,
// and their requirement is filled in. Works the same for email, LinkedIn and phone leads.
async function confirmQualified(id, d, by) {
  const q = (await store.read('Qualified Leads', true)).find(r => r['Lead ID'] === id);
  if (!q) throw new Error('Lead not found');
  const need = (k, label) => { const v = String(d[k] || '').trim(); if (!v) throw new Error(`Fill in "${label}" first.`); return v.slice(0, 2000); };
  const set = { Stage: 'Qualified', 'Confirmed On': today(), 'Confirmed By': by,
    'Service Needed': need('service', 'Service they want'), 'Requirement Details': need('requirement', 'Their requirement'),
    'Call Done On': String(d.callOn || '').slice(0, 20) || today(), Budget: String(d.budget || '').slice(0, 200), Timeline: String(d.timeline || '').slice(0, 200),
    'Decision Maker': String(d.decisionMaker || '').slice(0, 200), 'Next Step': String(d.nextStep || q['Next Step'] || '').slice(0, 500) };
  if (!d.readyToWork) throw new Error('Tick the box at the top to confirm.');
  await store.update('Qualified Leads', 'Lead ID', [{ key: id, set }]);
  log('qualified', `${q['Business Name'] || q['Contact Name']} confirmed as a qualified lead by ${by}`);
  const s = await store.settings();
  if (s.TEAM_LEADER_EMAIL) await alertTeam(s, `Qualified lead confirmed: ${q['Business Name'] || q['Contact Name']} - ${set['Service Needed']}`,
    `${by} confirmed this lead after the call. They want to work with ${s.COMPANY}.\n\nBusiness: ${q['Business Name'] || '-'}\nContact: ${q['Contact Name'] || '-'} | ${q.Email || '-'} | ${q.Phone || '-'}\nLinkedIn: ${q.LinkedIn || '-'}\nSource: ${q.Source}\n\nService: ${set['Service Needed']}\nRequirement: ${set['Requirement Details']}\nBudget: ${set.Budget || '-'}\nTimeline: ${set.Timeline || '-'}\nDecision maker: ${set['Decision Maker'] || '-'}\nCall on: ${set['Call Done On']}\nNext step: ${set['Next Step'] || '-'}`).catch(() => {});
  return set;
}
async function unconfirmQualified(id, by) {
  await store.update('Qualified Leads', 'Lead ID', [{ key: id, set: { Stage: 'Interested', 'Confirmed On': '', 'Confirmed By': '' } }]);
  log('qualified', `${id} moved back to interested by ${by}`);
}

async function upsertQualified(q) {
  if (!q.Profile) { const src = (await store.read('Raw Leads')).find(x => x['Lead ID'] === q['Lead ID']) || (await store.read('LinkedIn Leads')).find(x => x['Lead ID'] === q['Lead ID']); if (src && src.Profile) q.Profile = src.Profile; }
  const rows = await store.read('Qualified Leads', true);
  if (rows.find(r => r['Lead ID'] === q['Lead ID'])) { const { 'Lead ID': id, ...set } = q; await store.update('Qualified Leads', 'Lead ID', [{ key: id, set }]); }
  else await store.append('Qualified Leads', [q]);
}
// ---- ready-to-buy: buying signals in what a lead wrote, and the alert the team head gets
const SIGNALS = [
  [/\b(price|pricing|cost|costs|quote|quotation|estimate|budget|how much|rates?|charges?|fees?|package)\b/i, 'asked about price'],
  [/\b(call|meet|meeting|zoom|google meet|teams|chat|discuss|talk|schedule|appointment|available|availability)\b/i, 'wants to talk / meet'],
  [/\b(when can|how soon|timeline|start|asap|urgent|this week|next week|this month|deadline|launch)\b/i, 'asked about timing'],
  [/\b(proposal|portfolio|samples?|case stud(y|ies)|examples?|details|brochure|more info(rmation)?)\b/i, 'asked for details / proposal'],
  [/\b(interested|sounds good|let'?s (do|go|proceed)|go ahead|we need|we are looking|looking for|need help|yes please)\b/i, 'said they are interested / have a need'],
];
function buyingSignals(text) { const t = String(text || '').slice(0, 3000); return SIGNALS.filter(([re]) => re.test(t)).map(([, why]) => why); }
function hotAlert(s, lead, a, text, sig, channel) {
  const first = String(lead['Contact Name'] || '').trim().split(/\s+/)[0] || 'there';
  const issues = String(lead['Website Issues'] || '').split(';').map(x => x.trim()).filter(Boolean).slice(0, 3);
  const service = a.service_needed || lead['Best Service'] || String(lead['What They Need'] || '').split(':')[0] || 'our services';
  const opener = `Hi ${first}, this is ${s.TEAM_LEADER_NAME || 'the team lead'} from ${s.COMPANY}. Thanks for your reply about ${service}.` + (issues.length ? ` I had a quick look at ${lead['Business Name'] || 'your business'}: ${issues[0]}${issues[1] ? ', and ' + issues[1] : ''}.` : '') + ' Can I ask a couple of questions about what you want to achieve, then share how we would do it and a rough price?';
  const heat = a.lead_score || (sig.length >= 2 ? 'Hot' : 'Warm');
  return {
    subject: `${heat === 'Hot' ? 'READY TO BUY' : 'Hot lead'} (${channel}): ${lead['Business Name'] || lead['Contact Name'] || lead.Email} - ${service}`.slice(0, 180),
    body: [`${heat === 'Hot' ? 'This lead looks READY TO BUY. Please call or reply today.' : 'This lead is interested. Please follow up today.'}`, '',
      `WHO\nBusiness: ${lead['Business Name'] || '-'}\nContact: ${lead['Contact Name'] || '-'} | ${lead.Email || '-'} | ${lead.Phone || 'no phone'}\nWebsite: ${lead.Website || '-'}${lead.LinkedIn ? '\nLinkedIn: ' + lead.LinkedIn : ''}\nWhere: ${[lead.City, lead.Country].filter(Boolean).join(', ') || '-'} | Industry: ${lead.Industry || '-'}`, '',
      `HOW HOT: ${heat}${sig.length ? '\nBuying signals: ' + sig.join(', ') : ''}${a.budget ? '\nBudget: ' + a.budget : ''}${a.timeline ? '\nTimeline: ' + a.timeline : ''}`, '',
      `WHAT THEY WANT\n${a.summary || '-'}\nService: ${service}${issues.length ? '\nWhat we found on their site: ' + issues.join('; ') : ''}`, '',
      `WHAT THEY WROTE\n${String(text || '').slice(0, 1200)}`, '',
      `SUGGESTED CALL OPENER\n"${opener}"`, '',
      `NEXT STEP\n${a.next_step || 'Call or reply today, book a 20-minute call, then send a short proposal with a price range.'}${a.reply ? '\n\nThe agent already replied to them:\n' + String(a.reply).slice(0, 600) : ''}`].join('\n'),
    heat,
  };
}
async function alertTeam(s, subject, body) {
  try {
    await mail.send({ to: s.TEAM_LEADER_EMAIL, from: workingInbox(), subject, text: `Hi ${s.TEAM_LEADER_NAME || 'team'},\n\n${body}\n\nSaved in Qualified Leads.\n- ${s.COMPANY} LeadPilot AI`, fromName: `${s.COMPANY} LeadPilot AI` });
    log('alerts', 'Team leader alerted: ' + subject);
  } catch (e) { log('alerts', 'Could not alert team leader: ' + e.message, 'error'); }
}

// ---------------------------------------------------------------- 04 LinkedIn prospects
// "Simon Lockyer - and CEO @ The British School of Milan | LinkedIn" -> name, title, company
function parseLinkedIn(title, snippet) {
  const parts = String(title || '').replace(/\s*[|\-–]\s*LinkedIn.*$/i, '').split(/\s+[-–|]\s+/).map(x => x.trim());
  const name = parts[0] || '', role = parts[1] || '';
  let company = ((role.match(/(?:@|\bat)\s+(.+)$/i) || [])[1] || '').trim() || parts[2] || '';
  if (!company) company = ((String(snippet || '').match(/Experience:\s*([^·|•\n]+)/i) || [])[1] || '').trim();
  return { name, title: role.replace(/^and\s+/i, ''), company: company.replace(/\s*[|·•].*$/, '').replace(/\.\.\.$/, '').trim() };
}
// Messages written without AI, so every prospect always has something ready to send
function linkedinPlain(s, p) {
  const first = ai.firstName(p.name);
  return {
    connection_note: `Hi ${first}, I help businesses${p.location ? ' in ' + p.location : ''} grow with sharper websites, search visibility and marketing. Would be glad to connect.`.slice(0, 250),
    first_message: `Thanks for connecting, ${first}. I'm ${s.SENDER_NAME} from ${s.COMPANY} (${s.WEBSITE}). We help ${p.company ? 'companies like ' + p.company : 'businesses like yours'} get more enquiries through a sharper website, better Google and AI search visibility, and simple marketing.\n\nWould a free 10-minute review of your online presence be useful?`,
  };
}

async function linkedinProspects(s, opts = {}) {
  if (!String(s.LEAD_SOURCES || 'linkedin').toLowerCase().includes('linkedin') && !opts.force) return 'LinkedIn research is switched off (Settings → Lead finding → Lead sources)';
  const prof = opts.noProfile ? null : nextProfile(opts.profile);
  if (prof) s = ai.overlay(s, prof);
  const industry = opts.industry || weightedPick(list(s.INDUSTRIES), (state.focus || {}).industries), city = opts.city || weightedPick(list(s.CITIES), (state.focus || {}).cities);
  // the free web search gives about 10 results a search and no OR: one search per role instead
  const titles = list(s.TARGET_TITLES).length ? list(s.TARGET_TITLES) : ['founder', 'co-founder', 'CEO', 'owner', 'managing director'];
  const query = web.useApify() ? `site:linkedin.com/in (${titles.slice(0, 8).map(t => `"${t}"`).join(' OR ')}) "${industry}" "${city}"`
    : (list(s.TARGET_TITLES).slice(0, 4).length ? list(s.TARGET_TITLES).slice(0, 4) : ['founder', 'CEO', 'owner']).map(role => `linkedin ${role} ${industry} ${city}`).join('\n');
  log('linkedin', `Searching LinkedIn via ${web.useApify() ? 'Google (Apify)' : 'free web search'}: ${industry} in ${city}`);
  const pages = await web.googleSearch(query);
  const keyOf = u => (String(u || '').toLowerCase().split('/in/')[1] || '').split(/[/?#]/)[0];
  const existing = new Set((await store.read('LinkedIn Leads')).map(r => keyOf(r['LinkedIn URL'])).filter(Boolean));
  const max = Number(s.LINKEDIN_PER_RUN || 10);
  const people = []; let skippedLi = 0;
  for (const page of pages) for (const r of (page.organicResults || [])) {
    const url = String(r.url || '').split('?')[0]; const k = keyOf(url);
    if (!/linkedin\.com\/in\//i.test(url) || !k || existing.has(k) || people.length >= max) continue;
    existing.add(k);
    const person = { ...parseLinkedIn(r.title, r.description), url, snippet: r.description || '', industry, location: city };
    // same targeting as map leads: no competitors, investors or accelerators (Settings -> SKIP_CATEGORIES)
    const kind = [person.title, person.company, person.snippet].join(' | ').toLowerCase();
    if (list(s.SKIP_CATEGORIES).some(w => kind.includes(w.toLowerCase()))) { skippedLi++; continue; }
    people.push(person);
  }
  const rows = [];
  for (const p of people) {
    const a = await linkedinMessages(s, p);
    if (Number(s.MIN_FIT_TO_ADD) > 0 && Number(a.fit_score) > 0 && Number(a.fit_score) < Number(s.MIN_FIT_TO_ADD)) { skippedLi++; continue; } // the AI says they do not need us
    rows.push({ Profile: prof ? prof['Profile ID'] : '', 'Lead ID': newId('LI'), 'Date Found': today(), Name: p.name, Title: p.title, Company: p.company, Industry: industry, Location: city, 'LinkedIn URL': p.url, 'Fit Score': a.fit_score || '', 'Best Service': a.best_service || '', 'Connection Note': clean(a.connection_note).slice(0, 280), 'First Message': clean(a.first_message), Status: 'To Connect', Notes: a.plain ? 'Messages written without AI' : '' });
  }
  await store.append('LinkedIn Leads', rows);
  // also reach them by email: find their company's website and email address, and queue it for pitching
  const emailed = rows.length ? await emailLinkedInCompanies(s, rows) : 0;
  const msg = `Added ${rows.length} LinkedIn prospects (${industry}, ${city}), ${emailed} of their companies queued for email` + (skippedLi ? ` (skipped ${skippedLi}: competitor, investor or low AI fit)` : '');
  log('linkedin', msg); return msg;
}
// AI-written connection note + first message, or plain ones when the AI is out (never empty)
async function linkedinMessages(s, p) {
  if (ai.canUse('low')) {
    try {
      const nt = await templates('LinkedIn connection note'), mt = await templates('LinkedIn first message');
      const a = await gemini(P.linkedin(s, p, nt.length ? pick(nt) : null, mt.length ? pick(mt) : null), s.GEMINI_MODEL, { priority: 'low' });
      if (a && a.connection_note && a.first_message) return a;
    } catch (e) { if (!aiUnavailable(e)) log('linkedin', 'AI error: ' + e.message, 'warn'); }
  }
  return { ...linkedinPlain(s, p), plain: true };
}
// The address that belongs to this person (their name is in it), e.g. priya@ or p.shah@ for "Priya Shah"
function personalEmail(name, emails) {
  const parts = String(name || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').split(/[^a-z]+/).filter(p => p.length >= 3);
  return (emails || []).find(e => { const l = String(e).split('@')[0].toLowerCase(); return parts.some(p => l.includes(p)); }) || '';
}
// Email of a LinkedIn prospect: saved one, one they wrote in their reply, or the one an earlier search wrote in Notes
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
function knownLinkedInEmail(r) {
  if (validEmail(r.Email)) return { email: String(r.Email).trim(), how: r['Email Found How'] || 'saved' };
  const said = (String(r['Their Reply'] || '').match(EMAIL_RE) || [])[0];
  if (said) return { email: said.toLowerCase(), how: 'they shared it in their reply' };
  const noted = (String(r.Notes || '').match(/Email search: ([^\s(|]+@[^\s(|]+)/) || [])[1];
  if (noted) return { email: noted, how: 'company email (found by the agent)' };
  return null;
}
// For an interested LinkedIn lead: make sure we have an email for them (search now if needed) and copy it to Qualified Leads
async function linkedinEmailFor(s, r) {
  let k = knownLinkedInEmail(r);
  if (!k && r.Company && !/Email search:/.test(String(r.Notes || ''))) {
    await emailLinkedInCompanies(s, [r]).catch(e => log('linkedin', 'Email search failed: ' + e.message, 'warn'));
    const fresh = (await store.read('LinkedIn Leads', true)).find(x => x['Lead ID'] === r['Lead ID']);
    if (fresh) k = knownLinkedInEmail(fresh);
  }
  if (k && !validEmail(r.Email)) await store.update('LinkedIn Leads', 'Lead ID', [{ key: r['Lead ID'], set: { Email: k.email, 'Email Found How': k.how } }]).catch(() => {});
  return k;
}
async function syncQualifiedEmail(id, email) {
  const q = (await store.read('Qualified Leads', true)).find(r => r['Lead ID'] === id);
  if (q && String(q.Email || '').toLowerCase() !== String(email).toLowerCase()) await store.update('Qualified Leads', 'Lead ID', [{ key: id, set: { Email: email } }]);
}
const NOT_COMPANY_SITE =/(^|\.)(linkedin|facebook|instagram|twitter|x|youtube|wikipedia|crunchbase|glassdoor|indeed|zoominfo|bloomberg|yelp|tripadvisor|justdial|indiamart|google|apollo|rocketreach|signalhire|pitchbook|dnb|owler|ambitionbox|naukri|naukrigulf|jooble|bayt|gulftalent|monster|tracxn|medium|github|reddit|quora|amazon)\.[a-z.]+$/;
// For LinkedIn prospects: Google their company, take its own website, find an email, add it to Raw Leads so it is pitched like any other lead
async function emailLinkedInCompanies(s, rows) {
  const todo = rows.filter(r => r.Company && r.Company.length > 1).slice(0, 10);
  if (!todo.length) return 0;
  const raw = await store.read('Raw Leads', true);
  const known = new Map(); for (const r of raw) { const d = web.domainOf(r.Website); if (d) known.set(d, r); }
  const q = r => `"${r.Company}" ${r.Location || ''}`.trim();
  let pages = [];
  try { pages = await web.googleSearch(todo.map(q).join('\n')); } catch (e) { log('linkedin', 'Company search failed: ' + e.message, 'warn'); return 0; }
  const byQuery = {}; for (const pg of pages) { const t = (pg.searchQuery && pg.searchQuery.term) || ''; byQuery[t] = (byQuery[t] || []).concat(pg.organicResults || []); }
  const add = [], notes = [];
  for (const r of todo) {
    const site = (byQuery[q(r)] || []).map(x => x.url).find(u => { const d = web.domainOf(u); return d && !NOT_COMPANY_SITE.test(d); });
    if (!site) { notes.push({ key: r['Lead ID'], set: { Notes: [r.Notes, 'Email search: company website not found'].filter(Boolean).join(' | ') } }); continue; }
    const d = web.domainOf(site), website = 'https://' + new URL(site).hostname;
    if (known.has(d)) {
      const k = known.get(d), mail1 = personalEmail(r.Name, [k.Email].filter(Boolean)) || k.Email || '';
      notes.push({ key: r['Lead ID'], set: { ...(mail1 && !r.Email ? { Email: mail1, 'Email Found How': 'company email (already in Raw Leads)' } : {}), Notes: [r.Notes, `Email search: company already in Raw Leads (${k['Lead ID']})`].filter(Boolean).join(' | ') } }); continue;
    }
    const found = await discoverEmail(s, website, d);
    const own = personalEmail(r.Name, found.all || []);
    const email = own || found.email;
    const id = newId('L');
    add.push({ Profile: r.Profile || '', 'Lead ID': id, 'Date Found': today(), Source: 'LinkedIn', 'Business Name': r.Company, Industry: r.Industry, City: r.Location, Website: website, Email: email,
      'Contact Name': r.Name, LinkedIn: r['LinkedIn URL'], Status: email ? 'New' : 'No Email',
      Notes: [`From LinkedIn: ${r.Name}, ${r.Title}`, found.how && found.how !== 'website' ? `Email ${found.how}` : ''].filter(Boolean).join(' | ') });
    known.set(d, add[add.length - 1]);
    const how = own ? 'their own email, on the company website' : found.email ? 'company email (' + (found.how || 'website') + ')' : '';
    notes.push({ key: r['Lead ID'], set: { ...(email && !r.Email ? { Email: email, 'Email Found How': how } : {}), Notes: [r.Notes, `Email search: ${email || 'no email found'} (Raw Leads ${id})`].filter(Boolean).join(' | ') } });
  }
  if (add.length) await store.append('Raw Leads', add);
  if (notes.length) await store.update('LinkedIn Leads', 'Lead ID', notes);
  return add.filter(r => r.Status === 'New').length;
}

// ---------------------------------------------------------------- 04b recheck (every 6 hours)
// Leads that had no email get another search (new methods find more), LinkedIn prospects get emailed and their empty messages filled
async function recheck(s) {
  const out = [];
  // 1) Raw leads without an email: up to 15 per run, each tried at most twice
  const raw = (await store.read('Raw Leads', true)).filter(r => r.Status === 'No Email' && r.Website && (state.rechecked[r['Lead ID']] || 0) < 2).slice(0, 15);
  const fixes = [];
  for (const r of raw) {
    state.rechecked[r['Lead ID']] = (state.rechecked[r['Lead ID']] || 0) + 1;
    const found = await discoverEmail(s, r.Website, web.domainOf(r.Website));
    if (found.email) fixes.push({ key: r['Lead ID'], set: { Email: found.email, Status: 'New', Notes: [r.Notes, `${today()}: email ${found.how === 'website' ? 'found on re-check' : found.how}`].filter(Boolean).join(' | ') } });
  }
  persist();
  if (fixes.length) await store.update('Raw Leads', 'Lead ID', fixes);
  if (raw.length) out.push(`re-checked ${raw.length} leads without email, found ${fixes.length}`);
  // 2) LinkedIn prospects: fill empty messages, then look for their company's email
  const li = await store.read('LinkedIn Leads', true);
  const empty = li.filter(r => !String(r['First Message'] || '').trim()).slice(0, 25);
  const fill = [];
  for (const r of empty) {
    const p = { ...parseLinkedIn(`${r.Name} - ${r.Title}`, ''), name: r.Name, company: r.Company || parseLinkedIn(`${r.Name} - ${r.Title}`, '').company, industry: r.Industry, location: r.Location };
    const a = await linkedinMessages(s, p);
    fill.push({ key: r['Lead ID'], set: { Company: p.company || r.Company || '', 'Connection Note': clean(a.connection_note).slice(0, 280), 'First Message': clean(a.first_message), 'Fit Score': r['Fit Score'] || a.fit_score || '', 'Best Service': r['Best Service'] || a.best_service || '' } });
    r.Company = p.company || r.Company;
  }
  if (fill.length) { await store.update('LinkedIn Leads', 'Lead ID', fill); out.push(`wrote messages for ${fill.length} LinkedIn prospects`); }
  // older prospects: copy an email found earlier (written in Notes) into the Email column
  const back = li.filter(r => !validEmail(r.Email)).map(r => ({ r, k: knownLinkedInEmail(r) })).filter(x => x.k);
  if (back.length) { await store.update('LinkedIn Leads', 'Lead ID', back.map(({ r, k }) => ({ key: r['Lead ID'], set: { Email: k.email, 'Email Found How': k.how } }))); out.push(`saved emails for ${back.length} LinkedIn prospects`); }
  const unsearched = li.filter(r => !/Email search:/.test(String(r.Notes || '')) && r.Company);
  if (unsearched.length) out.push(`${await emailLinkedInCompanies(s, unsearched)} LinkedIn companies queued for email`);
  const msg = out.join(', ') || 'Nothing to re-check';
  log('recheck', msg); return msg;
}

// ---------------------------------------------------------------- 05 LinkedIn follow-up + alert
async function linkedinFollow(s) {
  const rows = await store.read('LinkedIn Leads', true);
  const work = rows.filter(r => {
    const reply = String(r['Their Reply'] || '').trim();
    return (reply && !String(r['Suggested Reply'] || '').trim()) || (String(r.Status).toLowerCase() === 'interested' && !String(r['Forwarded To Team'] || '').trim());
  }).slice(0, 15);
  if (!work.length) return 'Nothing new';
  for (const r of work) {
    let a;
    const em = await linkedinEmailFor(s, r); // so we can also reply to them by email
    if (em) r.Email = em.email;
    try { a = (await gemini(P.linkedinReply(s, r), s.GEMINI_MODEL, { priority: 'send' })) || { category: 'other' }; } catch (e) {
      if (aiUnavailable(e)) { log('linkedin', `LinkedIn replies are waiting for the AI: ${e.message}`, 'warn'); break; } // handled on the next run
      a = { category: 'other' };
    }
    const forward = String(r.Status).toLowerCase() === 'interested' || a.category === 'interested';
    const set = { 'AI Category': a.category || '' };
    const sug = clean(a.suggested_reply);
    if (sug && !String(r['Suggested Reply'] || '').trim()) set['Suggested Reply'] = sug;
    if (forward) { set.Status = 'Interested'; set['Forwarded To Team'] = s.TEAM_LEADER_EMAIL ? today() : 'no team email set'; }
    else if (a.category === 'not_interested') set.Status = 'Not Interested';
    await store.update('LinkedIn Leads', 'Lead ID', [{ key: r['Lead ID'], set }]);
    if (forward) {
      await upsertQualified({ 'Lead ID': r['Lead ID'], 'Date Qualified': today(), Source: 'LinkedIn', 'Business Name': r.Company, 'Contact Name': r.Name, LinkedIn: r['LinkedIn URL'], Email: em ? em.email : '', Country: r.Location, 'Service Needed': a.service_needed || r['Best Service'], 'Lead Score': a.lead_score || 'Warm', 'Their Message': String(r['Their Reply'] || '').slice(0, 1500), Summary: a.summary || '', 'Next Step': a.next_step || '', Owner: s.TEAM_LEADER_NAME || '', 'Team Alerted': s.TEAM_LEADER_EMAIL ? today() : '' });
      if (s.TEAM_LEADER_EMAIL) await alertTeam(s, `Hot lead (LinkedIn): ${r.Name} - ${r.Company}`,
        `A LinkedIn lead is interested. Please continue the conversation from your LinkedIn${s.TEAM_LEADER_LINKEDIN ? ' (' + s.TEAM_LEADER_LINKEDIN + ')' : ''}.\n\nName: ${r.Name}\nRole: ${r.Title} at ${r.Company}\nLocation: ${r.Location}\nLinkedIn profile: ${r['LinkedIn URL']}\nEmail: ${em ? em.email + ' (' + em.how + ')' : 'not found yet - the suggested reply asks them for it'}\nService needed: ${a.service_needed || r['Best Service']}\nLead score: ${a.lead_score || 'Warm'}\n\nOur message:\n${r['First Message']}\n\nTheir reply:\n${r['Their Reply'] || '(marked interested by the team)'}\n\nSummary: ${a.summary || '-'}\nSuggested next step: ${a.next_step || '-'}\n\nSuggested reply you can send:\n${sug || r['Suggested Reply'] || '-'}`);
    }
    log('linkedin', `${r.Name}: ${a.category}${forward ? ', forwarded to team leader' : ''}`);
  }
  return `Handled ${work.length} LinkedIn updates`;
}


// ---------------------------------------------------------------- 07 AI advisor & risk manager
// Every hour: reads the results, finds risks, fixes the safe ones by itself, steers lead finding toward the industries
// and cities that reply, and (once a day) the AI writes a short brief for the owner and the team head.
const since = n => new Date(Date.now() + 5.5 * 3600e3 - n * 864e5).toISOString().slice(0, 10);
const pct = (a, b) => b ? Math.round(a / b * 1000) / 10 : 0;
const foundBy = r => { const m = String(r.Notes || '').match(/Found by: "([^"]+)" in ([^|]+)/); return m ? { ind: m[1].trim(), city: m[2].trim() } : null; };
const LOGIN_FAIL = /invalid login|5\.7\.8|5\.7\.9|534|535|log in with your web browser|username and password not accepted/i;
function weightedPick(arr, w) {
  const ws = arr.map(x => Math.max(0.2, Number((w || {})[String(x).toLowerCase()] || 1))), tot = ws.reduce((a, b) => a + b, 0);
  let r = Math.random() * tot; for (let i = 0; i < arr.length; i++) { r -= ws[i]; if (r <= 0) return arr[i]; } return arr[arr.length - 1];
}
function segments(rows, key) {
  const seg = {};
  for (const r of rows) { const k = key(r); if (!k) continue; const o = seg[k] = seg[k] || { name: k, sent: 0, replied: 0, interested: 0 }; o.sent++; if (r['Last Reply On']) o.replied++; if (r.Status === 'Interested') o.interested++; }
  return Object.values(seg).map(o => ({ ...o, replyRate: pct(o.replied, o.sent) }));
}
// weight for each search term: better replies = searched more often, many sends with no reply = searched less
function focusWeights(terms, segs) {
  const out = {};
  for (const t of terms) {
    const tl = t.toLowerCase(), words = tl.split(/[^a-z]+/).filter(w => w.length > 3);
    const mine = segs.filter(g => g.name.toLowerCase() === tl || words.some(w => g.name.toLowerCase().includes(w)));
    const sent = mine.reduce((a, g) => a + g.sent, 0); if (sent < 8) continue;
    const rr = mine.reduce((a, g) => a + g.replied, 0) / sent, ir = mine.reduce((a, g) => a + g.interested, 0) / sent;
    out[tl] = Math.round(Math.max(0.3, Math.min(4, sent >= 25 && rr === 0 ? 0.4 : 1 + rr * 25 + ir * 60)) * 10) / 10;
  }
  return out;
}
async function advisorRun(s, opts = {}) {
  const raw = await store.read('Raw Leads', true), rep = await store.read('Replies', true).catch(() => []), d7 = since(7), d14 = since(14), day = today();
  const own = raw.filter(r => !/^Import/i.test(String(r.Source || '')));
  const sent7 = raw.filter(r => String(r['Pitched On'] || '') >= d7), bounced7 = sent7.filter(r => r.Status === 'Bounced');
  const human = rep.filter(r => String(r['Received On'] || '').slice(0, 10) >= d7 && !['automatic', 'out_of_office', 'new'].includes(r.Category));
  const unsub7 = human.filter(r => r.Category === 'unsubscribe').length, interested7 = human.filter(r => r.Category === 'interested').length;
  const rules = qualRules(s), waiting = raw.filter(r => ['New', 'Low Fit'].includes(r.Status) && validEmail(r.Email));
  const ready = waiting.filter(r => !yes(s.PITCH_ONLY_QUALIFIED || 'no') || ['Qualified', 'High-Priority'].includes(leadStage(r, s, rules))).length;
  const inb = inboxHealth(s), working = inb.filter(i => !i.paused), capacity = working.reduce((t, i) => t + i.limit, 0);
  const stuck = raw.filter(r => r.Status === 'Send Failed' && !r['Pitched On'] && LOGIN_FAIL.test(String(r.Notes || '').split(' | ').pop()));
  const skipWords = list(s.SKIP_CATEGORIES).map(x => x.toLowerCase());
  const rivals = skipWords.length ? waiting.filter(r => skipWords.some(w => (String(r.Industry || '') + ' | ' + String(r['Business Name'] || '')).toLowerCase().includes(w))) : [];
  const risks = [], actions = [], auto = yes(s.AUTO_FIX ?? 'yes');
  const add = (level, title, detail, fix) => risks.push({ level, title, detail, fix: fix || '' });
  // 1. sends that failed only because an inbox's Gmail login stopped working: queue them again for the inboxes that work
  if (stuck.length) {
    if (auto && working.length) { await store.update('Raw Leads', 'Lead ID', stuck.map(r => ({ key: r['Lead ID'], set: { Status: 'New', Notes: [r.Notes, `${day}: advisor - the send failed because an inbox login stopped working; queued again for a working inbox`].join(' | ').slice(-1500) } }))); actions.push(`Queued ${stuck.length} lead(s) again whose email failed only because an inbox's Gmail login stopped working`); }
    else add('warn', `${stuck.length} leads stuck after inbox login errors`, 'Their email failed only because an inbox could not log in to Gmail.', 'Fix the inbox (new App Password) or turn it off');
  }
  // 2. competitors waiting in the queue
  if (rivals.length) {
    if (auto) { await store.update('Raw Leads', 'Lead ID', rivals.map(r => ({ key: r['Lead ID'], set: { Status: 'Rejected', Notes: [r.Notes, `${day}: advisor - competitor, not emailed - was ${r.Status}`].filter(Boolean).join(' | ').slice(-1500) } }))); actions.push(`Stopped ${rivals.length} competitor lead(s) before they were emailed`); }
    else add('warn', `${rivals.length} competitors waiting to be emailed`, 'They match your skip list.', 'Mark them Rejected');
  }
  // 3. bounces (Gmail limits accounts above about 5%)
  const bRate = pct(bounced7.length, sent7.length);
  if (sent7.length >= 40 && bRate > 5) {
    if (auto && String(s.GUESS_EMAILS || 'no').toLowerCase() === 'yes') { await store.saveSettings({ GUESS_EMAILS: 'no' }); actions.push(`Bounce rate ${bRate}%: stopped guessing info@ addresses (the main cause of bounces)`); }
    add('high', `Bounce rate ${bRate}% in 7 days`, `${bounced7.length} of ${sent7.length} emails bounced. Above 5% Gmail starts limiting your inboxes.`, 'Only email addresses found on the website; check the bounced list');
  } else if (sent7.length >= 40 && bRate > 3) add('warn', `Bounce rate ${bRate}% in 7 days`, `${bounced7.length} of ${sent7.length} emails bounced (keep it under 3%).`, 'Watch it; guessed addresses bounce most');
  // 4. unsubscribes / complaints
  const uRate = pct(unsub7, sent7.length);
  if (sent7.length >= 50 && uRate > 2) add('high', `Unsubscribe rate ${uRate}%`, `${unsub7} people asked to be removed this week. Too many complaints hurt delivery.`, 'Target closer to your ideal customer and soften the first email');
  // 4b. subject-line test: which style gets most replies
  if (yes(s.TEST_SUBJECTS || 'yes')) {
    const st = subjectStats(raw), done = Object.values(st).reduce((x, y) => x + y.sent, 0);
    const line = Object.entries(st).map(([k, v]) => `${k} ${v.replied}/${v.sent} (${pct(v.replied, v.sent)}%)`).join(', ');
    if (Object.values(st).every(v => v.sent >= MIN_TEST)) { const best = Object.entries(st).sort((a, b) => (b[1].replied + 1) / (b[1].sent + 2) - (a[1].replied + 1) / (a[1].sent + 2))[0][0]; add('ok', `Subject test: "${best}" style wins`, `Replies per style: ${line}. Most new emails now use it.`); }
    else if (done) add('ok', 'Subject test running', `Replies per style so far: ${line}. A winner is picked after ${MIN_TEST} emails each.`);
  }
  // 5. inboxes
  for (const i of inb.filter(i => i.paused)) add(i.off ? 'ok' : 'warn', `${i.off ? 'Inbox turned off' : 'Inbox paused'}: ${i.user}`, i.reason || '', i.off ? '' : /login/i.test(i.reason || '') ? 'Make a new App Password for it (Connections page), or turn it off' : 'It turns on again by itself');
  if (!working.length) add('high', 'No inbox can send', 'Every sending inbox is paused or off.', 'Fix an inbox on the Connections page');
  // 6. pipeline: will the agent run out of good leads?
  if (capacity && ready < capacity) add('warn', `Only ${ready} qualified leads waiting`, `Your inboxes can send about ${capacity} emails a day.`, 'Lead finding keeps adding more; add cities or industries to grow faster');
  // 6b. Apify credit (paid lead source): warn early; when it is out the free sources take over by themselves
  const ap = await web.apifyUsage().catch(() => null);
  if (ap && ap.paused) add('warn', 'Apify paused: credit used up or blocked', `Lead finding uses the free sources until ${new Date(ap.until).toLocaleString()}, then tries Apify again. (${ap.why})`, 'Upgrade Apify, or wait for next month\'s credit');
  else if (ap && ap.limit && ap.used / ap.limit >= 0.8) add(ap.used / ap.limit >= 0.95 ? 'high' : 'warn', `Apify credit ${Math.round(ap.used / ap.limit * 100)}% used this month`, `$${ap.used.toFixed(2)} of $${ap.limit.toFixed(2)}. When it runs out, lead finding switches to the free sources by itself.`, 'Nothing to do; upgrade Apify if you want Google Maps quality all month');
  // 7. results
  const sentAll = sent7.length, rRate = pct(human.length, sentAll);
  if (sentAll >= 100 && rRate < 1) add('warn', `Reply rate ${rRate}% this week`, `${human.length} real replies from ${sentAll} emails.`, 'Try a shorter first email that names one problem on their site, and ask an easy question');
  // insights: what replies (own leads emailed in the last 14 days, or all time if too few)
  let pool = own.filter(r => String(r['Pitched On'] || '') >= d14); if (pool.length < 60) pool = own.filter(r => r['Pitched On']);
  const byInd = segments(pool, r => (foundBy(r) || {}).ind || String(r.Industry || '').toLowerCase()).filter(g => g.sent >= 5);
  const byCity = segments(pool, r => (foundBy(r) || {}).city || String(r.City || '')).filter(g => g.sent >= 5);
  const rank = a => a.slice().sort((x, y) => y.interested - x.interested || y.replyRate - x.replyRate || y.sent - x.sent);
  const top = rank(byInd).filter(g => g.replied).slice(0, 5), bottom = byInd.filter(g => g.sent >= 15 && !g.replied).sort((a, b) => b.sent - a.sent).slice(0, 5);
  // steer lead finding toward what works
  const focus = { industries: focusWeights(list(s.INDUSTRIES), byInd), cities: focusWeights(list(s.CITIES), byCity), at: new Date().toISOString() };
  if (yes(s.AUTO_FOCUS ?? 'yes')) state.focus = focus;
  const up = Object.entries(focus.industries).filter(([, w]) => w > 1.3).map(([k]) => k), down = Object.entries(focus.industries).filter(([, w]) => w < 0.8).map(([k]) => k);
  if (yes(s.AUTO_FOCUS ?? 'yes') && (up.length || down.length)) actions.push(`Lead finding steered: more ${up.slice(0, 4).join(', ') || '-'}; less ${down.slice(0, 4).join(', ') || '-'}`);
  const stats = { sent7: sentAll, bounceRate: bRate, replies7: human.length, replyRate: rRate, interested7, unsub7, ready, capacity, inboxesWorking: working.length, inboxes: inb.length };
  // the AI brief, once a day (a plain one when the AI is not available)
  const prev = state.advisor || {};
  let brief = prev.day === day && !opts.force ? prev.brief : null;
  if (!brief && ai.canUse('low')) {
    try {
      const a = await gemini(`You are the head of sales operations at ${s.COMPANY}${s.COMPANY_DESCRIPTION ? ', ' + s.COMPANY_DESCRIPTION : ''}. ${s.COMPANY} sells: ${String(s.SERVICES || '').slice(0, 300)}.\nThis is the AI lead agent's last 7 days:\n${JSON.stringify({ stats, risks: risks.map(r => r.title), bestSegments: top, noReplySegments: bottom, changesMade: actions })}\n\nWrite a short brief for the owner in plain, simple English: what worked, what did not, the single most important thing to do next, and the biggest risk. Be concrete (use the numbers and segment names). No hype.\nReturn ONLY JSON: {"bullets": ["4 or 5 short sentences"]}`, s.GEMINI_MODEL, { priority: 'low' });
      if (a && Array.isArray(a.bullets) && a.bullets.length) brief = a.bullets.map(x => clean(String(x))).filter(Boolean).slice(0, 6);
    } catch (e) { log('advisor', 'AI brief skipped: ' + e.message, 'warn'); }
  }
  if (!brief) brief = [
    `This week: ${sentAll} emails sent, ${human.length} real replies (${rRate}%), ${interested7} interested.`,
    top.length ? `Best so far: ${top.slice(0, 3).map(g => `${g.name} (${g.replied}/${g.sent} replied)`).join(', ')}.` : 'Not enough replies yet to see which industries work best.',
    bottom.length ? `No replies yet from: ${bottom.slice(0, 3).map(g => `${g.name} (${g.sent} sent)`).join(', ')}.` : '',
    risks.find(r => r.level === 'high') ? `Biggest risk: ${risks.find(r => r.level === 'high').title}.` : 'No serious risk right now.',
  ].filter(Boolean);
  const newHigh = risks.filter(r => r.level === 'high' && !(prev.risks || []).some(p => p.title === r.title));
  for (const r of newHigh) alarm('advisor', r.title, `${r.detail} ${r.fix ? 'What to do: ' + r.fix : ''}`.trim());
  const today_actions = prev.day === day ? [...(prev.actions || [])] : [];
  for (const a of actions) today_actions.unshift(`${new Date().toISOString().slice(11, 16)} UTC - ${a}`);
  state.advisor = { at: new Date().toISOString(), day, brief, risks, actions: today_actions.slice(0, 20), top, bottom, stats, focus: { up, down } };
  persist();
  for (const a of actions) log('advisor', a);
  return `${risks.filter(r => r.level !== 'ok').length} risk(s), ${actions.length} automatic fix(es)` + (actions.length ? ': ' + actions.join('; ') : '');
}

// ---------------------------------------------------------------- 06 daily report
async function dailyReport(s) {
  const to = String(s.REPORT_EMAILS || s.TEAM_LEADER_EMAIL || '').trim();
  if (!to) return 'No report email set';
  const t = today();
  const raw = await store.read('Raw Leads', true), qual = await store.read('Qualified Leads', true), li = await store.read('LinkedIn Leads', true);
  const n = f => raw.filter(f).length;
  const tq = qual.filter(q => String(q['Date Qualified']) === t);
  const body = `Daily report - ${t}\n\nTODAY\nNew leads found: ${n(r => String(r['Date Found']) === t)}\nFirst emails sent: ${n(r => String(r['Pitched On']) === t)}\nFollow-ups sent: ${n(r => String(r['Follow-up 1 On']) === t || String(r['Follow-up 2 On']) === t)}\nReplies received: ${n(r => String(r['Last Reply On']) === t)}\nNew qualified leads: ${tq.length}\nNew LinkedIn prospects: ${li.filter(r => String(r['Date Found']) === t).length}\n\n` +
    (tq.length ? 'QUALIFIED TODAY\n' + tq.map(q => `- ${q['Business Name'] || q['Contact Name']} (${q.Source}) - ${q['Service Needed']} - ${q['Lead Score']}`).join('\n') + '\n\n' : '') +
    `ALL TIME\nRaw leads: ${raw.length} (waiting: ${n(r => r.Status === 'New')}, no email: ${n(r => r.Status === 'No Email')})\nEmailed: ${n(r => r['Pitched On'])} | Replied: ${n(r => r['Last Reply On'])} | Interested: ${n(r => r.Status === 'Interested')} | Bounced: ${n(r => r.Status === 'Bounced')}\nQualified: ${qual.length}\nLinkedIn: ${li.length} total, ${li.filter(r => r.Status === 'To Connect').length} waiting to connect\n\n- ${s.COMPANY} LeadPilot AI`;
  const adv = state.advisor; const advText = adv ? `\n\nAI ADVISOR\n${(adv.brief || []).map(b => '- ' + b).join('\n')}${(adv.risks || []).filter(r => r.level !== 'ok').length ? '\n\nRISKS\n' + adv.risks.filter(r => r.level !== 'ok').map(r => `- [${r.level}] ${r.title}${r.fix ? ' -> ' + r.fix : ''}`).join('\n') : ''}${(adv.actions || []).length ? '\n\nFIXED AUTOMATICALLY TODAY\n' + adv.actions.map(a => '- ' + a).join('\n') : ''}` : '';
  await mail.send({ to, from: workingInbox(), subject: `${s.COMPANY} leads report - ${t}`, text: body + advText, fromName: `${s.COMPANY} LeadPilot AI` });
  return 'Report sent to ' + to;
}

// ---------------------------------------------------------------- scheduler
const JOBS = {
  find: { name: 'Find leads (all sources, until the daily target)', fn: findToTarget, every: s => Number(s.LEADS_PER_DAY ?? 200) > 0 ? 30 * 60e3 : Number(s.FIND_EVERY_HOURS || 8) * 3600e3 },
  send: { name: 'Send pitches & follow-ups (every 5 min, paced)', fn: sendEmails, every: () => 5 * 60e3 },
  replies: { name: 'Read & answer replies', fn: checkReplies, every: () => 5 * 60e3 },
  linkedin: { name: 'Find LinkedIn prospects', fn: linkedinProspects, every: s => Number(s.LINKEDIN_EVERY_HOURS || 12) * 3600e3 },
  linkedinFollow: { name: 'LinkedIn replies & team alerts', fn: linkedinFollow, every: () => 30 * 60e3 },
  recheck: { name: 'Re-check leads without email + email LinkedIn companies', fn: recheck, every: () => 6 * 3600e3 },
  report: { name: 'Daily report (8:30 PM)', fn: dailyReport, every: null },
  advisor: { name: 'AI advisor & risk check', fn: advisorRun, every: () => 60 * 60e3 },
  importSend: { name: 'Email imported leads now (starts after every import)', fn: sendImported, every: null },
  social: { name: 'Scheduled social media posts', fn: s => require('./social').runScheduled(s, (m, l) => log('social', m, l)), every: () => 5 * 60e3 },
};

// Right after an import: find emails for imported rows that only have a website, then email all imported leads straight away
async function sendImported(s, opts = {}) {
  const rows = (await store.read('Raw Leads', true)).filter(r => /^Import/i.test(String(r.Source || '')) && r.Status === 'No Email' && r.Website && !state.rechecked[r['Lead ID']]).slice(0, 100);
  const fixes = [];
  for (const r of rows) {
    state.rechecked[r['Lead ID']] = 1;
    const found = await discoverEmail(s, r.Website, web.domainOf(r.Website));
    if (found.email) fixes.push({ key: r['Lead ID'], set: { Email: found.email, Status: 'New', Notes: [r.Notes, `Email ${found.how === 'website' ? 'found on their website' : found.how}`].filter(Boolean).join(' | ') } });
  }
  persist();
  if (fixes.length) { await store.update('Raw Leads', 'Lead ID', fixes); log('send', `Found emails for ${fixes.length} of ${rows.length} imported leads that only had a website`); }
  const msg = await sendEmails(s, { ...opts, imports: true });
  return (rows.length ? `Found ${fixes.length} more emails. ` : '') + msg;
}
const EXCLUSIVE = ['send', 'importSend']; // never two sending runs at once (no lead can be emailed twice)

async function run(id, opts = {}) {
  if (running[id] && id === 'send' && opts.ids) { const t0 = Date.now(); while (running.send && Date.now() - t0 < 5 * 60e3) await sleep(2000); } // a button press waits for the regular run
  if (running[id]) return 'Already running';
  if (EXCLUSIVE.includes(id)) {
    if (id === 'send' && running.importSend) return 'Imported leads are being emailed right now';
    if (id === 'importSend') { const t0 = Date.now(); while (running.send && Date.now() - t0 < 5 * 60e3) await sleep(2000); }
  }
  running[id] = true;
  try {
    const s = await store.settings();
    ai.configure(s);
    await loadProfiles();
    const msg = await JOBS[id].fn(s, opts);
    state.lastResult[id] = { ok: true, msg, at: new Date().toISOString() };
    return msg;
  } catch (e) {
    state.lastResult[id] = { ok: false, msg: e.message, at: new Date().toISOString() };
    log(id, e.message, 'error'); throw e;
  } finally {
    state.lastRun[id] = Date.now(); running[id] = false; persist();
  }
}

let timer = null, lastSettings = null;
async function tick() {
  if (!config.isConfigured()) return;
  // a business account whose company questionnaire is not saved in its database yet: do nothing (no default targets)
  if (config.get().onboardPending && !(await require('./onboard').apply())) return;
  if (global.__AAV_WS__ && global.__AAV_WS__.id !== 'main' && !config.get().onboarded) return;
  let s;
  try { s = await store.settings(); lastSettings = s; } catch (e) { log('agent', 'Cannot read settings: ' + e.message, 'error'); return; }
  if (!yes(s.AGENT_ON)) return;
  for (const [id, j] of Object.entries(JOBS)) {
    if (running[id]) continue;
    if (id === 'report') { if (istMinutes() >= 20 * 60 + 30 && state.reportDay !== today()) { state.reportDay = today(); persist(); run(id).catch(() => {}); } continue; }
    if (!j.every) continue; // started by an action (e.g. an import), not by the clock
    if (EXCLUSIVE.includes(id) && EXCLUSIVE.some(x => running[x])) continue;
    const last = state.lastRun[id] || 0;
    if (Date.now() - last >= j.every(s)) run(id).catch(() => {});
  }
}
function start() {
  if (timer) return;
  // add any new columns / settings this version needs to the Google Sheet
  if (config.isConfigured()) store.ensureTabs().then(() => log('agent', (store.kind && store.kind() === 'supabase' ? 'Supabase tables' : 'Google Sheet tabs') + ' checked')).catch(e => log('agent', 'Could not check the ' + (store.kind && store.kind() === 'supabase' ? 'Supabase tables' : 'Sheet tabs') + ': ' + e.message, 'warn'));
  timer = setInterval(tick, 60000); setTimeout(tick, 5000); log('agent', 'Agent engine started');
}
function status() {
  const s = lastSettings || {};
  return Object.entries(JOBS).map(([id, j]) => {
    const last = state.lastRun[id] || 0;
    const every = j.every ? j.every(s) : null;
    return { id, name: j.name, running: !!running[id], lastRun: last ? new Date(last).toISOString() : null, nextRun: every ? new Date((last || Date.now()) + every).toISOString() : id === 'report' ? 'daily 20:30' : 'after each import', result: state.lastResult[id] || null };
  });
}

// A person answers a lead's reply from the Replies page: sent from the inbox they wrote to, in the same thread
async function answerReply(id, text, by) {
  const r = (await store.read('Replies', true)).find(x => x['Reply ID'] === id);
  if (!r) throw new Error('Reply not found');
  const body = String(text || '').trim();
  if (body.length < 2) throw new Error('Write your answer first.');
  const s = await store.settings();
  await mail.send({ to: r.From, from: r.Inbox || undefined, subject: 'Re: ' + String(r.Subject || '').replace(/^re:\s*/i, ''), text: body + '\n\n' + signature(as(s, r.Inbox)), fromName: senderName(as(s, r.Inbox)), inReplyTo: r['Message ID'] || undefined, references: r.References || r['Message ID'] || undefined });
  const stamp = new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 16).replace('T', ' ');
  await store.update('Replies', 'Reply ID', [{ key: id, set: { 'Our Reply': [r['Our Reply'], `[${by}, ${stamp}] ${body}`].filter(Boolean).join('\n\n').slice(0, 8000), 'Reply Status': 'Answered by ' + by, 'Answered By': by } }]);
  const lead = (await store.read('Raw Leads', true)).find(x => x['Lead ID'] === r['Lead ID']);
  if (lead) await store.update('Raw Leads', 'Lead ID', [{ key: lead['Lead ID'], set: { Notes: [lead.Notes, `${today()}: ${by} answered their reply`].filter(Boolean).join(' | ').slice(0, 1500) } }]);
  log('replies', `${by} answered ${r['Business Name']} (${r.From})`);
}

// The next email this lead would get (first email or follow-up), written by the AI or the template, for a person to check and send
const nextStage = l => l['Message ID'] && l['Pitched On'] ? (l.Status === 'Follow-up 1' || l.Status === 'Follow-up 2' ? 2 : 1) : 0;
async function draftFor(id) {
  const lead = (await store.read('Raw Leads', true)).find(r => r['Lead ID'] === id);
  if (!lead) throw new Error('Lead not found');
  const s = await store.settings(), stage = nextStage(lead);
  let e;
  const accs0 = mail.accounts(), fromD = lead['Sent From'] || (accs0[0] && accs0[0].user);
  try { e = await writeEmail(as(s, fromD), lead, stage); } catch (err) { e = null; }
  if (!e) e = fromTemplate({ ...PLAIN[stage], Name: 'Plain' }, leadVars(lead, s), stage);
  const threaded = stage > 0;
  return { subject: threaded ? 'Re: ' + String(lead['Email Subject'] || '').replace(/^re:\s*/i, '') : e.subject, body: e.body, threaded, to: lead.Email || '' };
}

// A person sends an email to a lead straight from the app (same inbox and thread as earlier emails to them)
async function emailLead(id, { to, subject, text }, by) {
  const lead = (await store.read('Raw Leads', true)).find(r => r['Lead ID'] === id);
  if (!lead) throw new Error('Lead not found');
  if (lead.Status === 'Do Not Contact') throw new Error('This lead asked not to be contacted.');
  to = String(to || lead.Email || '').trim();
  if (!validEmail(to)) throw new Error('Enter a valid email address.');
  const body = String(text || '').trim();
  if (body.length < 5) throw new Error('Write the email first.');
  const s = await store.settings(), accs = mail.accounts();
  if (!accs.length) throw new Error('Gmail is not connected (Connections page).');
  const main = accs[0].user, prev = sentFrom(lead, main), on = accs.find(a => !a.off) || accs[0];
  const from = accs.some(a => a.user === prev && !a.off) ? prev : on.user;
  const day = today();
  const threaded = !!lead['Message ID'] && to.toLowerCase() === String(lead.Email || '').toLowerCase().trim();
  const subj = String(subject || '').trim() || (threaded ? 'Re: ' + String(lead['Email Subject'] || '').replace(/^re:\s*/i, '') : 'quick idea for ' + lead['Business Name']);
  const r = await mail.send({ to, from, subject: subj, text: body + '\n\n' + signature(as(s, from)), fromName: senderName(as(s, from)), ...(threaded ? { inReplyTo: lead['Message ID'], references: lead['Message ID'] } : {}) });
  const set = { Email: to, Notes: [lead.Notes, `${day}: ${by} emailed them from the app`].filter(Boolean).join(' | ').slice(0, 1500) };
  if (!lead['Pitched On']) Object.assign(set, { Status: 'Pitched', 'Pitched On': day, 'Email Subject': subj, 'Message ID': r.messageId, 'Thread ID': r.messageId, 'Template Used': 'Written by ' + by, 'Sent From': r.from || from });
  else if (['New', 'Low Fit', 'No Email', 'Bad Email', 'Send Failed', 'Bounced'].includes(lead.Status)) set.Status = 'Pitched';
  await store.update('Raw Leads', 'Lead ID', [{ key: id, set }]);
  log('send', `${by} emailed ${lead['Business Name']} (${to}) from ${from}`);
  return { to, from };
}

// ---- Qualified leads: our next message to them, by email (sent from the app) or on LinkedIn (sent by a person from their own LinkedIn)
const stampNow = () => new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 16).replace('T', ' ');
async function qualifiedLead(id) {
  const q = (await store.read('Qualified Leads', true)).find(r => r['Lead ID'] === id);
  if (!q) throw new Error('Lead not found');
  return q;
}
async function qualifiedDraft(id, channel, latest) {
  const q = await qualifiedLead(id), s = await store.settings();
  try {
    const a = await gemini(P.qualifiedReply(s, q, channel, String(latest || '').slice(0, 3000), q['Our Replies']), s.GEMINI_MODEL, { priority: 'reply' });
    if (a && a.reply) return { text: clean(a.reply), ai: true };
  } catch (e) { if (!aiUnavailable(e)) log('replies', 'AI could not write the reply: ' + e.message, 'warn'); }
  const name = ai.firstName(q['Contact Name']) || 'there';
  return { text: `Hi ${name},\n\nThank you for your interest${q['Service Needed'] ? ' in ' + q['Service Needed'] : ''}. The easiest next step is a short 15-minute call so we can understand what you need and share a clear plan. ${s.BOOKING_LINK ? 'You can pick a time here: ' + s.BOOKING_LINK : 'Which day and time suit you this week?'}`, ai: false };
}
async function qualifiedReply(id, { channel, text, to }, by) {
  const q = await qualifiedLead(id), body = String(text || '').trim();
  if (body.length < 2) throw new Error('Write the message first.');
  const s = await store.settings(), day = today();
  let where;
  if (channel === 'email') {
    to = String(to || q.Email || '').trim();
    if (!validEmail(to)) throw new Error('This lead has no valid email address. Add one, or use LinkedIn.');
    const accs = mail.accounts(); if (!accs.length) throw new Error('Gmail is not connected (Connections page).');
    const raw = (await store.read('Raw Leads', true)).find(r => r['Lead ID'] === id || String(r.Email || '').toLowerCase().trim() === to.toLowerCase());
    const main = accs[0].user, prev = raw ? sentFrom(raw, main) : main;
    const from = accs.some(a => a.user === prev && !a.off) ? prev : (accs.find(a => !a.off) || accs[0]).user;
    const thread = raw && raw['Message ID'] && String(raw.Email || '').toLowerCase().trim() === to.toLowerCase();
    const subject = thread ? 'Re: ' + String(raw['Email Subject'] || '').replace(/^re:\s*/i, '') : `${s.COMPANY} - next steps${q['Service Needed'] ? ' for ' + q['Service Needed'] : ''}`;
    await mail.send({ to, from, subject, text: body + '\n\n' + signature(as(s, from)), fromName: senderName(as(s, from)), ...(thread ? { inReplyTo: raw['Message ID'], references: raw['Message ID'] } : {}) });
    where = `email to ${to}`;
  } else if (channel === 'linkedin') {
    where = 'LinkedIn';
    const li = (await store.read('LinkedIn Leads', true)).find(r => r['Lead ID'] === id || (q.LinkedIn && r['LinkedIn URL'] === q.LinkedIn));
    if (li) await store.update('LinkedIn Leads', 'Lead ID', [{ key: li['Lead ID'], set: { 'Handled By': by, Notes: [li.Notes, `${day}: ${by} sent: ${body.slice(0, 200)}`].filter(Boolean).join(' | ').slice(0, 1500) } }]).catch(() => {});
  } else throw new Error('Choose email or LinkedIn');
  const entry = `[${stampNow()}, ${by}, ${where}] ${body}`;
  await store.update('Qualified Leads', 'Lead ID', [{ key: id, set: { ...(channel === 'email' && to.toLowerCase() !== String(q.Email || '').toLowerCase() ? { Email: to } : {}), 'Our Replies': [q['Our Replies'], entry].filter(Boolean).join('\n\n').slice(-8000), 'Last Contact On': day, 'Last Contact By': by } }]);
  log('replies', `${by} replied to qualified lead ${q['Business Name'] || q['Contact Name']} by ${where}`);
  return { where };
}

// Answer a LinkedIn prospect who replied: on LinkedIn (a person sends it from their own LinkedIn; saved here) or by email (sent from the app)
async function linkedinAnswer(id, { channel, text, to }, by) {
  const r = (await store.read('LinkedIn Leads', true)).find(x => x['Lead ID'] === id);
  if (!r) throw new Error('Lead not found');
  const body = String(text || '').trim();
  if (body.length < 2) throw new Error('Write the message first.');
  const q = (await store.read('Qualified Leads', true)).find(x => x['Lead ID'] === id);
  if (channel === 'email' && to && validEmail(to) && to !== r.Email) { await store.update('LinkedIn Leads', 'Lead ID', [{ key: id, set: { Email: to.trim(), 'Email Found How': 'added by ' + by } }]); r.Email = to.trim(); }
  if (q) { const x = await qualifiedReply(id, { channel, text: body, to: to || r.Email }, by); await markLi(r, channel, '', by); return x; }
  let where;
  if (channel === 'email') {
    const addr = String(to || r.Email || '').trim();
    if (!validEmail(addr)) throw new Error('No email address for this person yet. Add one, or reply on LinkedIn.');
    const s = await store.settings(), accs = mail.accounts(); if (!accs.length) throw new Error('Gmail is not connected (Connections page).');
    await mail.send({ to: addr, from: accs[0].user, subject: `Following up on our LinkedIn chat - ${s.COMPANY}`, text: body + '\n\n' + signature(s), fromName: senderName(s) });
    where = 'email to ' + addr;
  } else if (channel === 'linkedin') where = 'LinkedIn';
  else throw new Error('Choose email or LinkedIn');
  await markLi(r, channel, body, by);
  log('linkedin', `${by} answered ${r.Name} by ${where}`);
  return { where };
}
async function markLi(r, channel, body, by) {
  const set = { 'Handled By': by };
  if (body) set.Notes = [r.Notes, `${today()}: ${by} replied by ${channel}: ${body.slice(0, 200)}`].filter(Boolean).join(' | ').slice(-1500);
  if (!['Interested', 'Not Interested'].includes(r.Status)) set.Status = 'Message Sent';
  await store.update('LinkedIn Leads', 'Lead ID', [{ key: r['Lead ID'], set }]);
}

// Follow-up 1 / 2 to an INTERESTED lead who went quiet (Interested leads page): by email when we have their email,
// otherwise queued on LinkedIn (the account connected to them sends it with "Send all on LinkedIn" / automatically).
async function interestedFollowUp(id, n, by) {
  n = Number(n) === 2 ? 2 : 1;
  const q = await qualifiedLead(id), s = await store.settings();
  if (q.Stage === 'Qualified') throw new Error('This lead is already qualified.');
  const li = (await store.read('LinkedIn Leads', true)).find(r => r['Lead ID'] === id || (q.LinkedIn && r['LinkedIn URL'] === q.LinkedIn));
  const channel = validEmail(q.Email) ? 'email' : li ? 'linkedin' : '';
  if (!channel) throw new Error('No email address or LinkedIn for this lead. Add their email first.');
  let text = '';
  try { const a = await gemini(P.interestedFollowUp(s, q, channel, n, q['Our Replies']), s.GEMINI_MODEL, { priority: 'reply' }); if (a && a.reply) text = clean(a.reply); } catch (e) { if (!aiUnavailable(e)) log('replies', 'AI could not write the follow-up: ' + e.message, 'warn'); }
  if (!text) { const name = ai.firstName(q['Contact Name']) || 'there'; text = n === 1 ? `Hi ${name}, just following up on your interest${q['Service Needed'] ? ' in ' + q['Service Needed'] : ''}. Would a short 15-minute call this week help? ${s.BOOKING_LINK ? 'You can pick a time here: ' + s.BOOKING_LINK : 'Which day suits you?'}` : `Hi ${name}, one last quick note: shall we set up that short call, or is now not the right time? Either answer is fine.`; }
  const col = n === 1 ? 'Follow-up 1 On' : 'Follow-up 2 On';
  if (channel === 'email') {
    await qualifiedReply(id, { channel: 'email', text, to: q.Email }, by + ` (follow-up ${n})`);
  } else {
    await store.update('LinkedIn Leads', 'Lead ID', [{ key: li['Lead ID'], set: { 'Queued Message': text } }]);
  }
  await store.update('Qualified Leads', 'Lead ID', [{ key: id, set: { [col]: today() } }]);
  log('replies', `Follow-up ${n} to interested lead ${q['Business Name'] || q['Contact Name']} ${channel === 'email' ? 'emailed' : 'queued on LinkedIn'} (${by})`);
  return { channel, text };
}
// which interested leads are due: follow-up 1 after 3 quiet days, follow-up 2 four days after follow-up 1
function interestedDue(rows) {
  const ago = d => { const t = Date.parse(String(d || '').slice(0, 10)); return isNaN(t) ? 999 : (Date.parse(today()) - t) / 86400e3; };
  const out = [];
  for (const q of rows) {
    if (q.Stage === 'Qualified' || /not interested/i.test(q['Lead Score'] || '')) continue;
    const quiet = ago(q['Last Contact On'] || q['Date Qualified']);
    if (!q['Follow-up 1 On'] && quiet >= 3) out.push({ id: q['Lead ID'], n: 1 });
    else if (q['Follow-up 1 On'] && !q['Follow-up 2 On'] && ago(q['Follow-up 1 On']) >= 4 && quiet >= 4) out.push({ id: q['Lead ID'], n: 2 });
  }
  return out;
}
let fuJob = { running: false, total: 0, done: 0, failed: 0, last: '' };
function interestedFollowUpAll(by) {
  if (fuJob.running) return `Already sending: ${fuJob.done} of ${fuJob.total} done.`;
  return (async () => {
    const due = interestedDue(await store.read('Qualified Leads', true));
    if (!due.length) return 'Nobody is due for a follow-up right now (follow-up 1 goes 3 quiet days after their last contact, follow-up 2 four days after follow-up 1).';
    fuJob = { running: true, total: due.length, done: 0, failed: 0, last: '' };
    (async () => {
      for (const [i, d] of due.entries()) {
        try { await interestedFollowUp(d.id, d.n, by); fuJob.done++; } catch (e) { fuJob.failed++; log('replies', 'Follow-up skipped: ' + e.message, 'warn'); }
        if (i < due.length - 1) await sleep(process.env.AAVORAA_MOCK === '1' ? 20 : 20000 + Math.random() * 20000);
      }
      fuJob.running = false; fuJob.last = `Sent ${fuJob.done} follow-up(s)${fuJob.failed ? ', ' + fuJob.failed + ' skipped' : ''}.`; log('replies', 'Interested follow-ups: ' + fuJob.last);
    })();
    return `Sending ${due.length} follow-up(s) (${due.filter(d => d.n === 1).length} first, ${due.filter(d => d.n === 2).length} second), one every 20-40 seconds. Email ones go now; LinkedIn ones are sent by the LinkedIn account connected to them.`;
  })();
}

// Whole conversation with a qualified lead, oldest first: what they wrote (email replies, LinkedIn) and what we sent
async function qualifiedThread(id) {
  const q = await qualifiedLead(id);
  const mailOf = String(q.Email || '').toLowerCase().trim();
  const out = [];
  for (const r of await store.read('Replies', true)) {
    if (!(r['Lead ID'] === id || (mailOf && String(r.From || '').toLowerCase().trim() === mailOf))) continue;
    out.push({ when: r['Received On'], who: 'them', channel: 'email', text: r['Their Message'], meta: r.Subject || '' });
    if (r['Our Reply']) out.push({ when: r['Received On'], who: 'us', channel: 'email', text: r['Our Reply'], meta: r['Reply Status'] || '' });
  }
  const li = (await store.read('LinkedIn Leads', true)).find(r => r['Lead ID'] === id || (q.LinkedIn && r['LinkedIn URL'] === q.LinkedIn));
  if (li) {
    if (li['First Message']) out.push({ when: li['Date Found'], who: 'us', channel: 'linkedin', text: li['First Message'], meta: 'first message' });
    if (li['Their Reply']) out.push({ when: '', who: 'them', channel: 'linkedin', text: li['Their Reply'], meta: '' });
  }
  for (const m of String(q['Our Replies'] || '').split(/\n\n(?=\[)/).filter(Boolean)) {
    const h = m.match(/^\[([^,\]]+), ([^,\]]+), ([^\]]+)\]\s*([\s\S]*)$/);
    out.push(h ? { when: h[1], who: 'us', channel: /linkedin/i.test(h[3]) ? 'linkedin' : 'email', text: h[4], meta: 'sent by ' + h[2] } : { when: '', who: 'us', channel: '', text: m, meta: '' });
  }
  return { messages: out, email: q.Email || (li && li.Email) || '', emailHow: li && li['Email Found How'] || '' };
}

// ---- WhatsApp conversations (Call / WhatsApp page → Replies). WhatsApp does not let apps read your own WhatsApp,
// so the team pastes what the client wrote; the AI drafts our answer; one click opens WhatsApp with it and saves it here.
async function waLead(id) { const r = (await store.read('Raw Leads', true)).find(x => x['Lead ID'] === id); if (!r) throw new Error('Lead not found'); return r; }
async function whatsappDraft(r, latest) {
  const s = await store.settings();
  try {
    const a = await gemini(P.whatsappReply(s, r, r['WhatsApp Chat'] || '', String(latest || '').slice(0, 3000)), s.GEMINI_MODEL, { priority: 'reply' });
    if (a && a.reply) return { text: clean(a.reply), ai: true, interested: !!a.interested };
  } catch (e) { if (!aiUnavailable(e)) log('replies', 'AI could not write the WhatsApp answer: ' + e.message, 'warn'); }
  const name = ai.firstName(r['Contact Name'] || '') || 'there';
  return { text: `Hi ${name}, thank you for your reply! Would a short 15-minute call this week work for you? ${s.BOOKING_LINK ? 'You can pick a time here: ' + s.BOOKING_LINK : 'Which day and time suit you?'}`, ai: false, interested: false };
}
async function whatsappReplyIn(id, text, by) {
  const r = await waLead(id), body = String(text || '').trim();
  if (body.length < 1) throw new Error('Paste what they wrote on WhatsApp first.');
  const chat = [r['WhatsApp Chat'], `[${stampNow()}, them] ${body}`].filter(Boolean).join('\n\n').slice(-8000);
  const d = await whatsappDraft(r, body);
  const set = { 'WhatsApp Chat': chat, 'WhatsApp Reply On': today(), 'WhatsApp Suggested': d.text, Notes: [r.Notes, `${today()}: replied on WhatsApp (saved by ${by})`].filter(Boolean).join(' | ').slice(-1500) };
  if (!r['Call Status']) set['Call Status'] = 'Messaged';
  if (['New', 'Low Fit', 'Pitched', 'Follow-up 1', 'Follow-up 2', 'No Email', 'Bad Email', 'Bounced', 'Send Failed'].includes(r.Status)) set.Status = 'Replied'; // stops the follow-up emails
  await store.update('Raw Leads', 'Lead ID', [{ key: id, set }]);
  log('replies', `${r['Business Name']} replied on WhatsApp - the ${d.ai ? 'AI' : 'app'} prepared an answer`);
  return { draft: d.text, ai: d.ai, interested: d.interested };
}
async function whatsappRedraft(id) { const r = await waLead(id); const last = (String(r['WhatsApp Chat'] || '').split(/\n\n(?=\[)/).reverse().find(m => /^\[[^\]]*, them\]/.test(m)) || '').replace(/^\[[^\]]*\]\s*/, ''); const d = await whatsappDraft(r, last); await store.update('Raw Leads', 'Lead ID', [{ key: id, set: { 'WhatsApp Suggested': d.text } }]); return { draft: d.text, ai: d.ai }; }
async function whatsappSentOut(id, text, by) {
  const r = await waLead(id), body = String(text || '').trim();
  if (body.length < 2) throw new Error('Write the message first.');
  const chat = [r['WhatsApp Chat'], `[${stampNow()}, us, ${by}] ${body}`].filter(Boolean).join('\n\n').slice(-8000);
  await store.update('Raw Leads', 'Lead ID', [{ key: id, set: { 'WhatsApp Chat': chat, 'WhatsApp Suggested': '', ...(r['Call Status'] ? {} : { 'Call Status': 'Messaged', 'Called By': by }) } }]);
  log('replies', `${by} answered ${r['Business Name']} on WhatsApp`);
}

// Result of a call / WhatsApp message, clicked by a team member on the Call / WhatsApp page
async function callResult(id, status, note, by) {
  const lead = (await store.read('Raw Leads', true)).find(r => r['Lead ID'] === id);
  if (!lead) throw new Error('Lead not found');
  const what = status === 'Messaged' ? 'WhatsApp message sent' : 'call: ' + status;
  const set = { 'Call Status': status, 'Called By': by, Notes: [lead.Notes, `${today()}: ${what}${note ? ' - ' + note : ''} (${by})`].filter(Boolean).join(' | ').slice(0, 1500) };
  if (status === 'Not Interested') set.Status = 'Not Interested'; // stops follow-up emails too
  if (status === 'Interested' || status === 'Ready to work') set.Status = 'Interested';
  await store.update('Raw Leads', 'Lead ID', [{ key: id, set }]);
  log('calls', `${lead['Business Name']}: ${status} (${by})`);
  if (status === 'Interested' || status === 'Ready to work') {
    const s = await store.settings();
    const q = { 'Lead ID': id, 'Date Qualified': today(), Source: 'Phone / WhatsApp', 'Business Name': lead['Business Name'], 'Contact Name': lead['Contact Name'], Email: lead.Email, LinkedIn: lead.LinkedIn, Phone: lead.Phone, Website: lead.Website, Country: lead.Country, 'Service Needed': lead['Best Service'] || '', 'Lead Score': 'Hot', 'Their Message': note, Summary: 'Interested on the phone / WhatsApp', 'Next Step': 'Follow up and book a call', Owner: s.TEAM_LEADER_NAME || '', 'Team Alerted': s.TEAM_LEADER_EMAIL ? today() : '' };
    await upsertQualified(q);
    if (status === 'Ready to work') await store.update('Qualified Leads', 'Lead ID', [{ key: id, set: { Stage: 'Qualified', 'Confirmed On': today(), 'Confirmed By': by, 'Call Done On': today(), 'Requirement Details': note || q['Service Needed'] || '' } }]);
    if (s.TEAM_LEADER_EMAIL) await alertTeam(s, `Hot lead (phone/WhatsApp): ${lead['Business Name']}`,
      `${by} reached ${lead['Business Name']} by phone / WhatsApp and they are interested.\n\nPhone: ${lead.Phone}\nEmail: ${lead.Email || '-'}\nWebsite: ${lead.Website || '-'}\nNote: ${note || '-'}`);
  }
}
module.exports = { advisor: () => state.advisor || null, advisorRun, buyingSignals, hotAlert, needAudit, sellsDigital, heuristicHave, leadStage, qualRules, loadProfiles, nextProfile, forLead, interestedFollowUp, interestedFollowUpAll, interestedDue, fuJob: () => fuJob, blockedBy, senderFor: as, signature, failedRecipient, doubtfulEmail, whatsappReplyIn, whatsappRedraft, whatsappSentOut, confirmQualified, unconfirmQualified, alarms: () => state.alarms, clearAlarms: () => { state.alarms = []; persist(); }, inboxHealth, resumeInbox, foundToday, start, run, status, logs, JOBS, dailyLimit, sentOn, today, writeEmail, log, callResult, answerReply, replyDraft, draftFor, emailLead, qualifiedDraft, qualifiedReply, qualifiedThread, syncQualifiedEmail, linkedinAnswer, _internals: { leadClock, leadAtWork, pickSubjectStyle, subjectStats, heuristicFit, sendProblem, pauseInbox, inboxPaused, alarm, findToTarget, isAutomatic, answerHeld, personalEmail, knownLinkedInEmail, emailLinkedInCompanies, findLeads, sendEmails, sendImported, checkReplies, linkedinProspects, linkedinFollow, dailyReport, recheck, parseLinkedIn, discoverEmail } };
