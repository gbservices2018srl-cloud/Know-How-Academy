// Accesso unico alle app del gruppo (appgestione.it).
// Un solo nome utente (email) e una sola password per tutte le app che l'amministratore autorizza.
// Il cookie "ag_sso" vale per tutti i sottodomini di appgestione.it: le app lo controllano qui.
const path = require('path');
const express = require('express');
const store = require('./lib/store');
const mail = require('./lib/mail');
const notifiche = require('./lib/notifiche');
const profilo = require('./lib/profilo');
const crescita = require('../lib/crescita');

const PROD = process.env.NODE_ENV === 'production';
// ogni cliente della suite ha il suo cookie (ag_<cliente>): To Smile resta ag_sso
const COOKIE = (process.env.ACCESSI_COOKIE || 'ag_sso').replace(/[^a-z0-9_]/gi, '') || 'ag_sso';
const BASE_DOMAIN = (process.env.ACCESSI_DOMAIN || 'appgestione.it').toLowerCase();
const PUBLIC_URL = () => (process.env.ACCESSI_URL || `https://${BASE_DOMAIN}`).replace(/\/$/, '');
const NOTIFY = () => (process.env.NOTIFY_EMAIL || 'consultingsardegna@gmail.com').split(',').map(s => s.trim()).filter(Boolean);
const APPS = store.APPS;

const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.set({ 'X-Frame-Options': 'DENY', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'strict-origin-when-cross-origin' });
  next();
});
const jsonPiccolo = express.json({ limit: '100kb' }), jsonFoto = express.json({ limit: '12mb' });
app.use((req, res, next) => (req.path === '/api/hr/leggi' || req.path.startsWith('/api/prezzi/') || req.path.startsWith('/api/admin/convenzioni') ? jsonFoto : jsonPiccolo)(req, res, next)); // foto del grafico I-Profile, listini con molte voci // la foto del grafico I-Profile è più grande

const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const bad = (res, code, msg) => res.status(code).json({ error: msg });

/* ---------- cookie ---------- */
function readCookie(req, name = COOKIE) {
  const h = req.headers.cookie || '';
  for (const part of h.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) {
      try { return decodeURIComponent(part.slice(i + 1).trim()); } catch { return null; }
    }
  }
  return null;
}
// Il cookie vale per *.appgestione.it solo se la richiesta arriva da lì (in prova su altri indirizzi resta locale).
function cookieDomain(req) {
  const h = String(req.hostname || '').toLowerCase();
  return h === BASE_DOMAIN || h.endsWith('.' + BASE_DOMAIN) ? '.' + BASE_DOMAIN : undefined;
}
function setSessionCookie(req, res, token) {
  res.cookie(COOKIE, token, { domain: cookieDomain(req), httpOnly: true, secure: PROD, sameSite: 'lax', path: '/',
    maxAge: store.SESSION_DAYS * 24 * 60 * 60 * 1000 });
}
function clearSessionCookie(req, res) {
  res.clearCookie(COOKIE, { domain: cookieDomain(req), path: '/', httpOnly: true, secure: PROD, sameSite: 'lax' });
}

// Indirizzo di ritorno dopo l'accesso: solo pagine di appgestione.it (niente rimandi verso siti esterni).
function safeNext(raw) {
  const s = String(raw || '');
  if (!s) return '/';
  if (s.startsWith('/') && !s.startsWith('//') && !s.startsWith('/\\')) return s;
  try {
    const u = new URL(s);
    const h = u.hostname.toLowerCase();
    if ((u.protocol === 'https:' || (!PROD && u.protocol === 'http:')) && (h === BASE_DOMAIN || h.endsWith('.' + BASE_DOMAIN))) return u.toString();
  } catch {}
  return '/';
}

/* ---------- chi è collegato ---------- */
app.use(wrap(async (req, res, next) => {
  const token = readCookie(req);
  if (!token) return next();
  const c = await store.check(token);
  if (!c) { clearSessionCookie(req, res); return next(); }
  req.token = token; req.user = c.user; req.apps = c.apps;
  if (c.renewed) setSessionCookie(req, res, token);
  next();
}));
const isAdmin = req => !!req.user && (req.user.owner || req.apps?.accessi === 'admin');
// suite: un cliente non può avere più utenti attivi dei posti che ha richiesto (SUITE_POSTI)
const POSTI = parseInt(process.env.SUITE_POSTI, 10) || 0;
const postiFiniti = async () => POSTI > 0 && (await store.q(`select count(*)::int as n from users where status = 'active'`)).rows[0].n >= POSTI;
const postiMsg = () => `Hai già ${POSTI} utenti attivi su ${POSTI} posti: per attivare una persona disattivane un'altra oppure chiedi più posti.`;
const needUser = (req, res, next) => req.user ? next() : bad(res, 401, 'Accesso richiesto');
const needAdmin = (req, res, next) => isAdmin(req) ? next() : bad(res, 403, 'Solo amministratori');
// Le richieste che cambiano dati devono essere JSON: un modulo di un altro sito non può inviarle.
// le richieste che cambiano dati sono JSON (un modulo di un altro sito non può inviarle); fanno eccezione i caricamenti
// di file del Raffronto prezzi, che però devono avere l'intestazione X-TS (un altro sito non può aggiungerla)
const caricamentoOk = req => req.path.startsWith('/prezzi/leggi-') && req.is('multipart/form-data') && req.get('X-TS') === '1';
const needJson = (req, res, next) => (['GET', 'HEAD', 'OPTIONS', 'DELETE'].includes(req.method) || req.is('application/json') || caricamentoOk(req)) ? next() : bad(res, 415, 'Formato non valido');
app.use('/api', needJson);

// Le app dei sottodomini possono chiedere "chi sono" dal browser (con il cookie).
app.use('/api/me', (req, res, next) => {
  const o = req.headers.origin;
  if (o) {
    try {
      const h = new URL(o).hostname.toLowerCase();
      if (h.endsWith('.' + BASE_DOMAIN) || h === BASE_DOMAIN) {
        res.set({ 'Access-Control-Allow-Origin': o, 'Access-Control-Allow-Credentials': 'true', Vary: 'Origin',
          'Access-Control-Allow-Methods': 'GET', 'Access-Control-Allow-Headers': 'Content-Type' });
      }
    } catch {}
  }
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

/* ---------- limite ai tentativi ---------- */
const hits = new Map();
function limited(key, max, minutes) {
  const now = Date.now(), win = minutes * 60 * 1000;
  const a = (hits.get(key) || []).filter(t => now - t < win);
  if (a.length >= max) { hits.set(key, a); return true; }
  a.push(now); hits.set(key, a); return false;
}
setInterval(() => { const now = Date.now(); for (const [k, a] of hits) if (!a.some(t => now - t < 3600e3)) hits.delete(k); }, 600e3).unref();

// un'app "dentro" un'altra (Calendario dentro Comunicazioni ed eventi) non ha un suo riquadro se la persona ha anche l'altra
// spente: app spente dal pannello (la persona vede il riquadro grigio, l'amministratore dell'app la usa normalmente)
// una «micro app» (I miei compensi) non ha un suo riquadro per chi non la amministra: sta dentro Comunicazioni ed eventi
const inMicro = (a, apps) => apps[a.key] !== 'admin' && APPS.some(v => v.micro?.some(m => m.key === a.key) && v.gruppo.some(k => apps[k]));
const appsForUser = (apps, spente = new Set()) => APPS.filter(a => apps[a.key] && !a.senzaRiquadro && !(a.dentro && apps[a.dentro]) && !inMicro(a, apps)).map(a => ({ key: a.key, name: a.name, url: a.url, link: a.sso ? `/sso/${a.key}` : a.url,
  color: a.color, desc: a.desc, role: apps[a.key],
  // un riquadro "contenitore" (Gestione ASO) è spento quando sono spente tutte le app che la persona ha lì dentro
  ...((a.virtuale ? (a.gruppo || []).filter(k => apps[k]).every(k => spente.has(k)) : spente.has(a.key)) ? { spenta: true } : {}) }));

// App su Supabase (Nuovalab, Ticket): quando qualcuno viene disattivato, eliminato o perde l'accesso,
// la funzione "sso" di quell'app blocca il suo accesso anche lì.
async function revokeIn(u, keys) {
  for (const a of APPS.filter(x => x.sso && keys.includes(x.key))) {
    try {
      const ticket = await store.createTicket(u, a.key, 'revoke');
      const r = await fetch(a.sso, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ticket }), signal: AbortSignal.timeout(15000) });
      if (!r.ok) console.warn(`Blocco accesso in ${a.key} non riuscito:`, r.status);
    } catch (e) { console.warn(`Blocco accesso in ${a.key} non riuscito:`, e.message); }
  }
}
const SSO_KEYS = APPS.filter(a => a.sso).map(a => a.key);

// Elenco di laboratori, studi, medici, aziende… di un'app su Supabase (per scegliere il livello nel pannello).
// Lo fornisce la funzione "sso" dell'app, dopo aver verificato un biglietto monouso "catalog".
const catalogCache = new Map();
async function catalogo(a, u, fresh) {
  if (a.enti === 'sedi') return { sedi: (await store.listSedi()).filter(s => s.attiva !== false).map(s => ({ id: s.id, nome: s.nome })) };
  if (!a.sso) return a.enti || {}; // elenchi fissi (es. le figure dei Turni)
  const c = catalogCache.get(a.key);
  if (!fresh && c && Date.now() - c.at < 60000) return c.enti;
  const ticket = await store.createTicket(u, a.key, 'catalog');
  const r = await fetch(a.sso, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ticket }), signal: AbortSignal.timeout(15000) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.enti) throw Object.assign(new Error(`Non riesco a leggere gli elenchi da ${a.name}. Riprova tra poco.`), { status: 502 });
  catalogCache.set(a.key, { at: Date.now(), enti: j.enti });
  return j.enti;
}
// Profilo nelle app: appena la persona è approvata (o cambiano permessi o dati) l'app riceve nome, email,
// codice fiscale… e crea o aggiorna il suo profilo, così l'amministratore non deve ricrearlo in ogni app.
//  - Nuovalab e Ticket (Supabase): la funzione "sso" con un biglietto "sync" crea utente e profilo;
//    per "Nuovo medico" crea anche il medico in Nuovalab con i dati dell'albo e ne restituisce l'id.
//  - App in questo servizio (Turni): evento "provision" (il collaboratore compare nel Personale).
//  - Protocolli, Calendario, Magazzino: il profilo nasce al primo ingresso, non serve altro.
// Restituisce gli avvisi da mostrare all'amministratore (vuoto se tutto bene).
async function syncIn(u, key, oldEmail) {
  const a = APPS.find(x => x.key === key && x.sso);
  if (!a) return null;
  try {
    const ticket = await store.createTicket(u, a.key, 'sync', null, oldEmail ? { oldEmail } : {});
    const r = await fetch(a.sso, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ticket }), signal: AbortSignal.timeout(20000) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.ok === false) return `${a.name}: profilo non creato${j.motivo ? ' (' + j.motivo + ')' : ''}. Riprova o controlla i dati.`;
    // enti appena creati (es. il nuovo medico in uno o più studi): da ora il permesso punta a quelli
    const creati = Array.isArray(j.creati) ? j.creati : j.ente ? [{ da: null, id: j.ente, nome: j.enteNome }] : [];
    if (creati.length) {
      const { rows } = await store.q('select ente, ente_nome, enti from user_apps where user_id = $1 and app = $2', [u.id, a.key]);
      if (rows[0]) {
        const r = rows[0], sost = x => creati.find(c => c.da ? c.da === x.id : String(x.id).startsWith('nuovo:'));
        let enti = Array.isArray(r.enti) && r.enti.length ? r.enti : [{ id: r.ente, nome: r.ente_nome }];
        enti = enti.map(x => { const c = sost(x); return c ? { id: String(c.id), nome: c.nome ? String(c.nome) : x.nome } : x; });
        await store.q('update user_apps set ente = $3, ente_nome = $4, enti = $5 where user_id = $1 and app = $2',
          [u.id, a.key, enti[0].id, enti[0].nome, JSON.stringify(enti)]);
      }
      catalogCache.delete(a.key);
    }
    return null;
  } catch (e) {
    console.warn(`Profilo in ${a.key} non aggiornato:`, e.message);
    return `${a.name}: non risponde, il profilo verrà creato al primo ingresso della persona.`;
  }
}
async function provisiona(u, keys, opts = {}) {
  if (!u || u.status !== 'active' || u.owner) return [];
  await store.accessiAutomatici(u.id).catch(e => console.warn('Accessi automatici:', e.message));
  const apps = await store.appsOf(u), lv = await store.livelliOf(u.id);
  const avvisi = [];
  for (const k of keys || Object.keys(apps)) {
    if (!apps[k]) continue;
    const a = APPS.find(x => x.key === k);
    if (a.sso) { const w = await syncIn(u, k, opts.oldEmail); if (w) avvisi.push(w); }
    else {
      for (const fn of store.events.listeners('provision:' + k)) {
        try { const w = await fn({ user: store.publicUser(u), role: apps[k], livello: lv[k] || null, oldEmail: opts.oldEmail || null }); if (w) avvisi.push(w); }
        catch (e) { console.warn(`Profilo in ${k}:`, e.message); avvisi.push(`${a.name}: profilo non aggiornato (${e.message}).`); }
      }
    }
  }
  return avvisi;
}
// Dal pannello: { role } per le app semplici, { livello, ente } per quelle con livelli. Restituisce [role, livello|null].
async function leggiPermesso(a, v, u, persona) {
  if (v == null || v === '' || v === 'none') return [null, null];
  if (typeof v === 'string') v = { role: v };
  if (!a.livelli) return [v.role === 'user' || v.role === 'admin' ? v.role : null, null];
  if (!v.livello) { // vecchio modo (Utente/Amministratore) ancora accettato
    if (v.role === 'admin') v = { livello: a.livelli.find(l => l.role === 'admin').key };
    else if (v.role === 'user') return ['user', null];
    else return [null, null];
  }
  const L = a.livelli.find(l => l.key === v.livello);
  if (!L) throw Object.assign(new Error('Livello non valido'), { status: 400 });
  let lv = { livello: L.key, ente: null, enteNome: null, enti: [] };
  if (L.ente) {
    // un solo ente, oppure (livelli "multi") più studi: il primo è il principale
    let ids = [...new Set((L.multi && Array.isArray(v.enti) && v.enti.length ? v.enti : [v.ente]).map(x => String(x || '')).filter(Boolean))].slice(0, 20);
    // app per sede senza sede scelta: si usano le sedi già scelte per la persona in un'altra app (non serve riselezionarle)
    if (!ids.length && L.ente === 'sedi' && persona) ids = (await store.sediNote(persona.id, a.key)).map(x => x.id);
    if (!ids.length) throw Object.assign(new Error(`${L.enteLabel}: scegli dall'elenco.`), { status: 400 });
    const cerca = async (id, fresh) => {
      const cat = await catalogo(a, u, fresh);
      if (L.nuovo && id.startsWith('nuovo:')) { // nuovo medico in uno studio, con i dati dell'albo della persona
        const st = (cat[L.nuovo] || []).find(x => 'nuovo:' + x.id === id);
        return st && { id, nome: `Nuovo medico · ${st.nome}` };
      }
      const x = (cat[L.ente] || []).find(y => y.id === id);
      return x && { id: x.id, nome: x.nome + (x.info ? ' · ' + x.info : '') };
    };
    for (const id of ids) {
      const e = await cerca(id, false) || await cerca(id, true);
      if (!e) throw Object.assign(new Error(`${L.enteLabel}: scegli dall'elenco.`), { status: 400 });
      if (e.id.startsWith('nuovo:') && persona && !(persona.albo_provincia && persona.albo_numero))
        throw Object.assign(new Error("Per creare il medico servono provincia e numero d'albo: aggiungili con «Modifica»."), { status: 400 });
      lv.enti.push(e);
    }
    lv = { ...lv, ente: lv.enti[0].id, enteNome: lv.enti[0].nome };
  }
  return [L.role || 'user', lv];
}
const fullName = u => `${u.first_name} ${u.last_name}`.trim() || u.email;

/* ---------- accesso ---------- */
app.get('/api/me', needUser, wrap(async (req, res) => {
  res.json({ user: store.publicUser(req.user), apps: appsForUser(req.apps, await store.appSpente()), admin: isAdmin(req), mail: mail.enabled(),
    classifiche: require('../lib/suite').accesa('classifiche'), classificheTutte: !!req.apps?.classifiche, collegamenti: !!req.user.owner || (!!require('../lib/suite').TENANT && req.apps?.accessi === 'admin') });
}));

app.post('/api/login', wrap(async (req, res) => {
  const email = store.cleanEmail(req.body.email), password = String(req.body.password || '').trim();
  if (limited('login|' + req.ip + '|' + email, 10, 15)) return bad(res, 429, 'Troppi tentativi. Riprova tra 15 minuti.');
  const u = await store.findByEmail(email);
  const bcrypt = require('bcryptjs');
  const ok = u && u.password_hash && await bcrypt.compare(password, u.password_hash);
  // suite: chi non è di To Smile ma di un cliente entra da qui e viene portato sul suo indirizzo (es. rossi.appgestione.it)
  if (!u) {
    const r = await require('../suite/manager').accediCliente(email, password, req.get('user-agent')).catch(e => { console.error('Suite accesso:', e.message); return null; });
    if (r?.errore) return bad(res, r.errore, r.msg);
    if (r?.next) { hits.delete('login|' + req.ip + '|' + email); return res.json({ ok: true, next: r.next }); }
  }
  if (!ok) return bad(res, 401, 'Email o password non corretti.');
  if (u.status === 'pending') return bad(res, 403, "La tua registrazione è in attesa di approvazione. Riceverai un'email quando l'accesso sarà attivo.");
  if (u.status === 'disabled') return bad(res, 403, "Il tuo accesso è stato disattivato. Contatta l'amministratore.");
  hits.delete('login|' + req.ip + '|' + email);
  const token = await store.createSession(u.id, req.get('user-agent'));
  setSessionCookie(req, res, token);
  res.json({ ok: true, next: safeNext(req.body.next) });
}));

app.post('/api/logout', wrap(async (req, res) => {
  await store.endSession(req.token);
  clearSessionCookie(req, res);
  res.json({ ok: true });
}));
// Le app collegate mandano qui il pulsante "Esci".
app.get('/esci', wrap(async (req, res) => {
  await store.endSession(req.token);
  clearSessionCookie(req, res);
  res.redirect('/accedi');
}));

/* ---------- anagrafica: dati obbligatori (elenco in lib/profilo.js) ---------- */
// Chi ha dati mancanti, aprendo qualsiasi app viene mandato prima a «Completa il tuo profilo».
const gateCache = new Map(); // token → { t, manca }
const gateAzzera = userId => { for (const [k, v] of gateCache) if (!userId || v.id === userId) gateCache.delete(k); };
const LIBERE = /^\/(completa-profilo|iscriviti|api\/|static\/|fonts\/|esci|accedi|registrati|privacy|termini|cookie|conferma-email|reimposta|password-dimenticata|sw\.js|manifest)/;
async function cancello(req, res, interna) {
  if (req.method !== 'GET' || !String(req.headers.accept || '').includes('text/html')) return false;
  const url = req.url || '/';
  if (/\/api\//.test(url) || /\.(js|css|png|jpe?g|svg|ico|webmanifest|json|woff2?|pdf|txt)(\?|$)/i.test(url.split('?')[0])) return false;
  if (interna && LIBERE.test(url)) return false;
  const token = readCookie(req); if (!token) return false;
  let c = gateCache.get(token);
  if (!c || Date.now() - c.t > 60000) {
    const u = await store.utenteDaToken(token).catch(() => null);
    if (!u) return false; // sessione non valida: ci pensa l'app (manda all'accesso)
    c = { t: Date.now(), id: u.id, manca: profilo.mancanti(u).length > 0 };
    gateCache.set(token, c);
    if (gateCache.size > 5000) gateCache.clear();
  }
  if (!c.manca) return false;
  const torna = `https://${String(req.headers.host || BASE_DOMAIN).split(':')[0]}${url}`;
  res.writeHead(302, { Location: `${interna ? '' : PUBLIC_URL()}/completa-profilo?next=${encodeURIComponent(torna)}`, 'Cache-Control': 'no-store' });
  res.end();
  return true;
}
app.use((req, res, next) => cancello(req, res, true).then(fatto => fatto || next(), next));

app.get('/api/profilo/campi', (req, res) => res.json({ campi: profilo.campiPer(null) }));
app.get('/api/profilo', needUser, wrap(async (req, res) => {
  const u = await store.getUser(req.user.id);
  res.json({ campi: profilo.campiPer(u), valori: profilo.valori(u, { ibanIntero: true }), mancanti: profilo.mancanti(u), nome: u.first_name, cifraOk: profilo.cifraOk() });
}));
// legge dal modulo i campi dell'anagrafica: obbligatori quelli che mancano ancora, gli altri solo se cambiati
function leggiProfilo(b, u, { tutti = false, admin = false } = {}) {
  const set = {}, campi = profilo.CAMPI.filter(c => c.chi === 'persona' && (c.per === 'tutti' || [].concat(c.per).includes(u.figura)));
  for (const c of campi) {
    const v = b[c.k], vuoto = v == null || v === '' || (typeof v === 'object' && !Object.values(v).some(x => String(x ?? '').trim()));
    if (vuoto) { if (tutti || (!admin && !profilo.presente(c, u))) return { errore: `Compila «${c.nome}».` }; continue; }
    if (c.tipo === 'contratto' && u.contratto_ok && !admin) {
      if (v.tipo === u.contratto_tipo && (v.tipo !== 'dip' || Number(v.ore) === Number(u.contratto_ore))) continue;
      return { errore: "Il contratto è già stato confermato dall'amministratore: per cambiarlo chiediglielo." };
    }
    const r = profilo.leggi(c, v); if (r.errore) return r;
    Object.assign(set, r.set);
  }
  if ('contratto_tipo' in set) {
    const cambia = set.contratto_tipo !== u.contratto_tipo || Number(set.contratto_ore ?? -1) !== Number(u.contratto_ore ?? -1);
    if (!cambia && !admin) { delete set.contratto_tipo; delete set.contratto_ore; }
    else if (!admin) { set.contratto_ok = false; set.contratto_il = new Date(); }
  }
  return { set };
}
const salvaSet = async (id, set) => {
  const k = Object.keys(set); if (!k.length) return;
  await store.q(`update users set ${k.map((x, i) => `${x} = $${i + 2}`).join(', ')}, profilo_il = now() where id = $1`, [id, ...k.map(x => set[x])]);
  gateAzzera(id);
};
app.put('/api/profilo', needUser, wrap(async (req, res) => {
  const u = await store.getUser(req.user.id);
  const r = leggiProfilo(req.body || {}, u); if (r.errore) return bad(res, 400, r.errore);
  await salvaSet(u.id, r.set);
  const fresh = await store.getUser(u.id);
  if (r.set.contratto_tipo && !u.owner) {
    const ct = fresh.contratto_tipo === 'dip' ? `dipendente, ${fresh.contratto_ore} ore settimanali` : 'partita IVA';
    mail.send({ to: NOTIFY(), subject: `Contratto da confermare: ${fullName(fresh)}`,
      text: `${fullName(fresh)} ha dichiarato: ${ct}. Confermalo dal pannello accessi: ${PUBLIC_URL()}/admin`,
      html: mail.layout('Contratto da confermare', [`<b>${mail.esc(fullName(fresh))}</b> ha dichiarato: <b>${mail.esc(ct)}</b>.`, 'Controllalo e confermalo dal pannello accessi (Modifica → Anagrafica).'],
        { url: PUBLIC_URL() + '/admin', label: 'Apri il pannello accessi' }) });
  }
  res.json({ ok: true, mancanti: profilo.mancanti(fresh), valori: profilo.valori(fresh, { ibanIntero: true }) });
}));
// amministratore: IBAN intero (solo su richiesta, dal pannello)
app.get('/api/admin/users/:id/iban', needAdmin, wrap(async (req, res) => {
  const u = await store.getUser(req.params.id); if (!u) return bad(res, 404, 'Utente non trovato');
  res.json({ iban: u.iban_cifrato ? profilo.decifra(u.iban_cifrato) : '' });
}));

// amministratore: Excel con nome, cognome, etichetta e IBAN delle persone attive (generato qui, senza passare da altri servizi)
const xmlEsc = t => String(t ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
async function xlsxSemplice(titoli, righe, nomeFoglio) {
  const JSZip = require('jszip'), z = new JSZip();
  const col = i => String.fromCharCode(65 + i);
  const cella = (v, r, c, st) => `<c r="${col(c)}${r}" t="inlineStr"${st ? ' s="1"' : ''}><is><t xml:space="preserve">${xmlEsc(v)}</t></is></c>`;
  const rows = [titoli, ...righe].map((r, i) => `<row r="${i + 1}">${r.map((v, c) => cella(v, i + 1, c, i === 0)).join('')}</row>`).join('');
  z.file('[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>');
  z.file('_rels/.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>');
  z.file('xl/workbook.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="${xmlEsc(nomeFoglio)}" sheetId="1" r:id="rId1"/></sheets></workbook>`);
  z.file('xl/_rels/workbook.xml.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>');
  z.file('xl/styles.xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf/></cellStyleXfs><cellXfs count="2"><xf/><xf fontId="1" applyFont="1"/></cellXfs></styleSheet>');
  const larg = titoli.map((t, i) => Math.min(45, Math.max(t.length, ...righe.map(r => String(r[i] ?? '').length)) + 2));
  z.file('xl/worksheets/sheet1.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><cols>${larg.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join('')}</cols><sheetData>${rows}</sheetData></worksheet>`);
  return z.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}
app.get('/api/admin/export/iban', needAdmin, wrap(async (req, res) => {
  const { rows } = await store.q(`select first_name, last_name, figura, iban_cifrato from users where status = 'active' order by lower(last_name), lower(first_name)`);
  const nomeFig = id => (store.FIGURE.find(f => f.id === id) || {}).nome || '';
  const righe = rows.map(u => [u.last_name || '', u.first_name || '', nomeFig(u.figura), u.iban_cifrato ? (profilo.decifra(u.iban_cifrato) || 'non leggibile') : '']);
  const buf = await xlsxSemplice(['Cognome', 'Nome', 'Etichetta', 'IBAN'], righe, 'IBAN');
  // nel registro solo chi l'ha scaricato e quante righe (mai i dati)
  console.log(`Accessi: Excel IBAN scaricato da ${fullName(req.user)} (${righe.length} persone, ${righe.filter(r => r[3]).length} con IBAN)`);
  res.set({ 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'Content-Disposition': `attachment; filename="IBAN-persone-${new Date().toISOString().slice(0, 10)}.xlsx"`, 'Cache-Control': 'no-store' });
  res.send(buf);
}));

/* ---------- registrazione ---------- */
app.get('/api/figure', (req, res) => res.json({ figure: store.FIGURE.filter(f => !f.ritirata) }));
// etichette per tutte le pagine della suite (stessa scritta ovunque): <script src="/etichette.js"> → eti('Medico') = 'MEDICO'
app.get('/etichette.js', (req, res) => {
  res.set('Cache-Control', 'no-cache').type('js');
  res.send(`window.ETICHETTE=${JSON.stringify(Object.fromEntries(store.FIGURE.map(f => [f.id, f.nome])))};window.eti=function(id){return (window.ETICHETTE||{})[id]||id||'';};`);
});
// Medico: provincia e numero di iscrizione all'albo (servono a Nuovalab). Vuoti = non è medico.
function leggiAlbo(b) {
  const alboProvincia = store.cleanProv(b.alboProvincia), alboNumero = store.cleanAlbo(b.alboNumero);
  if (!alboProvincia && !alboNumero) return { dati: { alboProvincia: null, alboNumero: null } };
  if (alboProvincia.length !== 2) return { errore: "Scrivi la provincia dell'albo con 2 lettere (es. MI)." };
  if (!alboNumero) return { errore: "Scrivi il numero di iscrizione all'albo." };
  return { dati: { alboProvincia, alboNumero } };
}
async function cfUsato(cf, tranneId) {
  const { rows } = await store.q('select id from users where cf = $1 and id <> coalesce($2, \'\')', [cf, tranneId || null]);
  return rows.length > 0;
}
app.post('/api/register', wrap(async (req, res) => {
  // freno contro gli abusi: i tentativi con errori (es. codice fiscale sbagliato) contano poco; le registrazioni riuscite
  // sono al massimo 100 all'ora dalla stessa connessione (es. tutto lo studio sullo stesso Wi-Fi)
  if (limited('regtry|' + req.ip, 200, 15)) return bad(res, 429, 'Troppi tentativi da questa connessione. Riprova tra un quarto d\'ora.');
  const b = req.body;
  const firstName = store.cleanName(b.firstName), lastName = store.cleanName(b.lastName);
  const email = store.cleanEmail(b.email), birthDate = store.cleanDate(b.birthDate), password = String(b.password || '');
  if (!firstName || !lastName) return bad(res, 400, 'Inserisci nome e cognome.');
  if (!birthDate) return bad(res, 400, 'Inserisci una data di nascita valida.');
  const cf = store.cleanCf(b.cf);
  if (!store.validCf(cf)) return bad(res, 400, 'Il codice fiscale non è corretto: controlla le 16 lettere e cifre.');
  const figura = store.cleanFigura(b.figura);
  if (!figura) return bad(res, 400, 'Scegli la tua figura professionale.');
  const albo = leggiAlbo(b);
  if (albo.errore) return bad(res, 400, albo.errore);
  if (figura === 'Medico' && !albo.dati.alboNumero) return bad(res, 400, "Per i medici servono provincia e numero di iscrizione all'albo.");
  if (!store.validEmail(email)) return bad(res, 400, "Inserisci un'email valida.");
  if (password.length < 8) return bad(res, 400, 'La password deve avere almeno 8 caratteri.');
  if (!b.privacy) return bad(res, 400, "Per registrarti devi confermare di aver letto la Privacy Policy e accettare i Termini e condizioni.");
  if (await store.findByEmail(email)) return bad(res, 400, 'Esiste già un account con questa email. Se non ricordi la password usa «Password dimenticata».');
  if (await cfUsato(cf)) return bad(res, 400, 'Esiste già un account con questo codice fiscale. Se non ricordi la password usa «Password dimenticata».');
  const anag = leggiProfilo(b, { figura, status: 'pending' }, { tutti: true });
  if (anag.errore) return bad(res, 400, anag.errore);
  if (limited('reg|' + req.ip, 100, 60)) return bad(res, 429, 'Troppe registrazioni da questa connessione nell\'ultima ora. Riprova più tardi oppure usa i dati mobili del telefono.');
  const u = await store.createUser({ firstName, lastName, birthDate, email, password, status: 'pending', cf, figura, ...albo.dati });
  await salvaSet(u.id, { ...anag.set, contratto_il: new Date() });
  const adminUrl = PUBLIC_URL() + '/admin';
  mail.send({
    to: NOTIFY(), replyTo: email,
    subject: `Nuova registrazione: ${fullName(u)}`,
    text: `${fullName(u)} (nato/a il ${birthDate}, ${email}) chiede l'accesso alle app del gruppo.\nApprova e scegli le app da: ${adminUrl}`,
    html: mail.layout('Nuova richiesta di accesso', [
      `<b>${mail.esc(fullName(u))}</b> chiede l'accesso alle app del gruppo.`,
      `Figura: <b>${mail.esc(store.FIGURE.find(f => f.id === figura).nome)}</b><br>Data di nascita: ${mail.esc(birthDate.split('-').reverse().join('/'))}<br>Codice fiscale: ${mail.esc(cf)}<br>Email: ${mail.esc(email)}` +
        (albo.dati.alboNumero ? `<br>Medico, iscritto all'albo di ${mail.esc(albo.dati.alboProvincia)} n. ${mail.esc(albo.dati.alboNumero)}` : ''),
      'Apri il pannello per approvarla e scegliere a quali app può accedere.',
    ], { url: adminUrl, label: 'Apri il pannello accessi' }),
  });
  const verifyLink = `${PUBLIC_URL()}/conferma-email?t=${await store.createPasswordLink(u.id, 'verify', 24 * 7)}`;
  mail.send({
    to: email, subject: 'Conferma la tua email · To Smile',
    text: `Ciao ${firstName}, la tua richiesta di accesso alle app To Smile è arrivata. Conferma la tua email aprendo questo link (vale 7 giorni): ${verifyLink}\nRiceverai un'altra email quando l'amministratore l'avrà approvata.`,
    html: mail.layout(`Ciao ${firstName}`, [
      'la tua richiesta di accesso alle app del gruppo To Smile è arrivata.',
      "Per prima cosa conferma che questa email è tua con il pulsante qui sotto (il link vale 7 giorni).",
      "Riceverai un'altra email quando l'amministratore l'avrà approvata: da quel momento entrerai con la tua email e la password che hai scelto.",
    ], { url: verifyLink, label: 'Conferma la mia email' }),
  });
  res.json({ ok: true });
}));

// Link di conferma dell'email (dalla registrazione)
app.get('/conferma-email', wrap(async (req, res) => {
  const u = await store.confirmEmail(String(req.query.t || ''));
  res.redirect('/accedi?email=' + (u ? 'ok' : 'scaduta'));
}));
// L'amministratore rimanda il link di conferma
app.post('/api/admin/users/:id/verify-link', needAdmin, wrap(async (req, res) => {
  const u = await store.getUser(req.params.id);
  if (!u) return bad(res, 404, 'Utente non trovato');
  const link = `${PUBLIC_URL()}/conferma-email?t=${await store.createPasswordLink(u.id, 'verify', 24 * 7)}`;
  const sent = await mail.send({ to: u.email, subject: 'Conferma la tua email · To Smile',
    text: `Ciao ${u.first_name}, conferma la tua email aprendo questo link (vale 7 giorni): ${link}`,
    html: mail.layout(`Ciao ${u.first_name}`, ['conferma che questa email è tua con il pulsante qui sotto (il link vale 7 giorni).'], { url: link, label: 'Conferma la mia email' }) });
  res.json({ sent, link: sent ? null : link });
}));

/* ---------- password ---------- */
app.post('/api/password/forgot', wrap(async (req, res) => {
  const email = store.cleanEmail(req.body.email);
  if (limited('forgot|' + req.ip, 5, 60) || limited('forgot|' + email, 3, 60)) return bad(res, 429, 'Troppe richieste. Riprova tra un\'ora.');
  const u = await store.findByEmail(email);
  if (u && u.status !== 'disabled' && !u.owner) {
    const link = `${PUBLIC_URL()}/reimposta?t=${await store.createPasswordLink(u.id, 'reset', 2)}`;
    mail.send({
      to: u.email, subject: 'Reimposta la password',
      text: `Ciao ${u.first_name}, per scegliere una nuova password apri questo link entro 2 ore: ${link}\nSe non l'hai chiesto tu, ignora questa email.`,
      html: mail.layout(`Ciao ${u.first_name}`, [
        'hai chiesto di reimpostare la password delle app To Smile. Il link vale 2 ore.',
        "Se non l'hai chiesto tu, ignora questa email: la password resta quella di prima.",
      ], { url: link, label: 'Scegli una nuova password' }),
    });
  }
  res.json({ ok: true, mail: mail.enabled() }); // stessa risposta anche se l'email non esiste
}));
app.get('/api/password/link', wrap(async (req, res) => {
  const l = await store.peekPasswordLink(String(req.query.t || ''));
  if (!l) return bad(res, 404, 'Il link non è più valido. Chiedine uno nuovo con «Password dimenticata».');
  res.json({ firstName: l.first_name, email: l.email, purpose: l.purpose });
}));
app.post('/api/password/reset', wrap(async (req, res) => {
  if (limited('reset|' + req.ip, 10, 15)) return bad(res, 429, 'Troppi tentativi. Riprova tra 15 minuti.');
  const password = String(req.body.password || '');
  if (password.length < 8) return bad(res, 400, 'La password deve avere almeno 8 caratteri.');
  const u = await store.usePasswordLink(String(req.body.token || ''), password);
  if (!u) return bad(res, 400, 'Il link non è più valido. Chiedine uno nuovo con «Password dimenticata».');
  res.json({ ok: true, email: u.email });
}));
app.post('/api/me/password', needUser, wrap(async (req, res) => {
  const bcrypt = require('bcryptjs');
  if (req.user.owner) return bad(res, 400, 'La password del proprietario si cambia dalle impostazioni di Render (ADMIN_PASSWORD).');
  const nw = String(req.body.next || '');
  if (nw.length < 8) return bad(res, 400, 'La nuova password deve avere almeno 8 caratteri.');
  if (!(await bcrypt.compare(String(req.body.current || ''), req.user.password_hash || ''))) return bad(res, 400, 'La password attuale non è corretta.');
  await store.setPassword(req.user.id, nw);
  await store.q('delete from sessions where user_id = $1 and token_hash <> $2', [req.user.id, store.sha(req.token)]);
  res.json({ ok: true });
}));

/* ---------- pannello amministratore ---------- */
app.get('/api/admin/users', needAdmin, wrap(async (req, res) => {
  const { rows: users } = await store.q('select * from users order by (status = \'pending\') desc, owner desc, last_name, first_name');
  const { rows: ua } = await store.q('select user_id, app, role, livello, ente, ente_nome, enti, sospesa from user_apps');
  const by = {}, lv = {}, sosp = {};
  for (const r of ua) {
    if (r.sospesa) (sosp[r.user_id] ||= []).push(r.app);
    (by[r.user_id] ||= {})[r.app] = r.role;
    if (r.livello) (lv[r.user_id] ||= {})[r.app] = { livello: r.livello, ente: r.ente, enteNome: r.ente_nome,
      enti: Array.isArray(r.enti) && r.enti.length ? r.enti : r.ente ? [{ id: r.ente, nome: r.ente_nome }] : [] };
  }
  res.json({
    me: req.user.id,
    apps: APPS.filter(a => !a.segue && !a.virtuale).map(a => ({ key: a.key, name: a.name, adminOnly: !!a.adminOnly, livelli: a.livelli || null, gruppo: riquadroDi(a), color: a.color || 'teal' })),
    // i riquadri come nella pagina delle app: i gruppi (Gestione ASO, HR, Comunicazioni…) e le app che hanno un riquadro proprio
    riquadri: APPS.filter(a => !a.segue && (a.virtuale || !riquadroDi(a))).map(a => ({ key: a.key, name: a.name, color: a.color || 'teal', gruppo: !!a.virtuale })),
    figure: store.FIGURE,
    livelli: lv,
    mail: mail.enabled(),
    users: users.map(u => ({ ...store.publicUser(u, u.owner ? Object.fromEntries(store.APP_KEYS.map(k => [k, 'admin'])) : (by[u.id] || {})), sospese: sosp[u.id] || [] })),
    crescita: await riepilogoCrescita(),
  });
}));

/* ---------- piano di crescita (dalla Scheda personale): ruolo di ognuno, assegnato da qui ---------- */
async function riepilogoCrescita() {
  if (!crescita.hub.sp) return null;
  try {
    const r = await crescita.hub.sp.riepilogo();
    const { rows } = await store.q(`select id, figura from users where status <> 'disabled' and not owner`);
    r.suggeriti = Object.fromEntries(rows.filter(u => !r.assegnati[u.id]).map(u => [u.id, crescita.suggerito(u.figura, r.piani)]).filter(x => x[1]));
    return r;
  } catch (e) { console.warn('Piano di crescita:', e.message); return null; }
}
app.put('/api/admin/users/:id/crescita', needAdmin, wrap(async (req, res) => {
  if (!crescita.hub.sp) return bad(res, 503, 'Scheda personale non disponibile.');
  const u = await store.getUser(req.params.id); if (!u || u.owner) return bad(res, 404, 'Utente non trovato');
  try { await crescita.hub.sp.assegna(u.id, String(req.body.piano || '').slice(0, 64), req.body.livello); }
  catch (e) { if (e.status) return bad(res, e.status, e.message); throw e; }
  res.json({ crescita: await riepilogoCrescita() });
}));
app.post('/api/admin/crescita/passaggi/:id', needAdmin, wrap(async (req, res) => {
  if (!crescita.hub.sp) return bad(res, 503, 'Scheda personale non disponibile.');
  let r; try { r = await crescita.hub.sp.decidiPassaggio(req.params.id, !!req.body.ok, req.user.email); }
  catch (e) { if (e.status) return bad(res, e.status, e.message); throw e; }
  res.json({ ...r, crescita: await riepilogoCrescita() });
}));
// il ruolo del piano di crescita comanda l'etichetta: assegnato dal pannello, passaggio approvato, registrazione approvata (e all'avvio, per allineare)
crescita.hub.accessi = {
  async ruoloCambiato(userId, ruolo) {
    const f = crescita.figuraDaRuolo(ruolo); if (!f) return;
    // solo dopo l'approvazione della registrazione (persona attiva); i medici restano medici
    const u = await store.getUser(userId); if (!u || u.owner || u.status !== 'active' || u.figura === f || u.figura === 'Medico') return;
    await store.q('update users set figura = $2 where id = $1', [u.id, f]);
    gateAzzera(u.id);
    const fresh = await store.getUser(u.id);
    if (fresh.status === 'active') await provisiona(fresh, null).catch(e => console.warn('Piano di crescita, aggiornamento app:', e.message));
    console.log(`Piano di crescita: ${u.first_name} ${u.last_name}: etichetta ${u.figura || "nessuna"} → ${f} (ruolo ${ruolo}).`);
  },
};

// all'avvio: etichetta allineata al ruolo del piano di crescita per tutte le persone attive (cambia solo dove non corrisponde)
setTimeout(async () => {
  try { if (!crescita.hub.sp) return; const { assegnati } = await crescita.hub.sp.riepilogo();
    for (const [uid, r] of Object.entries(assegnati)) if (r.ruolo) await crescita.hub.accessi.ruoloCambiato(uid, r.ruolo).catch(() => {}); }
  catch (e) { console.warn('Piano di crescita, allineamento etichette:', e.message); }
}, 45e3).unref();

// riquadro in cui sta l'app nella pagina delle app (il gruppo "virtuale" più esterno), null se ha un riquadro suo
function riquadroDi(a) {
  let x = a, top = null;
  for (let i = 0; i < 5 && x?.dentro; i++) { x = APPS.find(y => y.key === x.dentro); if (x?.virtuale) top = x.key; }
  return top;
}
async function sendActivation(u, link) {
  const apps = appsForUser(await store.appsOf(u)).filter(a => a.key !== 'accessi');
  const list = apps.length ? apps.map(a => mail.esc(a.name)).join(', ') : 'nessuna per ora';
  return mail.send({
    to: u.email, subject: 'Il tuo accesso alle app To Smile è attivo',
    text: `Ciao ${u.first_name}, il tuo accesso è attivo. App disponibili: ${apps.map(a => a.name).join(', ') || 'nessuna per ora'}.\n` +
      (link ? `Scegli la tua password qui (vale 7 giorni): ${link}` : `Entra da ${PUBLIC_URL()} con la tua email e la tua password.`),
    html: mail.layout(`Ciao ${u.first_name}`, [
      'il tuo accesso alle app del gruppo To Smile è attivo.',
      `App a cui puoi accedere: <b>${list}</b>.`,
      link ? 'Per iniziare scegli la tua password (il link vale 7 giorni). Poi entrerai sempre con la tua email e quella password.'
        : 'Entra con la tua email e la password che hai scelto.',
    ], link ? { url: link, label: 'Scegli la password' } : { url: PUBLIC_URL(), label: 'Entra' }),
  });
}

app.post('/api/admin/users', needAdmin, wrap(async (req, res) => {
  const b = req.body;
  const firstName = store.cleanName(b.firstName), lastName = store.cleanName(b.lastName);
  const email = store.cleanEmail(b.email), birthDate = b.birthDate ? store.cleanDate(b.birthDate) : null;
  const password = String(b.password || '');
  if (!firstName || !lastName) return bad(res, 400, 'Inserisci nome e cognome.');
  if (b.birthDate && !birthDate) return bad(res, 400, 'La data di nascita non è valida.');
  if (!store.validEmail(email)) return bad(res, 400, "Inserisci un'email valida.");
  if (password && password.length < 8) return bad(res, 400, 'La password deve avere almeno 8 caratteri.');
  if (await store.findByEmail(email)) return bad(res, 400, 'Esiste già un utente con questa email.');
  const cf = b.cf ? store.cleanCf(b.cf) : null;
  if (cf && !store.validCf(cf)) return bad(res, 400, 'Il codice fiscale non è corretto.');
  if (cf && await cfUsato(cf)) return bad(res, 400, 'Esiste già un utente con questo codice fiscale.');
  const albo = leggiAlbo(b);
  if (albo.errore) return bad(res, 400, albo.errore);
  const figura = b.figura ? store.cleanFigura(b.figura) : null;
  if (b.figura && !figura) return bad(res, 400, 'Figura non valida.');
  if (await postiFiniti()) return bad(res, 403, postiMsg());
  const u = await store.createUser({ firstName, lastName, birthDate, email, password: password || null, status: 'active', createdBy: req.user.id, cf, figura, ...albo.dati });
  const avvisi = [];
  for (const [k, v] of Object.entries(b.apps || {})) {
    const a = APPS.find(x => x.key === k); if (!a) continue;
    const [role, lv] = await leggiPermesso(a, v, req.user, u).catch(e => { avvisi.push(`${a.name}: accesso non dato (${e.message})`); return [null, null]; });
    if (role) await store.setAppRole(u.id, k, role, lv);
  }
  avvisi.push(...await provisiona(u));
  let link = null;
  if (!password) link = `${PUBLIC_URL()}/reimposta?t=${await store.createPasswordLink(u.id, 'invite', 24 * 7)}`;
  const sent = b.notify !== false ? await sendActivation(u, link) : false;
  res.json({ user: store.publicUser(u, await store.appsOf(u)), livelli: await store.livelliOf(u.id), sent, link: sent ? null : link, avvisi });
}));

app.patch('/api/admin/users/:id', needAdmin, wrap(async (req, res) => {
  const u = await store.getUser(req.params.id);
  if (!u) return bad(res, 404, 'Utente non trovato');
  const b = req.body;
  // prima si controllano tutti i dati, poi si salvano insieme: o tutto o niente
  const set = {};
  if (b.firstName !== undefined) { const v = store.cleanName(b.firstName); if (!v) return bad(res, 400, 'Il nome non può essere vuoto.'); set.first_name = v; }
  if (b.lastName !== undefined) { const v = store.cleanName(b.lastName); if (!v) return bad(res, 400, 'Il cognome non può essere vuoto.'); set.last_name = v; }
  if (b.birthDate !== undefined) {
    const v = b.birthDate ? store.cleanDate(b.birthDate) : null;
    if (b.birthDate && !v) return bad(res, 400, 'La data di nascita non è valida.');
    set.birth_date = v;
  }
  if (b.email !== undefined && store.cleanEmail(b.email) !== u.email) {
    if (u.owner) return bad(res, 400, "L'email del proprietario si cambia da Render (ADMIN_USERNAME).");
    const v = store.cleanEmail(b.email);
    if (!store.validEmail(v)) return bad(res, 400, "Email non valida.");
    const ex = await store.findByEmail(v);
    if (ex && ex.id !== u.id) return bad(res, 400, 'Esiste già un utente con questa email.');
    set.email = v; set.email_verificata = true; // l'ha scritta l'amministratore
  }
  if (b.cf !== undefined) {
    const v = b.cf ? store.cleanCf(b.cf) : null;
    if (v && !store.validCf(v)) return bad(res, 400, 'Il codice fiscale non è corretto.');
    if (v && await cfUsato(v, u.id)) return bad(res, 400, 'Esiste già un utente con questo codice fiscale.');
    set.cf = v;
  }
  if (b.figura !== undefined) {
    const v = b.figura ? store.cleanFigura(b.figura) : null;
    if (b.figura && !v) return bad(res, 400, 'Figura non valida.');
    set.figura = v;
  }
  // manager di riferimento (solo per i RUL): una persona attiva scelta dall'amministratore
  if (b.managerRef !== undefined) {
    const id = String(b.managerRef || '').slice(0, 64);
    if (id) { const m = await store.getUser(id); if (!m || m.status !== 'active' || m.id === u.id) return bad(res, 400, 'Manager di riferimento non valido.'); }
    set.manager_ref = id || null;
  }
  if (b.alboProvincia !== undefined || b.alboNumero !== undefined) {
    const albo = leggiAlbo(b);
    if (albo.errore) return bad(res, 400, albo.errore);
    set.albo_provincia = albo.dati.alboProvincia; set.albo_numero = albo.dati.alboNumero;
  }
  if (b.anagrafica) {
    const r = leggiProfilo(b.anagrafica, u, { admin: true }); if (r.errore) return bad(res, 400, r.errore);
    Object.assign(set, r.set);
    if ('contratto_tipo' in r.set) {
      const uguale = r.set.contratto_tipo === u.contratto_tipo && Number(r.set.contratto_ore ?? -1) === Number(u.contratto_ore ?? -1);
      if (uguale) { delete set.contratto_tipo; delete set.contratto_ore; } else { set.contratto_ok = true; set.contratto_il = new Date(); } // cambiato dall'amministratore: vale come confermato
    }
  }
  if (b.sedi !== undefined) {
    if (!Array.isArray(b.sedi)) return bad(res, 400, 'Sedi non valide.');
  }
  if (b.contrattoOk !== undefined) { if (!u.contratto_tipo && !set.contratto_tipo) return bad(res, 400, 'Il contratto non è ancora stato indicato.'); set.contratto_ok = !!b.contrattoOk; }
  if (b.status !== undefined) {
    if (!['active', 'disabled'].includes(b.status)) return bad(res, 400, 'Stato non valido');
    if (u.owner || u.id === req.user.id) return bad(res, 400, 'Non puoi disattivare questo account.');
    if (b.status === 'active' && u.status !== 'active' && await postiFiniti()) return bad(res, 403, postiMsg());
  }
  // approvazione: la scheda deve essere completa (le sedi le sceglie l'amministratore; ai medici arrivano da Nuovalab)
  if (b.status === 'active' && u.status === 'pending' && u.figura !== 'Medico' && !(b.sedi || u.sedi || []).length)
    return bad(res, 400, 'Prima di approvare scegli le sedi in cui lavora (in alto nella scheda).');
  const keys = Object.keys(set);
  if (keys.length) await store.q(`update users set ${keys.map((k, i) => `${k} = $${i + 2}`).join(', ')} where id = $1`, [u.id, ...keys.map(k => set[k])]);
  if (b.sedi !== undefined) {
    await store.impostaSedi(u.id, b.sedi);
    // medici: le sedi dell'anagrafica comandano; Nuovalab le riprende (solo aggiunte: niente si toglie, prescrizioni intatte)
    if (u.figura === 'Medico') setTimeout(() => allineaMedicoNuovalab(u.id, { prova: false, chi: req.user }).catch(e => console.warn('Nuovalab (medico):', e.message)), 300);
  }
  if (keys.length) gateAzzera(u.id);
  let sent, avvisi = [];
  if (b.status !== undefined) {
    const wasPending = u.status === 'pending';
    await store.q(`update users set status = $2, approved_at = coalesce(approved_at, case when $2 = 'active' then now() end) where id = $1`, [u.id, b.status]);
    if (b.status === 'disabled') { await store.logoutEverywhere(u.id); revokeIn(u, SSO_KEYS); }
    if (b.status === 'active' && wasPending) sent = await sendActivation(await store.getUser(u.id), null);
    // appena approvata: l'etichetta segue il ruolo del piano di crescita, se ne ha già uno
    if (b.status === 'active' && crescita.hub.sp) { try { const r = (await crescita.hub.sp.riepilogo()).assegnati[u.id]; if (r?.ruolo) await crescita.hub.accessi.ruoloCambiato(u.id, r.ruolo); } catch (e) { console.warn('Piano di crescita, etichetta:', e.message); } }
  }
  const fresh = await store.getUser(u.id);
  // persona attiva: le app ricevono subito i dati aggiornati (o il nuovo profilo, appena approvata)
  if (fresh.status === 'active' && b.status !== 'disabled') avvisi = await provisiona(fresh, null, { oldEmail: u.email !== fresh.email ? u.email : null });
  // Gestione finanziaria: medico P.IVA tra i dottori, gli altri negli stipendi, nelle sue sedi (solo aggiunte)
  if (fresh.status === 'active') require('./lib/finanzaPersone').allineaUno(fresh.id);
  res.json({ user: store.publicUser(fresh, await store.appsOf(fresh)), livelli: await store.livelliOf(u.id), sent, avvisi });
}));

app.put('/api/admin/users/:id/apps/:app', needAdmin, wrap(async (req, res) => {
  const u = await store.getUser(req.params.id);
  if (!u) return bad(res, 404, 'Utente non trovato');
  if (u.owner) return bad(res, 400, 'Il proprietario è amministratore di tutte le app.');
  if (!store.APP_KEYS.includes(req.params.app)) return bad(res, 400, 'App sconosciuta');
  if (u.id === req.user.id && req.params.app === 'accessi') return bad(res, 400, 'Non puoi togliere a te stesso la gestione accessi.');
  const a = APPS.find(x => x.key === req.params.app);
  const [role, lv] = await leggiPermesso(a, req.body.livello ? req.body : req.body.role, req.user, u);
  await store.setAppRole(u.id, a.key, role || 'none', lv);
  let avvisi = [];
  if (!role) revokeIn(u, [a.key]); else if (u.status === 'active') avvisi = await provisiona(u, [a.key]);
  if (a.key === 'laboratorio') await sediMediciInAnagrafica(u.id).catch(e => console.warn('Sedi medico:', e.message));
  res.json({ apps: await store.appsOf(u), livelli: await store.livelliOf(u.id), avvisi, sedi: (await store.sediAnagrafica(u.id)).map(e => e.id) });
}));
/* ---------- app: spegnere per tutti, sospendere a gruppi o persone, storico con Annulla ---------- */
const APP_GESTIBILI = () => APPS.filter(a => a.key !== 'accessi' && !a.segue && !a.virtuale);
// interruttori: tutte le app e sotto-app (anche Eventi dentro Comunicazioni); i "contenitori" (Gestione ASO) accendono/spengono i figli
const APP_SPEGNIBILI = () => APPS.filter(a => a.key !== 'accessi' && !a.virtuale);
const figliDi = key => { const v = APPS.find(a => a.key === key && a.virtuale); return v ? v.gruppo.filter(k => APP_SPEGNIBILI().some(a => a.key === k)) : null; };
async function impostaStato(keys, spenta, da) {
  for (const k of keys) await store.q(`insert into app_stato (app, spenta, cambiata_il, cambiata_da) values ($1,$2,now(),$3)
    on conflict (app) do update set spenta = excluded.spenta, cambiata_il = now(), cambiata_da = excluded.cambiata_da`, [k, spenta, da]);
  store.appSpenteAggiorna();
}
async function registra(req, app, azione, chi, ids, dettaglio = {}) {
  const id = require('crypto').randomUUID();
  await store.q('insert into app_operazioni (id, app, azione, chi, persone, dettaglio, da) values ($1,$2,$3,$4,$5,$6,$7)',
    [id, app, azione, chi, ids.length, JSON.stringify({ ids, ...dettaglio }), `${req.user.first_name} ${req.user.last_name}`.trim() || req.user.email]);
  return id;
}
// sospende o riattiva il permesso di alcune persone in un'app (il ruolo resta: si riprende com'era)
async function cambiaSospensione(app, ids, sospendi) {
  const { rows } = await store.q(`update user_apps ua set sospesa = $3 from users u where ua.user_id = u.id and ua.app = $1 and ua.user_id = any($2)
    and ua.sospesa <> $3 and not u.owner returning ua.user_id`, [app, ids, sospendi]);
  const fatti = rows.map(r => r.user_id);
  if (APPS.some(x => x.segue === app)) await store.allineaSeguaci();
  const a = APPS.find(x => x.key === app);
  for (const id of fatti) {
    const u = await store.getUser(id); if (!u) continue;
    // Nuovalab e Ticket: l'accesso si blocca (o si ridà) anche dentro l'app; le altre app lo leggono da qui
    if (a?.sso) { if (sospendi) revokeIn(u, [app]); else if (u.status === 'active') provisiona(u, [app]).catch(() => {}); }
  }
  return fatti;
}
app.get('/api/admin/app', needAdmin, wrap(async (req, res) => {
  const { rows: st } = await store.q('select app, spenta, cambiata_il, cambiata_da from app_stato');
  const { rows: conta } = await store.q(`select ua.app, count(*) filter (where not ua.sospesa)::int as attivi, count(*) filter (where ua.sospesa)::int as sospesi
    from user_apps ua join users u on u.id = ua.user_id and u.status = 'active' group by ua.app`);
  const { rows: op } = await store.q(`select id, quando, app, azione, chi, persone, da, annullata from app_operazioni order by quando desc limit 30`);
  res.json({
    apps: APP_GESTIBILI().map(a => { const s = st.find(x => x.app === a.key), c = conta.find(x => x.app === a.key);
      return { key: a.key, name: a.name, color: a.color, spenta: !!s?.spenta, cambiataIl: s?.cambiata_il || null, cambiataDa: s?.cambiata_da || '',
        attivi: c?.attivi || 0, sospesi: c?.sospesi || 0 }; }),
    operazioni: op,
    nomi: Object.fromEntries(APPS.map(a => [a.key, a.name])),
  });
}));
// Sezione "Accensione": albero delle app con le sotto-app
app.get('/api/admin/accensione', needAdmin, wrap(async (req, res) => {
  const { rows: st } = await store.q('select app, spenta, cambiata_il, cambiata_da from app_stato');
  const { rows: op } = await store.q(`select id, quando, app, azione, da, annullata from app_operazioni where azione in ('spegni','accendi') order by quando desc limit 15`);
  const riga = a => { const s = st.find(x => x.app === a.key);
    return { key: a.key, name: a.name, desc: a.desc || '', color: a.color, spenta: !!s?.spenta, cambiataIl: s?.cambiata_il || null, cambiataDa: s?.cambiata_da || '' }; };
  const sotto = new Set(APPS.filter(a => a.dentro || a.segue).map(a => a.key));
  const albero = [];
  for (const a of APPS.filter(x => x.key !== 'accessi' && !sotto.has(x.key))) {
    const figli = (a.virtuale ? a.gruppo.map(k => APPS.find(x => x.key === k)) : APPS.filter(x => x.dentro === a.key || x.segue === a.key)).filter(Boolean).map(riga);
    if (a.virtuale) albero.push({ key: a.key, name: a.name, desc: a.desc || '', color: a.color, gruppo: true, spenta: figli.every(f => f.spenta), figli });
    else albero.push({ ...riga(a), figli });
  }
  res.json({ albero, operazioni: op, nomi: Object.fromEntries(APPS.map(a => [a.key, a.name])) });
}));
// persone con un permesso nell'app (attivo o sospeso), con figura e sedi per scegliere i gruppi
app.get('/api/admin/app/:app/persone', needAdmin, wrap(async (req, res) => {
  const a = APP_GESTIBILI().find(x => x.key === req.params.app); if (!a) return bad(res, 404, 'App sconosciuta');
  const { rows } = await store.q(`select u.id, u.first_name, u.last_name, u.email, u.figura, ua.role, ua.sospesa from user_apps ua join users u on u.id = ua.user_id
    where ua.app = $1 and u.status = 'active' and not u.owner order by u.last_name, u.first_name`, [a.key]);
  const sedi = await require('../lib/gruppo').sediPerPersona();
  res.json({ persone: rows.map(r => ({ id: r.id, nome: `${r.first_name} ${r.last_name}`.trim() || r.email, figura: r.figura || '', sedi: sedi.get(r.id) || [],
    ruolo: r.role, sospesa: r.sospesa, io: r.id === req.user.id })), figure: store.FIGURE });
}));
app.put('/api/admin/app/:app/stato', needAdmin, wrap(async (req, res) => {
  const figli = figliDi(req.params.app);
  const a = figli ? APPS.find(x => x.key === req.params.app) : APP_SPEGNIBILI().find(x => x.key === req.params.app); if (!a) return bad(res, 404, 'App sconosciuta');
  const spenta = !!req.body.spenta, da = `${req.user.first_name} ${req.user.last_name}`.trim() || req.user.email;
  await impostaStato(figli || [a.key], spenta, da);
  const op = await registra(req, a.key, spenta ? 'spegni' : 'accendi', 'Tutti tranne gli amministratori', [], figli ? { figli } : {});
  res.json({ ok: true, operazione: op });
}));
app.post('/api/admin/app/:app/sospensioni', needAdmin, wrap(async (req, res) => {
  const a = APP_GESTIBILI().find(x => x.key === req.params.app); if (!a) return bad(res, 404, 'App sconosciuta');
  const sospendi = req.body.azione === 'sospendi';
  const ids = (Array.isArray(req.body.ids) ? req.body.ids : []).slice(0, 2000).map(x => String(x).slice(0, 64));
  if (!ids.length) return bad(res, 400, 'Scegli almeno una persona.');
  const fatti = await cambiaSospensione(a.key, ids, sospendi);
  if (!fatti.length) return res.json({ persone: 0 });
  const op = await registra(req, a.key, sospendi ? 'sospendi' : 'riattiva', String(req.body.chi || '').slice(0, 200), fatti);
  res.json({ persone: fatti.length, operazione: op });
}));
app.post('/api/admin/operazioni/:id/annulla', needAdmin, wrap(async (req, res) => {
  const { rows } = await store.q('select * from app_operazioni where id = $1', [req.params.id]);
  const o = rows[0]; if (!o) return bad(res, 404, 'Operazione non trovata');
  if (o.annullata) return bad(res, 400, 'Questa operazione è già stata annullata.');
  if (o.azione === 'spegni' || o.azione === 'accendi') await impostaStato(o.dettaglio?.figli || [o.app], o.azione === 'accendi', 'annullamento'); else await cambiaSospensione(o.app, o.dettaglio.ids || [], o.azione === 'riattiva');
  await store.q('update app_operazioni set annullata = true where id = $1', [o.id]);
  res.json({ ok: true });
}));

/* ---------- sedi del gruppo ---------- */
// Si gestiscono qui e vengono copiate nelle app: Turni e Calendario (in questo servizio, evento "sedi"),
// Ticket e Nuovalab (funzione "sso" con un biglietto "sedi"). Le app non le modificano: le ricevono.
async function sincronizzaSedi(u) {
  const sedi = await store.listSedi();
  const avvisi = [];
  for (const fn of store.events.listeners('sedi')) {
    try { const w = await fn(sedi); if (w) avvisi.push(...[].concat(w)); } catch (e) { console.warn('Sedi:', e.message); avvisi.push('Sedi: ' + e.message); }
  }
  for (const a of APPS.filter(x => x.sso)) {
    try {
      const ticket = await store.createTicket(u, a.key, 'sedi', null, { sedi });
      const r = await fetch(a.sso, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ticket }), signal: AbortSignal.timeout(30000) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) avvisi.push(`${a.name}: sedi non aggiornate.`);
      for (const w of j.avvisi || []) avvisi.push(`${a.name}: ${w}`);
    } catch (e) { avvisi.push(`${a.name}: non risponde, sedi non aggiornate.`); }
    catalogCache.delete(a.key);
  }
  return avvisi;
}
function leggiSede(b) {
  const nome = store.cleanName(b.nome), sigla = String(b.sigla || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 3);
  if (!nome) throw Object.assign(new Error('Scrivi il nome della sede.'), { status: 400 });
  if (sigla.length < 2) throw Object.assign(new Error('La sigla deve avere 2 o 3 lettere (es. CAB).'), { status: 400 });
  const email = store.cleanEmail(b.email || '');
  if (email && !store.validEmail(email)) throw Object.assign(new Error("L'email della sede non è valida."), { status: 400 });
  const riuniti = Math.max(0, Math.min(20, Math.round(+b.riuniti || 0)));
  const nomi = (v, n, def) => Array.from({ length: n }, (_, i) => String((Array.isArray(v) ? v : [])[i] ?? '').trim().slice(0, 60) || `${def} ${i + 1}`);
  const riunitiNomi = nomi(b.riunitiNomi, riuniti, 'Riunito');
  const aspN = Math.max(0, Math.min(10, Math.round(+(b.aspiratoriN ?? (Array.isArray(b.aspiratori) ? b.aspiratori.length : 0)) || 0)));
  const aspiratori = nomi(b.aspiratori, aspN, 'Aspiratore');
  return { nome, sigla, indirizzo: String(b.indirizzo || '').trim().slice(0, 200), societa: store.cleanName(b.societa || ''), email, riuniti, riunitiNomi, aspiratori };
}
async function salvaSede(id, d) {
  const { rows } = await store.q('select id from sedi where upper(sigla) = $1 and id <> $2', [d.sigla, id || '']);
  if (rows.length) throw Object.assign(new Error(`La sigla ${d.sigla} è già di un'altra sede.`), { status: 400 });
  const rn = JSON.stringify(d.riunitiNomi), as = JSON.stringify(d.aspiratori);
  if (id) await store.q(`update sedi set nome=$2, sigla=$3, indirizzo=$4, societa=$5, email=$6, riuniti=$7, riuniti_nomi=$8, aspiratori=$9 where id=$1`, [id, d.nome, d.sigla, d.indirizzo, d.societa, d.email, d.riuniti, rn, as]);
  else {
    id = require('crypto').randomUUID();
    await store.q(`insert into sedi (id, nome, sigla, indirizzo, societa, email, riuniti, riuniti_nomi, aspiratori, sort) values ($1,$2,$3,$4,$5,$6,$7,$8,$9, (select coalesce(max(sort),0)+1 from sedi))`,
      [id, d.nome, d.sigla, d.indirizzo, d.societa, d.email, d.riuniti, rn, as]);
  }
  return id;
}
app.get('/api/admin/sedi', needAdmin, wrap(async (req, res) => res.json({ sedi: await store.listSedi() })));

/* ---------- Gestione finanziaria: allineare le persone già registrate (prima si vede cosa cambia) ---------- */
app.post('/api/admin/finanza/persone', needAdmin, wrap(async (req, res) => {
  try { res.json(await require('./lib/finanzaPersone').allineaTutti(!req.body?.conferma)); }
  catch (e) { bad(res, 502, require('../lib/finanza').messaggio(e)); }
}));

/* ---------- contatti utili (si vedono in Scheda personale → Info utili, per sede) ---------- */
const contattoBody = async b => {
  const riferimento = String(b.riferimento || '').trim().slice(0, 120), ruolo = String(b.ruolo || '').trim().slice(0, 80);
  const email = String(b.email || '').trim().toLowerCase().slice(0, 160), telefono = String(b.telefono || '').trim().slice(0, 40);
  if (!riferimento) throw Object.assign(new Error('Scrivi il riferimento (es. Ufficio paghe – Maria).'), { status: 400 });
  if (!email && !telefono) throw Object.assign(new Error('Metti almeno un\'email o un numero di telefono.'), { status: 400 });
  if (email && !store.validEmail(email)) throw Object.assign(new Error('Email non valida.'), { status: 400 });
  if (telefono && !/^[+\d][\d\s./-]{4,}$/.test(telefono)) throw Object.assign(new Error('Numero di telefono non valido.'), { status: 400 });
  const ids = new Set((await store.listSedi()).map(s => s.id));
  const sedi = [...new Set([].concat(b.sedi || []).map(String))].filter(id => ids.has(id));
  if (!sedi.length) throw Object.assign(new Error('Spunta almeno una sede che deve vedere il contatto.'), { status: 400 });
  return { riferimento, ruolo, email, telefono, sedi };
};
const tuttiContatti = () => store.contattiUtili(null);
app.get('/api/admin/contatti', needAdmin, wrap(async (req, res) => res.json({ contatti: await tuttiContatti() })));
app.post('/api/admin/contatti', needAdmin, wrap(async (req, res) => {
  const c = await contattoBody(req.body || {});
  await store.q(`insert into contatti_utili (id, riferimento, email, telefono, sedi, ruolo, sort) values ($1,$2,$3,$4,$5,$6,(select coalesce(max(sort),0)+1 from contatti_utili))`,
    [require('crypto').randomUUID(), c.riferimento, c.email, c.telefono, JSON.stringify(c.sedi), c.ruolo]);
  res.json({ contatti: await tuttiContatti() });
}));
app.put('/api/admin/contatti/:id', needAdmin, wrap(async (req, res) => {
  const c = await contattoBody(req.body || {});
  await store.q('update contatti_utili set riferimento = $2, email = $3, telefono = $4, sedi = $5, ruolo = $6 where id = $1', [req.params.id, c.riferimento, c.email, c.telefono, JSON.stringify(c.sedi), c.ruolo]);
  res.json({ contatti: await tuttiContatti() });
}));
// «Togli»: non si vede più ma resta archiviato
app.delete('/api/admin/contatti/:id', needAdmin, wrap(async (req, res) => {
  await store.q('update contatti_utili set attivo = false where id = $1', [req.params.id]);
  res.json({ contatti: await tuttiContatti() });
}));

/* ---------- convenzioni (Info utili → Convenzioni per te), per sede e per tipo di contratto ---------- */
const convBody = async b => {
  const titolo = String(b.titolo || '').trim().slice(0, 120), descrizione = String(b.descrizione || '').trim().slice(0, 1000);
  let link = String(b.link || '').trim().slice(0, 300);
  if (!titolo) throw Object.assign(new Error('Scrivi il nome della convenzione.'), { status: 400 });
  if (link && !/^https?:\/\//i.test(link)) link = 'https://' + link;
  if (link && !/^https?:\/\/[^\s<>"]+\.[^\s<>"]+$/i.test(link)) throw Object.assign(new Error('Il link non è valido.'), { status: 400 });
  const ids = new Set((await store.listSedi()).map(s => s.id));
  const sedi = [...new Set([].concat(b.sedi || []).map(String))].filter(id => ids.has(id));
  const per = ['dip', 'piva'].filter(t => [].concat(b.per || []).includes(t));
  if (!sedi.length) throw Object.assign(new Error('Spunta almeno una sede.'), { status: 400 });
  if (!per.length) throw Object.assign(new Error('Scegli per chi vale: CCNL, partita IVA o entrambi.'), { status: 400 });
  // QR code (immagine): data URL PNG/JPG, già rimpicciolito nel browser. '' = toglilo, undefined = lascia quello che c'è
  let qr;
  if (b.qr !== undefined) {
    qr = String(b.qr || '');
    if (qr && (!/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(qr) || qr.length > 600000)) throw Object.assign(new Error('QR code non valido o troppo grande: usa un\'immagine PNG o JPG.'), { status: 400 });
  }
  return { titolo, descrizione, link, sedi, per, qr };
};
const tutteConv = () => store.convenzioni(null);
app.get('/api/admin/convenzioni', needAdmin, wrap(async (req, res) => res.json({ convenzioni: await tutteConv() })));
app.post('/api/admin/convenzioni', needAdmin, wrap(async (req, res) => {
  const c = await convBody(req.body || {});
  await store.q(`insert into convenzioni (id, titolo, descrizione, link, sedi, per, qr, sort) values ($1,$2,$3,$4,$5,$6,$7,(select coalesce(max(sort),0)+1 from convenzioni))`,
    [require('crypto').randomUUID(), c.titolo, c.descrizione, c.link, JSON.stringify(c.sedi), JSON.stringify(c.per), c.qr || '']);
  res.json({ convenzioni: await tutteConv() });
}));
app.put('/api/admin/convenzioni/:id', needAdmin, wrap(async (req, res) => {
  const c = await convBody(req.body || {});
  await store.q('update convenzioni set titolo = $2, descrizione = $3, link = $4, sedi = $5, per = $6, qr = coalesce($7, qr) where id = $1', [req.params.id, c.titolo, c.descrizione, c.link, JSON.stringify(c.sedi), JSON.stringify(c.per), c.qr === undefined ? null : c.qr]);
  res.json({ convenzioni: await tutteConv() });
}));
// «Togli»: non si vede più ma resta archiviata
app.delete('/api/admin/convenzioni/:id', needAdmin, wrap(async (req, res) => {
  await store.q('update convenzioni set attivo = false where id = $1', [req.params.id]);
  res.json({ convenzioni: await tutteConv() });
}));

/* ---------- procedura guidata: cosa manca per ogni sede, e persone senza sede ---------- */
// orari (Scheda personale → Info utili), sede in Gestione finanziaria, email (serve a Nuovalab), riuniti, persone che ci lavorano
async function statoSedi() {
  const sedi = (await store.listSedi()).filter(s => s.attiva !== false);
  let orari = new Set(), finSedi = null, finErr = null;
  try { orari = new Set((await require('../turni/lib/db').q('select sede_id from sch_orari')).rows.map(r => r.sede_id)); } catch { /* Scheda personale non pronta */ }
  try {
    const fin = require('../lib/finanza'), az = await fin.aziendaToSmile();
    if (az) { const anno = Number(new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Rome' }).format(new Date()).slice(0, 4));
      finSedi = (await fin.chiama(`/api/_appgestione/consuntivo?azienda=${encodeURIComponent(az)}&anno=${anno}&mese=1`)).sedi || []; }
  } catch (e) { finErr = require('../lib/finanza').messaggio(e); }
  const { rows: pers } = await store.q(`select id, sedi from users where status = 'active' and not owner and jsonb_typeof(sedi) = 'array'`);
  // voci segnate «non serve» per una sede (es. Sestu senza riuniti): contano come fatte
  const nonServe = new Map((await store.q('select id, setup_non_serve from sedi')).rows.map(r => [r.id, Array.isArray(r.setup_non_serve) ? r.setup_non_serve : []]));
  const fin = require('../lib/finanza');
  return { finErr, sedi: sedi.map(s => {
    const persone = pers.filter(u => u.sedi.includes(s.id)).length;
    const voci = {
      email: !!s.email, riuniti: (s.riunitiNomi || []).length > 0, orari: orari.has(s.id),
      finanza: finSedi ? !!fin.trova(finSedi, s.nome) : null, persone: persone > 0,
    };
    const ns = nonServe.get(s.id) || [];
    for (const k of ns) if (k in voci && voci[k] !== true) voci[k] = 'non_serve';
    return { id: s.id, nome: s.nome, persone, voci, mancano: Object.values(voci).filter(v => v === false).length };
  }) };
}
app.get('/api/admin/setup', needAdmin, wrap(async (req, res) => {
  const st = await statoSedi();
  const { rows: [n] } = await store.q(`select count(*)::int as n from users where status = 'active' and not owner and coalesce(figura, '') <> 'Medico'
    and (sedi is null or jsonb_typeof(sedi) <> 'array' or jsonb_array_length(sedi) = 0)`);
  res.json({ ...st, personeSenzaSede: n.n });
}));
// «non serve per questa sede» (riuniti, persone, orari, email, Gestione finanziaria): la voce vale come fatta; si può annullare
app.put('/api/admin/sedi/:id/non-serve', needAdmin, wrap(async (req, res) => {
  const voce = String(req.body.voce || ''); if (!['email', 'riuniti', 'orari', 'finanza', 'persone'].includes(voce)) return bad(res, 400, 'Voce non valida');
  const { rows: [s] } = await store.q('select setup_non_serve from sedi where id = $1', [req.params.id]); if (!s) return bad(res, 404, 'Sede non trovata');
  const set = new Set(Array.isArray(s.setup_non_serve) ? s.setup_non_serve : []);
  if (req.body.si) set.add(voce); else set.delete(voce);
  await store.q('update sedi set setup_non_serve = $2 where id = $1', [req.params.id, JSON.stringify([...set])]);
  res.json({ ok: true });
}));
// aggiunge una sede all'anagrafica di più persone insieme (le altre sedi restano)
app.post('/api/admin/sedi/:id/persone', needAdmin, wrap(async (req, res) => {
  const s = (await store.listSedi()).find(x => x.id === req.params.id); if (!s) return bad(res, 404, 'Sede non trovata');
  const ids = (Array.isArray(req.body.ids) ? req.body.ids : []).map(String).slice(0, 300);
  let n = 0;
  for (const id of ids) {
    const u = await store.getUser(id);
    if (!u || u.owner) continue;
    const prima = (await store.sediAnagrafica(u.id)).map(e => e.id);
    if (prima.includes(s.id)) continue;
    await store.impostaSedi(u.id, [...prima, s.id]); gateAzzera(u.id); n++;
    if (u.figura === 'Medico') setTimeout(() => allineaMedicoNuovalab(u.id, { prova: false, chi: req.user }).catch(e => console.warn('Nuovalab (medico):', e.message)), 300);
  }
  res.json({ ok: true, aggiunte: n });
}));
app.post('/api/admin/sedi', needAdmin, wrap(async (req, res) => {
  await salvaSede(null, leggiSede(req.body));
  res.json({ sedi: await store.listSedi(), avvisi: await sincronizzaSedi(req.user) });
}));
app.put('/api/admin/sedi/:id', needAdmin, wrap(async (req, res) => {
  const { rows } = await store.q('select id from sedi where id = $1', [req.params.id]);
  if (!rows[0]) return bad(res, 404, 'Sede non trovata');
  await salvaSede(req.params.id, leggiSede(req.body));
  res.json({ sedi: await store.listSedi(), avvisi: await sincronizzaSedi(req.user) });
}));
app.post('/api/admin/sedi/:id/stato', needAdmin, wrap(async (req, res) => {
  await store.q('update sedi set attiva = $2 where id = $1', [req.params.id, !!req.body.attiva]);
  res.json({ sedi: await store.listSedi(), avvisi: await sincronizzaSedi(req.user) });
}));
app.post('/api/admin/sedi/sincronizza', needAdmin, wrap(async (req, res) => {
  res.json({ sedi: await store.listSedi(), avvisi: await sincronizzaSedi(req.user) });
}));
// Prima volta: crea le sedi centrali partendo da quelle già presenti in Nuovalab e Ticket (senza doppioni)
const normNome = s => String(s || '').toLowerCase().replace(/to\s*smile|studio|sede|ambulatorio/g, '').replace(/[^a-z0-9]/g, '');
app.post('/api/admin/sedi/importa', needAdmin, wrap(async (req, res) => {
  const esistenti = await store.listSedi();
  const trova = (nome, sigla) => esistenti.find(x => (sigla && x.sigla.toUpperCase() === sigla) || (normNome(nome) && normNome(x.nome) === normNome(nome)));
  // sigla libera: quella proposta, altrimenti le prime lettere dell'ultima parola del nome, altrimenti con un numero
  const libera = (sigla, nome) => {
    const usate = new Set(esistenti.map(x => String(x.sigla).toUpperCase()));
    const parola = String(nome || '').replace(/to\s*smile/ig, '').trim().split(/\s+/).pop() || 'SED';
    const prove = [sigla, parola.slice(0, 3), parola.slice(0, 2)].map(x => String(x || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 3)).filter(x => x.length >= 2);
    for (const p of prove) if (!usate.has(p)) return p;
    for (let i = 1; i < 10; i++) { const p = (prove[0] || 'SE').slice(0, 2) + i; if (!usate.has(p)) return p; }
    return null;
  };
  let nuove = 0;
  const lab = APPS.find(a => a.key === 'laboratorio'), tk = APPS.find(a => a.key === 'ticket');
  const catLab = await catalogo(lab, req.user, true).catch(() => ({}));
  for (const st of catLab.studi || []) {
    const sigla = String(st.sigla || '').trim().toUpperCase();
    if (trova(st.nome, sigla)) continue;
    const sig = libera(sigla, st.nome); if (!sig) continue;
    const id = await salvaSede(null, leggiSede({ nome: st.nome, sigla: sig, email: st.email || '' }));
    esistenti.push({ id, nome: st.nome, sigla: sig });
    nuove++;
  }
  const catTk = await catalogo(tk, req.user, true).catch(() => ({}));
  for (const st of catTk.studi || []) {
    const e = esistenti.find(x => normNome(x.nome) === normNome(st.nome) || (normNome(st.nome).length >= 4 && normNome(x.nome).includes(normNome(st.nome))));
    if (e) { // completa indirizzo e società se mancano
      await store.q(`update sedi set indirizzo = case when indirizzo = '' then $2 else indirizzo end, societa = case when societa = '' then $3 else societa end where id = $1`, [e.id, st.indirizzo || '', st.info || '']);
      continue;
    }
    const sig = libera('', st.nome); if (!sig) continue;
    try { const id = await salvaSede(null, leggiSede({ nome: st.nome, sigla: sig, indirizzo: st.indirizzo, societa: st.info })); esistenti.push({ id, nome: st.nome, sigla: sig }); nuove++; } catch {}
  }
  res.json({ sedi: await store.listSedi(), nuove, avvisi: nuove ? await sincronizzaSedi(req.user) : [] });
}));

app.get('/api/admin/apps/:app/enti', needAdmin, wrap(async (req, res) => {
  const a = APPS.find(x => x.key === req.params.app && x.livelli);
  if (!a) return bad(res, 404, 'App sconosciuta');
  res.json({ enti: await catalogo(a, req.user, req.query.fresh === '1') });
}));

app.post('/api/admin/users/:id/password-link', needAdmin, wrap(async (req, res) => {
  const u = await store.getUser(req.params.id);
  if (!u) return bad(res, 404, 'Utente non trovato');
  if (u.owner) return bad(res, 400, 'La password del proprietario si cambia da Render (ADMIN_PASSWORD).');
  const link = `${PUBLIC_URL()}/reimposta?t=${await store.createPasswordLink(u.id, 'reset', 24 * 3)}`;
  const sent = await mail.send({
    to: u.email, subject: 'Scegli una nuova password',
    text: `Ciao ${u.first_name}, l'amministratore ti ha mandato un link per scegliere una nuova password (vale 3 giorni): ${link}`,
    html: mail.layout(`Ciao ${u.first_name}`, ["l'amministratore ti ha mandato un link per scegliere una nuova password delle app To Smile. Il link vale 3 giorni."],
      { url: link, label: 'Scegli la password' }),
  });
  res.json({ sent, link: sent ? null : link });
}));

app.post('/api/admin/users/:id/password', needAdmin, wrap(async (req, res) => {
  const u = await store.getUser(req.params.id);
  if (!u) return bad(res, 404, 'Utente non trovato');
  if (u.owner) return bad(res, 400, 'La password del proprietario si cambia da Render (ADMIN_PASSWORD).');
  const p = String(req.body.password || '');
  if (p.length < 8) return bad(res, 400, 'La password deve avere almeno 8 caratteri.');
  await store.setPassword(u.id, p);
  await store.logoutEverywhere(u.id);
  res.json({ ok: true });
}));

// Documenti personali (sezione Documenti della Scheda personale) prima di eliminare un profilo
const docsDi = async id => (store.hooks.documentiPersonali ? await store.hooks.documentiPersonali(id) : []);
const MAX_ZIP = 25 * 1024 * 1024; // le email accettano allegati fino a circa 40 MB (dopo la codifica): teniamo margine
app.get('/api/admin/users/:id/documenti', needAdmin, wrap(async (req, res) => {
  const u = await store.getUser(req.params.id);
  if (!u) return bad(res, 404, 'Utente non trovato');
  const files = await docsDi(u.id);
  const byte = files.reduce((t, f) => t + f.buf.length, 0);
  res.json({ n: files.filter(f => !/Riepilogo firme\.txt$/.test(f.nome)).length, mb: Math.round(byte / 1048576 * 10) / 10, troppo: byte > MAX_ZIP, email: u.email, mailAttive: mail.enabled() });
}));

app.delete('/api/admin/users/:id', needAdmin, wrap(async (req, res) => {
  const u = await store.getUser(req.params.id);
  if (!u) return bad(res, 404, 'Utente non trovato');
  if (u.owner || u.id === req.user.id) return bad(res, 400, 'Questo account non si può eliminare.');
  const files = u.status === 'pending' ? [] : await docsDi(u.id);
  if (files.length) {
    const b = req.body || {};
    if (b.inviaDocumenti) {
      const to = String(b.inviaDocumenti).trim().toLowerCase();
      if (!store.validEmail(to)) return bad(res, 400, "L'email per l'invio dei documenti non è valida.");
      if (!mail.enabled()) return bad(res, 400, "Le email non sono attive: i documenti non si possono inviare. Il profilo NON è stato eliminato.");
      const JSZip = require('jszip'), zip = new JSZip();
      for (const f of files) zip.file(f.nome, f.buf);
      const buf = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
      if (buf.length > MAX_ZIP) return bad(res, 400, `I documenti sono troppo pesanti per un'email (${Math.round(buf.length / 1048576)} MB). Il profilo NON è stato eliminato.`);
      const nomeZip = `Documenti ${u.first_name} ${u.last_name}`.replace(/[^\w\- àèéìòù]/gi, '').trim() + '.zip';
      const ok = await mail.send({
        to, subject: 'I tuoi documenti personali',
        text: `Ciao ${u.first_name},\nin allegato tutti i documenti personali che erano contenuti nella tua app.`,
        html: mail.layout(`Ciao ${u.first_name}`, ['In allegato tutti i documenti personali che erano contenuti nella tua app.']),
        attachments: [{ filename: nomeZip, content: buf, contentType: 'application/zip' }],
      });
      if (!ok) return bad(res, 502, "L'email con i documenti non è partita. Il profilo NON è stato eliminato: riprova.");
      console.log(`Documenti personali inviati a ${to} prima dell'eliminazione del profilo ${u.id} (${files.length} file)`);
    } else if (!b.senzaInvio) return bad(res, 409, 'Prima scegli se inviare i documenti personali alla persona.');
  }
  await store.deleteUser(u.id);
  revokeIn(u, SSO_KEYS);
  res.json({ ok: true });
}));

/* ---------- verifica per le app su altri servizi (es. Gestione finanziaria) ---------- */
// POST /api/sso/verify  Authorization: Bearer <SSO_API_KEY>  { token, app }
function needApiKey(req, res, next) {
  const key = process.env.SSO_API_KEY || '';
  const given = String(req.get('authorization') || '').replace(/^Bearer\s+/i, '');
  const crypto = require('crypto');
  const ok = key.length >= 24 && given.length === key.length && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(key));
  return ok ? next() : bad(res, 401, 'Chiave non valida');
}
app.post('/api/sso/verify', needApiKey, wrap(async (req, res) => {
  const r = await store.verify(String(req.body.token || ''), String(req.body.app || ''));
  if (!r) return bad(res, 401, 'Sessione non valida');
  if (r.denied) return res.status(403).json({ error: 'Nessun accesso a questa app', user: r.user });
  res.json(r);
}));
// POST /api/sso/users { app }: chi è abilitato a un'app (per assegnare aziende, sedi… dentro l'app)
app.post('/api/sso/users', needApiKey, wrap(async (req, res) => {
  const a = String(req.body.app || '');
  if (!store.APP_KEYS.includes(a)) return bad(res, 400, 'App sconosciuta');
  res.json({ users: await store.usersWithApp(a) });
}));

/* ---------- app su Supabase: ingresso con biglietto monouso ---------- */
app.get('/sso/:app', wrap(async (req, res) => {
  const a = APPS.find(x => x.key === req.params.app && x.sso);
  if (!a) return res.redirect('/');
  if (!req.user) return res.redirect('/accedi?next=' + encodeURIComponent(req.originalUrl));
  const role = req.apps[a.key];
  if (!role) return res.redirect('/?noaccess=' + a.key);
  if (role !== 'admin' && !req.user.owner && (await store.appSpente()).has(a.key)) return res.redirect('/?noaccess=' + a.key);
  const ticket = await store.createTicket(req.user, a.key, 'login', role);
  res.set('Cache-Control', 'no-store');
  res.redirect(`${a.sso}?ticket=${encodeURIComponent(ticket)}`);
}));
// La funzione "sso" dell'app riscatta il biglietto: chi è, che ruolo ha (oppure: va bloccato).
app.post('/api/sso/ticket', wrap(async (req, res) => {
  if (limited('ticket|' + req.ip, 1500, 15)) /* larga: tutto uno studio può essere sulla stessa connessione */ return bad(res, 429, 'Troppe richieste');
  const t = await store.redeemTicket(String(req.body.ticket || ''), String(req.body.app || ''));
  if (!t) return bad(res, 404, 'Biglietto non valido o scaduto');
  res.json(t);
}));


/* ---------- centro notifiche (una sola iscrizione per tutte le app) ---------- */
const str = (v, n) => String(v ?? '').trim().slice(0, n);
// Le app tra cui scegliere: quelle che mandano notifiche e a cui la persona ha accesso
// le app che seguono un'altra (Eventi aziendali) non hanno un interruttore a parte: vale quello di Comunicazioni ed eventi
const appNotificabili = req => Object.keys(notifiche.APP_NOTIFICHE).filter(k => !APPS.find(a => a.key === k)?.segue && (req.user.owner || k === 'classifiche' || req.apps?.[k]));
app.get('/api/notifiche', needUser, wrap(async (req, res) => {
  const k = await notifiche.chiavi();
  const { rows: pr } = await store.q('select app, attiva from notif_prefs where user_id = $1', [req.user.id]);
  const { rows: dev } = await store.q('select count(*)::int n from notif_subs where user_id = $1', [req.user.id]);
  const p = Object.fromEntries(pr.map(r => [r.app, r.attiva]));
  res.json({ chiave: k.publicKey, dispositivi: dev[0].n,
    app: appNotificabili(req).map(a => ({ key: a, nome: notifiche.APP_NOTIFICHE[a], attiva: p[a] !== false })) });
}));
app.post('/api/notifiche/iscrivi', needUser, wrap(async (req, res) => {
  const s = req.body.subscription || {};
  const endpoint = str(s.endpoint, 1000), p256dh = str(s.keys?.p256dh, 200), auth = str(s.keys?.auth, 100);
  if (!/^https:\/\//.test(endpoint) || !p256dh || !auth) return bad(res, 400, 'Iscrizione non valida.');
  await store.q(`insert into notif_subs (endpoint, user_id, p256dh, auth, device) values ($1,$2,$3,$4,$5)
    on conflict (endpoint) do update set user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth, device = excluded.device`,
    [endpoint, req.user.id, p256dh, auth, str(req.get('user-agent'), 300)]);
  res.json({ ok: true });
}));
app.post('/api/notifiche/disiscrivi', needUser, wrap(async (req, res) => {
  await store.q('delete from notif_subs where endpoint = $1 and user_id = $2', [str(req.body.endpoint, 1000), req.user.id]);
  res.json({ ok: true });
}));
app.put('/api/notifiche/preferenze', needUser, wrap(async (req, res) => {
  const a = str(req.body.app, 30);
  if (!appNotificabili(req).includes(a)) return bad(res, 400, 'App non valida.');
  await store.q(`insert into notif_prefs (user_id, app, attiva) values ($1,$2,$3)
    on conflict (user_id, app) do update set attiva = excluded.attiva`, [req.user.id, a, req.body.attiva !== false]);
  res.json({ ok: true });
}));
app.post('/api/notifiche/prova', needUser, wrap(async (req, res) => {
  const a = appNotificabili(req)[0];
  if (!a) return res.json({ ok: false });
  // la prova passa senza guardare gli interruttori: serve a vedere se il dispositivo riceve
  const k = await notifiche.chiavi();
  const { rows } = await store.q('select endpoint, p256dh, auth from notif_subs where user_id = $1', [req.user.id]);
  const webpush = require('web-push');
  let ok = 0;
  for (const s of rows) {
    try {
      await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
        JSON.stringify({ title: 'Notifiche attive', body: 'Da ora ricevi qui gli avvisi delle app To Smile che hai scelto.', url: PUBLIC_URL() + '/' }),
        { TTL: 3600, urgency: 'high', vapidDetails: { subject: 'https://appgestione.it', publicKey: k.publicKey, privateKey: k.privateKey } });
      ok++;
    } catch (e) { if (e.statusCode === 404 || e.statusCode === 410) await store.q('delete from notif_subs where endpoint = $1', [s.endpoint]).catch(() => {}); }
  }
  res.json({ ok: ok > 0, dispositivi: ok });
}));
// Pannello admin: i dispositivi di una persona e una notifica di prova, per capire perché non le arrivano.
function nomeDispositivo(ua, endpoint) {
  ua = String(ua || ''); const host = (() => { try { return new URL(endpoint).host; } catch { return ''; } })();
  const so = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android' : /Windows/.test(ua) ? 'PC Windows'
    : /Macintosh|Mac OS X/.test(ua) ? 'Mac' : /Linux/.test(ua) ? 'PC Linux' : 'Dispositivo';
  const br = /Edg\//.test(ua) ? 'Edge' : /SamsungBrowser/.test(ua) ? 'Samsung Internet' : /Firefox|FxiOS/.test(ua) ? 'Firefox' : /Chrome|CriOS/.test(ua) ? 'Chrome' : /Safari/.test(ua) ? 'Safari' : '';
  const app = (so === 'iPhone' || so === 'iPad') && host.includes('apple') ? ' (icona sulla Home)' : '';
  return so + (br ? ' · ' + br : '') + app;
}
// Consumo di Claude (API Anthropic) delle app di questo servizio, mese per mese
app.get('/api/admin/consumo-ai', needAdmin, wrap(async (req, res) => {
  const consumo = require('../lib/consumo');
  res.json({ ...(await consumo.riepilogo(String(req.query.mese || ''))), chatLimite: Math.max(1, parseInt(process.env.PROT_CHAT_LIMITE || '20', 10) || 20),
    interruttori: await consumo.elenco(), gemini: !!process.env.GEMINI_API_KEY, claude: !!process.env.ANTHROPIC_API_KEY });
}));
app.put('/api/admin/ai-interruttori', needAdmin, wrap(async (req, res) => {
  await require('../lib/consumo').imposta(String(req.body.k || ''), String(req.body.v || ''));
  res.json({ ok: true });
}));
app.get('/api/admin/users/:id/notifiche', needAdmin, wrap(async (req, res) => {
  const u = await store.getUser(req.params.id);
  if (!u) return bad(res, 404, 'Utente non trovato');
  const { rows } = await store.q('select endpoint, device, creata_il, ultimo_ok from notif_subs where user_id = $1 order by creata_il desc', [u.id]);
  const spente = (await store.q('select app from notif_prefs where user_id = $1 and not attiva', [u.id])).rows.map(r => notifiche.APP_NOTIFICHE[r.app] || r.app);
  res.json({ dispositivi: rows.map(r => ({ nome: nomeDispositivo(r.device, r.endpoint), creata: r.creata_il, ultimoOk: r.ultimo_ok })), spente });
}));
app.post('/api/admin/users/:id/notifiche/prova', needAdmin, wrap(async (req, res) => {
  const u = await store.getUser(req.params.id);
  if (!u) return bad(res, 404, 'Utente non trovato');
  const k = await notifiche.chiavi();
  const { rows } = await store.q('select endpoint, p256dh, auth from notif_subs where user_id = $1', [u.id]);
  const webpush = require('web-push');
  let ok = 0, tolti = 0, errori = 0;
  for (const s of rows) {
    try {
      await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
        JSON.stringify({ title: 'Notifica di prova', body: `Ciao ${u.first_name || u.firstName || ''}, se leggi questo messaggio le notifiche di To Smile funzionano su questo dispositivo.`.replace(/\s+,/, ','), url: PUBLIC_URL() + '/', tag: 'prova-admin' }),
        { TTL: 3600, urgency: 'high', vapidDetails: { subject: 'https://appgestione.it', publicKey: k.publicKey, privateKey: k.privateKey } });
      ok++; store.q('update notif_subs set ultimo_ok = now() where endpoint = $1', [s.endpoint]).catch(() => {});
    } catch (e) {
      if (e.statusCode === 404 || e.statusCode === 410) { tolti++; await store.q('delete from notif_subs where endpoint = $1', [s.endpoint]).catch(() => {}); }
      else { errori++; console.warn('Prova notifica (admin) non inviata:', e.statusCode || e.message); }
    }
  }
  res.json({ totale: rows.length, inviate: ok, tolti, errori });
}));
// Le app su altri servizi (Nuovalab, Ticket) mandano qui gli avvisi: chiave NOTIFY_KEY, persone per id dell'accesso unico o email.
function needNotifyKey(req, res, next) {
  const key = process.env.NOTIFY_KEY || '';
  const given = String(req.get('authorization') || '').replace(/^Bearer\s+/i, '');
  const crypto = require('crypto');
  const ok = key.length >= 24 && given.length === key.length && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(key));
  return ok ? next() : bad(res, 401, 'Chiave non valida');
}
app.post('/api/notifiche/invia', needNotifyKey, wrap(async (req, res) => {
  const a = str(req.body.app, 30);
  if (!notifiche.APP_NOTIFICHE[a]) return bad(res, 400, 'App non valida.');
  const ids = (Array.isArray(req.body.utenti) ? req.body.utenti : []).slice(0, 500).map(x => str(x, 64)).filter(Boolean);
  const emails = (Array.isArray(req.body.email) ? req.body.email : []).slice(0, 500).map(x => str(x, 200).toLowerCase()).filter(Boolean);
  if (emails.length) ids.push(...(await store.q('select id from users where lower(email) = any($1)', [emails])).rows.map(r => r.id));
  const r = await notifiche.notifica(ids, a, { title: str(req.body.title, 120), body: str(req.body.body, 300), url: str(req.body.url, 500), tag: str(req.body.tag, 80) });
  console.log(`Notifiche: ${a} «${str(req.body.title, 60)}» a ${new Set(ids).size} persone, raggiunte ${r.raggiunti.size}`);
  res.json({ ok: true, raggiunti: r.raggiunti.size });
}));

/* ---------- pagine ---------- */
const PUB = path.join(__dirname, 'public');
const sendPage = file => (req, res) => { res.set('Cache-Control', 'no-store'); res.sendFile(path.join(PUB, file)); };
app.get('/', (req, res) => req.user ? sendPage('home.html')(req, res) : res.redirect('/accedi'));
app.get('/completa-profilo', (req, res) => req.user ? sendPage('profilo.html')(req, res) : res.redirect('/accedi?next=' + encodeURIComponent(req.originalUrl)));
// Gestione amministrativa · Raffronto prezzi (listini e confronto delle fatture)
require('./prezzi')(app, { store, needUser, wrap, bad, sendPage });
/* ---------- HR · Lettore I-Profile: legge il grafico e fa il report. Non salva niente (né foto né valori). ---------- */
const accessoHR = async req => { const r = req.user && req.apps?.iprofile; if (!r) return null; if (r !== 'admin' && !req.user.owner && (await store.appSpente()).has('iprofile')) return null; return r; };
app.get(['/hr', '/hr/'], (req, res) => res.redirect('/c/hr'));
// sezione riservata "Consegna": solo a chi l'amministratore l'ha data (oltre al Lettore I-Profile)
const accessoConsegna = async req => !!(await accessoHR(req)) && (req.user.owner || !!req.apps?.iprofile_consegna) && (req.user.owner || req.apps.iprofile_consegna === 'admin' || !(await store.appSpente()).has('iprofile_consegna'));
app.get('/api/hr/me', needUser, wrap(async (req, res) => res.json({ iprofile: !!await accessoHR(req), consegna: await accessoConsegna(req) })));
app.get('/hr/consegna.js', wrap(async (req, res) => {
  if (!req.user || !await accessoConsegna(req)) return res.status(403).type('js').send('/* non autorizzato */');
  res.set('Cache-Control', 'no-store'); res.type('js').sendFile(path.join(__dirname, 'hr', 'consegna.js'));
}));
app.get('/hr/iprofile', wrap(async (req, res) => {
  if (!req.user) return res.redirect('/accedi?next=' + encodeURIComponent('/hr/iprofile'));
  if (!await accessoHR(req)) return res.redirect('/?noaccess=iprofile');
  sendPage('iprofile.html')(req, res);
}));
// lettore PDF (pdf.js) servito da qui, per aprire i PDF del grafico nel browser
const PDFJS_DIR = (() => { try { return path.dirname(require.resolve('pdfjs-dist/package.json')); } catch { return null; } })();
app.get(['/hr/vendor/pdf.min.mjs', '/hr/vendor/pdf.worker.min.mjs'], (req, res) => {
  if (!PDFJS_DIR) return res.status(404).end();
  res.set({ 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'public, max-age=604800' });
  res.sendFile(path.join(PDFJS_DIR, 'build', path.basename(req.path)));
});
const IPROFILE_PROMPT = `L'immagine può essere una foto o la pagina di un documento con testo intorno; se contiene più grafici usa il primo. Il grafico è un I-Profile: 10 barre verticali su scala da -100 a +100 con il valore numerico scritto sopra o sotto ogni barra, nell'ordine: Organizzazione, Automotivazione, Gestione Pressioni (a volte "Stress"), Autodisciplina, Determinazione, Attitudine alla vendita, HR Management, Proattività, Comprensione, Espansività. A destra c'è una tabella con: Resistenza al cambiamento, Finanze, Successo, Principi, Dati sull'attendibilità, Leadership Indice Naturale, Vendita assistita, Worker index. Il grafico può essere in inglese (Sense of Organisation, Self-Motivation, Stress, Self-Discipline, Assertiveness, Aptitude for sales, HR Management, Proactivity, Tolerance, Expansiveness; Resistance to Change, Financial Management, Success, Principles, Leadership Natural Index, Inside sales, Worker Index).
Leggi i numeri esattamente come scritti. Usa null per un valore illeggibile.
Rispondi solo con un oggetto JSON con queste chiavi numeriche: {"org":0,"auto":0,"gp":0,"ad":0,"det":0,"vend":0,"hr":0,"pro":0,"com":0,"esp":0,"rc":0,"fin":0,"suc":0,"pri":0,"lin":0,"va":0,"wi":0}`;
// lettura dei numeri di un grafico I-Profile da una foto (la foto non si conserva). La usa anche la Scheda personale (Performance).
async function leggiIprofile(foto) {
  const m = /^data:(image\/(?:jpeg|png|webp));base64,(.+)$/.exec(String(foto || ''));
  if (!m) throw Object.assign(new Error('Immagine non valida: usa JPG o PNG.'), { status: 400 });
  let txt;
  try { txt = await require('../lib/consumo').chiedi('hr_iprofile', null, [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: m[1], data: m[2] } }, { type: 'text', text: IPROFILE_PROMPT }] }], 600, 'Lettura I-Profile', { model: process.env.HR_AI_MODEL || process.env.ASO_AI_MODEL, timeout: 60000 }); }
  catch (e) { throw Object.assign(new Error(e.status === 403 ? e.message : 'La lettura automatica non ha risposto. Inserisci i valori a mano.'), { status: e.status === 403 ? 400 : 502 }); }
  let o; try { o = JSON.parse(txt.slice(txt.indexOf('{'), txt.lastIndexOf('}') + 1)); } catch { throw Object.assign(new Error('Non sono riuscito a leggere i numeri. Prova con una foto più nitida e dritta.'), { status: 502 }); }
  const valori = {};
  for (const k of ['org', 'auto', 'gp', 'ad', 'det', 'vend', 'hr', 'pro', 'com', 'esp', 'rc', 'fin', 'suc', 'pri', 'lin', 'va', 'wi']) { const x = Number(o[k]); if (o[k] !== null && o[k] !== '' && isFinite(x)) valori[k] = Math.max(-100, Math.min(100, Math.round(x))); }
  return valori;
}
store.hooks.leggiIprofile = leggiIprofile;
app.post('/api/hr/leggi', needUser, wrap(async (req, res) => {
  if (!await accessoHR(req)) return bad(res, 403, 'Non sei abilitato a HR.');
  try { res.json({ valori: await leggiIprofile(req.body?.foto) }); } catch (e) { bad(res, e.status || 502, e.message); }
}));
// Riquadri "contenitore" (es. Controllo di gestione): pagina con le app che contiene, per chi ne ha almeno una
app.get('/c/:key', (req, res, next) => {
  const v = APPS.find(a => a.key === req.params.key && a.virtuale);
  if (!v) return next();
  if (!req.user) return res.redirect('/accedi?next=' + encodeURIComponent(req.originalUrl));
  if (!v.gruppo.some(k => req.apps[k])) return res.redirect('/?noaccess=' + v.key);
  sendPage('contenitore.html')(req, res);
});
app.get('/api/contenitore/:key', needUser, wrap(async (req, res) => {
  const v = APPS.find(a => a.key === req.params.key && a.virtuale);
  if (!v) return bad(res, 404, 'Non trovato');
  const spente = await store.appSpente();
  res.json({ key: v.key, name: v.name, desc: v.desc, apps: v.gruppo.map(k => APPS.find(a => a.key === k)).filter(a => a && req.apps[a.key])
    .map(a => ({ key: a.key, name: a.name, desc: a.desc, url: a.url, color: a.color, role: req.apps[a.key], spenta: spente.has(a.key) })),
    micro: (v.micro || []).filter(m => req.apps[m.key] && req.apps[m.key] !== 'admin').map(m => { const a = APPS.find(x => x.key === m.key);
      return { key: m.key, name: m.name, desc: m.desc, url: a.url, color: a.color, role: req.apps[m.key], spenta: spente.has(m.key) }; }) });
}));
for (const p of ['/accedi', '/registrati', '/password-dimenticata', '/reimposta']) {
  app.get(p, (req, res) => (req.user && p !== '/reimposta')
    ? res.redirect(safeNext(req.query.next)) : sendPage('accesso.html')(req, res));
}
// Pannello /gestione della suite: solo il proprietario di To Smile (mai nei motori dei clienti)
const SUITE_M = require('../suite/manager');
const needSuite = (req, res, next) => {
  if (SUITE_M.ATTIVA && req.user?.owner) return next();
  if (!req.user) return res.status(401).json({ error: 'Non sei più collegato come proprietario (accesso scaduto o fatto con un altro account): rientra con il tuo account.', rientra: true });
  return bad(res, 403, `Sei collegato come ${req.user.email}: il pannello è solo del proprietario della suite. Esci e rientra con il tuo account.`);
};
const PANNELLO = require('../suite/pannello');
PANNELLO.monta(app, { wrap, bad });
require('../suite/collegamenti').monta(app, { wrap, bad, sedi: () => store.listSedi() });
require('../suite/alfadocs-consuntivo').monta(app, { wrap, bad });
app.get('/gestione', (req, res) => {
  if (!SUITE_M.ATTIVA) return res.redirect('/');
  if (!req.user) return res.redirect('/accedi?next=/gestione');
  if (!req.user.owner) return res.redirect('/');
  res.set('Cache-Control', 'no-store');
  res.sendFile(path.join(__dirname, '..', 'suite', 'gestione.html'));
});
app.get('/api/gestione/clienti', needSuite, PANNELLO.serveSblocco, wrap(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ clienti: await SUITE_M.elencoPannello(), catalogo: SUITE_M.catalogo().map(c => ({ id: c.id, nome: c.nome, esterna: !!c.esterna && !c.vendibile })), finanzaUrl: SUITE_M.FIN_URL() });
}));
app.post('/api/gestione/clienti', needSuite, PANNELLO.serveSblocco, wrap(async (req, res) => {
  try { res.json(await SUITE_M.creaCliente(req.body || {})); } catch (e) { if (e.status) return bad(res, e.status, e.message); throw e; }
}));
app.patch('/api/gestione/clienti/:slug', needSuite, PANNELLO.serveSblocco, wrap(async (req, res) => {
  try { res.json(await SUITE_M.aggiornaCliente(String(req.params.slug), req.body || {})); } catch (e) { if (e.status) return bad(res, e.status, e.message); throw e; }
}));

const conErr = fn => wrap(async (req, res) => { try { await fn(req, res); } catch (e) { if (e.status) return bad(res, e.status, e.message); throw e; } });
const SLUGP = req => String(req.params.slug || '').toLowerCase().replace(/[^a-z0-9]/g, '');
app.post('/api/gestione/clienti/:slug/rinnova', needSuite, PANNELLO.serveSblocco, conErr(async (req, res) => {
  res.json(await SUITE_M.rinnova(SLUGP(req), { mesi: req.body?.mesi === 12 ? 12 : 1, data: req.body?.data || null }));
}));
app.patch('/api/gestione/clienti/:slug/dati', needSuite, PANNELLO.serveSblocco, conErr(async (req, res) => {
  res.json(await SUITE_M.aggiornaDati(SLUGP(req), { nome: req.body?.nome, admin_email: req.body?.admin_email }));
}));
app.get('/api/gestione/clienti/:slug/utenti', needSuite, PANNELLO.serveSblocco, conErr(async (req, res) => {
  res.set('Cache-Control', 'no-store').json({ utenti: await SUITE_M.utenti(SLUGP(req)) });
}));
app.post('/api/gestione/clienti/:slug/password', needSuite, PANNELLO.serveSblocco, conErr(async (req, res) => {
  res.set('Cache-Control', 'no-store').json(await SUITE_M.nuovaPassword(SLUGP(req), req.body?.utente ? String(req.body.utente) : null, req.body?.password ? String(req.body.password) : ''));
}));
app.get('/api/gestione/clienti/:slug/backup', needSuite, PANNELLO.serveSblocco, conErr(async (req, res) => {
  const slug = SLUGP(req); if (!(await SUITE_M.elencoPannello()).some(c => c.slug === slug)) return bad(res, 404, 'Cliente non trovato.');
  const g = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Rome' }).format(new Date());
  res.set({ 'Content-Type': 'application/gzip', 'Content-Disposition': `attachment; filename="backup-${slug}-${g}.tar.gz"`, 'Cache-Control': 'no-store' });
  await require('../lib/esporta').esporta(slug, res, { etichetta: 'scaricato dal pannello' });
}));
app.get('/api/gestione/clienti/:slug/copia', needSuite, PANNELLO.serveSblocco, conErr(async (req, res) => {
  const slug = SLUGP(req); let st = null;
  try { const r = await fetch(`${(process.env.BACKUP_URL || 'https://finanza.appgestione.it').replace(/\/$/, '')}/api/_backup/stato?cliente=${slug}`, { headers: { Authorization: 'Bearer ' + (process.env.SSO_API_KEY || '') }, signal: AbortSignal.timeout(10000) }); if (r.ok) st = await r.json(); } catch {}
  res.set('Cache-Control', 'no-store').json({ copia: st ? { ultimo: st.ultimo || null, ok: !!st.ok, errori: st.errori || [] } : null });
}));
app.get('/api/gestione/richieste', needSuite, PANNELLO.serveSblocco, conErr(async (req, res) => {
  res.set('Cache-Control', 'no-store').json({ richieste: await SUITE_M.richieste() });
}));
app.post('/api/gestione/richieste/:id', needSuite, PANNELLO.serveSblocco, conErr(async (req, res) => {
  res.set('Cache-Control', 'no-store').json(await SUITE_M.decidi(String(req.params.id), req.body?.approva === true));
}));
// Gestione finanziaria dal pannello (sostituisce il vecchio pannello di finanza.appgestione.it)
const G = [needSuite, PANNELLO.serveSblocco];
app.post('/api/gestione/clienti/:slug/password-finanza', ...G, conErr(async (req, res) => { res.set('Cache-Control', 'no-store').json(await SUITE_M.nuovaPasswordFinanza(SLUGP(req), req.body?.password ? String(req.body.password) : '')); }));
app.get('/api/gestione/finanza/aziende', ...G, conErr(async (req, res) => { res.set('Cache-Control', 'no-store').json({ aziende: await SUITE_M.aziendeFinanza() }); }));
app.post('/api/gestione/finanza/aziende/:cid/porta', ...G, conErr(async (req, res) => { res.json(await SUITE_M.portaNellaSuite(String(req.params.cid), req.body || {})); }));
app.get('/api/gestione/finanza/aziende/:cid/versioni', ...G, conErr(async (req, res) => { res.set('Cache-Control', 'no-store').json(await SUITE_M.versioniFinanza(String(req.params.cid))); }));
app.get('/api/gestione/finanza/aziende/:cid/versioni/:vid', ...G, conErr(async (req, res) => { await SUITE_M.scaricaVersioneFinanza(String(req.params.cid), req.params.vid, res); }));
app.post('/api/gestione/finanza/aziende/:cid/versioni/:vid/ripristina', ...G, conErr(async (req, res) => {
  console.log('Gestione suite: ripristino di una versione di Gestione finanziaria da', req.user.email);
  res.json(await SUITE_M.ripristinaFinanza(String(req.params.cid), req.params.vid));
}));
app.get('/api/gestione/finanza/persone', ...G, conErr(async (req, res) => { res.set('Cache-Control', 'no-store').json(await SUITE_M.personeFinanza()); }));
app.put('/api/gestione/finanza/persone/:uid', ...G, conErr(async (req, res) => { res.json(await SUITE_M.assegnaFinanza(String(req.params.uid), Array.isArray(req.body?.aziende) ? req.body.aziende : [])); }));
app.post('/api/gestione/finanza/richieste-password/:rid', ...G, conErr(async (req, res) => { res.json(await SUITE_M.passwordGestita(String(req.params.rid))); }));
app.post('/api/gestione/clienti/:slug/attiva-accesso', ...G, conErr(async (req, res) => { res.set('Cache-Control', 'no-store').json(await SUITE_M.attivaAccesso(SLUGP(req))); }));
// cliente della suite → Gestione finanziaria senza seconda password (codice monouso di 2 minuti)
app.get('/_suite/finanza', wrap(async (req, res) => {
  const slug = require('../lib/suite').TENANT;
  if (!slug) return res.redirect('/');
  if (!req.user) return res.redirect('/accedi?next=' + encodeURIComponent(req.originalUrl));
  const pagina = req.query.p === 'bilancio' ? 'bilancio' : '';
  if (!req.apps?.[pagina || 'finanza'] && !req.apps?.finanza) return res.status(403).type('html').send('<!doctype html><meta charset="utf-8"><title>Non abilitato</title><p style="font-family:system-ui;padding:24px">Non sei abilitato a Gestione finanziaria: chiedi al tuo amministratore. <a href="/">Le mie app</a></p>');
  const codice = await SUITE_M.ticketFinanza(slug, req.user, pagina);
  res.redirect(`${(process.env.SUITE_FINANZA_URL || 'https://finanza.appgestione.it').replace(/\/$/, '')}/_suite/entra?c=${encodeURIComponent(codice)}`);
}));
// Gestione finanziaria ritira il codice (solo il servizio principale, con la chiave condivisa)
app.post('/api/_suite/finanza-ticket', wrap(async (req, res) => {
  if (require('../lib/suite').TENANT || !chiaveOk(req, '__')) return bad(res, 401, 'Non autorizzato');
  const t = await SUITE_M.ritiraTicketFinanza(req.body?.codice);
  if (!t) return bad(res, 404, 'Codice non valido o scaduto: rientra dalla tua suite.');
  res.json(t);
}));
// Gestione finanziaria, budget dell'anno dopo: sedi di oggi delle persone e avvisi delle persone tolte (solo To Smile)
app.post('/api/_suite/finanza-persone-sedi', wrap(async (req, res) => {
  if (require('../lib/suite').TENANT || !chiaveOk(req, '__')) return bad(res, 401, 'Non autorizzato');
  res.json({ persone: await require('./lib/finanzaPersone').situazione() });
}));
app.post('/api/_suite/finanza-avviso', wrap(async (req, res) => {
  if (require('../lib/suite').TENANT || !chiaveOk(req, '__')) return bad(res, 401, 'Non autorizzato');
  await require('./lib/finanzaPersone').avvisaTolti(Array.isArray(req.body?.righe) ? req.body.righe : []);
  res.json({ ok: true });
}));
// modulo pubblico di iscrizione alla suite (la richiesta arriva nel pannello; il cliente nasce solo se approvi)
app.get('/iscriviti', (req, res) => {
  if (!SUITE_M.ATTIVA) return res.redirect('/');
  res.set('Cache-Control', 'no-store').sendFile(path.join(__dirname, '..', 'suite', 'iscriviti.html'));
});
app.get('/api/iscrizione/catalogo', (req, res) => {
  if (!SUITE_M.ATTIVA) return bad(res, 404, 'Non disponibile.');
  res.json({ catalogo: SUITE_M.catalogo().filter(c => !c.esterna || c.vendibile).map(c => ({ id: c.id, nome: c.nome })) });
});
app.post('/api/iscrizione', conErr(async (req, res) => {
  if (!SUITE_M.ATTIVA) return bad(res, 404, 'Non disponibile.');
  if (limited('iscr|' + req.ip, 3, 60)) return bad(res, 429, 'Troppe richieste. Riprova tra un\'ora.');
  const b = req.body || {}, t = (v, n) => String(v || '').trim().slice(0, n);
  const d = { nome: t(b.nome, 80), slug: t(b.slug, 30).toLowerCase(), admin_nome: t(b.admin_nome, 80), admin_email: t(b.admin_email, 160).toLowerCase(),
    telefono: t(b.telefono, 40), referente: t(b.admin_nome, 80), apps: Array.isArray(b.apps) ? b.apps.map(String).slice(0, 30) : [], posti: Math.max(1, Math.min(999, parseInt(b.posti, 10) || 1)),
    note: t(b.note, 1000) };
  if (d.nome.length < 2) return bad(res, 400, 'Scrivi il nome dello studio.');
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(d.admin_email)) return bad(res, 400, 'Scrivi un’email valida.');
  if (d.admin_nome.length < 3) return bad(res, 400, 'Scrivi nome e cognome del titolare.');
  if (!(await SUITE_M.slugLibero(d.slug))) return bad(res, 400, 'Indirizzo non valido o già usato: solo lettere minuscole e numeri, che inizi con una lettera.');
  if (b.termini !== true) return bad(res, 400, 'Per continuare accetta i termini e l’informativa privacy.');
  await SUITE_M.nuovaRichiesta('iscrizione', d);
  console.log('Suite: nuova richiesta di iscrizione');
  res.json({ ok: true });
}));

// ---- Backup unico della suite: ogni notte Gestione finanziaria salva una copia completa; qui si scarica ----
const ESP = require('../lib/esporta');
const nodeCrypto = require('crypto');
const BACKUP_URL = (process.env.BACKUP_URL || 'https://finanza.appgestione.it').replace(/\/$/, '');
const MIO = () => require('../lib/suite').TENANT || 'tosmile';
const tokenMio = () => process.env.BACKUP_TOKEN || ESP.chiaveCliente(MIO());
const chiaveOk = (req, slug) => { const h = String(req.get('authorization') || ''), k = process.env.SSO_API_KEY;
  const ok = x => x && h.length === ('Bearer ' + x).length && nodeCrypto.timingSafeEqual(Buffer.from(h), Buffer.from('Bearer ' + x));
  return ok(k) || ok(ESP.chiaveCliente(slug)); };
// per Gestione finanziaria (solo il servizio principale): elenco dei clienti e loro esportazione
app.get('/api/_backup/clienti', wrap(async (req, res) => {
  if (require('../lib/suite').TENANT || !chiaveOk(req, '__')) return bad(res, 401, 'Non autorizzato');
  const { rows } = await store.q(`select slug from suite.clienti where stato <> 'sospeso' and slug <> 'tosmile' order by slug`).catch(() => ({ rows: [] }));
  res.json({ clienti: ['tosmile', ...rows.map(r => r.slug)] });   // To Smile una volta sola (prima veniva copiata due volte)
}));
app.get('/api/_backup/esporta', wrap(async (req, res) => {
  const slug = String(req.query.cliente || 'tosmile').toLowerCase().replace(/[^a-z0-9]/g, '');
  if (require('../lib/suite').TENANT || !chiaveOk(req, slug)) return bad(res, 401, 'Non autorizzato');
  res.set({ 'Content-Type': 'application/gzip', 'Cache-Control': 'no-store' });
  await ESP.esporta(slug, res, { etichetta: 'notturno' });
}));
// per l'amministratore: stato della copia di stanotte e download (solo il proprietario dell'azienda)
const needOwner = (req, res, next) => req.user?.owner ? next() : bad(res, 403, 'Solo il titolare può scaricare il backup completo.');
async function chiediBackup(percorso, ms = 20000) {
  return fetch(`${BACKUP_URL}${percorso}${percorso.includes('?') ? '&' : '?'}cliente=${encodeURIComponent(MIO())}`, { headers: { Authorization: 'Bearer ' + tokenMio() }, signal: AbortSignal.timeout(ms) });
}
// link di download usa-e-getta (2 minuti): dall'app sulla schermata Home dell'iPhone il download si apre in Safari,
// che non ha il cookie dell'accesso; il link vale una volta sola e solo per il titolare che l'ha chiesto
const linkBackup = new Map();
app.post('/api/backup/link', needUser, needOwner, wrap(async (req, res) => {
  for (const [k, v] of linkBackup) if (v.scade < Date.now()) linkBackup.delete(k);
  const t = nodeCrypto.randomBytes(24).toString('hex'), parte = String(req.query.parte || req.body?.parte || 'dati').slice(0, 20);
  linkBackup.set(t, { email: req.user.email, scade: Date.now() + 120000 });
  res.json({ url: `/api/backup/scarica?parte=${encodeURIComponent(parte)}&t=${t}` });
}));
const conLinkBackup = (req, res, next) => {
  const v = req.query.t && linkBackup.get(String(req.query.t));
  if (v) { linkBackup.delete(String(req.query.t)); if (v.scade >= Date.now()) { req.user = { email: v.email, owner: true }; return next(); } }
  return needUser(req, res, () => needOwner(req, res, next));
};
app.get('/api/backup/stato', needUser, wrap(async (req, res) => {
  if (!req.user.owner) return res.json({ visibile: false });
  let notte = null; try { const r = await chiediBackup('/api/_backup/stato'); if (r.ok) notte = await r.json(); } catch {}
  const { rows: [d] } = await store.q(`select max(il) as il from suite.backup_scarichi where slug = $1`, [MIO()]).catch(() => ({ rows: [{}] }));
  const giorni = d?.il ? Math.floor((Date.now() - new Date(d.il)) / 86400000) : null;
  res.set('Cache-Control', 'no-store').json({ visibile: true, notte, scaricato: d?.il || null, avviso: giorni === null || giorni > 7 });
}));
app.get('/api/backup/scarica', conLinkBackup, wrap(async (req, res) => {
  const parte = ['dati', 'finanza', 'nuovalab', 'ticket', 'file', 'tutto'].includes(req.query.parte) && MIO() === 'tosmile' ? req.query.parte : 'dati';
  const giorno = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Rome' }).format(new Date());
  await store.q(`insert into suite.backup_scarichi (slug, da) values ($1, $2)`, [MIO(), req.user.email]).catch(() => {});
  // prima la copia di stanotte (da Gestione finanziaria); se non c'è, i dati si esportano adesso
  try {
    const r = await chiediBackup(`/api/_backup/ultimo?parte=${parte}`, 3 * 3600 * 1000); // file grandi: il download può durare a lungo
    if (r.ok && r.body) {
      res.set({ 'Content-Type': r.headers.get('content-type') || 'application/gzip', 'Content-Disposition': r.headers.get('content-disposition') || `attachment; filename="backup-${MIO()}-${parte}-${giorno}.tar.gz"`, 'Cache-Control': 'no-store' });
      const { Readable } = require('stream'); return Readable.fromWeb(r.body).pipe(res);
    }
  } catch {}
  if (parte !== 'dati') return bad(res, 404, 'Copia non ancora disponibile: riprova domani mattina.');
  res.set({ 'Content-Type': 'application/gzip', 'Content-Disposition': `attachment; filename="backup-${MIO()}-dati-${giorno}.tar.gz"`, 'Cache-Control': 'no-store' });
  await ESP.esporta(MIO() === 'tosmile' ? '' : MIO(), res, { etichetta: 'scaricato adesso' });
}));

app.get('/admin', (req, res) => {
  if (!req.user) return res.redirect('/accedi?next=/admin');
  if (!isAdmin(req)) return res.redirect('/');
  sendPage('admin.html')(req, res);
});
// Documenti legali ufficiali (revisionati dal DPO), pubblici: li collegano tutte le app
app.get(['/privacy', '/privacy-policy'], sendPage('privacy.html'));
app.get(['/cookie', '/cookie-policy'], sendPage('cookie.html'));
app.get(['/termini', '/termini-condizioni', '/termini-e-condizioni'], sendPage('termini.html'));
// App installabile (schermata Home) + service worker che riceve le notifiche di tutte le app
app.get('/sw.js', (req, res) => { res.set({ 'Cache-Control': 'no-cache', 'Service-Worker-Allowed': '/' }); res.type('js').sendFile(path.join(PUB, 'sw.js')); });
app.get('/manifest.webmanifest', (req, res) => { res.set('Cache-Control', 'no-cache'); res.type('application/manifest+json').sendFile(path.join(PUB, 'manifest.webmanifest')); });
// tutti i medici: anteprima (prova) o allineamento confermato; alla conferma prima si uniscono le sedi Nuovalab nell'anagrafica
app.post('/api/admin/nuovalab/medici', needAdmin, wrap(async (req, res) => {
  const conferma = !!req.body?.conferma, lab = APPS.find(a => a.key === 'laboratorio');
  if (conferma) await sediMediciInAnagrafica();
  const cat = await catalogo(lab, req.user, true).catch(e => { throw Object.assign(new Error(e.status ? e.message : 'Nuovalab non risponde in questo momento: riprova tra poco.'), { status: 502 }); });
  const { rows } = await store.q(`select id from users where figura = 'Medico' and status = 'active' and not owner order by last_name, first_name`);
  const esiti = [];
  for (const r of rows) esiti.push(await allineaMedicoNuovalab(r.id, { prova: !conferma, chi: req.user, cat }).catch(e => ({ id: r.id, nome: r.id, aggiunti: [], presenti: [], avvisi: [e.message], daControllare: [], tolti: [] })));
  if (conferma) { await store.q('insert into migrazioni (k) values ($1) on conflict do nothing', [ANAGRAFICA_COMANDA]); catalogCache.delete('laboratorio'); }
  res.json({ conferma, esiti, comanda: await anagraficaComanda() });
}));
app.use('/static', express.static(path.join(PUB, 'static'), { maxAge: '7d' }));
app.get('/favicon.ico', (req, res) => res.redirect('/static/icon.svg'));
// Vecchi indirizzi della pagina dei riquadri
app.get(['/finanziario', '/finanziario/*'], (req, res) => res.redirect(301, 'https://finanza.appgestione.it'));
app.get(['/ticketassistenza', '/ticketassistenza/*'], (req, res) => res.redirect(301, 'https://ticket.appgestione.it'));
app.get(['/laboratorio', '/laboratorio/*'], (req, res) => res.redirect(301, 'https://laboratorio.appgestione.it'));
app.get(['/protocolli', '/calendario'], (req, res) => res.redirect(301, `https://${req.path.slice(1)}.${BASE_DOMAIN}`));
app.use((req, res) => res.status(404).sendFile(path.join(PUB, '404.html')));

app.use((err, req, res, next) => {
  if (err.type === 'entity.parse.failed') return bad(res, 400, 'Richiesta non valida');
  if (err.status && err.status < 600 && err.status !== 500) return bad(res, err.status, err.message);
  console.error('Accesso unico:', err);
  bad(res, 500, 'Errore del server. Riprova.');
});

// medici: le sedi degli studi Nuovalab assegnati nel pannello si AGGIUNGONO all'anagrafica (non si toglie mai niente).
// Dopo l'allineamento confermato («Medici in Nuovalab») comanda l'anagrafica: all'avvio non si fa più.
async function sediMediciInAnagrafica(userId = null) {
  const lista = await require('./lib/medici-sedi').sediMedici({ soloNuovalab: true });
  const { rows } = await store.q(`select id, sedi from users where figura = 'Medico' and status = 'active' ${userId ? 'and id = $1' : ''}`, userId ? [userId] : []);
  for (const r of rows) {
    const ora = Array.isArray(r.sedi) ? r.sedi : [], nuove = [...new Set([...ora, ...(lista.find(m => m.id === r.id)?.sedi || [])])];
    if (nuove.length > ora.length) { await store.impostaSedi(r.id, nuove); require('./lib/finanzaPersone').allineaUno(r.id); }
  }
}
const ANAGRAFICA_COMANDA = 'medici-sedi-da-anagrafica';
const anagraficaComanda = async () => (await store.q('select 1 from migrazioni where k = $1', [ANAGRAFICA_COMANDA])).rows.length > 0;

// Nuovalab dai medici registrati: per ogni sede dell'anagrafica il medico deve avere il suo «medico» in quello studio.
// Solo aggiunte: si collega il medico già presente con lo stesso nome, altrimenti se ne crea uno nuovo (dati dell'albo).
// Mai cancellati o disattivati medici, prescrizioni o certificazioni; gli studi in più restano e si segnalano.
const normS = x => String(x || '').toLowerCase().replace(/to\s*smile|studio|sede|ambulatorio/g, '').replace(/[^a-z0-9]/g, '');
const TITOLI_M = new Set(['dott', 'dottssa', 'dottore', 'dottoressa', 'dr', 'dssa', 'prof']);
const paroleNome = x => String(x || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z\s]/g, ' ').split(/\s+/).filter(w => w && !TITOLI_M.has(w));
const stessoNome = (a, b) => { const A = paroleNome(a), B = paroleNome(b); return A.length >= 2 && B.length >= 2 && A.length === B.length && A.every(w => B.includes(w)); };
async function allineaMedicoNuovalab(userId, { prova = true, chi = null, cat = null } = {}) {
  const u = await store.getUser(userId), lab = APPS.find(a => a.key === 'laboratorio');
  const nome = u ? fullName(u) : userId, esito = { id: userId, nome, aggiunti: [], presenti: [], avvisi: [], daControllare: [] };
  if (!u || u.status !== 'active' || u.figura !== 'Medico') { esito.avvisi.push('non è un medico attivo'); return esito; }
  const lv = (await store.livelliOf(u.id)).laboratorio;
  if (lv && lv.livello !== 'MEDICO') { esito.avvisi.push(`in Nuovalab ha il livello ${lv.livello}: non lo tocco`); return esito; }
  cat = cat || await catalogo(lab, chi || u, true);
  const sedi = await store.listSedi(), mie = (Array.isArray(u.sedi) ? u.sedi : []).map(id => sedi.find(x => x.id === id)).filter(Boolean);
  const studioDi = s => (cat.studi || []).find(x => normS(x.nome) === normS(s.nome) || (s.sigla && String(x.sigla || '').toUpperCase() === String(s.sigla).toUpperCase()))
    || (cat.studi || []).find(x => normS(x.nome).length >= 3 && normS(s.nome).length >= 3 && (normS(x.nome).includes(normS(s.nome)) || normS(s.nome).includes(normS(x.nome))));
  const enti = [...(lv?.enti || [])];
  const studioDiEnte = e => (cat.medici || []).find(m => m.id === e.id)?.info || String(e.nome || '').split(' · ').slice(1).join(' · ');
  for (const s of mie) {
    const st = studioDi(s);
    if (!st) { esito.avvisi.push(`${s.nome}: in Nuovalab non trovo lo studio`); continue; }
    if (enti.some(e => normS(studioDiEnte(e)) === normS(st.nome) || e.id === 'nuovo:' + st.id)) { esito.presenti.push(st.nome); continue; }
    const gia = (cat.medici || []).find(m => normS(m.info) === normS(st.nome) && stessoNome(m.nome, nome));
    if (gia) { enti.push({ id: gia.id, nome: gia.nome + ' · ' + gia.info }); esito.aggiunti.push(`${st.nome}: collego il medico già presente «${gia.nome}»`); continue; }
    if (!(u.albo_provincia && u.albo_numero)) { esito.avvisi.push(`${st.nome}: per creare il medico servono provincia e numero d'albo`); continue; }
    enti.push({ id: 'nuovo:' + st.id, nome: 'Nuovo medico · ' + st.nome }); esito.aggiunti.push(`${st.nome}: nuovo medico (con i dati dell'albo)`);
  }
  // sedi tolte in Gestione accessi: lo studio To Smile esce anche da Nuovalab (lì resta finché ci sono prescrizioni da firmare)
  const mieStudi = new Set(mie.map(studioDi).filter(Boolean).map(x => normS(x.nome)));
  const tosmile = new Set(sedi.map(studioDi).filter(Boolean).map(x => normS(x.nome)));
  esito.tolti = [];
  const restano = enti.filter(e => { const st = studioDiEnte(e), k = normS(st);
    if (mie.length && st && tosmile.has(k) && !mieStudi.has(k)) { esito.tolti.push(st); return false; } return true; });
  for (const e of restano) { const st = studioDiEnte(e); if (st && !tosmile.has(normS(st)) && !mie.some(s => normS(s.nome) === normS(st))) esito.daControllare.push(st); }
  if (!(await anagraficaComanda())) esito.tolti = []; // prima della conferma non si toglie niente
  const finali = esito.tolti.length ? restano : enti;
  if (prova || (!esito.aggiunti.length && !esito.tolti.length) || !finali.length) return esito;
  await store.setAppRole(u.id, 'laboratorio', 'user', { livello: 'MEDICO', ente: finali[0].id, enteNome: finali[0].nome, enti: finali });
  const w = await provisiona(await store.getUser(u.id), ['laboratorio']);
  if (w.length) esito.avvisi.push(...w);
  return esito;
}

// una volta (riempie solo chi non ha ancora le sedi in anagrafica): dalla Scheda personale o dalle app per sede
async function recuperaSedi() {
  const { rows } = await store.q(`select id from users where status <> 'disabled' and not owner and sedi is null and coalesce(figura, '') <> 'Medico'`);
  let sp = new Map();
  try {
    const T = (process.env.TURNI_DB_SCHEMA || 'turni').replace(/[^a-z0-9_]/gi, '').toLowerCase() || 'turni';
    sp = new Map((await store.q(`select user_id, sedi from ${T}.sp_persone where jsonb_typeof(sedi) = 'array' and jsonb_array_length(sedi) > 0`)).rows.map(r => [r.user_id, r.sedi]));
  } catch {}
  // vecchi Turni: le sedi in cui la persona aveva ore (collegate alle sedi del pannello)
  const vt = new Map();
  try {
    const { rows: [c] } = await store.q(`select data from ${(process.env.TURNI_DB_SCHEMA || 'turni').replace(/[^a-z0-9_]/gi, '').toLowerCase() || 'turni'}.config where id = 1`);
    const cfg = c?.data || {}, valide = new Set((await store.listSedi()).map(x => x.id));
    for (const e of cfg.staff || []) {
      if (!e.ssoId) continue;
      const ids = [...new Set((cfg.sedi || []).filter(x => (e.ore?.[x.id] || 0) > 0).map(x => x.centrale || x.id).filter(id => valide.has(id)))];
      if (ids.length) vt.set(e.ssoId, ids);
    }
  } catch {}
  let n = 0;
  for (const r of rows) {
    const ids = sp.get(r.id) || (await store.sediNote(r.id)).map(e => e.id) || [];
    if (!ids.length && vt.get(r.id)) ids.push(...vt.get(r.id));
    if (ids.length) { await store.impostaSedi(r.id, ids, { propaga: false }); n++; }
  }
  console.log(`Anagrafica: sedi recuperate per ${n} persone (su ${rows.length} senza sedi)`);
}
async function start() {
  await store.migrate();
  await notifiche.migrate();
  await store.ensureOwner();
  await store.fondiSeguaci().catch(e => console.warn('Unione delle app:', e.message));
  await store.accessiAutomatici().catch(e => console.warn('Accessi automatici:', e.message));
  await recuperaSedi().catch(e => console.warn('Recupero sedi:', e.message));
  if (!(await anagraficaComanda().catch(() => true))) await sediMediciInAnagrafica().catch(e => console.warn('Sedi dei medici:', e.message));
  // app per sede rimaste senza sede (es. date in automatico prima che le sedi fossero scelte): ricevono quelle dell'anagrafica
  try { for (const r of (await store.q(`select id, sedi from users where jsonb_typeof(sedi) = 'array' and jsonb_array_length(sedi) > 0`)).rows) await store.impostaSedi(r.id, r.sedi); }
  catch (e) { console.warn('Sedi nelle app:', e.message); }
}

// Per le app che girano nello stesso servizio (Protocolli, Calendario)
async function logoutFromApp(req, res) {
  await store.endSession(readCookie(req));
  clearSessionCookie(req, res);
}
// KPI di studio: dall'app Ticket assistenza, ticket aperti e somma dei loro costi per sede e mese (solo numeri)
async function ticketKpi(u, anno) {
  const a = APPS.find(x => x.key === 'ticket' && x.sso); if (!a) return null;
  const ticket = await store.createTicket(u, a.key, 'kpi', null, { anno });
  const r = await fetch(a.sso, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ticket }), signal: AbortSignal.timeout(20000) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !Array.isArray(j.righe)) throw new Error('Ticket assistenza non raggiungibile in questo momento.');
  return j.righe;
}
module.exports = {
  app, start, ticketKpi, store, readCookie, COOKIE, logoutFromApp, publicUrl: PUBLIC_URL, cancello, gateAzzera,
  loginUrl: next => `${PUBLIC_URL()}/accedi?next=${encodeURIComponent(next)}`,
};
