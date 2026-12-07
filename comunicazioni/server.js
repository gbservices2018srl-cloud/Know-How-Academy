// Comunicazioni aziendali — server (gira insieme alle altre app: vedi index.js nella cartella principale).
// Indirizzo: comunicazioni.appgestione.it. Si entra solo con l'accesso unico di appgestione.it.
//  - Amministratori (ruolo "Amministratore" nell'app, dal pannello Gestione accessi): scrivono comunicazioni
//    e scelgono a chi mandarle (tutti, per figura, per sede, singole persone); vedono chi le ha lette e confermate,
//    sollecitano chi non ha confermato e rispondono alle domande.
//  - Tutti gli altri: ricevono le comunicazioni (con notifica sul telefono), confermano la lettura e possono
//    aprire una chat privata con chi le ha mandate.
const path = require('path');
const express = require('express');
const db = require('./lib/db');
const notifiche = require('../accessi/lib/notifiche');
const ACC = require('../accessi/lib/store').SCHEMA;
const FIGURE = require('../accessi/figure');

const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.set({ 'X-Frame-Options': 'DENY', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin' });
  next();
});
app.use(express.json({ limit: '300kb' }));

const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const bad = (res, code, msg) => res.status(code).json({ error: msg });
const str = (v, max = 200) => String(v ?? '').trim().slice(0, max);
const arr = (v, max = 500) => (Array.isArray(v) ? v : []).slice(0, max).map(x => String(x).slice(0, 120));

/* ---------- chi sta usando l'app (accesso unico) ---------- */
const nomeDi = c => `${c.firstName || ''} ${c.lastName || ''}`.trim() || c.email;
const sso = require('../accessi/collega')({
  app: 'comunicazioni',
  toLocal: async (c, role) => ({ id: c.id, name: nomeDi(c), email: c.email, figura: c.figura || '', admin: role === 'admin' }),
});
app.use(wrap(async (req, res, next) => {
  if (!sso.enabled()) return next();
  const r = await sso.identify(req);
  if (r?.user) req.user = r.user; else if (r?.denied) req.ssoDenied = true;
  next();
}));
const needUser = (req, res, next) => req.user ? next() : bad(res, 401, 'Accesso richiesto');
const needAdmin = (req, res, next) => req.user?.admin ? next() : bad(res, 403, 'Solo per gli amministratori delle comunicazioni.');

/* ---------- persone e gruppi ---------- */
// Sedi di ogni persona: prima quelle dell'anagrafica unica (Gestione accessi); per chi non le ha ancora,
// quelle dei Turni (sedi in cui ha ore). Così una sede nuova aggiunta in Gestione accessi compare subito.
async function sediPerPersona() {
  const m = new Map();
  try {
    const store = require('../accessi/server').store;
    const nomi = new Map((await store.listSedi()).filter(s => s.attiva !== false).map(s => [s.id, s.nome]));
    const { rows } = await store.q(`select id, sedi from users where status = 'active' and jsonb_typeof(sedi) = 'array' and jsonb_array_length(sedi) > 0`);
    for (const u of rows) { const n = u.sedi.map(id => nomi.get(id)).filter(Boolean); if (n.length) m.set(u.id, n); }
  } catch (e) { console.warn('Sedi dall\'anagrafica non lette:', e.message); }
  try {
    const turni = require('../turni/lib/db');
    const { rows } = await turni.q('select data from config where id = 1');
    const c = rows[0]?.data || {};
    for (const e of c.staff || []) {
      if (!e.ssoId || m.has(e.ssoId)) continue;
      const nomi = (c.sedi || []).filter(s => (e.ore?.[s.id] || 0) > 0).map(s => s.nome).filter(Boolean);
      if (nomi.length) m.set(e.ssoId, nomi);
    }
  } catch (e) { console.warn('Sedi dai Turni non lette:', e.message); }
  return m;
}
const FIG = Object.fromEntries(FIGURE.map(f => [f.id, f]));
async function persone() {
  const [lista, sedi] = await Promise.all([sso.usersWithApp(), sediPerPersona()]);
  return lista.map(c => ({ id: c.id, nome: nomeDi(c), figura: c.figura || '', figuraNome: FIG[c.figura]?.gruppo || '',
    sedi: sedi.get(c.id) || [], admin: c.role === 'admin' }))
    .sort((a, b) => a.nome.localeCompare(b.nome, 'it'));
}
function gruppiDi(people) {
  const g = [{ id: 'tutti', label: 'Tutti', n: people.length }];
  for (const f of FIGURE) {
    const n = people.filter(p => p.figura === f.id).length;
    if (n) g.push({ id: 'figura:' + f.id, label: f.gruppo, n, tipo: 'figura' });
  }
  const sedi = [...new Set(people.flatMap(p => p.sedi))].sort((a, b) => a.localeCompare(b, 'it'));
  for (const s of sedi) g.push({ id: 'sede:' + s, label: 'Sede ' + s, n: people.filter(p => p.sedi.includes(s)).length, tipo: 'sede' });
  return g;
}
function risolvi(people, gruppi, singoli) {
  const ok = new Set();
  for (const p of people) {
    if (gruppi.some(g => g === 'tutti' || (g.startsWith('figura:') && p.figura === g.slice(7)) || (g.startsWith('sede:') && p.sedi.includes(g.slice(5))))) ok.add(p.id);
    if (singoli.includes(p.id)) ok.add(p.id);
  }
  return people.filter(p => ok.has(p.id));
}

// Chi ha le notifiche attive per Comunicazioni (centro notifiche di appgestione.it)
async function conNotifiche(ids) {
  if (!ids.length) return new Set();
  const { rows } = await db.q(`select distinct s.user_id from ${ACC}.notif_subs s
    left join ${ACC}.notif_prefs p on p.user_id = s.user_id and p.app = 'comunicazioni'
    where s.user_id = any($1) and coalesce(p.attiva, true)`, [ids]);
  return new Set(rows.map(r => r.user_id));
}
async function invia(ids, payload) {
  try { return (await notifiche.notifica(ids, 'comunicazioni', payload)).raggiunti; }
  catch (e) { console.warn('Comunicazioni, notifica non inviata:', e.message); return new Set(); }
}
const corto = (s, n = 110) => { s = String(s || '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };

/* ---------- stato ---------- */
app.get('/api/stato', needUser, wrap(async (req, res) => {
  const { rows: dev } = await db.q(`select count(*)::int n from ${ACC}.notif_subs where user_id = $1`, [req.user.id]);
  const { rows: pr } = await db.q(`select attiva from ${ACC}.notif_prefs where user_id = $1 and app = 'comunicazioni'`, [req.user.id]);
  let eventi = null; // il pulsante Eventi apre il Calendario, se la persona ce l'ha
  try { const store = require('../accessi/lib/store'); const u = await store.getUser(req.user.id); if (u && (await store.appsOf(u)).calendario) eventi = store.APPS.find(a => a.key === 'calendario').url; } catch {}
  res.json({ me: { id: req.user.id, name: req.user.name, admin: !!req.user.admin }, eventi, figure: FIGURE.filter(f => !f.ritirata).map(f => ({ id: f.id, nome: f.gruppo })),
    notifiche: { dispositivi: dev[0].n, attiva: pr[0]?.attiva !== false }, links: sso.links() });
}));

app.get('/api/destinatari', needAdmin, wrap(async (req, res) => {
  const people = await persone();
  const push = await conNotifiche(people.map(p => p.id));
  res.json({ persone: people.map(p => ({ ...p, notifiche: push.has(p.id) })), gruppi: gruppiDi(people) });
}));

/* ---------- elenchi (con ricerca per parola o frase in oggetto e testo) ---------- */
function filtroRicerca(qs, params, alias = 'm') {
  const t = str(qs, 120).replace(/[\\%_]/g, c => '\\' + c);
  if (!t) return 'true';
  params.push('%' + t + '%');
  return `(${alias}.titolo ilike $${params.length} or ${alias}.testo ilike $${params.length})`;
}
// Ricevute: le comunicazioni in cui la persona è tra i destinatari
app.get('/api/ricevute', needUser, wrap(async (req, res) => {
  await allineaRetroattive(req.user.id, false).catch(e => console.warn('Comunicazioni retroattive:', e.message));
  const params = [req.user.id];
  const f = filtroRicerca(req.query.q, params);
  const { rows } = await db.q(`select m.id, m.titolo, left(m.testo, 240) as anteprima, m.importante, m.conferma, m.autore_nome, m.creato_il,
      m.modificato_il, d.letto_il, d.confermato_il, d.rivedere, d.cc,
      (select count(*)::int from chat c where c.messaggio_id = m.id and c.persona_id = $1 and c.da_admin and not c.letto) as risposte_nuove,
      (select count(*)::int from chat c where c.messaggio_id = m.id and c.persona_id = $1) as messaggi_chat
    from messaggi m join destinatari d on d.messaggio_id = m.id and d.user_id = $1
    where ${f} order by m.creato_il desc limit 300`, params);
  res.json({ messaggi: rows });
}));
// Inviate: tutte le comunicazioni (gli amministratori le vedono tutte), con i conteggi
// Archiviata = tutti i destinatari (non in copia) hanno confermato (o letto, se la conferma non è richiesta)
// e nessuna richiesta di chiarimento è in sospeso (l'ultimo messaggio di ogni conversazione è una risposta).
// Si calcola ogni volta: se arriva qualcuno nuovo, cambia il testo o qualcuno scrive, torna «in corso».
const ARCHIVIATA = `(not exists (select 1 from destinatari d where d.messaggio_id = m.id and not d.cc
      and (case when m.conferma then d.confermato_il is null else d.letto_il is null end))
    and not exists (select 1 from chat c where c.messaggio_id = m.id and not c.da_admin
      and not exists (select 1 from chat r where r.messaggio_id = c.messaggio_id and r.persona_id = c.persona_id and r.da_admin and r.creato_il > c.creato_il))
    and exists (select 1 from destinatari d where d.messaggio_id = m.id))`;
app.get('/api/inviate', needAdmin, wrap(async (req, res) => {
  const archivio = req.query.archivio === '1';
  const cerca = !!str(req.query.q, 120); // la ricerca guarda sia tra quelle in corso sia tra le archiviate
  const params = [];
  const f = filtroRicerca(req.query.q, params);
  // filtro per ruolo: solo le comunicazioni arrivate a quel ruolo, con i conteggi di quel ruolo
  const ruolo = str(req.query.ruolo, 40);
  let fr = 'true';
  if (ruolo) { params.push(ruolo); fr = `d.figura = $${params.length}`; }
  const { rows } = await db.q(`select m.id, m.titolo, left(m.testo, 240) as anteprima, m.importante, m.conferma, m.autore_nome, m.autore_id, m.a_chi, m.creato_il,
      m.retroattiva, m.modificato_il,
      (select count(*)::int from destinatari d where d.messaggio_id = m.id and not d.cc and ${fr}) as totale,
      (select count(*)::int from destinatari d where d.messaggio_id = m.id and d.cc and ${fr}) as in_cc,
      (select count(*)::int from destinatari d where d.messaggio_id = m.id and not d.cc and d.letto_il is not null and ${fr}) as lette,
      (select count(*)::int from destinatari d where d.messaggio_id = m.id and not d.cc and d.confermato_il is not null and ${fr}) as confermate,
      (select count(distinct c.persona_id)::int from chat c where c.messaggio_id = m.id) as conversazioni,
      (select count(*)::int from chat c where c.messaggio_id = m.id and not c.da_admin and not c.letto) as domande_nuove,
      ${ARCHIVIATA} as archiviata
    from messaggi m where ${f} ${ruolo ? `and exists (select 1 from destinatari d where d.messaggio_id = m.id and ${fr})` : ''}
      ${cerca ? '' : `and ${archivio ? '' : 'not'} ${ARCHIVIATA}`} order by m.creato_il desc limit 300`, params);
  // quante sono nell'altra sezione (per il numero sul pulsante)
  const { rows: n } = await db.q(`select count(*)::int n from messaggi m where ${archivio ? 'not' : ''} ${ARCHIVIATA}`);
  res.json({ messaggi: rows, altre: n[0].n });
}));

/* ---------- una comunicazione ---------- */
async function carica(id) {
  const { rows } = await db.q('select * from messaggi where id = $1', [id]);
  return rows[0] || null;
}
async function chatDi(id, personaId) {
  const { rows } = await db.q(`select id, da_admin, autore_nome, testo, creato_il from chat where messaggio_id = $1 and persona_id = $2 order by creato_il`, [id, personaId]);
  return rows;
}
app.get('/api/messaggi/:id', needUser, wrap(async (req, res) => {
  const m = await carica(req.params.id);
  if (!m) return bad(res, 404, 'Comunicazione non trovata.');
  const { rows: mine } = await db.q('select * from destinatari where messaggio_id = $1 and user_id = $2', [m.id, req.user.id]);
  const vista = req.query.vista === 'admin' && req.user.admin ? 'admin' : 'persona';
  const base = { id: m.id, titolo: m.titolo, testo: m.testo, importante: m.importante, conferma: m.conferma,
    autore: m.autore_nome, autoreId: m.autore_id, aChi: m.a_chi, creatoIl: m.creato_il,
    retroattiva: m.retroattiva, modificatoIl: m.modificato_il, versione: m.versione, allegati: await allegatiDi(m.id) };
  if (vista === 'persona') {
    const d = mine[0];
    if (!d) return bad(res, 404, 'Comunicazione non trovata.');
    if (!d.letto_il) { await db.q('update destinatari set letto_il = now() where messaggio_id = $1 and user_id = $2 and letto_il is null', [m.id, req.user.id]); d.letto_il = new Date(); }
    const rivedere = d.rivedere; // senza conferma richiesta (o in copia), riaprirla basta per vedere la modifica
    if (rivedere && (!m.conferma || d.cc)) await db.q('update destinatari set rivedere = false where messaggio_id = $1 and user_id = $2', [m.id, req.user.id]);
    await db.q('update chat set letto = true where messaggio_id = $1 and persona_id = $2 and da_admin and not letto', [m.id, req.user.id]);
    return res.json({ ...base, conferma: m.conferma && !d.cc, cc: d.cc, lettoIl: d.letto_il, confermatoIl: d.confermato_il, rivedere, chat: await chatDi(m.id, req.user.id) });
  }
  const { rows: dest } = await db.q(`select user_id, nome, figura, sedi, letto_il, confermato_il, aggiunto_dopo, cc from destinatari where messaggio_id = $1 order by cc, nome`, [m.id]);
  const push = await conNotifiche(dest.map(d => d.user_id));
  const { rows: ch } = await db.q(`select id, persona_id, da_admin, autore_nome, testo, creato_il, letto from chat where messaggio_id = $1 order by creato_il`, [m.id]);
  const conv = new Map();
  for (const c of ch) {
    if (!conv.has(c.persona_id)) conv.set(c.persona_id, { personaId: c.persona_id, nome: dest.find(d => d.user_id === c.persona_id)?.nome || 'Persona', messaggi: [], nuove: 0 });
    const t = conv.get(c.persona_id);
    t.messaggi.push({ id: c.id, daAdmin: c.da_admin, autore: c.autore_nome, testo: c.testo, creatoIl: c.creato_il });
    if (!c.da_admin && !c.letto) t.nuove++;
  }
  const { rows: sol } = await db.q('select inviato_il, persone, raggiunte, da from solleciti where messaggio_id = $1 order by inviato_il desc limit 5', [m.id]);
  res.json({ ...base, sonoDestinatario: !!mine[0],
    destinatari: dest.map(d => ({ id: d.user_id, nome: d.nome, figura: FIG[d.figura]?.gruppo || '', sedi: d.sedi, lettoIl: d.letto_il, confermatoIl: d.confermato_il, notifiche: push.has(d.user_id), aggiuntoDopo: d.aggiunto_dopo, cc: d.cc, figuraId: d.figura })),
    conversazioni: [...conv.values()].sort((a, b) => b.nuove - a.nuove), solleciti: sol });
}));
// L'amministratore ha aperto le conversazioni: le domande risultano lette
app.post('/api/messaggi/:id/chat-lette', needAdmin, wrap(async (req, res) => {
  await db.q('update chat set letto = true where messaggio_id = $1 and persona_id = $2 and not da_admin and not letto', [req.params.id, str(req.body.persona, 80)]);
  res.json({ ok: true });
}));

/* ---------- allegati: Word, PDF, Excel (max 15 MB l'uno) ---------- */
const TIPI = { pdf: 'application/pdf', doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' };
const MAX_ALL = 15 * 1024 * 1024;
// il contenuto deve corrispondere al tipo: PDF «%PDF», Word/Excel nuovi = zip «PK», vecchi = OLE
const firmaOk = (ext, b) => ext === 'pdf' ? b.slice(0, 4).toString() === '%PDF'
  : ext === 'docx' || ext === 'xlsx' ? b[0] === 0x50 && b[1] === 0x4b : b.slice(0, 4).toString('hex') === 'd0cf11e0';
async function allegatiDi(id) {
  const { rows } = await db.q('select id, nome, tipo, dimensione from allegati where messaggio_id = $1 and tolto_il is null order by creato_il', [id]);
  return rows;
}
// lega alla comunicazione gli allegati appena caricati da chi la sta scrivendo
async function lega(qf, id, ids, autore) {
  if (!ids.length) return 0;
  const r = await qf('update allegati set messaggio_id = $1 where id = any($2) and messaggio_id is null and autore_id = $3', [id, ids, autore]);
  return r.rowCount;
}
app.post('/api/allegati', needAdmin, express.raw({ type: () => true, limit: MAX_ALL + 1024 }), wrap(async (req, res) => {
  const nome = str(req.query.nome, 180).replace(/[\\/:*?"<>|\r\n]/g, '_'), ext = (nome.match(/\.([a-z0-9]+)$/i) || [])[1]?.toLowerCase();
  const b = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  if (!TIPI[ext]) return bad(res, 400, 'Puoi allegare solo file Word, PDF o Excel.');
  if (!b.length) return bad(res, 400, 'Il file è vuoto.');
  if (b.length > MAX_ALL) return bad(res, 400, 'Il file è troppo grande (massimo 15 MB).');
  if (!firmaOk(ext, b)) return bad(res, 400, 'Il file non sembra un vero ' + ext.toUpperCase() + '.');
  const id = db.newId();
  await db.q('insert into allegati (id, nome, tipo, dimensione, dati, autore_id) values ($1,$2,$3,$4,$5,$6)', [id, nome, ext, b.length, b, req.user.id]);
  res.json({ id, nome, tipo: ext, dimensione: b.length });
}));
// scaricare: chi l'ha ricevuta (anche in copia) e gli amministratori
app.get('/api/allegati/:aid', needUser, wrap(async (req, res) => {
  const { rows: [a] } = await db.q('select * from allegati where id = $1 and tolto_il is null', [req.params.aid]);
  if (!a || !a.messaggio_id) return bad(res, 404, 'Allegato non trovato.');
  if (!req.user.admin) {
    const { rowCount } = await db.q('select 1 from destinatari where messaggio_id = $1 and user_id = $2', [a.messaggio_id, req.user.id]);
    if (!rowCount) return bad(res, 404, 'Allegato non trovato.');
  }
  res.set({ 'Content-Type': TIPI[a.tipo] || 'application/octet-stream', 'Content-Length': a.dimensione, 'Cache-Control': 'private, no-store',
    'Content-Disposition': `attachment; filename="${a.nome.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, '')}"; filename*=UTF-8''${encodeURIComponent(a.nome)}` });
  res.send(a.dati);
}));

/* ---------- nuova comunicazione ---------- */
app.post('/api/messaggi', needAdmin, wrap(async (req, res) => {
  const titolo = str(req.body.titolo, 160), testo = str(req.body.testo, 10000);
  const gruppi = arr(req.body.gruppi, 50), singoli = arr(req.body.persone, 500);
  if (!titolo) return bad(res, 400, 'Scrivi l\'oggetto della comunicazione.');
  if (!testo) return bad(res, 400, 'Scrivi il testo della comunicazione.');
  const people = await persone();
  const dest = risolvi(people, gruppi, singoli).filter(p => p.id !== req.user.id);
  const ccG = arr(req.body.cc?.gruppi, 50), ccP = arr(req.body.cc?.persone, 500);
  const inCc = risolvi(people, ccG, ccP).filter(p => p.id !== req.user.id && !dest.some(x => x.id === p.id));
  if (!dest.length && !inCc.length) return bad(res, 400, 'Scegli almeno un gruppo o una persona (oltre a te).');
  const gl = gruppiDi(people);
  const etich = (g, s) => [...g.map(k => gl.find(x => x.id === k)?.label).filter(Boolean), ...s.map(id => people.find(p => p.id === id)?.nome).filter(Boolean)].join(', ');
  const aChi = [etich(gruppi, singoli), inCc.length ? 'CC: ' + etich(ccG, ccP) : ''].filter(Boolean).join(' · ');
  const id = db.newId();
  const client = await db.pool.connect();
  try {
    await client.query('begin');
    await client.query(`insert into messaggi (id, titolo, testo, importante, conferma, autore_id, autore_nome, a_chi, gruppi, retroattiva, cc_gruppi)
      values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`, [id, titolo, testo, !!req.body.importante, req.body.conferma !== false, req.user.id, req.user.name, aChi, JSON.stringify(gruppi), !!req.body.retroattiva, JSON.stringify(ccG)]);
    for (const p of dest) await client.query(`insert into destinatari (messaggio_id, user_id, nome, figura, sedi) values ($1,$2,$3,$4,$5)`,
      [id, p.id, p.nome, p.figura, p.sedi.join(', ')]);
    for (const p of inCc) await client.query(`insert into destinatari (messaggio_id, user_id, nome, figura, sedi, cc) values ($1,$2,$3,$4,$5,true)`,
      [id, p.id, p.nome, p.figura, p.sedi.join(', ')]);
    await lega(client.query.bind(client), id, arr(req.body.allegati, 20), req.user.id);
    await client.query('commit');
  } catch (e) { await client.query('rollback').catch(() => {}); throw e; } finally { client.release(); }
  const raggiunti = await invia(dest.map(p => p.id), {
    title: `${req.body.importante ? '❗ ' : ''}Nuova comunicazione: ${titolo}`,
    body: `${corto(testo)}${req.body.conferma !== false ? ' — Conferma la lettura.' : ''}`,
    url: `/?m=${id}`, tag: 'com-' + id,
  });
  const raggiuntiCc = inCc.length ? await invia(inCc.map(p => p.id), {
    title: `${req.body.importante ? '❗ ' : ''}In copia: ${titolo}`, body: corto(testo), url: `/?m=${id}`, tag: 'com-' + id }) : new Set();
  console.log(`Comunicazioni: «${titolo}» inviata a ${dest.length} persone + ${inCc.length} in copia, notifica arrivata a ${raggiunti.size + raggiuntiCc.size}`);
  const tutti = [...dest, ...inCc], rag = new Set([...raggiunti, ...raggiuntiCc]);
  res.json({ id, destinatari: dest.length, inCc: inCc.length, raggiunti: rag.size, senzaNotifiche: tutti.filter(p => !rag.has(p.id)).map(p => p.nome) });
}));

/* ---------- modifica (amministratore): chi l'aveva letta o confermata deve rivederla ---------- */
app.put('/api/messaggi/:id', needAdmin, wrap(async (req, res) => {
  const m = await carica(req.params.id);
  if (!m) return bad(res, 404, 'Comunicazione non trovata.');
  const titolo = str(req.body.titolo, 160), testo = str(req.body.testo, 10000);
  if (!titolo) return bad(res, 400, 'Scrivi l\'oggetto della comunicazione.');
  if (!testo) return bad(res, 400, 'Scrivi il testo della comunicazione.');
  const importante = !!req.body.importante, conferma = req.body.conferma !== false, retroattiva = !!req.body.retroattiva;
  // allegati aggiunti o tolti: valgono come una modifica (chi l'aveva letta la rivede)
  const nuoviAll = await lega(db.q, m.id, arr(req.body.allegati, 20), req.user.id);
  const toltiAll = arr(req.body.allegatiTolti, 50);
  const { rowCount: tolti } = toltiAll.length ? await db.q('update allegati set tolto_il = now() where messaggio_id = $1 and id = any($2) and tolto_il is null', [m.id, toltiAll]) : { rowCount: 0 };
  // allegato sostituito con uno più aggiornato: il vecchio resta conservato (nascosto); avviso senza nuova conferma
  const sostituiti = [];
  for (const x of (Array.isArray(req.body.sostituzioni) ? req.body.sostituzioni : []).slice(0, 20)) {
    const vecchio = str(x?.vecchio, 64), nuovo = str(x?.nuovo, 64); if (!vecchio || !nuovo) continue;
    const { rows: [v] } = await db.q('select id, nome from allegati where id = $1 and messaggio_id = $2 and tolto_il is null', [vecchio, m.id]); if (!v) continue;
    if (!(await lega(db.q, m.id, [nuovo], req.user.id))) continue;
    await db.q('update allegati set tolto_il = now(), sostituito_da = $2 where id = $1', [v.id, nuovo]);
    const { rows: [n] } = await db.q('select nome from allegati where id = $1', [nuovo]);
    sostituiti.push(n?.nome || v.nome);
  }
  const cambiato = titolo !== m.titolo || testo !== m.testo || nuoviAll > 0 || tolti > 0;
  await db.q(`update messaggi set titolo = $2, testo = $3, importante = $4, conferma = $5, retroattiva = $6,
      modificato_il = case when $7 then now() else modificato_il end, versione = versione + case when $7 then 1 else 0 end where id = $1`,
    [m.id, titolo, testo, importante, conferma, retroattiva, cambiato]);
  let avvisate = 0, raggiunti = 0;
  if (cambiato) {
    await db.q(`insert into conferme_prec (messaggio_id, user_id, versione, letto_il, confermato_il)
      select messaggio_id, user_id, $2, letto_il, confermato_il from destinatari where messaggio_id = $1 and (letto_il is not null or confermato_il is not null)
      on conflict do nothing`, [m.id, m.versione || 0]);
    const { rows } = await db.q(`update destinatari set letto_il = null, confermato_il = null, rivedere = true where messaggio_id = $1 returning user_id`, [m.id]);
    avvisate = rows.length;
    raggiunti = (await invia(rows.map(r => r.user_id), {
      title: `✏️ Comunicazione modificata: ${titolo}`,
      body: conferma ? 'È stata aggiornata: riaprila e conferma di averla vista, oppure chiedi chiarimenti.' : 'È stata aggiornata: riaprila per leggere le modifiche.',
      url: `/?m=${m.id}`, tag: 'com-' + m.id,
    })).size;
    console.log(`Comunicazioni: «${titolo}» modificata, avvisate ${avvisate} persone, notifica arrivata a ${raggiunti}`);
  }
  if (sostituiti.length && !cambiato) {
    const { rows } = await db.q('select user_id from destinatari where messaggio_id = $1', [m.id]);
    raggiunti = (await invia(rows.map(r => r.user_id), {
      title: `📎 Allegato aggiornato: ${titolo}`,
      body: `${sostituiti.length === 1 ? 'È stato sostituito con una versione più aggiornata' : 'Sono stati sostituiti con versioni più aggiornate'}: ${sostituiti.join(', ').slice(0, 150)}.`,
      url: `/?m=${m.id}`, tag: 'com-' + m.id,
    })).size;
    avvisate = rows.length;
    console.log(`Comunicazioni: «${titolo}» allegato aggiornato, avvisate ${avvisate} persone, notifica arrivata a ${raggiunti}`);
  }
  let aggiunti = 0;
  if (retroattiva && !m.retroattiva) aggiunti = await allineaRetroattive(null, true, m.id);
  // persone o gruppi aggiunti in copia (anche a comunicazioni già mandate)
  const ccG = arr(req.body.cc?.gruppi, 50), ccP = arr(req.body.cc?.persone, 500);
  let nuoviCc = 0;
  if (ccG.length || ccP.length) {
    const people = await persone();
    const chi = risolvi(people, ccG, ccP).filter(p => p.id !== m.autore_id);
    const { rows } = await db.q(`insert into destinatari (messaggio_id, user_id, nome, figura, sedi, cc)
      select $1, x->>'id', x->>'nome', x->>'figura', x->>'sedi', true from jsonb_array_elements($2::jsonb) x
      on conflict (messaggio_id, user_id) do nothing returning user_id`,
      [m.id, JSON.stringify(chi.map(p => ({ id: p.id, nome: p.nome, figura: p.figura, sedi: p.sedi.join(', ') })))]);
    nuoviCc = rows.length;
    if (ccG.length) await db.q(`update messaggi set cc_gruppi = (select coalesce(jsonb_agg(distinct v), '[]') from jsonb_array_elements(cc_gruppi || $2::jsonb) v) where id = $1`, [m.id, JSON.stringify(ccG)]);
    if (rows.length) {
      const gl = gruppiDi(people);
      const et = [...ccG.map(k => gl.find(x => x.id === k)?.label).filter(Boolean), ...ccP.map(id => people.find(p => p.id === id)?.nome).filter(Boolean)].join(', ');
      await db.q(`update messaggi set a_chi = a_chi || $2 where id = $1`, [m.id, ' · CC: ' + et]);
      await invia(rows.map(r => r.user_id), { title: `In copia: ${titolo}`, body: corto(testo), url: `/?m=${m.id}`, tag: 'com-' + m.id });
    }
  }
  // nuovi destinatari (anche a comunicazioni già mandate): chi era in copia passa tra i destinatari
  const agG = arr(req.body.aggiungi?.gruppi, 50), agP = arr(req.body.aggiungi?.persone, 500);
  let nuoviDest = 0;
  if (agG.length || agP.length) {
    const people = await persone();
    const chi = risolvi(people, agG, agP).filter(p => p.id !== m.autore_id);
    const { rows } = await db.q(`insert into destinatari (messaggio_id, user_id, nome, figura, sedi, cc)
      select $1, x->>'id', x->>'nome', x->>'figura', x->>'sedi', false from jsonb_array_elements($2::jsonb) x
      on conflict (messaggio_id, user_id) do update set cc = false where destinatari.cc returning user_id`,
      [m.id, JSON.stringify(chi.map(p => ({ id: p.id, nome: p.nome, figura: p.figura, sedi: p.sedi.join(', ') })))]);
    nuoviDest = rows.length;
    if (agG.length) await db.q(`update messaggi set gruppi = (select coalesce(jsonb_agg(distinct v), '[]') from jsonb_array_elements(gruppi || $2::jsonb) v) where id = $1`, [m.id, JSON.stringify(agG)]);
    if (rows.length) {
      const gl = gruppiDi(people);
      const et = [...agG.map(k => gl.find(x => x.id === k)?.label).filter(Boolean), ...agP.map(id => people.find(p => p.id === id)?.nome).filter(Boolean)].join(', ');
      await db.q(`update messaggi set a_chi = a_chi || $2 where id = $1`, [m.id, ' · ' + et]);
      await invia(rows.map(r => r.user_id), { title: `${importante ? '❗ ' : ''}Nuova comunicazione: ${titolo}`, body: `${corto(testo)}${conferma ? ' — Conferma la lettura.' : ''}`, url: `/?m=${m.id}`, tag: 'com-' + m.id });
      console.log(`Comunicazioni: «${titolo}» aggiunti ${rows.length} destinatari`);
    }
  }
  res.json({ ok: true, cambiato, sostituiti: sostituiti.length, persone: avvisate, raggiunti, aggiunti, nuoviCc, nuoviDest });
}));

// Retroattive: chi oggi rientra nei gruppi scelti e non l'ha ancora ricevuta la riceve (mai tolte a nessuno).
// soloPersona: solo per chi sta aprendo l'app (senza notifica, la vede subito); altrimenti per tutti, con un avviso.
async function allineaRetroattive(soloPersona = null, avvisa = true, soloMessaggio = null) {
  const { rows: msgs } = await db.q(`select id, titolo, gruppi, cc_gruppi, autore_id from messaggi where retroattiva ${soloMessaggio ? 'and id = $1' : ''}`, soloMessaggio ? [soloMessaggio] : []);
  if (!msgs.length) return 0;
  const people = await persone();
  const nuovi = new Map(); let tot = 0;
  for (const m of msgs) {
    const princ = risolvi(people, m.gruppi || [], []);
    const ccSet = new Set(risolvi(people, m.cc_gruppi || [], []).map(p => p.id));
    const chi = [...princ, ...people.filter(p => ccSet.has(p.id) && !princ.some(x => x.id === p.id))]
      .filter(p => p.id !== m.autore_id && (!soloPersona || p.id === soloPersona));
    if (!chi.length) continue;
    const { rows } = await db.q(`insert into destinatari (messaggio_id, user_id, nome, figura, sedi, aggiunto_dopo, cc)
      select $1, x->>'id', x->>'nome', x->>'figura', x->>'sedi', true, (x->>'cc')::boolean from jsonb_array_elements($2::jsonb) x
      on conflict (messaggio_id, user_id) do nothing returning user_id`,
      [m.id, JSON.stringify(chi.map(p => ({ id: p.id, nome: p.nome, figura: p.figura, sedi: p.sedi.join(', '), cc: !princ.some(x => x.id === p.id) })))]);
    for (const r of rows) { if (!nuovi.has(r.user_id)) nuovi.set(r.user_id, []); nuovi.get(r.user_id).push(m); tot++; }
  }
  if (avvisa) for (const [uid, ms] of nuovi) {
    await invia([uid], ms.length === 1
      ? { title: `Nuova comunicazione: ${ms[0].titolo}`, body: 'Aprila e conferma la lettura.', url: `/?m=${ms[0].id}`, tag: 'com-' + ms[0].id }
      : { title: `Hai ${ms.length} comunicazioni da leggere`, body: ms.slice(0, 3).map(x => x.titolo).join(' · '), url: '/?v=comunicazioni', tag: 'com-retro' });
  }
  if (tot) console.log(`Comunicazioni retroattive: aggiunte ${tot} ricezioni a ${nuovi.size} persone`);
  return tot;
}

app.delete('/api/messaggi/:id', needAdmin, wrap(async (req, res) => {
  await db.q('delete from messaggi where id = $1', [req.params.id]);
  res.json({ ok: true });
}));

// Una persona passa in copia (non serve più la sua conferma) o torna tra i destinatari principali
app.post('/api/messaggi/:id/cc', needAdmin, wrap(async (req, res) => {
  const r = await db.q('update destinatari set cc = $3 where messaggio_id = $1 and user_id = $2', [req.params.id, str(req.body.persona, 80), !!req.body.cc]);
  if (!r.rowCount) return bad(res, 404, 'Questa persona non è tra i destinatari.');
  res.json({ ok: true });
}));

/* ---------- conferma di lettura ---------- */
app.post('/api/messaggi/:id/conferma', needUser, wrap(async (req, res) => {
  const r = await db.q(`update destinatari set confermato_il = coalesce(confermato_il, now()), letto_il = coalesce(letto_il, now()), rivedere = false
    where messaggio_id = $1 and user_id = $2 returning confermato_il`, [req.params.id, req.user.id]);
  if (!r.rowCount) return bad(res, 404, 'Comunicazione non trovata.');
  res.json({ ok: true, confermatoIl: r.rows[0].confermato_il });
}));

/* ---------- chat privata tra la persona e chi ha mandato la comunicazione ---------- */
app.post('/api/messaggi/:id/chat', needUser, wrap(async (req, res) => {
  const m = await carica(req.params.id);
  if (!m) return bad(res, 404, 'Comunicazione non trovata.');
  const testo = str(req.body.testo, 4000);
  if (!testo) return bad(res, 400, 'Scrivi il messaggio.');
  const daAdmin = !!req.body.persona;
  let personaId = req.user.id;
  if (daAdmin) {
    if (!req.user.admin) return bad(res, 403, 'Solo per gli amministratori delle comunicazioni.');
    personaId = str(req.body.persona, 80);
  }
  const { rows: d } = await db.q('select nome from destinatari where messaggio_id = $1 and user_id = $2', [m.id, personaId]);
  if (!d[0]) return bad(res, 404, daAdmin ? 'Questa persona non è tra i destinatari.' : 'Comunicazione non trovata.');
  await db.q(`insert into chat (id, messaggio_id, persona_id, da_admin, autore_id, autore_nome, testo) values ($1,$2,$3,$4,$5,$6,$7)`,
    [db.newId(), m.id, personaId, daAdmin, req.user.id, req.user.name, testo]);
  if (daAdmin) await db.q('update chat set letto = true where messaggio_id = $1 and persona_id = $2 and not da_admin and not letto', [m.id, personaId]);
  res.json({ ok: true });
  // avviso all'altra parte: alla persona se risponde l'amministratore, a chi ha mandato la comunicazione se scrive la persona
  const a = daAdmin ? [personaId] : [m.autore_id];
  invia(a, daAdmin
    ? { title: `Risposta su: ${m.titolo}`, body: `${req.user.name}: ${corto(testo)}`, url: `/?m=${m.id}#chat`, tag: `com-chat-${m.id}` }
    : { title: `Domanda da ${req.user.name}`, body: `Su «${corto(m.titolo, 60)}»: ${corto(testo)}`, url: `/?m=${m.id}&persona=${encodeURIComponent(personaId)}`, tag: `com-chat-${m.id}-${personaId}` });
}));

/* ---------- sollecito a chi non ha confermato (o non ha letto, se la conferma non è richiesta) ---------- */
app.post('/api/messaggi/:id/sollecita', needAdmin, wrap(async (req, res) => {
  const m = await carica(req.params.id);
  if (!m) return bad(res, 404, 'Comunicazione non trovata.');
  const { rows } = await db.q(`select user_id, nome from destinatari where messaggio_id = $1 and not cc and ${m.conferma ? 'confermato_il is null' : 'letto_il is null'}`, [m.id]);
  if (!rows.length) return res.json({ persone: 0, raggiunte: 0, senzaNotifiche: [] });
  const r = await invia(rows.map(x => x.user_id), {
    title: `Promemoria: ${m.titolo}`,
    body: m.conferma ? 'Non hai ancora confermato la lettura di questa comunicazione. Aprila e conferma.' : 'Hai una comunicazione da leggere.',
    url: `/?m=${m.id}`, tag: 'com-' + m.id,
  });
  await db.q('insert into solleciti (id, messaggio_id, persone, raggiunte, da) values ($1,$2,$3,$4,$5)', [db.newId(), m.id, rows.length, r.size, req.user.name]);
  res.json({ persone: rows.length, raggiunte: r.size, senzaNotifiche: rows.filter(x => !r.has(x.user_id)).map(x => x.nome) });
}));

/* ---------- pagine ---------- */
const PUB = path.join(__dirname, 'public');
app.get('/', (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!sso.enabled()) return res.status(503).send('Comunicazioni: serve l\'accesso unico di appgestione.it (SSO_ATTIVO=true).');
  if (!req.user) return req.ssoDenied ? sso.toDenied(res) : sso.toLogin(req, res);
  res.sendFile(path.join(PUB, 'app.html'));
});
app.get('/healthz', (req, res) => res.send('ok'));
app.get('/manifest.webmanifest', (req, res) => res.sendFile(path.join(PUB, 'manifest.webmanifest')));
for (const f of ['logo.png', 'icon-192.png', 'icon-512.png', 'apple-touch-icon.png', 'icon.svg']) app.get('/' + f, (req, res) => res.sendFile(path.join(PUB, f), { maxAge: '7d' }));
app.post('/api/esci', wrap(async (req, res) => { await sso.logout(req, res); res.json({ ok: true, url: sso.links().home }); }));

app.use((err, req, res, next) => {
  console.error(err);
  bad(res, 500, 'Errore del server. Riprova.');
});

// UNA VOLTA (richiesta di Giancarlo, 07/12/2026): avviso del Pending a REC e RUL abilitati a Produzione di UL.
// Mandato a nome del titolare; se esiste già una comunicazione con lo stesso oggetto non si rimanda.
const AVVISO_PENDING = {
  titolo: 'Nuova sezione PENDING attiva',
  testo: `Da oggi in Gestione Receptionist → Produzione di UL → Pending trovate il pending della vostra sede: incassato meno eseguito, diviso per categoria, con i nomi dei pazienti.

Il calcolo lo fa l'app da sola ogni notte da AlfaDocs.

Cosa dovete fare voi, da subito:
1. Aprite ogni colonna del grafico e controllate i pazienti.
2. Per chi è già totalmente prodotto ma risulta ancora in pending, mettete la spunta «Escludi».
3. Gli esclusi vanno in «Esclusi, da chiudere sul gestionale»: sistemateli in AlfaDocs. Quando incassato ed eseguito tornano pari, spariscono da soli.

Il pending deve essere pulito e reale. Lo controlleremo insieme.` };
async function avvisoPending() {
  const { rows: gia } = await db.q('select 1 from messaggi where titolo = $1 limit 1', [AVVISO_PENDING.titolo]);
  if (gia.length) return;
  const store = require('../accessi/server').store;
  const { rows: [aut] } = await store.q(`select id, first_name, last_name from users where owner and status = 'active' order by created_at limit 1`);
  const { rows: ab } = await store.q(`select u.id from users u join user_apps a on a.user_id = u.id and a.app = 'produzione'
    where u.status = 'active' and not u.owner and u.figura in ('REC', 'RUL')`);
  const ok = new Set(ab.map(r => r.id));
  const dest = (await persone()).filter(p => ok.has(p.id) && p.id !== aut?.id);
  if (!aut || !dest.length) { console.log(`Comunicazioni: avviso Pending non mandato (${dest.length} REC/RUL abilitati)`); return; }
  const id = db.newId(), autNome = `${aut.first_name || ''} ${aut.last_name || ''}`.trim();
  const client = await db.pool.connect();
  try {
    await client.query('begin');
    await client.query(`insert into messaggi (id, titolo, testo, importante, conferma, autore_id, autore_nome, a_chi, gruppi, retroattiva, cc_gruppi)
      values ($1,$2,$3,true,true,$4,$5,$6,'[]',false,'[]')`, [id, AVVISO_PENDING.titolo, AVVISO_PENDING.testo, aut.id, autNome, 'REC e RUL abilitati a Produzione di UL']);
    for (const p of dest) await client.query(`insert into destinatari (messaggio_id, user_id, nome, figura, sedi) values ($1,$2,$3,$4,$5)`, [id, p.id, p.nome, p.figura, p.sedi.join(', ')]);
    await client.query('commit');
  } catch (e) { await client.query('rollback').catch(() => {}); throw e; } finally { client.release(); }
  const r = await invia(dest.map(p => p.id), { title: `❗ Nuova comunicazione: ${AVVISO_PENDING.titolo}`, body: `${corto(AVVISO_PENDING.testo)} — Conferma la lettura.`, url: `/?m=${id}`, tag: 'com-' + id });
  console.log(`Comunicazioni: «${AVVISO_PENDING.titolo}» inviata a ${dest.length} REC/RUL (${dest.map(p => p.nome).join(', ')}), notifica arrivata a ${r.size}`);
}
async function start() {
  await db.migrate();
  if (sso.enabled()) setTimeout(() => avvisoPending().catch(e => console.warn('Comunicazioni, avviso Pending:', e.message)), 90e3).unref();
  // retroattive: controllo un minuto dopo l'avvio e poi ogni 10 minuti (per chi è entrato o ha cambiato figura/sede)
  if (sso.enabled()) {
    const giro = () => allineaRetroattive(null, true).catch(e => console.warn('Comunicazioni retroattive:', e.message));
    setTimeout(giro, 60e3).unref(); setInterval(giro, 10 * 60e3).unref();
  }
}
module.exports = { app, start };
