// AAVORAA Lead Agent - local web server (UI + API). Team members open http://<this-pc>:4780
const express = require('express');
const crypto = require('crypto');
const path = require('path');
const os = require('os');
const XLSX = require('xlsx');
const config = require('./config');
const store = require('./store');
const engine = require('./engine');
const mail = require('./mail');
const { gemini } = require('./ai');
const { SETTINGS, STAGES, ROLES, TONES, TABS } = require('./schema');

const PORT = Number(process.env.AAVORAA_PORT || 4780);
const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '25mb' }));
app.use((req, res, next) => { res.set('X-Frame-Options', 'DENY'); res.set('X-Content-Type-Options', 'nosniff'); next(); });

// ---------------------------------------------------------------- auth
// logins are kept in a file of this business's folder, so restarting the app does not log anyone out (30 days, renewed while used)
const SESSION_DAYS = 30, SESSION_MS = SESSION_DAYS * 864e5;
const SESS_FILE = require('path').join(config.dir, 'sessions.json');
const sessions = (() => { try { const now = Date.now(); return new Map(Object.entries(JSON.parse(require('fs').readFileSync(SESS_FILE, 'utf8'))).filter(([, s]) => s && s.user && s.exp > now)); } catch (e) { return new Map(); } })();
let sessTimer = null;
// a saved login missing in memory (the file could not be read when Windows started the app): read the file again, at most every 10 s
let sessReadAt = 0;
function reloadSession(t) {
  if (Date.now() - sessReadAt < 10e3) return null; sessReadAt = Date.now();
  try { const all = JSON.parse(require('fs').readFileSync(SESS_FILE, 'utf8')); const s = all[t]; if (s && s.user && s.exp > Date.now()) { sessions.set(t, s); return s; } } catch (e) {}
  return null;
}
const saveSessions = () => { clearTimeout(sessTimer); sessTimer = setTimeout(() => { try { require('fs').writeFileSync(SESS_FILE, JSON.stringify(Object.fromEntries([...sessions].filter(([, s]) => s && s.exp > Date.now())))); } catch (e) {} }, 1500); };
{ const set = sessions.set.bind(sessions), del = sessions.delete.bind(sessions); sessions.set = (k, v) => { const r = set(k, v); saveSessions(); return r; }; sessions.delete = k => { const r = del(k); if (r) saveSessions(); return r; }; }
const hash = (pw, salt = crypto.randomBytes(16).toString('hex')) => `scrypt$${salt}$${crypto.scryptSync(String(pw), salt, 64).toString('hex')}`;
const verify = (pw, stored) => { try { const [, salt, h] = String(stored).split('$'); const a = Buffer.from(crypto.scryptSync(String(pw), salt, 64).toString('hex')), b = Buffer.from(h); return a.length === b.length && crypto.timingSafeEqual(a, b); } catch (e) { return false; } };
const isLocal = req => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
const cookie = req => Object.fromEntries(String(req.headers.cookie || '').split(';').map(c => c.trim().split('=')).filter(x => x[0]).map(([k, ...v]) => [k, decodeURIComponent(v.join('='))]));
function sessionUser(req) {
  const t = cookie(req).aav_s; let s = t && sessions.get(t);
  if (t && !s) s = reloadSession(t);
  if (!s || s.exp < Date.now()) { if (t) sessions.delete(t); return null; }
  const exp = Date.now() + SESSION_MS; if (exp - s.exp > 3600e3) saveSessions(); s.exp = exp; return s.user;
}
const need = (...roles) => (req, res, next) => {
  const u = sessionUser(req);
  if (!u) return res.status(401).json({ error: 'Please log in.' });
  if (roles.length && !roles.includes(u.role)) return res.status(403).json({ error: 'You do not have access to this.' });
  req.user = u; next();
};
const wrap = fn => (req, res) => Promise.resolve(fn(req, res)).catch(e => res.status(400).json({ error: e.message }));
const today = engine.today;
const yes = v => ['yes', 'on', 'true', '1'].includes(String(v || '').toLowerCase());

async function users() { return (await store.read('Users')).filter(u => u.Username); }
const loginTries = new Map();

app.get('/api/state', wrap(async (req, res) => {
  const configured = config.isConfigured();
  let needsOwner = false, sheetError = null;
  if (configured) { try { needsOwner = !(await users()).length; } catch (e) { sheetError = e.message; } }
  // self-heal: the "set up" flag went missing at a Windows start (seen twice). Re-read the saved file; if the business
  // already has an owner login, the questionnaire was clearly done (it always comes first), so restore the flag.
  if (!config.get().onboarded) {
    config.reload();
    if (!config.get().onboarded && configured && !sheetError && !needsOwner) { config.set({ onboarded: true }); engine.log('agent', 'The "setup finished" flag was missing at start and was restored (this business already has an owner login).', 'warn'); }
    else if (config.get().onboarded) engine.log('agent', 'The "setup finished" flag was missing in memory at start; re-read from the saved settings.', 'warn');
  }
  const c0 = config.get(), ob = require('./onboard');
  let brand = { name: (c0.onboarding && c0.onboarding.answers && c0.onboarding.answers.company) || (global.__AAV_WS__ && global.__AAV_WS__.id !== 'main' ? global.__AAV_WS__.name : 'AAVORAA'), tagline: 'Beyond Possibilities', logo: c0.brandLogo || '' }, mode = (c0.onboarding && c0.onboarding.plan && c0.onboarding.plan.app_mode) || 'consult';
  if (configured && !sheetError) {
    if (c0.onboardPending) await ob.apply(); // questionnaire answered before the storage was connected
    try { const s = await store.settings(); brand = { ...brand, name: s.COMPANY || brand.name, tagline: s.TAGLINE || '' }; mode = s.APP_MODE || mode; } catch (e) {}
  }
  res.json({ configured, needsOwner, sheetError, isLocal: isLocal(req), user: sessionUser(req), roles: ROLES, version: require('../package.json').version, brand, mode, onboarded: !!c0.onboarded, workspace: global.__AAV_WS__ ? { id: global.__AAV_WS__.id, name: global.__AAV_WS__.name } : null });
}));

app.post('/api/login', wrap(async (req, res) => {
  const ip = req.socket.remoteAddress, now = Date.now();
  const tries = (loginTries.get(ip) || []).filter(t => now - t < 10 * 60e3);
  if (tries.length >= 8) return res.status(429).json({ error: 'Too many attempts. Try again in 10 minutes.' });
  const { username, password } = req.body || {};
  const u = (await users()).find(x => String(x.Username).toLowerCase() === String(username || '').toLowerCase().trim());
  if (!u || String(u.Active).toLowerCase() !== 'yes' || !verify(password, u['Password Hash'])) { tries.push(now); loginTries.set(ip, tries); return res.status(401).json({ error: 'Wrong username or password.' }); }
  const token = crypto.randomBytes(32).toString('hex');
  const user = { username: u.Username, name: u.Name || u.Username, role: u.Role };
  sessions.set(token, { user, exp: now + SESSION_MS });
  store.update('Users', 'Username', [{ key: u.Username, set: { 'Last Login': new Date().toISOString().slice(0, 16).replace('T', ' ') } }]).catch(() => {});
  res.set('Set-Cookie', `aav_s=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_DAYS * 86400}`);
  res.json({ user });
}));
app.post('/api/logout', (req, res) => { const t = cookie(req).aav_s; if (t) sessions.delete(t); res.set('Set-Cookie', 'aav_s=; Path=/; Max-Age=0'); res.json({ ok: true }); });
app.post('/api/me/password', need(), wrap(async (req, res) => {
  const { current, next } = req.body || {};
  const u = (await users()).find(x => x.Username === req.user.username);
  if (!u || !verify(current, u['Password Hash'])) throw new Error('Current password is wrong.');
  if (String(next || '').length < 8) throw new Error('New password must be at least 8 characters.');
  await store.update('Users', 'Username', [{ key: u.Username, set: { 'Password Hash': hash(next) } }]);
  res.json({ ok: true });
}));

// ---------------------------------------------------------------- setup + connections
async function canEditConnections(req) {
  if (!isLocal(req)) return false;
  if (!config.isConfigured() || (sessionUser(req) || {}).role === 'owner') return true;
  try { return !(await users()).length; } catch (e) { return true; } // still in first-time setup
}
app.get('/api/connections', wrap(async (req, res) => {
  if (!(await canEditConnections(req))) return res.status(403).json({ error: 'Connections can only be changed by the owner on the main PC.' });
  const c = config.get(); const mask = v => v ? '•••• saved' : '';
  res.json({ fbPageId: c.fbPageId || '', igUserId: c.igUserId || '', fbPageToken: mask(c.fbPageToken), xApiKey: mask(c.xApiKey), xApiSecret: mask(c.xApiSecret), xAccessToken: mask(c.xAccessToken), xAccessSecret: mask(c.xAccessSecret), waPhoneId: c.waPhoneId || '', waToken: mask(c.waToken), googlePlacesKey: mask(c.googlePlacesKey), tomtomKey: mask(c.tomtomKey), geoapifyKey: mask(c.geoapifyKey), hereKey: mask(c.hereKey), storage: c.storage === 'supabase' ? 'supabase' : 'sheet', supabaseUrl: c.supabaseUrl || '', supabaseKey: mask(c.supabaseKey), supabaseSql: require('./supabase').SETUP_SQL, sheetUrl: c.sheetUrl || '', serviceAccountEmail: c.serviceAccount ? c.serviceAccount.client_email : '', gmailUser: c.gmailUser || '', gmailAppPassword: mask(c.gmailAppPassword), aiProvider: c.aiProvider === 'openai' ? 'openai' : 'gemini', leadSource: c.leadSource === 'apify' ? 'apify' : 'free', openaiKey: mask(c.openaiKey), geminiKey: mask(c.geminiKey), apifyToken: mask(c.apifyToken), inboxes: (c.extraInboxes || []).map(x => ({ user: x.user, added: x.added, senderName: x.senderName || '', senderTitle: x.senderTitle || '', senderLinkedIn: x.senderLinkedIn || '' })), mainSender: { user: c.gmailUser || '', senderName: c.mainSenderName || '', senderTitle: c.mainSenderTitle || '', senderLinkedIn: c.mainSenderLinkedIn || '' }, waNumbers: (c.waNumbers || []).map(x => ({ id: x.id, label: x.label || '', added: x.added || '', ownToken: !!x.token })), waLabel: c.waLabel || '', network: lanUrls() });
}));
app.post('/api/connections', wrap(async (req, res) => {
  if (!(await canEditConnections(req))) return res.status(403).json({ error: 'Connections can only be changed by the owner on the main PC.' });
  const b = req.body || {}; const patch = {};
  if (b.sheetUrl) patch.sheetUrl = String(b.sheetUrl).trim();
  if (b.supabaseUrl !== undefined && String(b.supabaseUrl).trim()) {
    const u = String(b.supabaseUrl).trim().replace(/\/+$/, '').replace(/\/rest\/v1$/, '');
    if (!/^https:\/\/[a-z0-9-]+\.supabase\.(co|in)$/i.test(u) && !/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(u)) throw new Error('The Supabase Project URL looks like https://abcdefgh.supabase.co (Project Settings → Data API).');
    patch.supabaseUrl = u;
  }
  if (b.supabaseKey && !String(b.supabaseKey).startsWith('••')) {
    const k = String(b.supabaseKey).replace(/[\s\u200b-\u200d\ufeff"'`]/g, '');
    if (k.length < 30) throw new Error('That does not look like a full Supabase key. Copy the secret key from Project Settings → API Keys.');
    patch.supabaseKey = k;
  }
  // choosing Google Sheet again is allowed any time; moving to Supabase goes through "Move to Supabase" (it copies the data first)
  if (b.storage === 'sheet') patch.storage = 'sheet';
  if (b.serviceAccountJson) {
    let sa; try { sa = JSON.parse(b.serviceAccountJson); } catch (e) { throw new Error('That key file is not valid JSON. Upload the .json file Google gave you.'); }
    if (!sa.client_email || !sa.private_key) throw new Error('This JSON is not a service account key (missing client_email / private_key).');
    patch.serviceAccount = { client_email: sa.client_email, private_key: sa.private_key };
  }
  if (b.gmailUser) patch.gmailUser = String(b.gmailUser).trim();
  if (b.gmailAppPassword && !String(b.gmailAppPassword).startsWith('••')) patch.gmailAppPassword = String(b.gmailAppPassword).replace(/\s+/g, '');
  if (b.openaiKey && !String(b.openaiKey).startsWith('••')) {
    // forgive copy problems: spaces or line breaks inside, quotes around it, invisible characters
    const k = String(b.openaiKey).replace(/[\s​-‍﻿"'`]/g, '');
    if (!/^sk-[A-Za-z0-9_\-.]{20,}$/.test(k)) {
      const what = k ? `What was pasted starts with "${k.slice(0, 6)}…" and is ${k.length} characters long` : 'Nothing was pasted';
      throw new Error(`That is not a ChatGPT (OpenAI) API key. ${what}, but an OpenAI key starts with "sk-" and is much longer. ` +
        (/^AQ\.|^AIza/.test(k) ? 'This looks like the old Google Gemini key. ' : '') +
        'On the OpenAI page, select the whole key and press Ctrl+C (the Copy button may not reach Windows), then paste it here with Ctrl+V.');
    }
    patch.openaiKey = k;
  }
  if (b.geminiKey && !String(b.geminiKey).startsWith('••')) {
    const k = String(b.geminiKey).replace(/[\s\u200b-\u200d\ufeff"'`]/g, '');
    if (/^sk-/.test(k)) throw new Error('That is a ChatGPT (OpenAI) key. The free Gemini key comes from aistudio.google.com/apikey.');
    if (k.length < 20) throw new Error('That does not look like a full Gemini API key. Copy the whole key from aistudio.google.com/apikey.');
    patch.geminiKey = k;
  }
  if (b.aiProvider !== undefined) patch.aiProvider = b.aiProvider === 'openai' ? 'openai' : 'gemini';
  if (b.waPhoneId !== undefined) { const v = String(b.waPhoneId).replace(/\D/g, ''); if (v && v.length < 8) throw new Error('The WhatsApp phone number ID is a long number (WhatsApp → API setup → Phone number ID).'); patch.waPhoneId = v; }
  if (b.waToken !== undefined && !String(b.waToken).startsWith('••')) { const v = String(b.waToken).replace(/\s/g, ''); if (v && v.length < 40) throw new Error('That WhatsApp access token looks too short. Copy the whole token.'); patch.waToken = v; }
  for (const k of ['googlePlacesKey', 'tomtomKey', 'geoapifyKey', 'hereKey']) if (b[k] !== undefined && !String(b[k]).startsWith('••')) { const v = String(b[k]).replace(/[\s"'`]/g, ''); if (v && v.length < 10) throw new Error('That key looks too short. Copy the whole key.'); patch[k] = v; }
  for (const k of ['fbPageId', 'igUserId']) if (b[k] !== undefined) patch[k] = String(b[k]).replace(/\D/g, '');
  for (const k of ['fbPageToken', 'xApiKey', 'xApiSecret', 'xAccessToken', 'xAccessSecret']) if (b[k] !== undefined && !String(b[k]).startsWith('••')) patch[k] = String(b[k]).replace(/\s/g, '');
  if (b.leadSource !== undefined) patch.leadSource = b.leadSource === 'apify' ? 'apify' : 'free';
  if (b.apifyToken && !String(b.apifyToken).startsWith('••')) patch.apifyToken = String(b.apifyToken).trim();
  config.set(patch);
  res.json({ ok: true, serviceAccountEmail: config.get().serviceAccount ? config.get().serviceAccount.client_email : '' });
}));
// Extra sending inboxes (Gmail or Google Workspace, each with its own App Password). Each warms up from the day it is added.
app.post('/api/connections/inboxes', wrap(async (req, res) => {
  if (!(await canEditConnections(req))) return res.status(403).json({ error: 'Connections can only be changed by the owner on the main PC.' });
  const user = String((req.body || {}).user || '').trim().toLowerCase(), pass = String((req.body || {}).pass || '').replace(/\s+/g, '');
  if (!/^[^@\s]+@[^@\s]+\.[a-z]{2,}$/.test(user)) throw new Error('Type the full email address of the inbox.');
  if (pass.length < 16) throw new Error('Paste the 16-letter App Password of that inbox (Google Account → Security → App passwords).');
  const c = config.get();
  if (user === String(c.gmailUser || '').toLowerCase() || (c.extraInboxes || []).some(x => x.user === user)) throw new Error('This inbox is already connected.');
  await mail.test({ user, pass });
  const b0 = req.body || {}, lk = String(b0.senderLinkedIn || '').trim();
  if (lk && !/linkedin\.com\/in\/[^/?#\s]+/i.test(lk)) throw new Error('Paste the LinkedIn profile link, like https://www.linkedin.com/in/your-name');
  config.set({ extraInboxes: [...(c.extraInboxes || []), { user, pass, added: today(), senderName: String(b0.senderName || '').trim().slice(0, 60), senderTitle: String(b0.senderTitle || '').trim().slice(0, 80), senderLinkedIn: lk ? (/^https?:/i.test(lk) ? lk : 'https://' + lk).split(/[?#]/)[0] : '' }] });
  res.json({ ok: true, msg: `${user} connected. It starts with ${(await store.settings().catch(() => ({}))).DAILY_START_LIMIT || 20} emails a day and grows each week.` });
}));
// Extra WhatsApp numbers (official Cloud API). Each sends its own daily amount; the next one takes over when one is full or paused.
app.post('/api/connections/wa-numbers', wrap(async (req, res) => {
  if (!(await canEditConnections(req))) return res.status(403).json({ error: 'Connections can only be changed by the owner on the main PC.' });
  const id = String((req.body || {}).id || '').replace(/\D/g, ''), token = String((req.body || {}).token || '').replace(/\s/g, '');
  const c = config.get();
  if (id.length < 8) throw new Error('Paste the Phone number ID of that WhatsApp number (developers.facebook.com → your app → WhatsApp → API setup). It is a long number, not the phone number itself.');
  if (token && token.length < 40) throw new Error('That access token looks too short. Copy the whole token, or leave it empty to use the main token.');
  if (!token && !c.waToken) throw new Error('Connect the main WhatsApp number (phone number ID + access token above) first, or paste a token for this number.');
  if (String(c.waPhoneId) === id || (c.waNumbers || []).some(x => String(x.id) === id)) throw new Error('This WhatsApp number is already connected.');
  const wa = require('./whatsapp');
  const t = await wa.testNumber({ id, token: token || c.waToken });
  config.set({ waNumbers: [...(c.waNumbers || []), { id, ...(token ? { token } : {}), label: t.label || '', added: today() }] });
  res.json({ ok: true, msg: t.msg + ' Added: it now shares the WhatsApp pitching with your other numbers.' });
}));
app.delete('/api/connections/wa-numbers/:id', wrap(async (req, res) => {
  if (!(await canEditConnections(req))) return res.status(403).json({ error: 'Connections can only be changed by the owner on the main PC.' });
  config.set({ waNumbers: (config.get().waNumbers || []).filter(x => String(x.id) !== String(req.params.id)) });
  res.json({ ok: true });
}));
app.post('/api/wa-numbers/:id/resume', need('owner'), wrap(async (req, res) => { require('./whatsapp').resumeNumber(String(req.params.id)); res.json({ ok: true }); }));
app.delete('/api/connections/inboxes/:user', wrap(async (req, res) => {
  if (!(await canEditConnections(req))) return res.status(403).json({ error: 'Connections can only be changed by the owner on the main PC.' });
  const u = String(req.params.user).toLowerCase();
  config.set({ extraInboxes: (config.get().extraInboxes || []).filter(x => x.user !== u) });
  res.json({ ok: true });
}));
app.post('/api/connections/test', wrap(async (req, res) => {
  if (!(await canEditConnections(req))) return res.status(403).json({ error: 'Not allowed.' });
  const what = (req.body || {}).what;
  if (what === 'sheet') { const r = await store.ensureTabs(); return res.json({ ok: true, msg: `Connected to "${r.title}". Tabs are ready.` }); }
  if (what === 'supabase') { await store.supabase().createTables(); return res.json({ ok: true, msg: 'Supabase connected. The tables are ready.' }); }
  if (what === 'gmail') { await mail.test(); return res.json({ ok: true, msg: 'Gmail connected (sending and reading).' }); }
  if (what === 'openai' || what === 'gemini') {
    const ai = require('./ai');
    if (what === 'openai' && !config.get().openaiKey) throw new Error('Paste your ChatGPT (OpenAI) API key first.');
    if (what === 'gemini' && !config.get().geminiKey) throw new Error('Paste your free Gemini API key first (aistudio.google.com/apikey).');
    if (ai.provider() !== (what === 'openai' ? 'openai' : 'gemini')) throw new Error(`Choose ${what === 'openai' ? 'ChatGPT' : 'Gemini (free)'} under "Which AI writes the emails" and save first.`);
    ai.configure(await store.settings().catch(() => ({})));
    const a = await gemini('Return ONLY this JSON: {"ok": true}', 'auto', { priority: 'reply' });
    if (!a) throw new Error(`${ai.aiName()} answered but not as expected.`);
    return res.json({ ok: true, msg: `${ai.aiName()} is working (model: ${ai.currentModel() || 'auto'}).` });
  }
  if (what === 'whatsapp') return res.json({ ok: true, msg: await require('./whatsapp').test() });
  if (['Facebook', 'Instagram', 'X'].includes(what)) return res.json({ ok: true, msg: await require('./social').test(what) });
  if (['googlePlaces', 'tomtom', 'geoapify', 'here'].includes(what)) return res.json({ ok: true, msg: await require('./free').testSource(what) });
  if (what === 'free') {
    const n = await require('./free').testSearch();
    return res.json({ ok: true, msg: `Free lead finding works (a test web search found ${n} results). No key or payment needed.` });
  }
  if (what === 'apify') {
    if (process.env.AAVORAA_MOCK === '1') return res.json({ ok: true, msg: 'Apify connected.' });
    const r = await fetch('https://api.apify.com/v2/users/me?token=' + encodeURIComponent(config.get().apifyToken || ''));
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error('Apify: ' + ((j.error && j.error.message) || 'token not accepted'));
    return res.json({ ok: true, msg: `Apify connected (${j.data && j.data.username}).` });
  }
  throw new Error('Unknown test');
}));
// Move all data to Supabase: create the tables, copy every tab from the Google Sheet (if one is connected), then switch over.
app.post('/api/connections/supabase/move', wrap(async (req, res) => {
  if (!(await canEditConnections(req))) return res.status(403).json({ error: 'Connections can only be changed by the owner on the main PC.' });
  const c = config.get();
  if (!c.supabaseUrl || !c.supabaseKey) throw new Error('Save the Supabase Project URL and secret key first.');
  if (c.storage === 'supabase') return res.json({ ok: true, msg: 'The app already saves to Supabase.' });
  const supa = store.supabase();
  let report = [];
  if (c.sheetUrl && c.serviceAccount) report = await supa.copyFrom(store.sheet, m => engine.log('agent', 'Moving to Supabase: ' + m));
  else { await supa.createTables(); await supa.seedDefaults(); report = ['No Google Sheet connected: Supabase starts empty.']; }
  config.set({ storage: 'supabase' });
  engine.log('agent', 'Data storage switched to Supabase. ' + report.join('; '));
  res.json({ ok: true, msg: 'Done. The app now saves everything to Supabase. ' + report.join(' · '), report });
}));
// ---------------------------------------------------------------- business accounts (each with its own data, database and logins)
const WSR = require('./workspaces');
app.get('/api/workspaces', wrap(async (req, res) => {
  if (!sessionUser(req) && !isLocal(req)) return res.status(401).json({ error: 'Log in first.' });
  const W = global.__AAV_WS__;
  if (!W) return res.json({ current: 'main', desktop: false, list: [{ id: 'main', name: (await store.settings().catch(() => ({}))).COMPANY || 'This business', port: PORT, current: true }] });
  res.json({ current: W.id, desktop: true, canAdd: isLocal(req) && (!sessionUser(req) ? false : sessionUser(req).role === 'owner'), list: WSR.read(W.base).map(w => ({ id: w.id, name: w.name, port: w.port, created: w.created, current: w.id === W.id })) });
}));
app.post('/api/workspaces', wrap(async (req, res) => {
  const W = global.__AAV_WS__; if (!W) throw new Error('Business accounts work in the Windows app.');
  if (!isLocal(req) || !sessionUser(req) || sessionUser(req).role !== 'owner') return res.status(403).json({ error: 'Only the owner, on the main PC, can add a business account.' });
  const w = WSR.add(W.base, (req.body || {}).name);
  engine.log('agent', `Business account added: ${w.name} (its own data folder, database and logins)`);
  res.json({ ok: true, id: w.id, name: w.name, port: w.port });
}));
app.post('/api/workspaces/:id/open', wrap(async (req, res) => {
  const W = global.__AAV_WS__; if (!W || !global.desktop || !global.desktop.openWorkspace) throw new Error('Business accounts work in the Windows app.');
  if (!isLocal(req)) return res.status(403).json({ error: 'Open it on the main PC, or use its own address.' });
  if (!sessionUser(req) && config.get().onboarded && config.isConfigured()) return res.status(401).json({ error: 'Log in first.' });
  global.desktop.openWorkspace(String(req.params.id)); res.json({ ok: true });
}));
// ---------------------------------------------------------------- company questionnaire (before login)
// Open before login only on the main PC and only until it is answered; afterwards only the owner can run it again.
const canOnboard = req => (!config.get().onboarded && isLocal(req)) || (sessionUser(req) && sessionUser(req).role === 'owner');
const onb = require('./onboard');
app.get('/api/onboard', wrap(async (req, res) => { if (!canOnboard(req)) return res.status(403).json({ error: 'Only the owner can change the company questionnaire.' }); res.json({ answers: await onb.prefill(), done: !!config.get().onboarded }); }));
app.post('/api/onboard/analyze', wrap(async (req, res) => { if (!canOnboard(req)) return res.status(403).json({ error: 'Not allowed.' }); res.json(await onb.analyzeSite((req.body || {}).url, await store.settings().catch(() => ({})))); }));
app.post('/api/onboard/brochure', wrap(async (req, res) => {
  if (!canOnboard(req)) return res.status(403).json({ error: 'Not allowed.' });
  const b = req.body || {}; if (!/^(application\/pdf|image\/(png|jpeg|webp)|text\/plain)$/.test(String(b.mime || ''))) throw new Error('Use a PDF (or an image / text file) of your brochure.');
  res.json(await onb.readBrochure(String(b.base64 || ''), b.mime));
}));
app.post('/api/onboard/questions', wrap(async (req, res) => {
  if (!canOnboard(req)) return res.status(403).json({ error: 'Not allowed.' });
  const a = (req.body || {}).answers || {}; if (!String(a.company || '').trim() || !String(a.sells || '').trim()) throw new Error('Fill in your company name and what you sell first.');
  config.set({ onboarding: { ...(config.get().onboarding || {}), answers: a } });
  res.json(await onb.questions(a, await store.settings().catch(() => ({}))));
}));
app.post('/api/onboard/plan', wrap(async (req, res) => {
  if (!canOnboard(req)) return res.status(403).json({ error: 'Not allowed.' });
  const b = req.body || {}; res.json(await onb.plan(b.answers || {}, b.followUp || [], await store.settings().catch(() => ({}))));
}));
app.post('/api/onboard/finish', wrap(async (req, res) => {
  if (!canOnboard(req)) return res.status(403).json({ error: 'Not allowed.' });
  const b = req.body || {}, a = b.answers || {}, p = b.plan || {};
  if (!String(a.company || '').trim() || !String(p.what_we_sell || '').trim() || !String(p.industries || '').trim() || !String(p.cities || '').trim()) throw new Error('Company, what you sell, the businesses to find and the places are needed.');
  const r = await onb.finish(a, b.followUp || [], { ...onb.basicPlan(a), ...p });
  engine.log('agent', 'Company questionnaire saved: ' + (p.app_mode || '') + ' dashboard' + (r.saved ? '' : ' (settings are written once the storage is connected)'));
  res.json({ ok: true, ...r });
}));
app.post('/api/setup/owner', wrap(async (req, res) => {
  if (!isLocal(req)) throw new Error('Create the owner account on the main PC.');
  if (!config.isConfigured()) throw new Error('Finish the connections first.');
  await store.ensureTabs();
  if ((await users()).length) throw new Error('An owner already exists. Please log in.');
  const { username, name, password } = req.body || {};
  if (!/^[a-zA-Z0-9._-]{3,30}$/.test(String(username || ''))) throw new Error('Username: 3-30 letters or numbers, no spaces.');
  if (String(password || '').length < 8) throw new Error('Password must be at least 8 characters.');
  await store.append('Users', [{ Username: username.trim(), Name: name || username, Role: 'owner', 'Password Hash': hash(password), Active: 'yes', 'Created On': today() }]);
  engine.start();
  res.json({ ok: true });
}));

function lanUrls() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) for (const n of list || []) if (n.family === 'IPv4' && !n.internal) out.push(`http://${n.address}:${PORT}`);
  return out;
}

// ---------------------------------------------------------------- dashboard
// sales: deals won and their value; booking: upcoming bookings (date in "Timeline") and bookings this month
function modeStats(s, qual, hot) {
  const num = v => { const m = String(v || '').replace(/,/g, '').match(/\d+(\.\d+)?/); return m ? Number(m[0]) : 0; };
  const day = today(), month = day.slice(0, 7);
  const dated = qual.map(q => ({ q, when: String(q.Timeline || '').replace('T', ' ').slice(0, 16) })).filter(x => /^\d{4}-\d\d-\d\d/.test(x.when));
  return { type: s.APP_MODE || 'consult', bookingLink: !!s.BOOKING_LINK, dealValue: qual.reduce((t, q) => t + num(q.Budget), 0), dealsMonth: qual.filter(q => String(q['Confirmed On'] || q['Date Qualified'] || '').startsWith(month)).length,
    pipelineValue: hot.reduce((t, q) => t + num(q.Budget), 0), upcoming: dated.filter(x => x.when.slice(0, 10) >= day).sort((a, b) => a.when.localeCompare(b.when)).slice(0, 8).map(x => ({ when: x.when, name: x.q['Business Name'] || x.q['Contact Name'], service: x.q['Service Needed'] || '', id: x.q['Lead ID'] })) };
}
app.get('/api/dashboard', need(), wrap(async (req, res) => {
  const [s, raw, allQ, li, reps] = await Promise.all([store.settings(), store.read('Raw Leads'), store.read('Qualified Leads'), store.read('LinkedIn Leads'), store.read('Replies').catch(() => [])]);
  // a "reply" is a real person writing back (email or LinkedIn): bounces and automatic messages are counted separately
  const people = reps.filter(r => !['automatic', 'bounce'].includes(r.Category));
  const liReplied = li.filter(r => String(r['Their Reply'] || '').trim());
  const repliedLeads = new Set(people.map(r => r['Lead ID'] || r.From));
  for (const r of raw) if (r['Last Reply On'] && ['interested', 'question', 'referral', 'not_interested', 'unsubscribe', 'other'].includes(r['Reply Category']) && !reps.some(x => x['Lead ID'] === r['Lead ID'])) repliedLeads.add(r['Lead ID']); // replies from before the Replies page existed
  const qual = allQ.filter(r => r.Stage === 'Qualified'), hot = allQ.filter(r => r.Stage !== 'Qualified');
  const t = new Date(Date.now() + 5.5 * 3600e3);
  const series = [];
  for (let i = 13; i >= 0; i--) {
    const d = new Date(t.getTime() - i * 86400000).toISOString().slice(0, 10);
    series.push({ date: d,
      found: raw.filter(r => r['Date Found'] === d).length + li.filter(r => r['Date Found'] === d).length,
      emailed: engine.sentOn(raw, d), replies: people.filter(r => String(r['Received On']).slice(0, 10) === d).length,
      qualified: qual.filter(r => r['Confirmed On'] === d).length, interested: hot.filter(r => r['Date Qualified'] === d).length });
  }
  const by = (arr, k) => arr.reduce((m, r) => { const v = String(r[k] || 'Unknown'); m[v] = (m[v] || 0) + 1; return m; }, {});
  const c = f => raw.filter(f).length;
  const lim = engine.dailyLimit(s);
  // today's limit = the sum of every inbox that can send (paused / turned-off inboxes do not count)
  const todayAll = engine.inboxHealth(s).filter(i => !i.paused).reduce((t, i) => t + Number(i.limit || 0), 0);
  res.json({
    agent: { on: ['yes', 'on', 'true', '1'].includes(String(s.AGENT_ON).toLowerCase()), replyMode: s.REPLY_MODE, tone: s.TONE, todayLimit: todayAll || lim.limit, sentToday: engine.sentOn(raw, today()), started: lim.started, startDate: s.START_DATE, sheetUrl: config.get().sheetUrl, storage: config.get().storage || 'sheet' },
    totals: { raw: raw.length, withEmail: c(r => r.Email), emailed: c(r => r['Pitched On']), replied: repliedLeads.size + liReplied.length, repliedEmail: repliedLeads.size, repliedLinkedIn: liReplied.length, automatic: reps.filter(r => r.Category === 'automatic').length, waitingAnswer: people.filter(r => /please answer|Not sent/i.test(r['Reply Status'] || '')).length, interested: hot.length, qualified: qual.length, linkedin: li.length, linkedinToConnect: li.filter(r => r.Status === 'To Connect').length, bounced: c(r => r.Status === 'Bounced'), doNotContact: c(r => r.Status === 'Do Not Contact'), waiting: c(r => r.Status === 'New') },
    series, rawStatus: by(raw, 'Status'), services: allQ.length ? by(allQ, 'Service Needed') : by(raw.filter(r => r['Best Service']), 'Best Service'), countries: by(raw, 'Country'),
    recentQualified: qual.slice(-8).reverse(), recentInterested: hot.slice(-8).reverse(), mode: modeStats(s, qual, hot),
  });
}));

// ---------------------------------------------------------------- leads
const strip = rows => rows.map(({ _row, ...r }) => r);
// One click on All email leads: pitch the leads shown (e.g. today's best-fit) now, within today's limits
app.post('/api/leads/pitch', need('owner', 'leader'), wrap(async (req, res) => {
  const s = await store.settings();
  if (!/^(yes|on|true|1)$/i.test(String(s.AGENT_ON))) throw new Error('The agent is switched OFF. Switch it on (Dashboard) first.');
  const want = new Set(((req.body || {}).ids || []).map(String));
  const raw = await store.read('Raw Leads', true), day = today(), mailer = require('./mail'), main = (mailer.accounts()[0] || {}).user;
  const ids = raw.filter(r => want.has(r['Lead ID']) && ['New', 'Low Fit'].includes(r.Status) && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(r.Email || '').trim())).map(r => r['Lead ID']);
  if (!ids.length) throw new Error('None of these leads is waiting for a first email (already emailed, or no email address).');
  const left = engine.inboxHealth(s).filter(i => !i.paused).reduce((t, i) => t + Math.max(0, i.limit - raw.filter(r => String(r['Sent From'] || main).toLowerCase() === i.user && [r['Pitched On'], r['Follow-up 1 On'], r['Follow-up 2 On']].map(String).includes(day)).length), 0);
  engine.run('send', { force: true, ids }).then(m => engine.log('send', 'Pitch these now: ' + m)).catch(() => {});
  const now = Math.min(left, ids.length);
  res.json({ ok: true, msg: now ? `Pitching ${now} of these ${ids.length} lead(s) now, one by one (about 30 seconds apart) from your inboxes.${ids.length > now ? ` Today's limit allows ${now}; for the other ${ids.length - now}, click the button again tomorrow (otherwise they wait in the normal queue, behind your imported list).` : ''} Progress: Agent activity.` : `Today's sending limit is used up on every inbox, so these ${ids.length} wait for tomorrow. Add more Gmails to send more a day.` });
}));
app.get('/api/leads/raw', need('owner', 'leader'), wrap(async (req, res) => { const s = await store.settings(), rules = engine.qualRules(s); res.json(strip(await store.read('Raw Leads')).reverse().map(r => ({ ...r, Stage: engine.leadStage(r, s, rules) }))); }));
// ---- pitch approvals: pitches the AI wrote that wait for the owner (PITCH_MODE approve), or are kept (generate)
app.get('/api/approvals', need('owner', 'leader'), wrap(async (req, res) => {
  const s = await store.settings(), raw = await store.read('Raw Leads');
  res.json({ mode: s.PITCH_MODE || 'auto', list: strip(raw.filter(r => ['Awaiting Approval', 'Pitch Ready'].includes(r.Status))).map(r => ({ id: r['Lead ID'], business: r['Business Name'], contact: r['Contact Name'], email: r.Email, city: r.City, industry: r.Industry, fit: r['Fit Score'], from: r['Sent From'], subject: r['Pitch Subject'], body: r['Pitch Draft'], status: r.Status, website: r.Website })) });
}));
app.post('/api/approvals', need('owner', 'leader'), wrap(async (req, res) => {
  const b = req.body || {}, ids = new Set((b.ids || []).map(String)), edits = b.edits || {}, raw = await store.read('Raw Leads', true);
  const pick = raw.filter(r => ids.has(r['Lead ID']) && ['Awaiting Approval', 'Pitch Ready'].includes(r.Status));
  if (!pick.length) throw new Error('Nothing to ' + (b.action === 'reject' ? 'reject' : 'approve') + '.');
  const st = b.action === 'reject' ? 'Rejected' : 'Approved';
  await store.update('Raw Leads', 'Lead ID', pick.map(r => { const e = edits[r['Lead ID']] || {}; return { key: r['Lead ID'], set: { Status: st, ...(e.subject !== undefined ? { 'Pitch Subject': String(e.subject).slice(0, 200) } : {}), ...(e.body !== undefined ? { 'Pitch Draft': String(e.body).slice(0, 5000) } : {}), Notes: [r.Notes, `${today()}: pitch ${st.toLowerCase()} by ${req.user.name}`].filter(Boolean).join(' | ').slice(-1500) } }; }));
  engine.log('send', `${req.user.name} ${st.toLowerCase()} ${pick.length} pitch(es)`);
  if (st === 'Approved' && b.sendNow) engine.run('send', { force: true, ids: pick.map(r => r['Lead ID']) }).then(m => engine.log('send', 'Approved pitches: ' + m)).catch(() => {});
  res.json({ ok: true, n: pick.length, msg: st === 'Approved' ? `${pick.length} pitch(es) approved: they go out ${b.sendNow ? 'now, one by one,' : 'with the next sending runs'} within today's limit.` : `${pick.length} pitch(es) rejected: those leads are not emailed.` });
}));
app.post('/api/leads/qualified/:id/confirm', need('owner', 'leader'), wrap(async (req, res) => res.json({ ok: true, ...(await engine.confirmQualified(req.params.id, req.body || {}, req.user.name)) })));
app.post('/api/leads/qualified/:id/unconfirm', need('owner', 'leader'), wrap(async (req, res) => { await engine.unconfirmQualified(req.params.id, req.user.name); res.json({ ok: true }); }));
app.get('/api/leads/qualified', need('owner', 'leader'), wrap(async (req, res) => res.json(strip(await store.read('Qualified Leads')).reverse())));
app.get('/api/leads/linkedin', need(), wrap(async (req, res) => res.json(strip(await store.read('LinkedIn Leads')).reverse())));
// ---- download leads as Excel (.xlsx) or CSV: one list (optionally only the rows shown on the page), or every list in one file
const EXPORTS = {
  raw: ['Email leads', 'Raw Leads', ['owner', 'leader']],
  qualified: ['Interested & qualified', 'Qualified Leads', ['owner', 'leader']],
  linkedin: ['LinkedIn leads', 'LinkedIn Leads', null],
  replies: ['Replies', 'Replies', ['owner', 'leader']],
};
app.post('/api/leads/export', need(), wrap(async (req, res) => {
  const b = req.body || {}, list = String(b.list || 'all'), csv = b.format === 'csv';
  const keys = list === 'all' ? Object.keys(EXPORTS).filter(k => !EXPORTS[k][2] || EXPORTS[k][2].includes(req.user.role)) : [list];
  if (!keys.length || keys.some(k => !EXPORTS[k])) throw new Error('Unknown list.');
  if (keys.some(k => EXPORTS[k][2] && !EXPORTS[k][2].includes(req.user.role))) return res.status(403).json({ error: 'You do not have access to this.' });
  if (csv && keys.length > 1) throw new Error('CSV holds one list: choose Excel to download every list.');
  const s = await store.settings(), ids = Array.isArray(b.ids) ? new Set(b.ids.map(String)) : null;
  const { name, buf, rows: nRows, sheets } = await exportBook(keys, s, { ids, csv });
  engine.log('agent', `${req.user.name} downloaded ${keys.length > 1 ? 'all leads' : sheets[0][0].toLowerCase()} (${nRows} rows)`);
  res.set({ 'Content-Type': csv ? 'text/csv; charset=utf-8' : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'Content-Disposition': `attachment; filename="${name.replace(/"/g, '')}"; filename*=UTF-8''${encodeURIComponent(name)}` });
  res.send(buf);
}));
// the Excel (or CSV) file: one sheet per list, every row and column
async function exportBook(keys, s, { ids = null, csv = false } = {}) {
  const rules = engine.qualRules(s);
  const sheets = [];
  for (const k of keys) {
    const [title, tab] = EXPORTS[k];
    let rows = strip(await store.read(tab)).reverse();
    if (ids && keys.length === 1) rows = rows.filter(r => ids.has(String(r['Lead ID'] || r['Reply ID'] || '')));
    if (k === 'raw') rows = rows.map(r => ({ ...r, Stage: engine.leadStage(r, s, rules) }));
    const cols = [...new Set([...(TABS[tab] || []), ...(k === 'raw' ? ['Stage'] : []), ...rows.flatMap(r => Object.keys(r))])];
    sheets.push([title, cols, rows.map(r => cols.map(c => { const v = r[c] === undefined || r[c] === null ? '' : String(r[c]); return v.length > 32000 ? v.slice(0, 32000) + '…' : v; }))]);
  }
  const day = new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);
  const name = `${String(s.COMPANY || 'Leads').replace(/[^\w .&-]+/g, '').trim() || 'Leads'} - ${keys.length > 1 ? 'All leads' : sheets[0][0]} - ${day}.${csv ? 'csv' : 'xlsx'}`;
  let buf;
  if (csv) buf = Buffer.from('\ufeff' + XLSX.utils.sheet_to_csv(XLSX.utils.aoa_to_sheet([sheets[0][1], ...sheets[0][2]])), 'utf8');
  else {
    const wb = XLSX.utils.book_new();
    for (const [title, cols, data] of sheets) { const ws = XLSX.utils.aoa_to_sheet([cols, ...data]); ws['!cols'] = cols.map(c => ({ wch: Math.min(40, Math.max(10, c.length + 2)) })); XLSX.utils.book_append_sheet(wb, ws, title.slice(0, 31)); }
    buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  }
  return { name, buf, sheets, rows: sheets.reduce((t, x) => t + x[2].length, 0) };
}
// ---- automatic backup: every day one Excel file with ALL leads (email, LinkedIn, interested & qualified, replies)
// is saved on this computer, so old leads are kept even if the online database has a problem. The last 60 days are kept.
const BK = { last: '', file: '', rows: 0, error: '' };
function backupDir(s) {
  // a typed folder is used only when it is a full path (C:/... or C:\...); anything else falls back to Documents
  let own = String(s.BACKUP_FOLDER || '').trim().replace(/^["']|["']$/g, '');
  if (own && !/^[a-z]:[\\/]/i.test(own) && !/^\\\\/.test(own)) own = '';
  const co = String(s.COMPANY || 'Leads').replace(/[^\w .&-]+/g, '').trim() || 'Leads';
  return own || require('path').join(require('os').homedir(), 'Documents', 'LeadPilot AI backups', co);
}
async function backupLeads(force = false) {
  const fs = require('fs'), path = require('path');
  const s = await store.settings();
  if (!force && String(s.AUTO_BACKUP || 'yes').toLowerCase() === 'no') return 'Automatic backup is off';
  const dir = backupDir(s), day = today();
  fs.mkdirSync(dir, { recursive: true });
  const have = fs.readdirSync(dir).filter(f => /\.xlsx$/i.test(f));
  if (!force && have.some(f => f.includes(day))) return 'Already backed up today';
  const { name, buf, rows } = await exportBook(Object.keys(EXPORTS), s);
  if (!rows) return 'Nothing to back up yet';
  const file = path.join(dir, name);
  fs.writeFileSync(file + '.part', buf); fs.renameSync(file + '.part', file); // never a half-written file
  // keep the last 60 daily files
  const old = fs.readdirSync(dir).filter(f => / - All leads - \d{4}-\d{2}-\d{2}\.xlsx$/i.test(f)).sort((a, b) => a.slice(-15).localeCompare(b.slice(-15))); // only the app's own daily files, oldest first
  for (const f of old.slice(0, Math.max(0, old.length - 60))) { try { fs.unlinkSync(path.join(dir, f)); } catch (e) {} }
  Object.assign(BK, { last: new Date().toISOString(), file, rows, error: '' });
  engine.log('agent', `Backup saved: ${rows} rows (all leads) in ${file}`);
  return `Saved ${rows} rows to ${file}`;
}
// leads that are only in the old Google Sheet (an old copy of the app still writes there) are copied into the database.
// Adds rows only: nothing in the database or the sheet is changed or deleted.
async function syncOldSheet() {
  const c = config.get();
  if (c.storage !== 'supabase' || !c.sheetUrl || !store.sheet) return 0;
  let n = 0;
  for (const tab of ['Raw Leads', 'LinkedIn Leads']) {
    const old = await store.sheet.read(tab, true).catch(() => []); if (!old.length) continue;
    const now = await store.read(tab, true);
    const ids = new Set(now.map(r => String(r['Lead ID'] || ''))), em = new Set(now.map(r => String(r.Email || r['LinkedIn URL'] || '').toLowerCase().trim()).filter(Boolean));
    const seen = new Set(), add = [];
    for (const r of old) {
      const id = String(r['Lead ID'] || ''), e = String(r.Email || r['LinkedIn URL'] || '').toLowerCase().trim();
      if (!id || ids.has(id) || (e && em.has(e)) || seen.has(id) || (e && seen.has(e))) continue;
      seen.add(id); if (e) seen.add(e);
      const row = {}; for (const k of TABS[tab]) if (r[k] !== undefined && r[k] !== '') row[k] = r[k];
      row.Notes = [r.Notes, `${today()}: copied from the old Google Sheet`].filter(Boolean).join(' | ').slice(-1500);
      add.push(row);
    }
    for (let i = 0; i < add.length; i += 50) await store.append(tab, add.slice(i, i + 50));
    if (add.length) engine.log('agent', `${add.length} ${tab === 'Raw Leads' ? 'email' : 'LinkedIn'} lead(s) found only in the old Google Sheet were added to the app (an old copy of the app may still be in use: open LeadPilot AI from the new desktop icon)`, 'warn');
    n += add.length;
  }
  return n;
}
function backupSoon() {
  syncOldSheet().catch(e => engine.log('agent', 'Old sheet check failed: ' + e.message, 'warn')); backupLeads().catch(e => { BK.error = e.message; engine.log('agent', 'Backup failed: ' + e.message, 'warn'); }); }
setTimeout(backupSoon, 3 * 60e3); setInterval(backupSoon, 3 * 3600e3).unref?.(); // a few minutes after start, then checked every 3 hours
app.get('/api/backup', need('owner', 'leader'), wrap(async (req, res) => { const s = await store.settings(); let files = []; try { files = require('fs').readdirSync(backupDir(s)).filter(f => / - All leads - \d{4}-\d{2}-\d{2}\.xlsx$/i.test(f)).sort((a, b) => b.slice(-15).localeCompare(a.slice(-15))).slice(0, 10); } catch (e) {} res.json({ ...BK, dir: backupDir(s), on: String(s.AUTO_BACKUP || 'yes').toLowerCase() !== 'no', files }); }));
app.post('/api/backup/run', need('owner', 'leader'), wrap(async (req, res) => res.json({ ok: true, msg: await backupLeads(true) })));
app.post('/api/backup/open', need('owner', 'leader'), wrap(async (req, res) => { const s = await store.settings(), d = backupDir(s); require('fs').mkdirSync(d, { recursive: true }); if (global.desktop && global.desktop.openPath) global.desktop.openPath(d); else require('child_process').spawn('explorer.exe', [d], { detached: true, stdio: 'ignore' }).unref(); res.json({ ok: true, dir: d }); }));
const RAW_STATUSES = ['New', 'Pitched', 'Follow-up 1', 'Follow-up 2', 'Replied', 'Interested', 'Not Interested', 'Do Not Contact', 'Bounced', 'No Email', 'Low Fit', 'Send Failed', 'Bad Email', 'On Hold'];
const LI_STATUSES = ['To Connect', 'Request Sent', 'Connected', 'Message Sent', 'Replied', 'Interested', 'Not Interested'];
// "Don't contact": by selected leads, by pasted emails / domains (kept on the list, so new or re-imported leads are skipped too),
// or every lead from one imported file. The leads stay in the list, marked Do Not Contact, and never get another email.
app.post('/api/leads/dnc', need('owner', 'leader'), wrap(async (req, res) => {
  const b = req.body || {}, s = await store.settings(), raw = await store.read('Raw Leads', true);
  const ids = new Set((b.ids || []).map(String));
  const items = String(b.list || '').split(/[\n,;\s]+/).map(x => x.trim().toLowerCase().replace(/^mailto:/, '').replace(/^@/, '')).filter(x => /^[^@\s]+@[^@\s]+\.[a-z]{2,}$/.test(x) || /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(x));
  if (items.length) {
    const have = new Set(String(s.DO_NOT_CONTACT || '').split(/[\n,;]+/).map(x => x.trim().toLowerCase()).filter(Boolean));
    const add = items.filter(x => !have.has(x));
    if (add.length) await store.saveSettings({ DO_NOT_CONTACT: [...have, ...add].join('\n') });
  }
  const s2 = items.length ? await store.settings(true) : s;
  const hit = raw.filter(r => r.Status !== 'Do Not Contact' && (ids.has(r['Lead ID']) || (b.source && String(r.Source || '') === String(b.source)) || (items.length && engine.blockedBy(s2, r.Email))));
  if (b.source && !items.length && !ids.size && !hit.length) throw new Error('No leads found from that file.');
  if (hit.length) await store.update('Raw Leads', 'Lead ID', hit.map(r => ({ key: r['Lead ID'], set: { Status: 'Do Not Contact', Notes: [r.Notes, `${today()}: Don't contact (${req.user.name})`].filter(Boolean).join(' | ').slice(-1500) } })));
  engine.log('send', `${req.user.name} marked ${hit.length} lead(s) Do Not Contact${items.length ? ` and added ${items.length} email(s)/domain(s) to the list` : ''}${b.source ? ' (file: ' + b.source + ')' : ''}`);
  res.json({ ok: true, marked: hit.length, listed: items.length, msg: `${hit.length} lead(s) will never be emailed again.${items.length ? ` ${items.length} email(s)/domain(s) are on the Do not contact list, so new or re-imported leads with them are skipped too.` : ''}` });
}));
app.get('/api/leads/sources', need('owner', 'leader'), wrap(async (req, res) => {
  const raw = await store.read('Raw Leads'), m = {};
  for (const r of raw) if (/^Import/i.test(String(r.Source || ''))) { const k = r.Source; m[k] = m[k] || { source: k, total: 0, open: 0 }; m[k].total++; if (r.Status !== 'Do Not Contact') m[k].open++; }
  res.json(Object.values(m).sort((a, b) => b.total - a.total));
}));
app.patch('/api/leads/raw/:id', need('owner', 'leader'), wrap(async (req, res) => {
  const b = req.body || {}, set = {};
  if (b.Status) { if (!RAW_STATUSES.includes(b.Status)) throw new Error('Unknown status'); set.Status = b.Status; }
  for (const k of ['Email', 'Contact Name', 'Best Service', 'Notes']) if (b[k] !== undefined) set[k] = String(b[k]).slice(0, 1500);
  await store.update('Raw Leads', 'Lead ID', [{ key: req.params.id, set }]); res.json({ ok: true });
}));
app.patch('/api/leads/qualified/:id', need('owner', 'leader'), wrap(async (req, res) => {
  const b = req.body || {}, set = {};
  for (const k of ['Next Step', 'Owner', 'Lead Score', 'Email']) if (b[k] !== undefined) set[k] = String(b[k]).trim().slice(0, 500);
  if (set.Email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(set.Email)) throw new Error('That email address does not look right.');
  await store.update('Qualified Leads', 'Lead ID', [{ key: req.params.id, set }]); res.json({ ok: true });
}));
app.get('/api/leads/qualified/:id/thread', need('owner', 'leader'), wrap(async (req, res) => res.json(await engine.qualifiedThread(req.params.id))));
app.post('/api/leads/qualified/:id/draft', need('owner', 'leader'), wrap(async (req, res) => {
  const b = req.body || {};
  res.json(await engine.qualifiedDraft(req.params.id, b.channel === 'linkedin' ? 'linkedin' : 'email', b.latest));
}));
app.post('/api/leads/qualified/:id/followup', need('owner', 'leader'), wrap(async (req, res) => { const r = await engine.interestedFollowUp(req.params.id, (req.body || {}).n, req.user.name); res.json({ ok: true, ...r, msg: r.channel === 'email' ? 'Follow-up emailed.' : 'Follow-up queued on LinkedIn: it goes out with "Send all on LinkedIn" (or automatically).' }); }));
app.post('/api/leads/interested/followup-all', need('owner', 'leader'), wrap(async (req, res) => res.json({ ok: true, msg: await engine.interestedFollowUpAll(req.user.name) })));
app.get('/api/leads/interested/followup-status', need(), wrap(async (req, res) => res.json({ job: engine.fuJob(), due: engine.interestedDue(await store.read('Qualified Leads')).length })));
app.post('/api/leads/qualified/:id/reply', need('owner', 'leader'), wrap(async (req, res) => {
  const b = req.body || {};
  res.json({ ok: true, ...(await engine.qualifiedReply(req.params.id, { channel: b.channel, to: b.to, text: String(b.text || '').slice(0, 20000) }, req.user.name)) });
}));
// What is new, for the red badges and the pop sound: ids of every client reply (Gmail, LinkedIn) and qualified lead
const liKey = r => r['Lead ID'] + ':' + String(r['Their Reply'] || '').length;
app.get('/api/notify', need(), wrap(async (req, res) => {
  const mailOk = req.user.role !== 'linkedin';
  const [rep, li, qual, raw, s] = await Promise.all([mailOk ? store.read('Replies') : [], store.read('LinkedIn Leads'), mailOk ? store.read('Qualified Leads') : [], mailOk ? store.read('Raw Leads') : [], store.settings()]);
  // all inboxes that are on have sent today's emails: one alert a day
  const full = [];
  if (mailOk) {
    const day = today(), main = (require('./mail').accounts()[0] || {}).user, on = engine.inboxHealth(s).filter(i => !i.off);
    const sent = u => raw.filter(r => String(r['Sent From'] || main).toLowerCase() === u && [r['Pitched On'], r['Follow-up 1 On'], r['Follow-up 2 On']].map(String).includes(day)).length;
    const cap = on.filter(i => !i.paused).reduce((t, i) => t + i.limit, 0), done = on.reduce((t, i) => t + sent(i.user), 0);
    if (cap > 0 && done >= cap) full.push({ id: 'full-' + day, who: 'Email limit reached', text: `All inboxes sent today's emails (${done} of ${cap}). Sending starts again tomorrow.` });
  }
  res.json({
    popups: String(s.NOTIFY_POPUPS ?? 'quality,full').toLowerCase().split(/[\s,]+/).filter(Boolean),
    quality: raw.filter(r => r.Quality === 'yes').slice(-300).map(r => ({ id: r['Lead ID'], who: r['Business Name'] || r.Email, text: [r['Fit Score'] ? 'Fit ' + r['Fit Score'] + '/10' : '', r.Industry, r.City].filter(Boolean).join(' · ') })),
    full,
    // ready to buy (Hot): its own pop-up for the team head
    hot: qual.filter(r => r['Lead Score'] === 'Hot' && r.Stage !== 'Qualified').map(r => ({ id: 'hot-' + r['Lead ID'], who: r['Business Name'] || r['Contact Name'], text: (r['Service Needed'] ? r['Service Needed'] + ' - ' : '') + (r.Summary || '') })),
    gmail: rep.filter(r => r.Category !== 'automatic').map(r => ({ id: r['Reply ID'], who: r['Contact Name'] || r['Business Name'] || r.From, text: String(r['Their Message'] || '').slice(0, 120) })),
    linkedin: li.filter(r => String(r['Their Reply'] || '').trim()).map(r => ({ id: liKey(r), who: r.Name, text: String(r['Their Reply']).slice(0, 120) })),
    accepted: li.filter(r => r.Status === 'Connected').map(r => ({ id: r['Lead ID'], who: r.Name, text: 'Accepted your connection request. Send them the first message.' })),
    alarm: engine.alarms().filter(a => a.kind !== 'inbox').slice(0, 60).map(a => ({ id: a.id, who: a.title, text: a.text })),
    qualified: qual.filter(r => r.Stage !== 'Qualified').map(r => ({ id: r['Lead ID'], who: r['Business Name'] || r['Contact Name'], text: r.Summary || r['Service Needed'] || '' })),
  });
}));

// LinkedIn auto-connect (runs in the Windows app on the main PC)
app.get('/api/linkedin/bot', need(), wrap(async (req, res) => res.json(global.liBot ? await global.liBot.status() : { available: false })));
app.post('/api/linkedin/bot/sendall', need(), wrap(async (req, res) => { if (!global.liBot) throw new Error('Only in the Windows app on the main PC.'); res.json({ ok: true, msg: await global.liBot.sendAll(req.user.name) }); }));
app.post('/api/linkedin/bot/check', need(), wrap(async (req, res) => { if (!global.liBot) throw new Error('Only in the Windows app on the main PC.'); global.liBot.runNow().then(m => engine.log('linkedin', `Check now (${req.user.name}): ${m || 'done'}`)).catch(() => {}); res.json({ ok: true, msg: 'Checking LinkedIn now: who accepted, who replied, and sending what is ready. The board updates in a few minutes.' }); }));
app.post('/api/linkedin/bot/run', need('owner'), wrap(async (req, res) => { if (!global.liBot) throw new Error('Only in the Windows app.'); res.json({ ok: true, msg: await global.liBot.runNow() }); }));
app.post('/api/linkedin/bot/signin', need('owner'), wrap(async (req, res) => { if (!global.liBot) throw new Error('Only in the Windows app.'); global.liBot.signIn((req.body || {}).id || 'main'); res.json({ ok: true }); }));
app.post('/api/linkedin/bot/signout', need('owner'), wrap(async (req, res) => { if (!global.liBot) throw new Error('Only in the Windows app.'); await global.liBot.signOut((req.body || {}).id || 'main'); res.json({ ok: true }); }));
// team LinkedIn accounts: the owner adds a team member, that person signs in to their own LinkedIn in the window that opens
app.post('/api/linkedin/accounts', need('owner'), wrap(async (req, res) => { if (!global.liBot) throw new Error('Only in the Windows app.'); global.liBot.addAccount((req.body || {}).name); res.json({ ok: true, msg: 'A LinkedIn window opened on the main PC: the team member signs in to THEIR OWN LinkedIn there. It closes by itself.' }); }));
app.delete('/api/linkedin/accounts/:id', need('owner'), wrap(async (req, res) => { if (!global.liBot) throw new Error('Only in the Windows app.'); await global.liBot.removeAccount(String(req.params.id)); res.json({ ok: true }); }));
app.post('/api/linkedin/accounts/main/name', need('owner'), wrap(async (req, res) => { if (!global.liBot) throw new Error('Only in the Windows app.'); global.liBot.renameMain((req.body || {}).name); res.json({ ok: true }); }));
app.post('/api/linkedin/bot/switch', need('owner'), wrap(async (req, res) => { await store.saveSettings({ LINKEDIN_AUTO_CONNECT: req.body && req.body.on ? 'yes' : 'no' }); res.json({ ok: true }); }));
// ---------------------------------------------------------------- alarms, inbox health, token dashboard, bills
// One button: pitch everyone on every channel (email + LinkedIn + WhatsApp)
app.post('/api/pitch/all', need('owner'), wrap(async (req, res) => res.json(await require('./pitch').pitchEverything(req.user.name))));
app.get('/api/pitch/status', need(), wrap(async (req, res) => res.json(require('./pitch').status())));
app.get('/api/alarms', need(), wrap(async (req, res) => res.json(engine.alarms())));
app.delete('/api/alarms', need('owner', 'leader'), wrap(async (req, res) => { engine.clearAlarms(); res.json({ ok: true }); }));
app.get('/api/inboxes', need('owner', 'leader'), wrap(async (req, res) => {
  const s = await store.settings(), raw = await store.read('Raw Leads'), day = today(), main = (require('./mail').accounts()[0] || {}).user;
  const list = engine.inboxHealth(s).map(i => ({ ...i, sentToday: raw.filter(r => String(r['Sent From'] || main).toLowerCase() === i.user && [r['Pitched On'], r['Follow-up 1 On'], r['Follow-up 2 On']].map(String).includes(day)).length }));
  const target = Number(s.EMAILS_PER_DAY_TARGET || 200), perInbox = Number(s.DAILY_MAX_LIMIT || 50);
  const acc = Object.fromEntries(require('./mail').accounts().map((a, i) => [a.user, { perDay: a.perDay || '', warmup: a.warmup || '', order: i + 1 }]));
  const list2 = list.map(i => ({ ...i, ...acc[i.user] })), capacity = list2.filter(i => !i.paused).reduce((t, i) => t + i.limit, 0);
  const active = String(s.SEND_ORDER || 'spread') === 'one-by-one' ? (list2.find(i => !i.paused && i.sentToday < i.limit) || {}).user || '' : '';
  res.json({ list: list2, target, perInbox, capacity, order: s.SEND_ORDER || 'spread', active, warmupDefault: s.EMAIL_WARMUP || 'yes', needed: Math.ceil(target / Math.max(1, perInbox)), wa: require('./whatsapp').numberStatus(raw, s) });
}));
// each inbox's own daily limit: an old account (e.g. 100 a day, no warm-up) next to new ones that warm up
app.patch('/api/inboxes/:user', need('owner'), wrap(async (req, res) => {
  if (!(await canEditConnections(req))) return res.status(403).json({ error: 'Only the owner on the main PC can change this.' });
  const u = String(req.params.user).toLowerCase(), b = req.body || {}, c = config.get();
  // only the fields that were sent are changed: daily limit / warm-up, or the sender (name, title, LinkedIn)
  const ch = {};
  if (b.perDay !== undefined) { ch.perDay = b.perDay === '' ? 0 : Math.round(Number(b.perDay)); if (!(ch.perDay >= 0 && ch.perDay <= 500)) throw new Error('Emails per day must be between 1 and 500 (Gmail stops at 500).'); }
  if (b.warmup !== undefined) ch.warmup = b.warmup === 'no' ? 'no' : b.warmup === 'yes' ? 'yes' : '';
  if (b.off !== undefined) ch.off = !!b.off;
  if (b.senderName !== undefined) ch.senderName = String(b.senderName).replace(/\s+/g, ' ').trim().slice(0, 60);
  if (b.senderTitle !== undefined) ch.senderTitle = String(b.senderTitle).replace(/\s+/g, ' ').trim().slice(0, 80);
  if (b.senderLinkedIn !== undefined) { let l = String(b.senderLinkedIn).trim(); if (l && !/linkedin\.com\/in\/[^/?#\s]+/i.test(l)) throw new Error('Paste the LinkedIn profile link, like https://www.linkedin.com/in/your-name'); if (l && !/^https?:/i.test(l)) l = 'https://' + l.replace(/^\/+/, ''); ch.senderLinkedIn = l.split(/[?#]/)[0]; }
  const MAIN = { off: 'mainOff', perDay: 'mainPerDay', warmup: 'mainWarmup', senderName: 'mainSenderName', senderTitle: 'mainSenderTitle', senderLinkedIn: 'mainSenderLinkedIn' };
  if (u === String(c.gmailUser || '').toLowerCase()) config.set(Object.fromEntries(Object.entries(ch).map(([k, v]) => [MAIN[k], v])));
  else if ((c.extraInboxes || []).some(x => x.user === u)) config.set({ extraInboxes: c.extraInboxes.map(x => x.user === u ? { ...x, ...ch } : x) });
  else throw new Error('Inbox not found');
  if (b.off !== undefined) { if (!b.off) engine.resumeInbox(u); engine.log('send', `${req.user.name} turned ${b.off ? 'OFF' : 'ON'} the inbox ${u}`); }
  res.json({ ok: true });
}));
app.post('/api/inboxes/:user/resume', need('owner'), wrap(async (req, res) => { engine.resumeInbox(String(req.params.user).toLowerCase()); res.json({ ok: true }); }));
// Token & usage dashboard: everything the app uses (AI, mail, lead platforms), combined, and per lead
app.get('/api/usage', need('owner', 'leader'), wrap(async (req, res) => {
  const meter = require('./usage'), ai = require('./ai'), s = await store.settings(); ai.configure(s);
  const t = meter.sum(1), w = meter.sum(7), m = meter.sum(30), st = ai.aiStatus();
  const raw = await store.read('Raw Leads'), day = today();
  const leadsToday = raw.filter(r => String(r['Date Found']) === day).length;
  const inb = engine.inboxHealth(s), sentToday = raw.filter(r => [r['Pitched On'], r['Follow-up 1 On'], r['Follow-up 2 On']].map(String).includes(day)).length;
  const per = (x, n) => n ? Math.round(x / n) : 0;
  const leads30 = (m.leads && m.leads.found) || 0, aiTok30 = (m.ai && m.ai.tokens) || 0, aiReq30 = (m.ai && m.ai.requests) || 0;
  const srch = g => Object.values((g && g.search) || {}).reduce((a, b) => a + b, 0);
  res.json({
    ai: { provider: ai.aiName(), model: ai.currentModel(), requestsToday: st.used, requestsLeft: Math.max(0, st.limit - st.used), limit: st.limit, models: st.models || [], blockedUntil: st.blockedUntil,
      tokensToday: (t.ai && t.ai.tokens) || 0, tokens7: (w.ai && w.ai.tokens) || 0, tokens30: aiTok30 },
    mail: { sentToday, capacityToday: inb.filter(i => !i.paused).reduce((a, i) => a + i.limit, 0), inboxes: inb.length, paused: inb.filter(i => i.paused).length, sent30: (m.mail && m.mail.sent) || 0 },
    platform: { searchesToday: srch(t), searches30: srch(m), bySource: (m.search || {}), leadsBySource: (m.sourceLeads || {}), apify: config.get().leadSource === 'apify' },
    leads: { today: leadsToday, target: Number(s.LEADS_PER_DAY ?? 200), qualityToday: raw.filter(r => String(r['Date Found']) === day && r.Quality === 'yes').length, qualityTarget: '10-30', found30: leads30, analysed30: (m.leads && m.leads.analysed) || 0 },
    perLead: { tokens: per(aiTok30, leads30), aiRequests: Math.round((aiReq30 / Math.max(1, leads30)) * 10) / 10, searches: Math.round((srch(m) / Math.max(1, leads30)) * 100) / 100, emails: Math.round((((m.mail && m.mail.sent) || 0) / Math.max(1, leads30)) * 100) / 100 },
    series: meter.series(14).map(d => ({ day: d.day, tokens: (d.ai && d.ai.tokens) || 0, ai: (d.ai && d.ai.requests) || 0, sent: (d.mail && d.mail.sent) || 0, leads: (d.leads && d.leads.found) || 0 })),
  });
}));
// Bills: every tool's monthly cost in one place (ChatGPT API, mail, lead platforms, our service, Claude...)
const BILL_DEFAULTS = [['ChatGPT API (OpenAI)', 'https://platform.openai.com/settings/organization/billing'], ['Mail (Google Workspace / Gmail)', 'https://admin.google.com/ac/billing'], ['Platform charges (Apify, Google Places, ...)', 'https://console.apify.com/billing'], ['Our service charges', ''], ['Claude (optional)', 'https://claude.ai/settings/billing'], ['Supabase (database)', 'https://supabase.com/dashboard/org/_/billing']];
app.get('/api/bills', need('owner'), wrap(async (req, res) => {
  let rows = await store.read('Bills', true).catch(() => []);
  if (!rows.length) { await store.append('Bills', BILL_DEFAULTS.map(([Item, link]) => ({ Item, 'Monthly Amount (Rs)': '', 'Billing Link': link }))); rows = await store.read('Bills', true); }
  res.json(strip(rows));
}));
app.put('/api/bills', need('owner'), wrap(async (req, res) => {
  const list = Array.isArray(req.body) ? req.body.slice(0, 50) : [];
  const have = await store.read('Bills', true);
  const clean = o => ({ 'Monthly Amount (Rs)': String(o['Monthly Amount (Rs)'] ?? '').replace(/[^\d.]/g, '').slice(0, 12), 'Paid On': String(o['Paid On'] || '').slice(0, 20), 'Paid By': String(o['Paid By'] || '').slice(0, 60), Notes: String(o.Notes || '').slice(0, 300), 'Billing Link': /^https?:\/\//.test(o['Billing Link'] || '') ? String(o['Billing Link']).slice(0, 300) : '' });
  const upd = [], add = [];
  for (const o of list) { const it = String(o.Item || '').trim().slice(0, 80); if (!it) continue; (have.some(h => h.Item === it) ? upd : add).push(have.some(h => h.Item === it) ? { key: it, set: clean(o) } : { Item: it, ...clean(o) }); }
  if (upd.length) await store.update('Bills', 'Item', upd); if (add.length) await store.append('Bills', add);
  res.json({ ok: true });
}));
// ---------------------------------------------------------------- Aavo, the in-app assistant (chat + voice)
app.post('/api/assistant/chat', need(), wrap(async (req, res) => {
  const b = req.body || {}; const history = (Array.isArray(b.history) ? b.history : []).slice(-12).map(m => ({ role: m.role === 'user' ? 'user' : 'aavo', text: String(m.text || '').slice(0, 2000), draft: m.draft, confirm: m.confirm && typeof m.confirm === 'object' ? { name: String(m.confirm.name || ''), args: m.confirm.args || {} } : undefined, done: !!m.done }));
  res.json(await require('./assistant').chat(req.user, history, String(b.page || ''), b.auto === true));
}));
app.post('/api/assistant/confirm', need(), wrap(async (req, res) => {
  const b = req.body || {}; res.json(await require('./assistant').act(String(b.name || ''), b.args || {}, req.user, true));
}));
app.post('/api/assistant/voice', need(), express.json({ limit: '20mb' }), wrap(async (req, res) => {
  const b = req.body || {}; res.json({ text: await require('./ai').transcribe(String(b.audio || ''), String(b.mime || 'audio/webm')) });
}));
app.post('/api/leads/linkedin/:id/reply', need(), wrap(async (req, res) => {
  const b = req.body || {};
  if (b.channel === 'email' && req.user.role === 'linkedin') throw new Error('Only the owner or team leader can send emails.');
  res.json({ ok: true, ...(await engine.linkedinAnswer(req.params.id, { channel: b.channel, to: String(b.to || '').trim(), text: String(b.text || '').slice(0, 20000) }, req.user.name)) });
}));
app.patch('/api/leads/linkedin/:id', need(), wrap(async (req, res) => {
  const b = req.body || {}, set = { 'Handled By': req.user.name };
  if (b.Status) { if (!LI_STATUSES.includes(b.Status)) throw new Error('Unknown status'); set.Status = b.Status; }
  if (b['Their Reply'] !== undefined) {
    set['Their Reply'] = String(b['Their Reply']).slice(0, 3000); set['Suggested Reply'] = ''; if (!b.Status) set.Status = 'Replied';
    const shared = (set['Their Reply'].match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/) || [])[0]; // they wrote their email in the reply
    if (shared) set.Email = shared.toLowerCase();
  }
  if (b.Email !== undefined) { const e = String(b.Email).trim(); if (e && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e)) throw new Error('That email address does not look right.'); set.Email = e; }
  if (b.Notes !== undefined) set.Notes = String(b.Notes).slice(0, 1000);
  await store.update('LinkedIn Leads', 'Lead ID', [{ key: req.params.id, set }]);
  if (set.Email) await engine.syncQualifiedEmail(req.params.id, set.Email).catch(() => {});
  if (set['Their Reply'] || set.Status === 'Interested') engine.run('linkedinFollow').catch(() => {});
  res.json({ ok: true });
}));

// ---------------------------------------------------------------- replies: everyone who wrote back, and our answers
// each reply with its lead's status, and whether the sender is on the Do not contact list
// ---------------------------------------------------------------- business profiles (any company, product or service)
const PROFILE_FIELDS = ['Name', 'Active', 'Offer Type', 'Company', 'Website', 'Tagline', 'What We Sell', 'Details', 'Ideal Customer', 'Industries', 'Cities', 'Call To Action', 'Address'];
const cleanProfile = b => { const o = {}; for (const k of PROFILE_FIELDS) if (b[k] !== undefined) o[k] = String(b[k]).trim().slice(0, k === 'Details' ? 2000 : 600); if (o['Offer Type'] && !['product', 'service', 'both'].includes(o['Offer Type'])) o['Offer Type'] = 'service'; if (o.Active !== undefined) o.Active = ['no', 'removed'].includes(o.Active) ? o.Active : 'yes'; return o; };
app.get('/api/profiles', need(), wrap(async (req, res) => {
  const [pr, raw, li] = await Promise.all([store.read('Profiles'), store.read('Raw Leads'), store.read('LinkedIn Leads')]);
  const n = {}; for (const r of raw) if (r.Profile) { const x = n[r.Profile] = n[r.Profile] || { leads: 0, pitched: 0, replied: 0 }; x.leads++; if (r['Pitched On']) x.pitched++; if (r['Last Reply On']) x.replied++; }
  for (const r of li) if (r.Profile) { const x = n[r.Profile] = n[r.Profile] || { leads: 0, pitched: 0, replied: 0 }; x.linkedin = (x.linkedin || 0) + 1; }
  res.json(strip(pr).filter(p => p.Active !== 'removed').map(p => ({ ...p, stats: n[p['Profile ID']] || { leads: 0, pitched: 0, replied: 0 } })));
}));
app.post('/api/profiles', need('owner'), wrap(async (req, res) => {
  const o = cleanProfile(req.body || {}); if (!o.Name || !o['What We Sell']) throw new Error('Give it a name and say what you sell.');
  if (!o.Industries || !o.Cities) throw new Error('Add the kinds of businesses to find (industries) and the cities or countries.');
  const row = { 'Profile ID': 'PR' + Date.now().toString(36).toUpperCase(), Active: 'yes', 'Offer Type': 'service', ...o, 'Created On': today() };
  await store.append('Profiles', [row]); await engine.loadProfiles(); res.json({ ok: true, id: row['Profile ID'] });
}));
app.patch('/api/profiles/:id', need('owner'), wrap(async (req, res) => { await store.update('Profiles', 'Profile ID', [{ key: req.params.id, set: cleanProfile(req.body || {}) }]); await engine.loadProfiles(); res.json({ ok: true }); }));
app.delete('/api/profiles/:id', need('owner'), wrap(async (req, res) => { await store.update('Profiles', 'Profile ID', [{ key: req.params.id, set: { Active: 'removed' } }]); await engine.loadProfiles(); res.json({ ok: true }); }));
app.post('/api/profiles/:id/find', need('owner', 'leader'), wrap(async (req, res) => { await engine.loadProfiles(); if (!engine.nextProfile(req.params.id)) throw new Error('Profile not found'); engine.run('find', { profile: req.params.id }).then(m => engine.log('find', m)).catch(() => {}); res.json({ ok: true, msg: 'Finding leads for this profile now. They appear on All email leads in a few minutes and are pitched with this offer.' }); }));
// the AI fills a profile from a short description
app.post('/api/profiles/suggest', need('owner'), wrap(async (req, res) => {
  const b = req.body || {}, s = await store.settings();
  const desc = String(b.description || '').slice(0, 1500); if (desc.length < 10) throw new Error('Describe the product or service in a sentence or two first.');
  const ai = require('./ai');
  const prompt = `A company wants to find B2B or B2C customers for this offer and pitch it by email, LinkedIn and WhatsApp.\nCompany: ${b.company || s.COMPANY} ${b.website ? '(' + b.website + ')' : ''}\nOffer (${b.type || 'product or service'}): ${desc}\nTarget region (if given): ${b.region || 'not given'}\n\nReturn ONLY JSON: {"name": "short name for this offer", "what_we_sell": "one line list of the products/services", "details": "3-5 true-sounding key benefits as short phrases, ONLY from the description (no invented numbers)", "ideal_customer": "who buys it", "industries": "8-12 kinds of local businesses or company types to search on maps / LinkedIn, comma separated, short search words", "cities": "${b.region ? 'cities in ' + b.region : '6-10 good cities for this offer'}, comma separated", "call_to_action": "a low-pressure next step, e.g. a free sample or a 15-minute demo"}`;
  const a = process.env.AAVORAA_MOCK === '1' ? { name: 'Mock offer', what_we_sell: 'Mock product', details: 'Fast; reliable', ideal_customer: 'Small shops', industries: 'cafe, bakery', cities: 'Chennai, Coimbatore', call_to_action: 'a free sample' } : await ai.gemini(prompt, s.GEMINI_MODEL, { priority: 'reply' });
  if (!a) throw new Error('The AI did not answer. Try again in a minute.');
  res.json({ Name: a.name || '', 'What We Sell': a.what_we_sell || '', Details: a.details || '', 'Ideal Customer': a.ideal_customer || '', Industries: a.industries || '', Cities: a.cities || '', 'Call To Action': a.call_to_action || '' });
}));
// ---------------------------------------------------------------- brand: the company's own logo in the app
app.post('/api/brand/logo', need('owner'), wrap(async (req, res) => {
  const d = String((req.body || {}).dataUrl || '');
  if (d && !/^data:image\/(png|jpeg|webp|svg\+xml);base64,/.test(d)) throw new Error('Use a PNG, JPG, WEBP or SVG image.');
  if (d.length > 400000) throw new Error('The logo is too big: use an image under 300 KB.');
  config.set({ brandLogo: d }); res.json({ ok: true });
}));
// ---------------------------------------------------------------- social media
const social = require('./social');
app.get('/api/social/posts', need(), wrap(async (req, res) => res.json({ posts: strip(await store.read('Social Posts')).reverse().slice(0, 300), ready: social.ready() })));
app.post('/api/social/generate', need('owner', 'leader'), wrap(async (req, res) => { await engine.loadProfiles(); const rows = await social.generate(await store.settings(), req.body || {}, req.user.name); res.json({ ok: true, n: rows.length }); }));
app.patch('/api/social/posts/:id', need('owner', 'leader'), wrap(async (req, res) => {
  const b = req.body || {}, set = {};
  for (const k of ['Text', 'Hashtags', 'Image URL', 'Link']) if (b[k] !== undefined) set[k] = String(b[k]).slice(0, 3000);
  if (b.Status !== undefined) { if (!['Draft', 'Scheduled', 'Posted', 'Skipped'].includes(b.Status)) throw new Error('Unknown status'); set.Status = b.Status; if (b.Status === 'Posted') set['Posted On'] = new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 16).replace('T', ' '); }
  if (b['Scheduled For'] !== undefined) { const v = String(b['Scheduled For']).replace('T', ' ').slice(0, 16); if (v && !/^\d{4}-\d\d-\d\d \d\d:\d\d$/.test(v)) throw new Error('Pick a date and time.'); set['Scheduled For'] = v; if (v) set.Status = 'Scheduled'; }
  await store.update('Social Posts', 'Post ID', [{ key: req.params.id, set }]); res.json({ ok: true });
}));
app.post('/api/social/posts/:id/post', need('owner', 'leader'), wrap(async (req, res) => { const r = await social.postNow(req.params.id, req.user.name); res.json({ ok: true, ...r }); }));
app.get('/api/social/dms', need(), wrap(async (req, res) => { await engine.loadProfiles(); res.json({ list: await social.dmList(await store.settings()), scan: social.scanStatus() }); }));
app.post('/api/social/dms/:id/sent', need(), wrap(async (req, res) => { await social.markSent(req.params.id, String((req.body || {}).channel || ''), req.user.name); res.json({ ok: true }); }));
app.post('/api/social/scan', need('owner', 'leader'), wrap(async (req, res) => res.json({ ok: true, msg: await social.scanSites(40) })));
app.get('/api/replies', need('owner', 'leader'), wrap(async (req, res) => {
  const [rep, raw, s] = await Promise.all([store.read('Replies'), store.read('Raw Leads'), store.settings()]);
  const st = Object.fromEntries(raw.map(r => [r['Lead ID'], r.Status]));
  res.json(strip(rep).reverse().map(r => ({ ...r, blocked: st[r['Lead ID']] === 'Do Not Contact' || !!engine.blockedBy(s, r.From) })));
}));
// Write / send an email to one lead straight from the app
app.get('/api/leads/raw/:id/draft', need('owner', 'leader'), wrap(async (req, res) => res.json(await engine.draftFor(req.params.id))));
app.post('/api/leads/raw/:id/email', need('owner', 'leader'), wrap(async (req, res) => {
  const b = req.body || {};
  res.json({ ok: true, ...(await engine.emailLead(req.params.id, { to: b.to, subject: String(b.subject || '').slice(0, 300), text: String(b.text || '').slice(0, 20000) }, req.user.name)) });
}));

app.post('/api/replies/answer-all', need('owner'), wrap(async (req, res) => res.json(await require('./assistant').act('answer_all_replies', {}, req.user, true))));
app.post('/api/replies/:id/draft', need('owner', 'leader'), wrap(async (req, res) => res.json(await engine.replyDraft(req.params.id))));
app.post('/api/replies/:id/answer', need('owner', 'leader'), wrap(async (req, res) => {
  await engine.answerReply(req.params.id, (req.body || {}).text, req.user.name);
  res.json({ ok: true });
}));

// ---------------------------------------------------------------- call / WhatsApp tasks (sent by a person, so no account can be banned)
const CALL_STATUSES = ['Messaged', 'No Answer', 'Interested', 'Ready to work', 'Not Interested', 'Wrong Number'];
const DIAL = { IN: '91', AU: '61', US: '1', CA: '1', GB: '44', UK: '44', AE: '971', SG: '65', MY: '60', SA: '966', QA: '974', OM: '968', BH: '973', KW: '965', IE: '353', NZ: '64', ES: '34', PT: '351', DE: '49', NL: '31', BE: '32', FR: '33', IT: '39', PL: '48', CZ: '420', BR: '55', MX: '52', ZA: '27', KE: '254', NG: '234', PH: '63', ID: '62', TH: '66', LK: '94', PK: '92', BD: '880', NP: '977', HK: '852', JP: '81' };
const CITY_COUNTRY = { dubai: 'AE', 'abu dhabi': 'AE', sharjah: 'AE', riyadh: 'SA', doha: 'QA', muscat: 'OM', london: 'GB', manchester: 'GB', birmingham: 'GB', dublin: 'IE', 'new york': 'US', 'los angeles': 'US', houston: 'US', chicago: 'US', miami: 'US', dallas: 'US', toronto: 'CA', vancouver: 'CA', sydney: 'AU', melbourne: 'AU', auckland: 'NZ', singapore: 'SG', 'kuala lumpur': 'MY', madrid: 'ES', barcelona: 'ES', lisbon: 'PT', berlin: 'DE', munich: 'DE', amsterdam: 'NL', brussels: 'BE', paris: 'FR', milan: 'IT', warsaw: 'PL', prague: 'CZ', 'sao paulo': 'BR', 'mexico city': 'MX', johannesburg: 'ZA', nairobi: 'KE', mumbai: 'IN', bengaluru: 'IN', chennai: 'IN', coimbatore: 'IN', hyderabad: 'IN', delhi: 'IN', pune: 'IN', kochi: 'IN' };
// "+61 2 9000 0000" -> "61290000000"; "02 9000 0000" + Australia -> "61290000000"
function waNumber(phone, country, city) {
  const raw = String(phone || '').trim(); let d = raw.replace(/[^\d]/g, '');
  if (!d) return '';
  if (raw.startsWith('+')) return d;
  if (raw.startsWith('00')) return d.slice(2);
  const cc = DIAL[String(country || '').toUpperCase()] || DIAL[CITY_COUNTRY[String(city || '').toLowerCase().trim()]] || '';
  if (!cc) return d;
  if (d.startsWith(cc) && d.length > 10) return d;
  return cc + d.replace(/^0+/, '');
}
let noEmailWhy = () => '';
function callMessage(s, r) {
  s = require('./ai').withProfile(s, r);
  const first = r['Contact Name'] ? ' ' + String(r['Contact Name']).split(/\s+/)[0] : '';
  const biz = String(r['Business Name'] || '').split(/\s+[|:–-]\s+/)[0];
  return r['Pitched On']
    ? `Hi${first}, this is ${s.SENDER_NAME} from ${s.COMPANY} (${s.WEBSITE}). I sent you an email a few days ago about helping ${biz} get more enquiries online. Would a free 10-minute review of your website and Google listing be useful? Happy to share it here.`
    : `Hi${first}, this is ${s.SENDER_NAME} from ${s.COMPANY} (${s.WEBSITE}). We help businesses like ${biz} get more enquiries through a sharper website, better Google visibility and simple marketing. Would a free 10-minute review of your online presence be useful?`;
}
function callTasks(s, rows) {
  const now = engine.today();
  const age = d => { const t = Date.parse(d); return isNaN(t) ? 0 : (Date.parse(now) - t) / 86400000; };
  const open = r => r.Phone && !['Interested', 'Not Interested', 'Wrong Number', 'Messaged'].includes(r['Call Status']) && !['Do Not Contact', 'Not Interested', 'Interested', 'Replied'].includes(r.Status);
  const noEmail = r => ['No Email', 'Bad Email', 'Bounced', 'Send Failed'].includes(r.Status);
  const quiet = r => r['Pitched On'] && !r['Last Reply On'] && age(r['Pitched On']) >= 2;
  noEmailWhy = r => noEmail(r) ? 'Cannot be reached by email' : `Emailed ${Math.floor(age(r['Pitched On']))} days ago, no reply`;
  const tasks = rows.filter(r => open(r) && (noEmail(r) || quiet(r)))
    .sort((a, b) => (noEmail(b) - noEmail(a)) || ((a['Call Status'] === 'No Answer') - (b['Call Status'] === 'No Answer')) || Number(b['Fit Score'] || 0) - Number(a['Fit Score'] || 0));
  return tasks;
}
app.get('/api/leads/calls', need(), wrap(async (req, res) => {
  const s = await store.settings(), rows = await store.read('Raw Leads'), wa = require('./whatsapp');
  const all = callTasks(s, rows);
  res.json({ tasks: all.slice(0, 60).map(r => ({ ...strip([r])[0], why: noEmailWhy(r), wa: waNumber(r.Phone, r.Country, r.City), message: callMessage(s, r) })), total: all.length, done: rows.filter(r => r['Call Status']).length, auto: wa.canAuto(s), job: wa.job() });
}));
// one click: WhatsApp pitch to everyone in the "To contact" list (official Cloud API, approved template)
app.post('/api/whatsapp/pitch-calls', need('owner', 'leader'), wrap(async (req, res) => {
  const s = await store.settings(), rows = await store.read('Raw Leads', true);
  const ids = callTasks(s, rows).map(r => r['Lead ID']);
  res.json({ ok: true, msg: require('./whatsapp').pitchList(ids, s, m => engine.log('whatsapp', m)) });
}));
// WhatsApp conversations: everyone we messaged on WhatsApp / phone, newest replies first
app.get('/api/leads/whatsapp-replies', need(), wrap(async (req, res) => {
  const s = await store.settings(), rows = await store.read('Raw Leads');
  const parse = c => String(c || '').split(/\n\n(?=\[)/).filter(Boolean).map(m => { const h = m.match(/^\[([^,\]]+), (them|us)(?:, ([^\]]+))?\]\s*([\s\S]*)$/); return h ? { when: h[1], who: h[2], by: h[3] || '', text: h[4] } : { when: '', who: 'us', by: '', text: m }; });
  const list = rows.filter(r => r.Phone && (r['WhatsApp Chat'] || r['WhatsApp Sent On'] || ['Messaged', 'Interested', 'Ready to work'].includes(r['Call Status'])))
    .map(r => { const chat = parse(r['WhatsApp Chat']); const last = chat[chat.length - 1]; return { ...strip([r])[0], chat, waiting: !!(last && last.who === 'them'), replied: chat.some(m => m.who === 'them'), wa: waNumber(r.Phone, r.Country, r.City), first: callMessage(s, r) }; })
    .sort((a, b) => (b.waiting - a.waiting) || (b.replied - a.replied) || String(b['WhatsApp Reply On'] || '').localeCompare(String(a['WhatsApp Reply On'] || '')))
    .slice(0, 200);
  res.json({ list, waiting: list.filter(x => x.waiting).length, replied: list.filter(x => x.replied).length });
}));
app.post('/api/leads/wa/:id/reply', need(), wrap(async (req, res) => res.json({ ok: true, ...(await engine.whatsappReplyIn(req.params.id, String((req.body || {}).text || '').slice(0, 5000), req.user.name)) })));
app.post('/api/leads/wa/:id/redraft', need(), wrap(async (req, res) => res.json({ ok: true, ...(await engine.whatsappRedraft(req.params.id)) })));
app.post('/api/leads/wa/:id/sent', need(), wrap(async (req, res) => { await engine.whatsappSentOut(req.params.id, String((req.body || {}).text || '').slice(0, 5000), req.user.name); res.json({ ok: true }); }));
app.patch('/api/leads/call/:id', need(), wrap(async (req, res) => {
  const b = req.body || {};
  if (!CALL_STATUSES.includes(b.status)) throw new Error('Unknown result');
  await engine.callResult(req.params.id, b.status, String(b.note || '').slice(0, 500), req.user.name);
  res.json({ ok: true });
}));

// ---------------------------------------------------------------- import
const uploads = new Map();
const FIELD_GUESS = {
  'Business Name': ['business', 'company', 'business name', 'company name', 'organisation', 'organization', 'name of business', 'brand'],
  'Email': ['email', 'e-mail', 'email address', 'mail'],
  'Website': ['website', 'site', 'url', 'web', 'domain'],
  'Contact Name': ['contact', 'contact name', 'name', 'full name', 'owner', 'person', 'first name'],
  'Phone': ['phone', 'mobile', 'telephone', 'tel', 'whatsapp', 'contact number'],
  'Industry': ['industry', 'category', 'sector', 'niche', 'type'],
  'City': ['city', 'town', 'location'],
  'Country': ['country', 'nation'],
  'LinkedIn': ['linkedin', 'linkedin url', 'linkedin profile'],
  'Best Service': ['service', 'best service', 'service needed'],
  'Notes': ['notes', 'note', 'comments', 'remarks'],
};
app.post('/api/import/preview', need('owner', 'leader'), wrap(async (req, res) => {
  const { filename, base64 } = req.body || {};
  if (!base64) throw new Error('No file received.');
  const wb = XLSX.read(Buffer.from(base64, 'base64'), { type: 'buffer' });
  const ws = wb.Sheets[wb.SheetNames[0]];
  const rows = XLSX.utils.sheet_to_json(ws, { defval: '', raw: false });
  if (!rows.length) throw new Error('The file has no rows.');
  const headers = Object.keys(rows[0]);
  const mapping = {};
  for (const [field, guesses] of Object.entries(FIELD_GUESS)) {
    const h = headers.find(x => guesses.includes(String(x).toLowerCase().trim())) || headers.find(x => guesses.some(g => String(x).toLowerCase().includes(g)));
    if (h && !Object.values(mapping).includes(h)) mapping[field] = h;
  }
  const token = crypto.randomBytes(12).toString('hex');
  uploads.set(token, { rows: rows.slice(0, 5000), at: Date.now(), filename });
  res.json({ token, filename, total: rows.length, headers, mapping, sample: rows.slice(0, 8), fields: Object.keys(FIELD_GUESS) });
}));
app.post('/api/import/commit', need('owner', 'leader'), wrap(async (req, res) => {
  const { token, mapping = {}, defaults = {} } = req.body || {};
  const up = uploads.get(token); if (!up) throw new Error('Upload expired. Please choose the file again.');
  const existing = await store.read('Raw Leads', true);
  const dom = u => { try { const s = String(u || '').trim(); return s ? new URL(s.startsWith('http') ? s : 'https://' + s).hostname.replace(/^www\./, '').toLowerCase() : ''; } catch (e) { return ''; } };
  const seenE = new Set(existing.map(r => String(r.Email || '').toLowerCase().trim()).filter(Boolean));
  const seenD = new Set(existing.map(r => dom(r.Website)).filter(Boolean));
  const out = []; let dup = 0, empty = 0;
  for (const r of up.rows) {
    const g = f => mapping[f] ? String(r[mapping[f]] ?? '').trim() : '';
    const name = g('Business Name') || g('Contact Name');
    const email = g('Email').toLowerCase().split(/[;,\s]/)[0] || '';
    let website = g('Website'); if (website && !/^https?:\/\//i.test(website)) website = 'https://' + website;
    if (!name && !email) { empty++; continue; }
    const d = dom(website);
    if ((email && seenE.has(email)) || (!email && d && seenD.has(d))) { dup++; continue; }
    if (email) seenE.add(email); if (d) seenD.add(d);
    const valid = /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email);
    out.push({ 'Lead ID': 'L' + Date.now().toString(36).toUpperCase() + crypto.randomBytes(3).toString('hex').toUpperCase(), 'Date Found': today(), Source: 'Import: ' + String(up.filename || 'file').slice(0, 40),
      'Business Name': name, Industry: g('Industry') || defaults.industry || '', City: g('City'), Country: g('Country') || defaults.country || '', Website: website, Email: valid ? email : '', Phone: g('Phone'),
      'Contact Name': g('Contact Name'), LinkedIn: g('LinkedIn'), 'Best Service': g('Best Service') || defaults.service || '', 'Fit Score': '', Status: valid ? (defaults.status || 'New') : 'No Email', Notes: g('Notes') });
  }
  await store.append('Raw Leads', out);
  uploads.delete(token);
  // imported leads are emailed first, starting right now (unless they were imported as anything other than New)
  const s = await store.settings();
  const now = out.length && yes(s.AGENT_ON) && String(s.IMPORT_SEND_NOW || 'yes').toLowerCase() !== 'no';
  if (now) engine.run('importSend').catch(() => {});
  res.json({ added: out.length, duplicates: dup, empty, ready: out.filter(r => r.Status === 'New').length, withWebsite: out.filter(r => r.Status === 'No Email' && r.Website).length, sendingNow: !!now, agentOff: !yes(s.AGENT_ON) });
}));

// ---------------------------------------------------------------- templates
app.get('/api/templates', need(), wrap(async (req, res) => {
  const [tpl, raw] = await Promise.all([store.read('Templates'), store.read('Raw Leads')]);
  const stats = {};
  for (const r of raw) if (r['Template Used']) { const s = stats[r['Template Used']] = stats[r['Template Used']] || { sent: 0, replied: 0, interested: 0 }; s.sent++; if (r['Last Reply On']) s.replied++; if (r.Status === 'Interested') s.interested++; }
  res.json({ stages: STAGES, templates: strip(tpl).filter(t => String(t.Active).toLowerCase() !== 'deleted').map(t => ({ ...t, stats: stats[t.Name] || { sent: 0, replied: 0, interested: 0 } })) });
}));
app.post('/api/templates', need('owner', 'leader'), wrap(async (req, res) => {
  const b = req.body || {};
  if (!b.Name || !b.Body) throw new Error('Name and message are required.');
  if (!STAGES.includes(b.Stage)) throw new Error('Choose when this template is used.');
  const row = { Name: String(b.Name).slice(0, 80), Stage: b.Stage, Subject: String(b.Subject || '').slice(0, 200), Body: String(b.Body).slice(0, 4000), 'AI Personalise': b['AI Personalise'] === 'no' ? 'no' : 'yes', Active: b.Active === 'no' ? 'no' : 'yes', 'Created By': req.user.name, 'Updated On': today() };
  if (b['Template ID']) await store.update('Templates', 'Template ID', [{ key: b['Template ID'], set: row }]);
  else await store.append('Templates', [{ 'Template ID': 'T' + Date.now().toString(36).toUpperCase(), ...row }]);
  res.json({ ok: true });
}));
app.delete('/api/templates/:id', need('owner', 'leader'), wrap(async (req, res) => { await store.update('Templates', 'Template ID', [{ key: req.params.id, set: { Active: 'deleted', 'Updated On': today() } }]); res.json({ ok: true }); }));
app.post('/api/templates/preview', need('owner', 'leader'), wrap(async (req, res) => {
  const b = req.body || {};
  const s = await store.settings(); if (b.tone) s.TONE = b.tone;
  const raw = await store.read('Raw Leads');
  const lead = raw.find(r => r['Lead ID'] === b.leadId) || raw.filter(r => r.Email).slice(-1)[0] || { 'Business Name': 'Sunrise Dental Clinic', 'Contact Name': 'Sarah Khan', Industry: 'Dental clinic', City: 'Dubai', Country: 'AE', Website: 'https://example.com', 'Website Issues': 'no meta description on the homepage ; footer still shows 2021', 'Best Service': 'SEO & AI Search Visibility', 'Pitch Angle': 'More patients finding them on Google Maps', 'Email Subject': 'quick idea for Sunrise Dental' };
  const stage = ['First email', 'Follow-up 1', 'Follow-up 2'].indexOf(b.Stage);
  const { fill, leadVars, clean, P } = require('./ai');
  let out;
  if (stage >= 0) {
    const tpl = { Name: b.Name || 'Preview', Subject: b.Subject || '', Body: b.Body || '', 'AI Personalise': b['AI Personalise'] || 'yes' };
    const vars = leadVars(lead, s);
    if (tpl['AI Personalise'] === 'no') out = { subject: fill(tpl.Subject || (stage === 0 ? 'quick idea for {{business}}' : ''), vars), body: fill(tpl.Body, vars) };
    else { const a = await gemini(P.email(s, lead, stage, tpl.Body ? { ...tpl, Body: fill(tpl.Body, vars), Subject: fill(tpl.Subject, vars) } : null), s.GEMINI_MODEL, { priority: 'send' }); if (!a) throw new Error('AI did not answer, try again.'); out = { subject: clean(a.subject), body: clean(a.body) }; }
    if (stage > 0) out.subject = 'Re: ' + (lead['Email Subject'] || 'quick idea');
  } else out = { subject: '', body: fill(b.Body, leadVars(lead, s)) };
  const sig = engine.signature(s);
  res.json({ lead: { name: lead['Business Name'], contact: lead['Contact Name'] }, subject: out.subject, body: out.body + (stage >= 0 ? '\n\n' + sig : '') });
}));

// ---------------------------------------------------------------- settings
app.get('/api/settings', need('owner', 'leader'), wrap(async (req, res) => res.json({ values: await store.settings(), fields: SETTINGS.map(([key, def, help, group, type, options]) => ({ key, def, help, group, type, options })), tones: Object.keys(TONES), canEdit: req.user.role === 'owner' })));
app.put('/api/settings', need('owner'), wrap(async (req, res) => {
  const b = req.body || {}; const allowed = new Set(SETTINGS.map(s => s[0])); const patch = {};
  for (const [k, v] of Object.entries(b)) if (allowed.has(k)) patch[k] = String(v ?? '').slice(0, 6000);
  if (patch.DAILY_START_LIMIT !== undefined && !(Number(patch.DAILY_START_LIMIT) >= 1 && Number(patch.DAILY_START_LIMIT) <= 50)) throw new Error('The warm-up start must be between 1 and 50 emails a day (20 is safest). A higher start is the same as no warm-up.');
  if (patch.WEEKLY_INCREASE !== undefined && !(Number(patch.WEEKLY_INCREASE) >= 0 && Number(patch.WEEKLY_INCREASE) <= 25)) throw new Error('The weekly warm-up increase must be between 0 and 25.');
  if (patch.DAILY_MAX_LIMIT && Number(patch.DAILY_MAX_LIMIT) > 500) throw new Error('Gmail itself stops at 500 emails a day per inbox, so the maximum is 500.');
  const lim = { LINKEDIN_CONNECT_PER_DAY: 100, LINKEDIN_CONNECT_PER_WEEK: 200, LINKEDIN_MESSAGES_PER_DAY: 150, WHATSAPP_PER_DAY: 1000, LEADS_PER_DAY: 2000 };
  for (const [k, m] of Object.entries(lim)) if (patch[k] !== undefined && !(Number(patch[k]) >= 0 && Number(patch[k]) <= m)) throw new Error(`${k.replace(/_/g, ' ').toLowerCase()} must be between 0 and ${m}.`);
  await store.saveSettings(patch); res.json({ ok: true });
}));
app.post('/api/agent/toggle', need('owner'), wrap(async (req, res) => { await store.saveSettings({ AGENT_ON: req.body && req.body.on ? 'yes' : 'no' }); res.json({ ok: true }); }));

// ---------------------------------------------------------------- users
app.get('/api/users', need('owner'), wrap(async (req, res) => res.json({ users: (await users()).map(u => ({ username: u.Username, name: u.Name, role: u.Role, active: u.Active, created: u['Created On'], lastLogin: u['Last Login'] })), roles: ROLES, network: lanUrls() })));
app.post('/api/users', need('owner'), wrap(async (req, res) => {
  const { username, name, role, password } = req.body || {};
  if (!/^[a-zA-Z0-9._-]{3,30}$/.test(String(username || ''))) throw new Error('Username: 3-30 letters or numbers, no spaces.');
  if (!ROLES[role]) throw new Error('Choose a role.');
  if (String(password || '').length < 8) throw new Error('Password must be at least 8 characters.');
  if ((await users()).find(u => String(u.Username).toLowerCase() === username.toLowerCase())) throw new Error('That username is taken.');
  await store.append('Users', [{ Username: username, Name: name || username, Role: role, 'Password Hash': hash(password), Active: 'yes', 'Created On': today() }]);
  res.json({ ok: true });
}));
app.patch('/api/users/:u', need('owner'), wrap(async (req, res) => {
  const b = req.body || {}, set = {};
  if (b.role) { if (!ROLES[b.role]) throw new Error('Unknown role'); set.Role = b.role; }
  if (b.active !== undefined) set.Active = b.active ? 'yes' : 'no';
  if (b.name) set.Name = b.name;
  if (b.password) { if (String(b.password).length < 8) throw new Error('Password must be at least 8 characters.'); set['Password Hash'] = hash(b.password); }
  if (req.params.u === req.user.username && (set.Active === 'no' || (set.Role && set.Role !== 'owner'))) throw new Error('You cannot remove your own owner access.');
  await store.update('Users', 'Username', [{ key: req.params.u, set }]);
  if (set.Active === 'no' || set.Role || set['Password Hash']) for (const [t, s] of sessions) if (s.user.username === req.params.u) sessions.delete(t);
  res.json({ ok: true });
}));

// ---------------------------------------------------------------- agent
// AI advisor & risk manager: the brief, the risks and what it fixed by itself
app.get('/api/advisor', need('owner', 'leader'), wrap(async (req, res) => res.json(engine.advisor() || {})));
app.post('/api/advisor/run', need('owner', 'leader'), wrap(async (req, res) => { const msg = await engine.advisorRun(await store.settings(), { force: true }); res.json({ ok: true, msg, advisor: engine.advisor() }); }));
app.get('/api/agent', need('owner', 'leader'), wrap(async (req, res) => res.json({ jobs: engine.status(), logs: engine.logs.slice(0, 200), desktop: !!global.desktop, autoStart: global.desktop ? global.desktop.getAutoStart() : false })));
app.post('/api/agent/run/:id', need('owner'), wrap(async (req, res) => {
  if (!engine.JOBS[req.params.id]) throw new Error('Unknown job');
  engine.run(req.params.id, { force: true }).catch(() => {});
  res.json({ ok: true, msg: 'Started. Watch the activity log.' });
}));
app.post('/api/desktop/autostart', need('owner'), wrap(async (req, res) => { if (!global.desktop) throw new Error('Only in the Windows app.'); global.desktop.setAutoStart(!!(req.body || {}).on); res.json({ ok: true }); }));

// ---------------------------------------------------------------- test helpers (mock mode only)
if (process.env.AAVORAA_MOCK === '1') {
  app.post('/api/_mock/reply', wrap(async (req, res) => {
    const raw = await store.read('Raw Leads', true);
    const lead = raw.find(r => r['Message ID']);
    if (!lead) throw new Error('no pitched lead');
    mail.mockBox.inbox.push({ messageId: '<r' + Date.now() + '@x>', from: lead.Email, subject: 'Re: ' + lead['Email Subject'], text: (req.body && req.body.text) || 'Yes, I am interested, can we have a call?', inReplyTo: lead['Message ID'], references: [lead['Message ID']] });
    res.json({ ok: true, lead: lead['Business Name'] });
  }));
  app.get('/api/_mock/mail', (req, res) => res.json(mail.mockBox));
}

// ---------------------------------------------------------------- static UI
app.use(express.static(path.join(__dirname, '..', 'ui'), { index: 'index.html', maxAge: 0 }));
app.get('*', (req, res) => res.sendFile(path.join(__dirname, '..', 'ui', 'index.html')));

function listen() {
  return new Promise((resolve, reject) => {
    const srv = app.listen(PORT, '0.0.0.0', () => { engine.start(); resolve({ port: PORT, srv }); });
    srv.on('error', reject);
  });
}
if (require.main === module) listen().then(() => console.log(`LeadPilot AI on http://localhost:${PORT}`));
module.exports = { listen, PORT, app };
