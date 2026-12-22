// Mappa dei Protocolli — server
// Avvio: npm start. Impostazioni (variabili d'ambiente su Render): vedi README.md e .env.example
const path = require('path');
const express = require('express');
const session = require('express-session');
const PgStore = require('connect-pg-simple')(session);
const bcrypt = require('bcryptjs');
const multer = require('multer');
const db = require('./lib/db');
const ai = require('./lib/ai');
const rag = require('./lib/rag');
const reindex = id => rag.reindexDoc(id).catch(e => console.warn('Indicizzazione non riuscita:', e.message));
const { pdfText, wordText } = require('./lib/extract');

const PORT = process.env.PORT || 3000;
const PROD = process.env.NODE_ENV === 'production';
const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');

app.use((req, res, next) => {
  res.set({ 'X-Frame-Options': 'DENY', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin' });
  next();
});
app.use(express.json({ limit: '2mb' }));
app.use(session({
  store: new PgStore({ pool: db.pool, schemaName: db.SCHEMA, createTableIfMissing: true }),
  name: 'mp.sid',
  secret: process.env.SESSION_SECRET || 'cambia-questa-chiave',
  resave: false,
  saveUninitialized: false,
  rolling: true,
  cookie: { httpOnly: true, sameSite: 'lax', secure: PROD, maxAge: 12 * 60 * 60 * 1000 },
}));

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 25 * 1024 * 1024 } });
const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const bad = (res, code, msg) => res.status(code).json({ error: msg });

/* ---------- autenticazione ---------- */
// Accesso unico (appgestione.it): attivo con SSO_ATTIVO=true. Il ruolo arriva dal pannello accessi.
const FIGURE = require('./accessi/figure');
const sso = require('./accessi/collega')({ app: 'protocolli', toLocal: localProfile });
async function localProfile(c, role) {
  const r = role === 'admin' ? 'admin' : 'collab';
  const name = `${c.firstName} ${c.lastName}`.trim() || c.email;
  const cols = 'id, username, name, title, role, from_env, figura';
  let { rows } = await db.q(`select ${cols} from users where sso_id = $1`, [c.id]);
  if (!rows[0]) ({ rows } = await db.q(`update users set sso_id = $1 where username = $2 and sso_id is null returning ${cols}`, [c.id, c.email]));
  if (!rows[0]) ({ rows } = await db.q(`insert into users (id, username, name, role, password_hash, sso_id) values ($1,$2,$3,$4,'!sso',$5)
    on conflict (username) do update set sso_id = excluded.sso_id returning ${cols}`, [db.newId(), c.email, name, r, c.id]));
  const u = rows[0];
  if (u.name !== name || u.role !== r) await db.q('update users set name = $2, role = $3 where id = $1', [u.id, name, r]);
  if (u.username !== c.email) await db.q('update users set username = $2 where id = $1', [u.id, c.email]).catch(() => {});
  const figura = c.figura || null;
  if ((u.figura || null) !== figura) await db.q('update users set figura = $2 where id = $1', [u.id, figura]);
  return { ...u, name, role: r, username: c.email, figura };
}
sso.onProvision(({ user, role }) => localProfile(user, role).then(() => null));
sso.onDeleted(id => db.q('delete from users where sso_id = $1 and not from_env', [id]));

async function loadUser(req, res, next) {
  if (sso.enabled()) {
    const r = await sso.identify(req);
    if (r?.user) req.user = r.user; else if (r?.denied) req.ssoDenied = true;
    return next();
  }
  if (!req.session.uid) return next();
  const { rows } = await db.q('select id, username, name, title, role from users where id = $1', [req.session.uid]);
  if (rows[0]) req.user = rows[0]; else req.session.destroy(() => {});
  next();
}
app.use(wrap(loadUser));
const needUser = (req, res, next) => req.user ? next() : bad(res, 401, 'Accesso richiesto');
const needAdmin = (req, res, next) => req.user?.role === 'admin' ? next() : bad(res, 403, 'Solo amministratori');

// limite ai tentativi di accesso: 10 ogni 15 minuti per indirizzo e nome utente
const attempts = new Map();
function tooMany(key) {
  const now = Date.now(), a = (attempts.get(key) || []).filter(t => now - t < 15 * 60 * 1000);
  attempts.set(key, a); return a.length >= 10;
}

app.post('/api/login', wrap(async (req, res) => {
  if (sso.enabled()) return bad(res, 400, 'Entra da appgestione.it con la tua email e password.');
  const username = String(req.body.username || '').trim().toLowerCase(), password = String(req.body.password || '');
  const key = req.ip + '|' + username;
  if (tooMany(key)) return bad(res, 429, 'Troppi tentativi. Riprova tra 15 minuti.');
  const { rows } = await db.q('select * from users where username = $1', [username]);
  const u = rows[0];
  if (!u || !(await bcrypt.compare(password, u.password_hash))) {
    attempts.get(key).push(Date.now());
    return bad(res, 401, 'Nome utente o password non corretti.');
  }
  attempts.delete(key);
  req.session.regenerate(err => {
    if (err) return bad(res, 500, 'Errore di sessione');
    req.session.uid = u.id;
    res.json({ ok: true, role: u.role });
  });
}));
app.post('/api/logout', wrap(async (req, res) => {
  if (sso.enabled()) await sso.logout(req, res);
  req.session.destroy(() => { res.clearCookie('mp.sid'); res.json({ ok: true }); });
}));
app.post('/api/me/password', needUser, wrap(async (req, res) => {
  if (sso.enabled()) return bad(res, 400, 'La password si cambia da appgestione.it.');
  const { current, next: nw } = req.body;
  if (!nw || String(nw).length < 8) return bad(res, 400, 'La nuova password deve avere almeno 8 caratteri.');
  const { rows } = await db.q('select password_hash, from_env from users where id = $1', [req.user.id]);
  if (rows[0].from_env) return bad(res, 400, 'La password di questo amministratore si cambia dalle impostazioni di Render (ADMIN_PASSWORD).');
  if (!(await bcrypt.compare(String(current || ''), rows[0].password_hash))) return bad(res, 400, 'La password attuale non è corretta.');
  await db.q('update users set password_hash = $2 where id = $1', [req.user.id, await bcrypt.hash(String(nw), 12)]);
  res.json({ ok: true });
}));

/* ---------- permessi ---------- */
// Permessi di un collaboratore: quelli della sua figura (es. tutte le ASO), salvo eccezioni impostate per lui
async function accessMap(user) {
  const shape = r => ({ mode: r.mode, hide: r.hide, nodes: r.nodes || [] });
  const out = {};
  if (user.figura) {
    const { rows } = await db.q('select flow_id, mode, hide, nodes from access_figura where figura = $1', [user.figura]);
    for (const r of rows) out[r.flow_id] = shape(r);
  }
  const { rows } = await db.q('select flow_id, mode, hide, nodes from access where user_id = $1', [user.id]);
  for (const r of rows) out[r.flow_id] = shape(r);
  return out;
}
// Restituisce i flussi come li vede l'utente: fasi bloccate o nascoste secondo i permessi.
async function visibleState(user) {
  const { rows: flows } = await db.q('select id, name, data from flows order by sort, name');
  const isAdmin = user.role === 'admin';
  const acc = isAdmin ? {} : await accessMap(user);
  const out = [], allowed = {};
  for (const f of flows) {
    const nodes = f.data.nodes || [], edges = f.data.edges || [];
    if (isAdmin) { out.push({ id: f.id, name: f.name, nodes, edges, manual: !!f.data.manual }); allowed[f.id] = new Set(nodes.map(n => n.id)); continue; }
    const a = acc[f.id];
    if (!a || a.mode === 'none') continue;
    const ok = new Set(a.mode === 'all' ? nodes.map(n => n.id) : a.nodes.filter(id => nodes.some(n => n.id === id)));
    allowed[f.id] = ok;
    let vn = nodes.map(n => ({ ...n, locked: !ok.has(n.id) }));
    let ve = edges;
    if (a.mode === 'some' && a.hide) { vn = vn.filter(n => !n.locked); ve = edges.filter(e => ok.has(e[0]) && ok.has(e[1])); }
    out.push({ id: f.id, name: f.name, nodes: vn, edges: ve, manual: !!f.data.manual });
  }
  return { flows: out, allowed };
}
async function visibleDocs(user, allowed, withBody = true) {
  const { rows } = await db.q(`select id, flow_id, node_id, title, type, ${withBody ? 'body,' : ''} example, file_name, file_mime,
    (file is not null) as has_file, to_char(updated_at, 'YYYY-MM-DD') as updated from docs order by title`);
  return rows.filter(d => user.role === 'admin' || allowed[d.flow_id]?.has(d.node_id)).map(d => ({
    id: d.id, flowId: d.flow_id, nodeId: d.node_id, title: d.title, type: d.type, body: d.body, example: d.example,
    updated: d.updated, hasFile: d.has_file, fileName: d.file_name, fileMime: d.file_mime,
    orphan: !allowed[d.flow_id]?.has(d.node_id),
  }));
}
async function canReadDoc(user, docId) {
  const { rows } = await db.q('select id, flow_id, node_id from docs where id = $1', [docId]);
  if (!rows[0]) return null;
  if (user.role === 'admin') return rows[0];
  const { allowed } = await visibleState(user);
  return allowed[rows[0].flow_id]?.has(rows[0].node_id) ? rows[0] : null;
}

/* ---------- stato dell'app ---------- */
app.get('/api/state', needUser, wrap(async (req, res) => {
  const { flows, allowed } = await visibleState(req.user);
  const docs = await visibleDocs(req.user, allowed);
  const out = { me: req.user, flows, docs, ai: ai.providerInfo().ok, sso: sso.enabled() ? sso.links() : null };
  if (req.user.role === 'admin') {
    let only = null;
    if (sso.enabled()) { // prepara i profili di chi è abilitato ai Protocolli nel pannello accessi
      const central = await sso.usersWithApp();
      only = new Set();
      for (const c of central) only.add((await localProfile(c, c.role)).id);
    }
    let { rows: users } = await db.q('select id, username, name, title, role, from_env, figura from users order by role, name');
    if (only) users = users.filter(u => only.has(u.id));
    const { rows: acc } = await db.q('select * from access');
    out.users = users.map(u => ({
      id: u.id, username: u.username, name: u.name, title: u.title, role: u.role, fromEnv: u.from_env, figura: u.figura || '',
      access: Object.fromEntries(acc.filter(a => a.user_id === u.id).map(a => [a.flow_id, { mode: a.mode, hide: a.hide, nodes: a.nodes }])),
    }));
    const { rows: af } = await db.q('select * from access_figura');
    // persone attive dell'accesso unico, per «Chi lo fa» nei flussi (Cognome Nome)
    try {
      const { rows: pp } = await require('./accessi/lib/store').q(`select id, first_name, last_name, figura from users where status = 'active' order by last_name, first_name`);
      out.persone = pp.map(u => ({ id: u.id, nome: [u.last_name, u.first_name].filter(Boolean).join(' ').trim(), figura: u.figura || '' })).filter(u => u.nome);
    } catch (e) { out.persone = []; }
    out.figure = FIGURE.map(f => ({ ...f, access: Object.fromEntries(af.filter(a => a.figura === f.id).map(a => [a.flow_id, { mode: a.mode, hide: a.hide, nodes: a.nodes }])) }));
  }
  res.json(out);
}));

/* ---------- flussi (admin) ---------- */
function cleanFlow(b) {
  const nodes = (Array.isArray(b.nodes) ? b.nodes : []).map(n => ({
    id: String(n.id).slice(0, 64), label: String(n.label ?? '').slice(0, 200), sub: (Array.isArray(n.sub) ? n.sub : []).map(s => String(s).slice(0, 300)).slice(0, 20),
    c: String(n.c || 'op').slice(0, 10), x: Math.round(+n.x || 0), y: Math.round(+n.y || 0), ...(n.z && +n.z !== 1 ? { z: +(+n.z).toFixed(3) } : {}),
    ...(n.chi ? { chi: String(n.chi).slice(0, 40) } : {}),
    // persone che lo fanno (oltre o al posto della figura): id dell'accesso unico + nome com'era quando sono state scelte
    ...(Array.isArray(n.persone) && n.persone.length ? { persone: n.persone.filter(x => x && x.id).slice(0, 20).map(x => ({ id: String(x.id).slice(0, 64), nome: String(x.nome || '').slice(0, 80) })) } : {}),
    ...(n.prot ? { prot: String(n.prot).slice(0, 64) } : {}),
  }));
  const ids = new Set(nodes.map(n => n.id));
  const edges = (Array.isArray(b.edges) ? b.edges : []).filter(e => Array.isArray(e) && ids.has(e[0]) && ids.has(e[1])).map(e => { const o = [String(e[0]), String(e[1])]; if (e[2] && typeof e[2] === 'object') o.push(e[2]); else if (e[2]) o.push(String(e[2]).slice(0, 40)); return o; });
  return { nodes, edges, manual: !!b.manual };
}
app.post('/api/flows', needAdmin, wrap(async (req, res) => {
  const id = db.newId(), name = String(req.body.name || 'Nuovo flusso').slice(0, 120);
  const { rows } = await db.q('select coalesce(max(sort),0)+1 as s from flows');
  await db.q('insert into flows (id, name, data, sort) values ($1,$2,$3,$4)', [id, name, JSON.stringify(cleanFlow(req.body)), rows[0].s]);
  res.json({ id });
}));
app.put('/api/flows/:id', needAdmin, wrap(async (req, res) => {
  const r = await db.q('update flows set name = $2, data = $3, updated_at = now() where id = $1',
    [req.params.id, String(req.body.name || 'Senza nome').slice(0, 120), JSON.stringify(cleanFlow(req.body))]);
  if (!r.rowCount) return bad(res, 404, 'Flusso non trovato');
  res.json({ ok: true });
}));
app.delete('/api/flows/:id', needAdmin, wrap(async (req, res) => {
  await db.q('delete from flows where id = $1', [req.params.id]);
  res.json({ ok: true });
}));

/* ---------- documenti ---------- */
async function docFields(req) {
  const b = req.body, f = req.file;
  const out = {
    title: String(b.title || '').trim().slice(0, 200), type: String(b.type || 'Protocollo').slice(0, 40),
    flowId: String(b.flowId || ''), nodeId: String(b.nodeId || ''), body: String(b.body || ''),
  };
  if (f) {
    const name = f.originalname || 'file';
    if (/pdf$/i.test(f.mimetype) || /\.pdf$/i.test(name)) {
      out.file = { buf: f.buffer, name, mime: 'application/pdf' };
      if (!out.body.trim()) { try { out.body = await pdfText(f.buffer); } catch (e) { out.body = ''; } }
    } else if (/\.docx$/i.test(name)) {
      out.body = await wordText(f.buffer);
    } else if (/\.(txt|md)$/i.test(name) || /^text\//.test(f.mimetype)) {
      out.body = f.buffer.toString('utf8');
    } else {
      const e = new Error('Formato non supportato: carica un PDF, un Word (.docx) o un file di testo.'); e.status = 400; throw e;
    }
    if (!out.title) out.title = name.replace(/\.[^.]+$/, '');
  }
  return out;
}
app.post('/api/docs', needAdmin, upload.single('file'), wrap(async (req, res) => {
  const d = await docFields(req);
  if (!d.title) return bad(res, 400, 'Manca il titolo.');
  if (!d.body.trim() && !d.file) return bad(res, 400, 'Il documento è vuoto.');
  const id = db.newId();
  await db.q(`insert into docs (id, flow_id, node_id, title, type, body, file, file_name, file_mime, updated_by)
              values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [id, d.flowId, d.nodeId, d.title, d.type, d.body, d.file?.buf || null, d.file?.name || null, d.file?.mime || null, req.user.id]);
  reindex(id);
  res.json({ id });
}));
app.put('/api/docs/:id', needAdmin, upload.single('file'), wrap(async (req, res) => {
  const d = await docFields(req);
  if (!d.title) return bad(res, 400, 'Manca il titolo.');
  const removeFile = req.body.removeFile === '1';
  const sets = ['flow_id=$2', 'node_id=$3', 'title=$4', 'type=$5', 'body=$6', 'example=false', 'updated_at=now()', 'updated_by=$7'];
  const params = [req.params.id, d.flowId, d.nodeId, d.title, d.type, d.body, req.user.id];
  if (d.file) { params.push(d.file.buf, d.file.name, d.file.mime); sets.push(`file=$8`, `file_name=$9`, `file_mime=$10`); }
  else if (removeFile) sets.push('file=null', 'file_name=null', 'file_mime=null');
  const r = await db.q(`update docs set ${sets.join(', ')} where id = $1`, params);
  if (!r.rowCount) return bad(res, 404, 'Documento non trovato');
  reindex(req.params.id);
  res.json({ ok: true });
}));
app.delete('/api/docs/:id', needAdmin, wrap(async (req, res) => {
  await db.q('delete from docs where id = $1', [req.params.id]);
  res.json({ ok: true });
}));
// Il PDF si apre solo dentro il lettore dell'app (con filigrana); nessun pulsante di download.
app.get('/api/docs/:id/file', needUser, wrap(async (req, res) => {
  if (!(await canReadDoc(req.user, req.params.id))) return bad(res, 404, 'Documento non disponibile');
  const { rows } = await db.q('select file, file_mime from docs where id = $1', [req.params.id]);
  if (!rows[0]?.file) return bad(res, 404, 'Nessun file');
  res.set({ 'Content-Type': 'application/octet-stream', 'Content-Disposition': 'inline', 'Cache-Control': 'no-store, private' });
  res.send(rows[0].file);
}));

/* ---------- collaboratori (admin) ---------- */
const cleanUsername = s => String(s || '').trim().toLowerCase().replace(/\s+/g, '.').replace(/[^a-z0-9._@-]/g, '').slice(0, 60);
app.post('/api/users', needAdmin, wrap(async (req, res) => {
  if (sso.enabled()) return bad(res, 400, 'Gli accessi si creano da appgestione.it/admin.');
  const username = cleanUsername(req.body.username), password = String(req.body.password || '');
  if (username.length < 3) return bad(res, 400, 'Il nome utente deve avere almeno 3 caratteri.');
  if (password.length < 8) return bad(res, 400, 'La password deve avere almeno 8 caratteri.');
  const exists = await db.q('select 1 from users where username = $1', [username]);
  if (exists.rowCount) return bad(res, 400, 'Questo nome utente esiste già.');
  const id = db.newId();
  await db.q('insert into users (id, username, name, title, role, password_hash) values ($1,$2,$3,$4,$5,$6)',
    [id, username, String(req.body.name || '').slice(0, 120), String(req.body.title || '').slice(0, 120), req.body.role === 'admin' ? 'admin' : 'collab', await bcrypt.hash(password, 12)]);
  res.json({ id, username });
}));
app.patch('/api/users/:id', needAdmin, wrap(async (req, res) => {
  const { rows } = await db.q('select * from users where id = $1', [req.params.id]);
  const u = rows[0]; if (!u) return bad(res, 404, 'Utente non trovato');
  const b = req.body;
  if (sso.enabled() && ['username', 'name', 'role', 'password'].some(k => b[k] !== undefined)) return bad(res, 400, 'Questi dati si cambiano da appgestione.it/admin.');
  if (b.username !== undefined) {
    if (u.from_env) return bad(res, 400, 'Il nome utente di questo amministratore si cambia da Render (ADMIN_USERNAME).');
    const un = cleanUsername(b.username);
    if (un.length < 3) return bad(res, 400, 'Il nome utente deve avere almeno 3 caratteri.');
    const ex = await db.q('select 1 from users where username = $1 and id <> $2', [un, u.id]);
    if (ex.rowCount) return bad(res, 400, 'Questo nome utente esiste già.');
    await db.q('update users set username = $2 where id = $1', [u.id, un]);
  }
  if (b.name !== undefined) await db.q('update users set name = $2 where id = $1', [u.id, String(b.name).slice(0, 120)]);
  if (b.title !== undefined) await db.q('update users set title = $2 where id = $1', [u.id, String(b.title).slice(0, 120)]);
  if (b.role !== undefined) {
    if (u.id === req.user.id || u.from_env) return bad(res, 400, 'Non puoi cambiare il ruolo di questo account.');
    await db.q('update users set role = $2 where id = $1', [u.id, b.role === 'admin' ? 'admin' : 'collab']);
  }
  if (b.password !== undefined) {
    if (u.from_env) return bad(res, 400, 'La password di questo amministratore si cambia da Render (ADMIN_PASSWORD).');
    if (String(b.password).length < 8) return bad(res, 400, 'La password deve avere almeno 8 caratteri.');
    await db.q('update users set password_hash = $2 where id = $1', [u.id, await bcrypt.hash(String(b.password), 12)]);
    await db.q(`delete from session where sess->>'uid' = $1`, [u.id]).catch(() => {});
  }
  res.json({ ok: true });
}));
app.delete('/api/users/:id', needAdmin, wrap(async (req, res) => {
  if (sso.enabled()) return bad(res, 400, 'Gli accessi si eliminano da appgestione.it/admin.');
  const { rows } = await db.q('select from_env from users where id = $1', [req.params.id]);
  if (req.params.id === req.user.id || rows[0]?.from_env) return bad(res, 400, 'Questo account non si può eliminare.');
  await db.q('delete from users where id = $1', [req.params.id]);
  await db.q(`delete from session where sess->>'uid' = $1`, [req.params.id]).catch(() => {});
  res.json({ ok: true });
}));
// Permessi per figura: valgono per tutte le persone di quella figura che non hanno un'eccezione
app.put('/api/figure/:figura/access/:flowId', needAdmin, wrap(async (req, res) => {
  if (!FIGURE.some(f => f.id === req.params.figura)) return bad(res, 400, 'Figura sconosciuta');
  const mode = ['none', 'all', 'some'].includes(req.body.mode) ? req.body.mode : 'none';
  const nodes = Array.isArray(req.body.nodes) ? req.body.nodes.map(String).slice(0, 2000) : [];
  await db.q(`insert into access_figura (figura, flow_id, mode, hide, nodes) values ($1,$2,$3,$4,$5)
              on conflict (figura, flow_id) do update set mode = excluded.mode, hide = excluded.hide, nodes = excluded.nodes`,
    [req.params.figura, req.params.flowId, mode, !!req.body.hide, JSON.stringify(nodes)]);
  res.json({ ok: true });
}));
app.put('/api/users/:id/access/:flowId', needAdmin, wrap(async (req, res) => {
  if (req.body.mode === 'figura') { // torna a seguire i permessi della sua figura
    await db.q('delete from access where user_id = $1 and flow_id = $2', [req.params.id, req.params.flowId]);
    return res.json({ ok: true });
  }
  const mode = ['none', 'all', 'some'].includes(req.body.mode) ? req.body.mode : 'none';
  const nodes = Array.isArray(req.body.nodes) ? req.body.nodes.map(String).slice(0, 2000) : [];
  await db.q(`insert into access (user_id, flow_id, mode, hide, nodes) values ($1,$2,$3,$4,$5)
              on conflict (user_id, flow_id) do update set mode = excluded.mode, hide = excluded.hide, nodes = excluded.nodes`,
    [req.params.id, req.params.flowId, mode, !!req.body.hide, JSON.stringify(nodes)]);
  res.json({ ok: true });
}));

/* ---------- protocolli (nuova struttura: contenitore, modello, test) ---------- */
const protocolli = require('./lib/protocolli')(app, { needUser, needAdmin, wrap, bad, upload, FIGURE, sso, localProfile });

/* ---------- assistente AI ---------- */
const chatHits = new Map();
app.post('/api/chat', needUser, wrap(async (req, res) => {
  const now = Date.now(), h = (chatHits.get(req.user.id) || []).filter(t => now - t < 60000);
  if (h.length >= 15) return bad(res, 429, 'Troppe domande ravvicinate. Riprova tra un minuto.');
  h.push(now); chatHits.set(req.user.id, h);
  const info = ai.providerInfo();
  if (!info.ok) return bad(res, 503, 'L\'assistente non è ancora configurato. ' + info.reason);

  const { flows, allowed } = await visibleState(req.user);
  let docs = (await visibleDocs(req.user, allowed)).filter(d => !d.orphan);
  const wanted = new Set(Array.isArray(req.body.sourceIds) ? req.body.sourceIds : []);
  if (wanted.size) docs = docs.filter(d => wanted.has(d.id));
  if (!docs.length) return bad(res, 400, 'Nessuna fonte selezionata.');

  const msgs = (Array.isArray(req.body.messages) ? req.body.messages : []).slice(-10)
    .map(m => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: String(m.content || '').slice(0, 4000) }))
    .map(m => m.role === 'assistant' ? { ...m, content: m.content.replace(/\s?\[\d+(?:\s*[,;]\s*\d+)*\]/g, '') } : m) // i numeri delle fonti cambiano a ogni domanda
    .filter(m => m.content);
  while (msgs.length && msgs[0].role !== 'user') msgs.shift();
  if (!msgs.length || msgs[msgs.length - 1].role !== 'user') return bad(res, 400, 'Domanda mancante.');

  // cosa cercare: l'ultima domanda più la precedente (per le domande di seguito, tipo "e se non risponde?")
  const userTurns = msgs.filter(m => m.role === 'user').map(m => m.content);
  const query = userTurns.slice(-2).join('\n');
  const explicit = wanted.size > 0 && wanted.size <= 3;
  const found = await rag.retrieve(docs, query, explicit);

  const label = d => { const f = flows.find(x => x.id === d.flowId); const n = f?.nodes.find(x => x.id === d.nodeId); return `fase "${n?.label || '?'}" del flusso "${f?.name || '?'}"`; };
  let budget = 180000;
  const sources = found.items.map(({ doc: d, excerpts }, i) => {
    let t = excerpts ? excerpts.map(x => (x.heading ? `## ${x.heading}\n` : '') + x.text).join('\n[…]\n') : (d.body || '');
    t = t.slice(0, Math.max(0, Math.min(excerpts ? 20000 : 12000, budget))); budget -= t.length;
    return `[${i + 1}] ${d.title} (${d.type}) — ${label(d)}${excerpts ? ' — estratti pertinenti' : ''}\n${t}`;
  });
  const system = `Sei l'assistente interno di uno studio odontoiatrico. Rispondi a ${req.user.name || req.user.username}${req.user.title ? ` (${req.user.title})` : ''}, in italiano, in modo chiaro e pratico.
Regole:
- Usa SOLO le informazioni contenute nelle FONTI qui sotto. Non aggiungere conoscenze esterne né inventare procedure.
- Dopo ogni frase o punto che prende un'informazione da una fonte, cita la fonte con il suo numero tra parentesi quadre, ad esempio [2]. Più fonti: [1, 3].
- Se la risposta non è nelle fonti, dillo chiaramente e suggerisci di chiedere all'amministratore dello studio.
- Per le procedure usa passaggi numerati. Risposte brevi: circa 200 parole al massimo, salvo richiesta.
- Formattazione ammessa: paragrafi, elenchi con "-" o "1.", **grassetto**. Niente tabelle.

FONTI:
${sources.length ? sources.join('\n\n---\n\n') : '(nessun passaggio pertinente trovato nei documenti)'}`;
  try {
    const text = await ai.complete(system, msgs);
    const chunks = found.items.reduce((s, x) => s + (x.excerpts ? x.excerpts.length : 0), 0);
    res.json({ text: text || 'Non è arrivata una risposta. Prova a riformulare la domanda.', sourceIds: found.items.map(x => x.doc.id), mode: found.mode, chunks });
  } catch (e) {
    console.error('Errore AI:', e.message);
    bad(res, 502, 'L\'assistente non ha risposto. Riprova tra poco; se l\'errore continua controlla chiave e modello su Render.');
  }
}));

/* ---------- pagine ---------- */
const page = (file, mode) => (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!file.startsWith('login') && !req.user) {
    if (sso.enabled()) return req.ssoDenied ? sso.toDenied(res) : sso.toLogin(req, res);
    return res.redirect('/login' + (mode === 'admin' ? '?next=/admin' : ''));
  }
  if (mode === 'admin' && req.user.role !== 'admin') return res.redirect('/');
  res.sendFile(path.join(__dirname, 'public', file));
};
app.get('/login', (req, res, next) => {
  if (!sso.enabled()) return next();
  const nx = String(req.query.next || '/');
  sso.toLogin(req, res, nx.startsWith('/') && !nx.startsWith('//') ? nx : '/');
}, page('login.html'));
app.get('/admin/login', (req, res) => res.redirect('/login?next=/admin'));
// visore dei Word allegati ai protocolli (docx-preview + jszip, dai pacchetti installati)
const fsV = require('fs');
app.get(['/vendor/docx-preview.min.js', '/vendor/jszip.min.js'], (req, res) => {
  const [pkg, files] = { 'docx-preview.min.js': ['docx-preview', ['dist/docx-preview.min.js', 'dist/docx-preview.js']], 'jszip.min.js': ['jszip', ['dist/jszip.min.js', 'dist/jszip.js']] }[path.basename(req.path)];
  const dirs = [path.join(__dirname, 'node_modules', pkg)]; try { dirs.push(path.dirname(require.resolve(pkg + '/package.json'))); } catch {}
  for (const d of dirs) for (const f of files) { const p = path.join(d, f); if (fsV.existsSync(p)) { res.set({ 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'public, max-age=604800' }); return res.sendFile(p); } }
  res.status(404).end();
});
// Protocolli senza internet: il «service worker» tiene sul dispositivo la pagina e l'ultima copia dei protocolli e dei flussi
app.get('/sw-protocolli.js', (req, res) => { res.set({ 'Cache-Control': 'no-cache', 'Service-Worker-Allowed': '/' }); res.type('application/javascript').sendFile(path.join(__dirname, 'public', 'sw-protocolli.js')); });
app.get('/', page('protocolli.html', 'view'));
app.get('/admin', page('protocolli.html', 'admin'));
// La vecchia mappa resta raggiungibile (dati intatti): /mappa in lettura, /admin/mappa per l'amministratore
app.get('/mappa', page('app.html', 'view'));
app.get('/admin/mappa', page('app.html', 'admin'));
app.get('/healthz', (req, res) => res.send('ok'));
app.use('/static', express.static(path.join(__dirname, 'public', 'static'), { maxAge: '1h' }));

app.use((err, req, res, next) => {
  if (err.status === 400) return bad(res, 400, err.message);
  if (err.code === 'LIMIT_FILE_SIZE') return bad(res, 400, 'Il file supera 25 MB.');
  console.error(err);
  bad(res, 500, 'Errore del server. Riprova.');
});

async function start() {
  await db.migrate();
  await rag.migrate();
  await db.ensureEnvAdmin();
  await db.seedIfEmpty();
  await protocolli.migrate();
  rag.indexAll().then(() => console.log('Documenti indicizzati per la ricerca.')).catch(e => console.warn('Indicizzazione:', e.message));
}
module.exports = { app, start };

// Avvio da solo (node server.js): solo i Protocolli. Avvio normale: index.js, che serve anche il Calendario.
if (require.main === module) {
  start().then(() => app.listen(PORT, () => console.log(`Mappa dei Protocolli attiva sulla porta ${PORT}`)))
    .catch(e => { console.error('Avvio non riuscito:', e); process.exit(1); });
}
