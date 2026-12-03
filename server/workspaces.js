// Business accounts (workspaces): each business has its OWN data folder (settings, keys, Gmail / LinkedIn sessions,
// state), its OWN database (Google Sheet or Supabase project), its OWN logins and its OWN port. Nothing is shared or
// merged. The first account ("main") keeps the original folder, so the existing business is untouched.
// The registry lives in the original folder: workspaces.json.
const fs = require('fs');
const path = require('path');

const FILE = base => path.join(base, 'workspaces.json');
function read(base) {
  let list = [];
  try { list = JSON.parse(fs.readFileSync(FILE(base), 'utf8')); } catch (e) {}
  if (!Array.isArray(list)) list = [];
  if (!list.some(w => w.id === 'main')) list.unshift({ id: 'main', name: 'AAVORAA', port: 4780, created: '' });
  return list.map(w => ({ ...w, dir: w.id === 'main' ? base : path.join(base, 'workspaces', w.id) }));
}
function write(base, list) { fs.writeFileSync(FILE(base), JSON.stringify(list.map(({ dir, ...w }) => w), null, 2)); }
function get(base, id) { return read(base).find(w => w.id === id) || null; }
function add(base, name) {
  name = String(name || '').replace(/\s+/g, ' ').trim().slice(0, 60);
  if (name.length < 2) throw new Error('Type the business name.');
  const list = read(base);
  if (list.some(w => w.name.toLowerCase() === name.toLowerCase())) throw new Error('There is already a business account with that name.');
  if (list.length >= 20) throw new Error('At most 20 business accounts.');
  let id = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 24) || 'business';
  while (list.some(w => w.id === id)) id += '-2';
  const port = Math.max(...list.map(w => Number(w.port) || 4780)) + 1;
  const w = { id, name, port, created: new Date().toISOString().slice(0, 10), autoOpen: true };
  fs.mkdirSync(path.join(base, 'workspaces', id), { recursive: true });
  write(base, [...list, w]);
  return get(base, id);
}
function rename(base, id, name) {
  name = String(name || '').trim().slice(0, 60); if (!name) return;
  const list = read(base); const w = list.find(x => x.id === id); if (!w || w.name === name) return;
  w.name = name; write(base, list);
}
module.exports = { read, get, add, rename };
