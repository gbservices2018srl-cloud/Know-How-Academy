// turni.appgestione.it — Scheda personale (gira insieme alle altre app del gruppo: vedi index.js).
// Si entra solo con l'accesso unico di appgestione.it. Tutto il resto è in scheda.js e sp.js
// (timbratura, turni di lavoro con la Settimana tipo, assenze, documenti, performance).
// La vecchia app Turni (planning automatico, richieste e buste paga di prima) è stata tolta a dicembre 2026.
const path = require('path');
const express = require('express');
const multer = require('multer');
const db = require('./lib/db');
const push = require('./lib/push');

const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.set({ 'X-Frame-Options': 'SAMEORIGIN', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin' });
  next();
});
app.use(express.json({ limit: '3mb' }));
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 40 * 1024 * 1024 } });

const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const bad = (res, code, msg) => res.status(code).json({ error: msg });
const str = (v, max = 200) => String(v ?? '').trim().slice(0, max);

/* ---------- accesso unico ---------- */
const sso = require('../accessi/collega')({ app: 'turni', toLocal: localProfile });
async function localProfile(c, role) {
  const r = role === 'admin' ? 'admin' : 'emp';
  const name = `${c.firstName} ${c.lastName}`.trim() || c.email;
  const { rows } = await db.q(`insert into users (id, sso_id, email, name, role) values ($1,$2,$3,$4,$5)
    on conflict (sso_id) do update set email = excluded.email, name = excluded.name, role = excluded.role
    returning id, email, name, role, sso_id`, [db.newId(), c.id, c.email.toLowerCase(), name, r]);
  return { ...rows[0], emailOk: c.emailVerificata !== false, pannello: !!c.pannello };
}
app.use(wrap(async (req, res, next) => {
  const r = await sso.identify(req);
  if (r?.user) req.user = r.user; else if (r?.denied) req.ssoDenied = true;
  next();
}));
const needUser = (req, res, next) => req.user ? next() : bad(res, 401, 'Accesso richiesto');
const needAdmin = (req, res, next) => req.user?.role === 'admin' ? next() : bad(res, 403, 'Solo amministratori');
app.use('/api', (req, res, next) => (['GET', 'HEAD', 'DELETE'].includes(req.method) || req.is('application/json') || req.is('multipart/form-data')) ? next() : bad(res, 415, 'Formato non valido'));

/* ---------- notifiche sul dispositivo ---------- */
app.get('/api/push/key', needUser, wrap(async (req, res) => res.json({ key: await push.publicKey() })));
app.post('/api/push/subscribe', needUser, wrap(async (req, res) => {
  const s = req.body.subscription || {};
  if (!s.endpoint || !s.keys?.p256dh || !s.keys?.auth || !/^https:\/\//.test(s.endpoint)) return bad(res, 400, 'Iscrizione non valida');
  await db.q(`insert into push_subs (endpoint, user_id, p256dh, auth) values ($1,$2,$3,$4)
    on conflict (endpoint) do update set user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth`,
    [String(s.endpoint).slice(0, 1000), req.user.id, String(s.keys.p256dh).slice(0, 300), String(s.keys.auth).slice(0, 300)]);
  res.json({ ok: true });
}));
app.post('/api/push/unsubscribe', needUser, wrap(async (req, res) => {
  await db.q('delete from push_subs where endpoint = $1 and user_id = $2', [str(req.body.endpoint, 1000), req.user.id]);
  res.json({ ok: true });
}));
app.post('/api/push/test', needUser, wrap(async (req, res) => {
  const reached = await push.sendToUsers([req.user.id], { title: 'Notifiche attive', body: 'Da ora ricevi qui gli avvisi dei Turni.', url: '/' });
  res.json({ ok: reached.size > 0 });
}));
app.post('/api/logout', wrap(async (req, res) => { await sso.logout(req, res); res.json({ ok: true, home: sso.links().home }); }));

/* ---------- pagine ---------- */
const PUB = path.join(__dirname, 'public');
// Scheda personale (fase 1: Info utili + Branche medici). Spenta finché l'amministratore non la attiva.
const scheda = require('./scheda')(app, { db, needUser, needAdmin, wrap, bad, upload, PUB, sso });
const sp = require('./sp')(app, { db, needUser, needAdmin, wrap, bad, upload, push, sch: scheda });
// La vecchia app Turni (planning automatico) è stata sostituita dalla Scheda personale: i suoi dati restano nel database.
app.get(['/admin', '/login'], (req, res) => res.redirect('/'));
app.get('/sw.js', (req, res) => { res.set({ 'Cache-Control': 'no-cache', 'Service-Worker-Allowed': '/' }); res.sendFile(path.join(PUB, 'sw.js')); });
for (const f of ['manifest.webmanifest', 'icon.svg', 'icon-192.png', 'icon-512.png', 'apple-touch-icon.png', 'logo-tosmile.png']) {
  app.get('/' + f, (req, res) => res.sendFile(path.join(PUB, f), { maxAge: '7d' }));
}
app.get('/healthz', (req, res) => res.send('ok'));
app.use((req, res) => res.status(404).send('Pagina non trovata'));

app.use((err, req, res, next) => {
  if (err.status && err.status < 500) return bad(res, err.status, err.message);
  if (err.code === 'LIMIT_FILE_SIZE') return bad(res, 400, 'Il PDF supera 40 MB.');
  if (err.type === 'entity.parse.failed') return bad(res, 400, 'Richiesta non valida');
  console.error('Turni:', err);
  bad(res, 500, 'Errore del server. Riprova.');
});

async function start() { await db.migrate(); await scheda.migrate(); await sp.migrate(); }
module.exports = { app, start };
