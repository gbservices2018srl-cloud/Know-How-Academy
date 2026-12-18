// CRM Commerciale — server (stesso servizio delle altre app, all'indirizzo appgestione.it/crm/).
// Prende il posto del vecchio CRM su Google Sheets: i dati dei pazienti stanno solo nel database su Render (Europa).
// Micro app: Inserimento Preventivi, Richiami commerciali, Dashboard dati, Chiedi al CRM, Gestione lead (setter), Liste (solo amministratore).
// Permessi dal pannello Gestione accessi: Amministratore = tutte le sedi; Operatore/Commerciale = le sedi scelte.
// Dati personali (paziente, ambassador, anno di nascita, note): solo in Inserimento e Richiami, mai nei KPI, nell'AI o nei log.
const path = require('path');
const express = require('express');
const multer = require('multer');
const db = require('./lib/db');
const K = require('./lib/kpi');
const importa = require('./lib/importa');
const LD = require('./lib/lead');
const META = require('./lib/meta');
const RF = require('./lib/referral');
const accessi = require('../accessi/server');
const store = accessi.store;
const consumo = require('../lib/consumo');

const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use((req, res, next) => { res.set({ 'X-Frame-Options': 'DENY', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin' }); next(); });
// il corpo grezzo serve per controllare la firma di Meta sui lead in arrivo
app.use(express.json({ limit: '1mb', verify: (req, res, buf) => { if (req.originalUrl.includes('/api/meta/webhook')) req.rawBody = Buffer.from(buf); } }));
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 40 * 1024 * 1024, files: 1 } });

const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const bad = (res, code, msg) => res.status(code).json({ error: msg });
const fail = (status, msg) => Object.assign(new Error(msg), { status });
const str = (v, max = 200) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const isDate = s => /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(Date.parse(s + 'T00:00:00Z'));
const oggi = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Rome' }).format(new Date());
const PUB = path.join(__dirname, 'public');
const ESITI = ['A', 'S', 'R'];
// solo questo account può cancellare righe (Richiami commerciali e Gestione lead). Le righe cancellate restano in archivio.
const CANCELLA_EMAIL = (process.env.CRM_CANCELLA_EMAIL || 'marcotosmile@gmail.com').trim().toLowerCase();
// canali con un'informazione obbligatoria (oltre a REFERRAL → ambassador): CONVENZIONI → partner, EVENTO → nome dell'evento
const infoCanale = mk => /^CONVENZION[EI]$/.test(mk) ? { tipo: 'partner', msg: 'Canale CONVENZIONI: scrivi il nome del partner della convenzione.' }
  : /^EVENT[OI]$/.test(mk) ? { tipo: 'evento', msg: "Canale EVENTO: scrivi il nome dell'evento." } : null;

/* ---------- chi sta usando l'app ---------- */
const SEZ = { preventivi: 'crm_preventivi', richiami: 'crm_richiami', dashboard: 'crm_dashboard', chiedi: 'crm_chiedi', lead: 'crm_lead' };
let sediCache = null, sediT = 0;
async function tutteLeSedi() {
  if (!sediCache || Date.now() - sediT > 60000) {
    // Tertenia è esclusa dal CRM
    sediCache = (await store.listSedi()).filter(s => s.attiva !== false && !/tertenia/i.test(s.nome)).map(s => ({ id: s.id, nome: s.nome }));
    sediT = Date.now();
  }
  return sediCache;
}
// una sede salvata in Gestione accessi entra subito nel CRM
store.events.on('sedi', () => { sediCache = null; });
// setter (Liste → Setter): entrano in Gestione lead anche senza la micro app in Gestione accessi
let setCache = null, setT = 0;
async function setterList() {
  if (!setCache || Date.now() - setT > 60000) { setCache = (await db.q('select user_id, nome from setter where attivo order by nome')).rows; setT = Date.now(); }
  return setCache;
}
app.use(wrap(async (req, res, next) => {
  const c = await store.check(accessi.readCookie(req));
  if (!c) return next();
  const u = c.user, owner = !!u.owner;
  const spente = await store.appSpente();
  const lv = owner ? {} : await store.livelliOf(u.id);
  const tutte = await tutteLeSedi();
  const perm = {};
  for (const [s, k] of Object.entries(SEZ)) {
    const role = owner ? 'admin' : c.apps[k];
    if (!role) continue;
    if (role !== 'admin' && spente.has(k)) continue;
    if (role === 'admin') perm[s] = { admin: true, sedi: tutte };
    // il commerciale/operatore vede tutte le sedi; le sue (scelte in Gestione accessi) sono quelle principali, da cui parte
    else perm[s] = { admin: false, sedi: tutte, mie: (lv[k]?.enti || []).map(e => e.id).filter(id => tutte.some(x => x.id === id)) };
  }
  if (owner || c.apps.crm_liste === 'admin') perm.liste = { admin: true, sedi: tutte };
  // Gestione lead: chi ha la micro app in Gestione accessi, i setter scelti in Liste e gli amministratori del CRM
  if (perm.liste) perm.lead = { admin: true, sedi: tutte };
  else if (!perm.lead && (await setterList()).some(s => s.user_id === u.id)) perm.lead = { admin: false, sedi: tutte };
  const email = String(u.email || '').trim().toLowerCase();
  req.me = { id: u.id, nome: `${u.first_name || ''} ${u.last_name || ''}`.trim() || u.email, owner, perm, cancella: !!email && email === CANCELLA_EMAIL };
  next();
}));
const needUser = (req, res, next) => req.me ? next() : bad(res, 401, 'Accesso richiesto');
const need = s => (req, res, next) => req.me?.perm?.[s] ? next() : bad(res, 403, 'Non sei abilitato a questa sezione.');
const sediDi = (req, s) => req.me.perm[s]?.sedi || [];
const sedeOk = (req, s, id) => sediDi(req, s).find(x => x.id === id) || null;
app.use('/api', (req, res, next) => (['GET', 'HEAD', 'DELETE'].includes(req.method) || req.is('application/json') || req.is('multipart/form-data')) ? next() : bad(res, 415, 'Formato non valido'));

/* ---------- liste e impostazioni ---------- */
async function liste() {
  const { rows } = await db.q('select tipo, valore, canale, attivo from liste order by tipo, valore');
  const per = t => rows.filter(r => r.tipo === t);
  return { tipo_ov: per('tipo_ov'), marketing: per('marketing'), tipo_pdc: per('tipo_pdc') };
}
// marketing grezzo → canale della dashboard (se non è impostato in Liste: il nome con l'iniziale maiuscola)
async function canaleDi() {
  const { rows } = await db.q(`select valore, canale from liste where tipo = 'marketing' and canale <> ''`);
  const m = new Map(rows.map(r => [r.valore, r.canale]));
  return mk => m.get(mk) || null;
}
// Commerciale di una riga. Righe inserite nell'app: SEMPRE la persona scelta nel modulo (commerciale_id), mai collegamenti o regole del vecchio foglio.
// Righe del vecchio foglio: il nome scritto, con i collegamenti di Liste.
async function commercialeDi() {
  const al = await aliasComm();
  const { rows } = await store.q('select id, first_name, last_name, email from users');
  const nomi = new Map(rows.map(u => [u.id, nomeDi(u).toUpperCase()]));
  return r => (r.origine === 'app' && r.commerciale_id && nomi.get(r.commerciale_id)) || (r.origine === 'app' ? r.commerciale : al(r.commerciale, r.sede_id));
}
// nomi del vecchio foglio collegati a una persona (Liste): così nei KPI e nei filtri la stessa persona è una riga sola.
// Il collegamento di una sede vince su quello generale: "LUCA" a Cabras è Luca Annunziata, anche se altrove "LUCA" è un'altra persona.
async function aliasComm() {
  const { rows } = await db.q('select nome, user_nome from alias_commerciali');
  const { rows: rs } = await db.q(`select nome, sede_id, user_nome from alias_commerciali_sede where user_nome <> ''`);
  const m = new Map(rows.map(r => [r.nome, r.user_nome])), ms = new Map(rs.map(r => [r.sede_id + '|' + r.nome, r.user_nome]));
  return (c, sedeId) => { const k = String(c || '').trim().toUpperCase(); return (sedeId && ms.get(sedeId + '|' + k)) || m.get(k) || c; };
}
const imp = async k => (await db.q('select v from impostazioni where k = $1', [k])).rows[0]?.v ?? null;
const impSet = (k, v) => db.q('insert into impostazioni (k, v) values ($1,$2) on conflict (k) do update set v = excluded.v', [k, JSON.stringify(v)]);

/* ---------- stato ---------- */
app.get('/api/stato', needUser, wrap(async (req, res) => {
  const p = req.me.perm;
  const anni = (await db.q('select distinct anno from preventivi order by anno desc')).rows.map(r => r.anno);
  res.json({ me: { id: req.me.id, nome: req.me.nome }, perm: p, liste: await liste(), oggi: oggi(), home: accessi.publicUrl(), cancella: req.me.cancella,
    anni: anni.length ? anni : [Number(oggi().slice(0, 4))], ai: !!process.env.ANTHROPIC_API_KEY });
}));

/* ============ INSERIMENTO PREVENTIVI ============ */
const COMMERCIALI = ['RAP', 'RUL'];
const nomeDi = u => `${u.first_name || ''} ${u.last_name || ''}`.trim();
// commerciali (RAP, RUL) e medici della sede, dall'anagrafica di Gestione accessi
// sedi scelte nel CRM (Liste → Commerciali e medici per sede): se non scelte valgono quelle di Gestione accessi
async function sediCrm() {
  const { rows } = await db.q('select user_id, sedi from persone_sedi where sedi is not null');
  return new Map(rows.map(r => [r.user_id, r.sedi]));
}
app.get('/api/persone', needUser, wrap(async (req, res) => {
  const sid = str(req.query.sede, 60), sede = sedeOk(req, 'preventivi', sid) || sedeOk(req, 'richiami', sid); if (!sede) return bad(res, 403, 'Sede non tua.');
  const { rows } = await store.q(`select id, first_name, last_name, figura, sedi from users where status = 'active' and not owner and figura = any($1) order by last_name, first_name`,
    [[...COMMERCIALI, 'Medico']]);
  const sc = await sediCrm();
  const inSede = u => { const ss = sc.get(u.id) || u.sedi; return Array.isArray(ss) && ss.includes(sede.id); };
  const forma = u => ({ id: u.id, nome: nomeDi(u), figura: u.figura });
  const comm = rows.filter(u => COMMERCIALI.includes(u.figura));
  const med = rows.filter(u => u.figura === 'Medico');
  const commSede = comm.filter(inSede), medSede = med.filter(inSede);
  res.json({ commerciali: (commSede.length ? commSede : comm).map(forma), commercialiTutti: !commSede.length,
    medici: (medSede.length ? medSede : med).map(forma), mediciTutti: !medSede.length });
}));

app.post('/api/preventivi', needUser, need('preventivi'), wrap(async (req, res) => {
  const b = req.body || {};
  const sede = sedeOk(req, 'preventivi', str(b.sede, 60)); if (!sede) return bad(res, 400, 'Scegli la sede.');
  const data = str(b.data, 10); if (!isDate(data)) return bad(res, 400, 'Scrivi la data.');
  const paziente = str(b.paziente, 120).toUpperCase(); if (paziente.length < 3) return bad(res, 400, 'Scrivi cognome e nome del paziente.');
  const an = parseInt(b.annoNascita, 10), annoOra = Number(oggi().slice(0, 4));
  if (!(an >= 1910 && an <= annoOra)) return bad(res, 400, "Scrivi l'anno di nascita (4 cifre, es. 1985).");
  const L = await liste();
  const tipo = str(b.tipoOv, 60).toUpperCase(); if (!L.tipo_ov.some(x => x.valore === tipo)) return bad(res, 400, 'Scegli il tipo di opportunità.');
  const mk = str(b.marketing, 80).toUpperCase(); if (!L.marketing.some(x => x.valore === mk)) return bad(res, 400, 'Scegli il canale marketing.');
  const num = v => { const n = Number(String(v ?? '').replace(',', '.')); return isFinite(n) && n >= 0 && String(v ?? '').trim() !== '' ? Math.round(n * 100) / 100 : null; };
  const pdc = num(b.pdc); if (pdc == null) return bad(res, 400, 'Scrivi il € del piano di cura (anche 0).');
  const pagato = num(b.pagato); if (pagato == null) return bad(res, 400, "Scrivi l'importo pagato (anche 0).");
  const tipoPdc = (L.tipo_pdc.find(x => x.attivo && x.valore === str(b.tipoPdc, 80).toUpperCase()) || {}).valore;
  if (!tipoPdc) return bad(res, 400, "Scegli il tipo di piano di cura dall'elenco.");
  const esito = str(b.esito, 1).toUpperCase(); if (!ESITI.includes(esito)) return bad(res, 400, "Scegli l'esito.");
  const ambassador = str(b.ambassador, 120).toUpperCase();
  // canale REFERRAL: serve il nome del paziente che lo ha mandato
  if (/REFERRAL/i.test(mk) && ambassador.length < 3) return bad(res, 400, 'Canale REFERRAL: scrivi il paziente che lo ha mandato (ambassador).');
  // canali CONVENZIONI / EVENTO: serve il nome del partner o dell'evento
  const ic = infoCanale(mk), canaleInfo = ic ? str(b.canaleInfo, 120).toUpperCase() : '';
  if (ic && canaleInfo.length < 2) return bad(res, 400, ic.msg);
  const note = String(b.note ?? '').trim().slice(0, 4000); if (note.length < 50) return bad(res, 400, `Note troppo brevi: minimo 50 caratteri (${note.length} scritti).`);
  const ids = [str(b.commerciale, 60), ...(Array.isArray(b.medici) ? b.medici : []).map(x => str(x, 60))].filter(Boolean);
  const { rows: us } = await store.q(`select id, first_name, last_name, figura from users where id = any($1) and status = 'active'`, [ids]);
  const comm = us.find(u => u.id === str(b.commerciale, 60) && COMMERCIALI.includes(u.figura)); if (!comm) return bad(res, 400, 'Scegli il commerciale.');
  const meds = [...new Set((Array.isArray(b.medici) ? b.medici : []).map(x => str(x, 60)))].map(id => us.find(u => u.id === id && u.figura === 'Medico')).filter(Boolean).slice(0, 4);
  if (!meds.length) return bad(res, 400, 'Scegli il medico che ha fatto la visita.');
  const id = db.newId();
  // medico come nel vecchio CRM: cognomi in maiuscolo, più medici separati da "/"
  await db.q(`insert into preventivi (id, sede_id, sede_nome, data, anno, mese, paziente, tipo_ov, marketing, pdc, esito, pagato, anno_nascita, tipo_pdc, note,
      commerciale_id, commerciale, medici_ids, medico, origine, creato_da, aggiornato_da, ambassador, canale_info)
    values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,'app',$20,$20,$21,$22)`,
    [id, sede.id, sede.nome, data, Number(data.slice(0, 4)), Number(data.slice(5, 7)), paziente, tipo, mk, pdc, esito, pagato, an, tipoPdc, note,
      comm.id, nomeDi(comm).toUpperCase(), JSON.stringify(meds.map(m => m.id)), meds.map(m => String(m.last_name || m.first_name).toUpperCase()).join(' / '), req.me.id, ambassador, canaleInfo]);
  // classifiche: festoni e lode al commerciale, notifica ai medici
  const festa = esito === 'A' ? await require('../classifiche/lib/core').preventivoAccettato({ anno: Number(data.slice(0, 4)), mese: Number(data.slice(5, 7)), pdc, paziente, tipo_pdc: tipoPdc, data, sede_nome: sede.nome,
    commerciale_id: comm.id, medici_ids: meds.map(m => m.id) }, req.me.id) : null;
  res.json({ ok: true, id, festa });
}));

/* ============ RICHIAMI COMMERCIALI ============ */
app.get('/api/richiami', needUser, need('richiami'), wrap(async (req, res) => {
  const sedi = sediDi(req, 'richiami').map(s => s.id);
  const anno = parseInt(req.query.anno, 10) || Number(oggi().slice(0, 4));
  const { rows } = await db.q(`select id, sede_id, sede_nome, to_char(data, 'YYYY-MM-DD') as data, anno, mese, paziente, ambassador, canale_info, tipo_ov, marketing, pdc::float, esito,
      pagato::float, anno_nascita, tipo_pdc, note, commerciale, commerciale_id, origine, medico, aggiornato_il
    from preventivi where sede_id = any($1) and anno = $2 order by data desc nulls last, creato_il desc`, [sedi, anno]);
  const annoOra = Number(oggi().slice(0, 4)), cd = await commercialeDi();
  res.set('Cache-Control', 'no-store');
  res.json({ righe: rows.map(r => ({ ...r, commerciale: cd(r), commerciale_id: undefined, eta: r.anno_nascita ? annoOra - r.anno_nascita : null, anno_nascita: undefined })) });
}));
// Richiami: ogni campo della riga si può modificare. Ogni cambio finisce nello storico (chi, campo, prima, dopo).
app.patch('/api/richiami/:id', needUser, need('richiami'), wrap(async (req, res) => {
  const id = str(req.params.id, 60), b = req.body || {};
  const { rows: [r] } = await db.q(`select id, sede_id, sede_nome, to_char(data, 'YYYY-MM-DD') as data, paziente, ambassador, canale_info, anno_nascita, tipo_ov, marketing, pdc::float, pagato::float,
      tipo_pdc, esito, note, commerciale_id, commerciale, medici_ids, medico from preventivi where id = $1`, [id]);
  if (!r || !sedeOk(req, 'richiami', r.sede_id)) return bad(res, 404, 'Preventivo non trovato.');
  const set = {};
  // accetta 3000,50 · 3.000,50 · 3000.50
  const num = v => { let t = String(v ?? '').replace(/\s|€/g, ''); if (t.includes(',')) t = t.replace(/\./g, '').replace(',', '.'); else if (/^\d{1,3}(\.\d{3})+$/.test(t)) t = t.replace(/\./g, '');
    const n = Number(t); return isFinite(n) && n >= 0 && t !== '' ? Math.round(n * 100) / 100 : null; };
  const L = await liste();
  // nelle liste vale anche il valore che la riga ha già (es. una voce poi disattivata o del vecchio foglio)
  const daLista = (v, lista, attuale, msg) => { const x = str(v, 80).toUpperCase(); if (x === attuale || lista.some(y => y.valore === x && y.attivo !== false)) return x; throw Object.assign(new Error(msg), { status: 400 }); };
  try {
    if (b.esito !== undefined) { const e = str(b.esito, 1).toUpperCase(); if (!ESITI.includes(e)) return bad(res, 400, 'Esito non valido.'); set.esito = e; }
    if (b.note !== undefined) set.note = String(b.note ?? '').trim().slice(0, 4000);
    if (b.paziente !== undefined) { const v = str(b.paziente, 120).toUpperCase(); if (v.length < 3) return bad(res, 400, 'Scrivi cognome e nome del paziente.'); set.paziente = v; }
    if (b.ambassador !== undefined) set.ambassador = str(b.ambassador, 120).toUpperCase();
    if (b.canaleInfo !== undefined) set.canale_info = str(b.canaleInfo, 120).toUpperCase();
    if (b.data !== undefined) { const v = str(b.data, 10); if (!isDate(v)) return bad(res, 400, 'Data non valida.'); set.data = v; }
    if (b.annoNascita !== undefined) { const an = String(b.annoNascita ?? '').trim() === '' ? null : parseInt(b.annoNascita, 10);
      if (an != null && !(an >= 1910 && an <= Number(oggi().slice(0, 4)))) return bad(res, 400, "Anno di nascita non valido (4 cifre, es. 1985)."); set.anno_nascita = an; }
    if (b.tipoOv !== undefined) set.tipo_ov = daLista(b.tipoOv, L.tipo_ov, r.tipo_ov, 'Scegli il tipo di opportunità.');
    if (b.marketing !== undefined) set.marketing = daLista(b.marketing, L.marketing, r.marketing, 'Scegli il canale marketing.');
    if (b.tipoPdc !== undefined) set.tipo_pdc = daLista(b.tipoPdc, L.tipo_pdc, r.tipo_pdc, 'Scegli il tipo di piano di cura.');
    if (b.pdc !== undefined) { const v = num(b.pdc); if (v == null) return bad(res, 400, 'Scrivi il € del piano di cura (anche 0).'); set.pdc = v; }
    if (b.pagato !== undefined) { const v = num(b.pagato); if (v == null) return bad(res, 400, "Scrivi l'importo pagato (anche 0)."); set.pagato = v; }
  } catch (e) { return bad(res, e.status || 400, e.message); }
  if (b.sede !== undefined && str(b.sede, 60) !== r.sede_id) {
    const sd = sedeOk(req, 'richiami', str(b.sede, 60)); if (!sd) return bad(res, 400, 'Sede non tua.');
    set.sede_id = sd.id; set.sede_nome = sd.nome;
  }
  // commerciale e medico: una persona dell'anagrafica (RAP/RUL, Medico); '' = lascia quello che c'è
  if (b.commerciale) {
    const { rows: [u] } = await store.q(`select id, first_name, last_name, figura from users where id = $1`, [str(b.commerciale, 60)]);
    if (!u || !COMMERCIALI.includes(u.figura)) return bad(res, 400, 'Scegli il commerciale.');
    set.commerciale_id = u.id; set.commerciale = nomeDi(u).toUpperCase();
  }
  if (Array.isArray(b.medici) && b.medici.length) {
    const ids = [...new Set(b.medici.map(x => str(x, 60)))].slice(0, 4);
    const { rows: us } = await store.q(`select id, first_name, last_name, figura from users where id = any($1)`, [ids]);
    const meds = ids.map(i => us.find(u => u.id === i && u.figura === 'Medico')).filter(Boolean);
    if (!meds.length) return bad(res, 400, 'Scegli il medico.');
    set.medici_ids = JSON.stringify(meds.map(m => m.id)); set.medico = meds.map(m => String(m.last_name || m.first_name).toUpperCase()).join(' / ');
  }
  // canale REFERRAL: l'ambassador non può restare vuoto
  { const mkF = set.marketing ?? r.marketing, amF = set.ambassador ?? r.ambassador ?? '';
    if (/REFERRAL/i.test(mkF || '') && String(amF).trim().length < 3) return bad(res, 400, 'Canale REFERRAL: scrivi il paziente che lo ha mandato (ambassador).');
    // canali CONVENZIONI / EVENTO: il nome del partner / dell'evento non può restare vuoto
    const ic = infoCanale(mkF || ''), ciF = set.canale_info ?? r.canale_info ?? '';
    if (ic && String(ciF).trim().length < 2) return bad(res, 400, ic.msg); }
  const uguale = (k) => k === 'medici_ids' ? set[k] === JSON.stringify(r[k] || []) : set[k] === r[k];
  const campi = Object.keys(set).filter(k => !uguale(k));
  if (!campi.length) return res.json({ ok: true });
  if (campi.includes('data')) { set.anno = Number(set.data.slice(0, 4)); set.mese = Number(set.data.slice(5, 7)); }
  const tutti = [...campi, ...(campi.includes('data') ? ['anno', 'mese'] : [])];
  for (const k of campi) if (!['sede_id', 'commerciale_id', 'medici_ids'].includes(k))
    await db.q('insert into storico (preventivo_id, chi, campo, prima, dopo) values ($1,$2,$3,$4,$5)', [id, req.me.nome, k, r[k] == null ? null : String(r[k]), set[k] == null ? null : String(set[k])]);
  await db.q(`update preventivi set ${tutti.map((k, i) => `${k} = $${i + 2}`).join(', ')}, aggiornato_da = $${tutti.length + 2}, aggiornato_il = now() where id = $1`,
    [id, ...tutti.map(k => set[k]), req.me.id]);
  // classifiche: esito diventato A → festoni e lode al commerciale, notifica ai medici
  let festa = null;
  if (set.esito === 'A' && r.esito !== 'A') {
    const dt = set.data || r.data, v = k => set[k] !== undefined ? set[k] : r[k];
    festa = await require('../classifiche/lib/core').preventivoAccettato({ anno: Number(String(dt).slice(0, 4)), mese: Number(String(dt).slice(5, 7)), pdc: v('pdc'), paziente: v('paziente'), tipo_pdc: v('tipo_pdc'), data: dt, sede_nome: v('sede_nome'),
      commerciale_id: v('commerciale_id'), medici_ids: set.medici_ids ? JSON.parse(set.medici_ids) : (r.medici_ids || []) }, req.me.id);
  }
  res.json({ ok: true, festa });
}));

// Cancellazione di una riga: solo l'account di Marco (CANCELLA_EMAIL). La riga intera resta in preventivi_cancellati.
app.delete('/api/richiami/:id', needUser, need('richiami'), wrap(async (req, res) => {
  if (!req.me.cancella) return bad(res, 403, 'Solo Marco può cancellare le righe dei Richiami.');
  const id = str(req.params.id, 60);
  const client = await db.pool.connect();
  try {
    await client.query('begin');
    const { rows: [r] } = await client.query('select to_jsonb(p) as dati, sede_id from preventivi p where id = $1 for update', [id]);
    if (!r || !sedeOk(req, 'richiami', r.sede_id)) { await client.query('rollback'); return bad(res, 404, 'Preventivo non trovato.'); }
    await client.query(`insert into preventivi_cancellati (id, dati, cancellato_da) values ($1,$2,$3) on conflict (id) do update set dati = excluded.dati, cancellato_da = excluded.cancellato_da, cancellato_il = now()`, [id, r.dati, req.me.nome]);
    await client.query(`insert into storico (preventivo_id, chi, campo, prima, dopo) values ($1,$2,'cancellato',null,null)`, [id, req.me.nome]);
    await client.query('delete from preventivi where id = $1', [id]);
    await client.query('commit');
  } catch (e) { await client.query('rollback').catch(() => {}); throw e; } finally { client.release(); }
  res.json({ ok: true });
}));

/* ============ DATI PER KPI (senza dati personali) ============ */
async function datiKpi(sediIds, anno) {
  const { rows } = await db.q(`select sede_id, sede_nome, to_char(data, 'YYYY-MM-DD') as data, anno, mese, tipo_ov, marketing, canale_info, pdc::float, esito, pagato::float, tipo_pdc, commerciale, commerciale_id, origine, medico, medici_ids
    from preventivi where sede_id = any($1) ${anno ? 'and anno = $2' : ''}`, anno ? [sediIds, anno] : [sediIds]);
  const al = await aliasComm(), cd = await commercialeDi();
  for (const r of rows) r.commerciale = cd(r);
  return K.dataset(rows, await canaleDi(), al, await nomiMedici());
}
// medici registrati nell'app (anagrafica, figura Medico, anche non più attivi) con le sedi del CRM (Liste) o di Gestione accessi.
// Nome in classifica = Cognome; Cognome Nome se il cognome è di più medici.
async function nomiMedici() {
  const { rows } = await store.q(`select id, first_name, last_name, sedi from users where figura = 'Medico'`);
  const sc = await sediCrm();
  const cog = u => String(u.last_name || u.first_name || '').trim().replace(/\s+/g, ' ');
  const conta = new Map(); for (const u of rows) { const k = cog(u).toUpperCase(); conta.set(k, (conta.get(k) || 0) + 1); }
  const nome = u => K.titolo(conta.get(cog(u).toUpperCase()) > 1 ? `${cog(u)} ${String(u.first_name || '').trim()}` : cog(u));
  const perId = new Map(rows.map(u => [u.id, nome(u)]));
  return { medId: id => perId.get(id) || null,
    reg: rows.map(u => ({ id: u.id, nome: String(u.first_name || ''), cognome: cog(u), sedi: sc.get(u.id) || (Array.isArray(u.sedi) ? u.sedi : []) })) };
}
// Righe del vecchio foglio senza medico collegato: si cerca nel testo "Medico" un medico registrato e, se c'è, si salva sulla riga
// (medici_ids e il cognome nella colonna, come per le righe dell'app). Ogni cambio va nello storico. Gira a ogni avvio:
// un medico registrato dopo viene collegato alle sue righe. Le righe senza corrispondenza restano com'erano e non contano come medico.
async function assegnaMedici() {
  const M = await nomiMedici();
  if (!M.reg.length) return 0;
  const { rows } = await db.q(`select id, sede_id, medico from preventivi where origine = 'import' and medico <> '' and medici_ids = '[]'::jsonb`);
  let n = 0;
  for (const r of rows) {
    const { ids } = K.trovaMedici(r.medico, r.sede_id, M.reg);
    if (!ids.length) continue;
    const testo = ids.map(id => M.reg.find(d => d.id === id).cognome.toUpperCase()).join(' / ');
    await db.q(`insert into storico (preventivo_id, chi, campo, prima, dopo) values ($1, 'Assegnazione medici registrati', 'medico', $2, $3)`, [r.id, r.medico, testo]);
    await db.q(`update preventivi set medici_ids = $2, medico = $3, aggiornato_il = now() where id = $1`, [r.id, JSON.stringify(ids), testo]);
    n++;
  }
  return n;
}

/* ---------- Gestione finanziaria: tassi di finanziamento verso pazienti (consuntivo, da inizio anno a oggi) ---------- */
const FIN_URL = () => (process.env.FINANZA_URL || 'https://finanza.appgestione.it').replace(/\/$/, '');
const finCache = new Map();
async function finanza(p) {
  const key = process.env.SSO_API_KEY; if (!key) throw new Error('Collegamento con Gestione finanziaria non configurato.');
  const c = finCache.get(p); if (c && Date.now() - c.t < 5 * 60e3) return c.v;
  const r = await fetch(FIN_URL() + p, { headers: { Authorization: 'Bearer ' + key }, signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error('Gestione finanziaria non risponde (' + r.status + ').');
  const v = await r.json(); finCache.set(p, { t: Date.now(), v }); if (finCache.size > 50) finCache.clear();
  return v;
}
// azienda di Gestione finanziaria: quella scelta in Liste, altrimenti l'unica che si chiama "To Smile"
async function aziendaFin() {
  const scelta = await imp('fin_azienda'); if (scelta) return scelta;
  const az = (await finanza('/api/_appgestione/aziende')).aziende || [];
  const ts = az.filter(a => /to\s*smile/i.test(a.nome));
  return ts.length === 1 ? ts[0].id : null;
}
async function finanziamenti(sedi, anno) {
  const az = await aziendaFin();
  if (!az) return { errore: 'Scegli l’azienda di Gestione finanziaria in Liste.' };
  const d = await finanza(`/api/_appgestione/consuntivo?azienda=${encodeURIComponent(az)}&anno=${anno}&mese=1`);
  if (d.annoNelGestionale !== anno) return { errore: `In Gestione finanziaria il consuntivo aperto è del ${d.annoNelGestionale || '—'}, non del ${anno}.` };
  if (!d.voceFinanziamenti) return { errore: 'In Gestione finanziaria manca la voce «Tassi finanziamento verso pazienti».' };
  const [ya, ma] = oggi().split('-').map(Number);
  const fino = anno < ya ? 12 : ma; // da gennaio al mese in corso
  const finLib = require('../lib/finanza');
  const somma = (a, n) => (a || []).slice(0, n).reduce((x, y) => x + (Number(y) || 0), 0);
  const righe = sedi.map(s => {
    const f = finLib.trova(d.sedi, s.nome);
    if (!f) return { sede: s.nome, trovata: false };
    const tassi = somma(f.finanziamentiMesi, fino), fatt = somma(f.fatturatoMesi, fino);
    return { sede: s.nome, trovata: true, tassi, fatturato: fatt, incidenza: fatt > 0 ? tassi / fatt : null };
  });
  const tot = righe.filter(r => r.trovata).reduce((a, r) => ({ tassi: a.tassi + r.tassi, fatturato: a.fatturato + r.fatturato }), { tassi: 0, fatturato: 0 });
  return { azienda: d.azienda, fino, righe, totale: { ...tot, incidenza: tot.fatturato > 0 ? tot.tassi / tot.fatturato : null } };
}

/* ============ DASHBOARD DATI ============ */
app.get('/api/dashboard', needUser, need('dashboard'), wrap(async (req, res) => {
  const sedi = sediDi(req, 'dashboard');
  const anno = parseInt(req.query.anno, 10) || Number(oggi().slice(0, 4));
  const ds = await datiKpi(sedi.map(s => s.id), anno);
  let fin; try { fin = await finanziamenti(sedi, anno); } catch (e) { fin = { errore: /fetch failed|aborted|timeout/i.test(e.message) ? 'Gestione finanziaria non raggiungibile in questo momento: riprova tra poco.' : e.message }; }
  res.set('Cache-Control', 'no-store');
  res.json({ anno, sedi: sedi.map(s => s.nome), ...K.dashboard(ds), finanziamenti: fin });
}));

// Classifiche ambassador (REFERRAL) e partner (CONVENZIONI), ricostruite anche a ritroso (canale e note del vecchio foglio).
// Al browser vanno i gruppi (nomi uniti) e righe senza il nome del paziente (solo un numero per contare i pazienti diversi).
// Gli ambassador sono pazienti: si vedono solo per le sedi in cui chi guarda ha i Richiami (dove vede già i nomi). Mai nell'AI o nei log.
app.get('/api/dashboard/referral', needUser, need('dashboard'), wrap(async (req, res) => {
  const sedi = sediDi(req, 'dashboard'), anno = parseInt(req.query.anno, 10) || Number(oggi().slice(0, 4));
  const sediAmb = new Set((req.me.perm.richiami ? sediDi(req, 'richiami') : []).map(x => x.id));
  const { rows } = await db.q(`select sede_id, sede_nome, mese, paziente, ambassador, canale_info, marketing, note, tipo_ov, pdc::float, esito, pagato::float
    from preventivi where sede_id = any($1) and anno = $2`, [sedi.map(x => x.id), anno]);
  const att = rows.map(r => ({ r, ...RF.attribuisci(r) }));
  const conta = (k, ok) => { const m = new Map(); for (const a of att) if (a[k]?.nome && ok(a)) m.set(a[k].nome, (m.get(a[k].nome) || 0) + 1); return m; };
  const okAmb = a => sediAmb.has(a.r.sede_id);
  const GA = RF.raggruppa(conta('ambassador', okAmb)), GP = RF.raggruppa(conta('partner', () => true), RF.VUOTE_P);
  // pazienti diversi: un numero per nome (il nome resta qui)
  const pid = new Map(), idDi = p => { const k = RF.pulisci(p, RF.VUOTE).split(' ').sort().join(' '); if (!pid.has(k)) pid.set(k, pid.size + 1); return pid.get(k); };
  const righe = [];
  for (const a of att) {
    const r = a.r, dil = String(r.tipo_ov || '').toUpperCase() === K.DILAZ, acc = r.esito === 'A';
    const base = { sede: r.sede_nome, mese: r.mese, paz: idDi(r.paziente), dil: dil ? 1 : 0, acc: acc ? 1 : 0, pdc: dil ? 0 : r.pdc || 0, pag: acc || dil ? r.pagato || 0 : 0 };
    if (a.ambassador && okAmb(a)) righe.push({ t: 'a', g: a.ambassador.nome ? GA.di(a.ambassador.nome)?.id || 0 : 0, f: a.ambassador.fonte, ...base });
    if (a.partner) righe.push({ t: 'p', g: a.partner.nome ? GP.di(a.partner.nome)?.id || 0 : 0, f: a.partner.fonte, ...base });
  }
  // l'ambassador è già nostro paziente? (il suo nome tra i pazienti del CRM, in qualsiasi anno, nelle sedi che vede)
  if (GA.gruppi.length) {
    const { rows: pz } = await db.q(`select distinct paziente from preventivi where sede_id = any($1)`, [[...sediAmb]]);
    const idx = new Map();
    for (const p of pz) { const w = new Set(RF.pulisci(p.paziente, RF.VUOTE).split(' ').filter(Boolean)); for (const x of w) { if (!idx.has(x)) idx.set(x, []); idx.get(x).push(w); } }
    for (const g of GA.gruppi) {
      g.in_crm = g.varianti.some(v => { const w = RF.pulisci(v.nome, RF.VUOTE).split(' ').filter(Boolean); if (w.length < 2) return false;
        return (idx.get(w.sort((a, b) => (idx.get(a)?.length || 0) - (idx.get(b)?.length || 0))[0]) || []).some(s => w.every(x => s.has(x))); });
    }
  }
  res.set('Cache-Control', 'no-store');
  res.json({ anno, ambassador: req.me.perm.richiami ? GA.gruppi : null, partner: GP.gruppi, righe });
}));

/* ============ CHIEDI AL CRM ============ */
const regole = (sedi, quando) => `Sei l'analista commerciale di To Smile, una rete di studi dentistici in Sardegna (studi visibili a chi chiede: ${sedi.join(', ')}). Rispondi in italiano, in modo chiaro e conciso, a chi gestisce le vendite.

Oggi è ${new Date().toLocaleDateString('it-IT', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Europe/Rome' })}. I dati sono quelli del CRM Commerciale letti alle ${quando}. Il mese in corso è parziale.

Hai tre strumenti sui dati: schema, aggregate, rows. Ogni numero che scrivi deve venire da una chiamata a questi strumenti: non stimare e non inventare. Se servono valori esatti (nomi, canali, tipologie) chiama prima schema. Se la domanda non dice l'anno, usa l'anno in corso.

Regole dei KPI, uguali alla Dashboard dati:
- Preventivi presentati = numero di righe; accettati = esito A; % accettazione = accettati ÷ presentati.
- Incassato = pagato dei preventivi accettati; ticket medio = incassato ÷ accettati.
- Valore accettato = somma dei piani di cura accettati (pdc_accettato).
- I pagamenti dilazionati non entrano nei KPI; fatturato totale = incassato + dilazionati.
- Per studi, venditori, canali e tipologie usa il dataset "preventivi". Per i medici usa "medici" (dati da settembre 2026; una visita condivisa conta per ognuno). Usa "opportunita" solo per dettagli che gli altri non hanno (date, esiti S e R, tipo di cura, venditore grezzo).
- "Escludi preventivi sotto 200 €" = filtro pdc ≥ 200: applicalo solo se richiesto.
- Trimestri: Q1 gen-mar, Q2 apr-giu, Q3 lug-set, Q4 ott-dic.

Formato: comincia con la risposta in una o due frasi, poi una tabella Markdown se ci sono più righe da confrontare, poi al massimo 2-3 osservazioni utili. Euro senza decimali con il punto delle migliaia (es. 12.450 €), percentuali con un decimale (es. 41,3%). Indica in una riga finale quali filtri hai usato se non è ovvio. Segnala quando un numero è basato su pochi preventivi (meno di 10). Nei dati non ci sono nomi di pazienti: non nominarli mai.`;
const REGOLE_LEAD = `

Gestione lead (dataset «chiamate» e «lead»):
- Domande su chiamate, esiti, setter, risposte, orari migliori per chiamare → «chiamate» (una riga = una chiamata; le chiamate si registrano dal 2 dicembre 2026). % risposta = risposto ÷ chiamate.
- Domande sui lead, sugli appuntamenti, sui presentati, sui disdetti, sull'incassato dei lead, sui canali che portano lead migliori → «lead» (una riga = un lead). Appuntamenti = appuntamento=1 (compresi i disdetti); non presentati = visita «disdetto» o «non_trovato».
- Domande su cosa dicono i lead (obiezioni, motivi del no, richieste) → leggi le note con rows su «lead» (filtra per esito, canale, setter o periodo; al massimo 200 righe) e riassumi i temi ricorrenti con quante volte compaiono. Non riportare frasi che possano far riconoscere una persona.
- Il lead è un codice anonimo (L12): non è un nome e non va presentato come tale. Nelle note nomi, telefoni ed email sono già tolti ([lead], [nome], [numero]).`;
app.post('/api/chiedi', needUser, need('chiedi'), wrap(async (req, res) => {
  const turni = (Array.isArray(req.body.messaggi) ? req.body.messaggi : []).slice(-12)
    .map(m => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: String(m.content || '').slice(0, 6000) })).filter(m => m.content);
  while (turni.length && turni[0].role !== 'user') turni.shift();
  if (!turni.length || turni[turni.length - 1].role !== 'user') return bad(res, 400, 'Scrivi una domanda.');
  const sedi = sediDi(req, 'chiedi');
  const DATA = await datiKpi(sedi.map(s => s.id), null);
  // chiamate e lead (Gestione lead) solo per chi ha la sezione
  const conLead = !!req.me.perm.lead;
  if (conLead) Object.assign(DATA, await datiLeadAI());
  const quando = new Date().toLocaleTimeString('it-IT', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Rome' });
  try {
    const r = await consumo.chiediConStrumenti('crm_chiedi', regole(sedi.map(s => s.nome), quando) + (conLead ? REGOLE_LEAD : ''), turni, K.strumenti(DATA), 4000);
    res.json({ testo: r.text, troncato: r.troncato, conLead, passi: r.passi.map(p => p.nome === 'aggregate' ? `calcolo su ${p.input.dataset}${(p.input.group_by || []).length ? ' per ' + p.input.group_by.join(', ') : ''}` : p.nome === 'rows' ? `righe di ${p.input.dataset}` : 'struttura dei dati') });
  } catch (e) { if (e.status) return bad(res, e.status, e.message); throw e; }
}));

/* ============ LISTE (solo amministratore) ============ */
app.get('/api/liste', needUser, need('liste'), wrap(async (req, res) => {
  const { rows } = await db.q(`select tipo, valore, count(*)::int as n from (
      select 'tipo_ov' as tipo, tipo_ov as valore from preventivi union all select 'marketing', marketing from preventivi union all select 'tipo_pdc', tipo_pdc from preventivi) x
    where valore <> '' group by 1, 2`);
  const usi = Object.fromEntries(rows.map(r => [r.tipo + '|' + r.valore, r.n]));
  const imps = (await db.q('select file, righe, riepilogo, fatto_da, fatto_il from importazioni order by fatto_il desc limit 5')).rows;
  const tot = (await db.q(`select origine, count(*)::int as n from preventivi group by 1`)).rows;
  let aziende = [], finErr = null; try { aziende = (await finanza('/api/_appgestione/aziende')).aziende || []; } catch (e) { finErr = e.message; }
  // commerciali scritti a mano nel vecchio foglio (righe importate) e persone a cui collegarli
  const { rows: grezzi } = await db.q(`select commerciale as nome, count(*)::int as n from preventivi where origine = 'import' and commerciale <> '' group by 1 order by 2 desc`);
  const { rows: alias } = await db.q('select nome, user_id from alias_commerciali');
  const { rows: pers } = await store.q(`select id, first_name, last_name, figura from users where status = 'active' and not owner and coalesce(figura, '') <> 'Medico' order by (figura in ('RAP', 'RUL')) desc, last_name, first_name`);
  // controllo venditori: per sede, i nomi scritti nei preventivi, la persona a cui vanno e la classifica dell'anno che ne esce
  const { rows: commSede } = await db.q(`select sede_id, sede_nome, commerciale as nome, origine, count(*)::int as n from preventivi where commerciale <> '' group by 1, 2, 3, 4 order by 2, 5 desc`);
  const al = await aliasComm();
  const { rows: aliasSede } = await db.q('select nome, sede_id, user_id, user_nome from alias_commerciali_sede');
  const annoOra = Number(oggi().slice(0, 4));
  const vend = new Map();
  for (const r of (await datiKpi(sediDi(req, 'liste').map(x => x.id), annoOra)).preventivi) { const k = r.sede + '|' + r.venditore; vend.set(k, (vend.get(k) || 0) + 1); }
  res.json({ liste: await liste(), usi, importazioni: imps, commGrezzi: grezzi, alias: Object.fromEntries(alias.map(a => [a.nome, a.user_id])),
    commSede: commSede.map(r => ({ ...r, risulta: r.origine === 'app' ? r.nome : al(r.nome, r.sede_id), sedeAlias: aliasSede.find(a => a.sede_id === r.sede_id && a.nome === r.nome.trim().toUpperCase())?.user_id || null })),
    vendAnno: { anno: annoOra, righe: [...vend].map(([k, n]) => { const [sede, venditore] = k.split('|'); return { sede, venditore, n }; }).sort((a, b) => a.sede.localeCompare(b.sede, 'it') || b.n - a.n) },
    setter: await setterList(),
    persone: pers.map(u => ({ id: u.id, nome: nomeDi(u), figura: u.figura || '' })), totali: Object.fromEntries(tot.map(r => [r.origine, r.n])),
    personeSedi: await personeSedi(), sediTutte: sediDi(req, 'liste').map(x => ({ id: x.id, nome: x.nome })),
    finAzienda: await imp('fin_azienda'), finAuto: await aziendaFin().catch(() => null), aziende, finErr });
}));
// commerciali (RAP, RUL) e medici, con le sedi in cui compaiono nel CRM
async function personeSedi() {
  const { rows } = await store.q(`select id, first_name, last_name, figura, sedi from users where status = 'active' and not owner and figura = any($1) order by figura = 'Medico', last_name, first_name`, [[...COMMERCIALI, 'Medico']]);
  const sc = await sediCrm();
  return rows.map(u => ({ id: u.id, nome: nomeDi(u), figura: u.figura, sedi: sc.get(u.id) || (Array.isArray(u.sedi) ? u.sedi : []), crm: sc.has(u.id), accessi: Array.isArray(u.sedi) ? u.sedi : [] }));
}
app.put('/api/liste/persona-sedi', needUser, need('liste'), wrap(async (req, res) => {
  const uid = str(req.body.userId, 60);
  const { rows: [u] } = await store.q(`select id, figura from users where id = $1 and status = 'active'`, [uid]);
  if (!u || ![...COMMERCIALI, 'Medico'].includes(u.figura)) return bad(res, 400, 'Persona non trovata.');
  const ok = new Set(sediDi(req, 'liste').map(x => x.id));
  // ripristina = torna alle sedi di Gestione accessi
  const sedi = req.body.ripristina ? null : [...new Set([].concat(req.body.sedi || []).map(String))].filter(x => ok.has(x));
  await db.q(`insert into persone_sedi (user_id, sedi, aggiornato_da, aggiornato_il) values ($1,$2,$3,now())
    on conflict (user_id) do update set sedi = excluded.sedi, aggiornato_da = excluded.aggiornato_da, aggiornato_il = now()`, [uid, sedi == null ? null : JSON.stringify(sedi), req.me.nome]);
  res.json({ ok: true, personeSedi: await personeSedi() });
}));
app.post('/api/liste/voce', needUser, need('liste'), wrap(async (req, res) => {
  const tipo = str(req.body.tipo, 20); if (!['tipo_ov', 'marketing', 'tipo_pdc'].includes(tipo)) return bad(res, 400, 'Elenco non valido.');
  const valore = str(req.body.valore, 80).toUpperCase(); if (!valore) return bad(res, 400, 'Scrivi la voce.');
  const prima = str(req.body.prima, 80).toUpperCase();
  const canale = tipo === 'marketing' ? str(req.body.canale, 60) : '';
  const attivo = req.body.attivo !== false;
  if (prima && prima !== valore) {
    // rinomina: anche nei preventivi già salvati, così filtri e KPI restano uniti
    const col = tipo;
    await db.q(`update liste set valore = $3, canale = $4, attivo = $5 where tipo = $1 and valore = $2`, [tipo, prima, valore, canale, attivo]);
    const { rowCount } = await db.q(`update preventivi set ${col} = $2 where ${col} = $1`, [prima, valore]);
    return res.json({ ok: true, aggiornati: rowCount });
  }
  await db.q(`insert into liste (tipo, valore, canale, attivo) values ($1,$2,$3,$4) on conflict (tipo, valore) do update set canale = excluded.canale, attivo = excluded.attivo`, [tipo, valore, canale, attivo]);
  res.json({ ok: true });
}));
app.post('/api/liste/alias', needUser, need('liste'), wrap(async (req, res) => {
  const nome = str(req.body.nome, 80).toUpperCase(); if (!nome) return bad(res, 400, 'Nome mancante.');
  const uid = str(req.body.userId, 60);
  if (!uid) { await db.q('delete from alias_commerciali where nome = $1', [nome]); return res.json({ ok: true }); }
  const { rows: [u] } = await store.q(`select id, first_name, last_name from users where id = $1 and status = 'active'`, [uid]);
  if (!u) return bad(res, 400, 'Persona non trovata.');
  await db.q('insert into alias_commerciali (nome, user_id, user_nome) values ($1,$2,$3) on conflict (nome) do update set user_id = excluded.user_id, user_nome = excluded.user_nome',
    [nome, u.id, nomeDi(u).toUpperCase()]);
  res.json({ ok: true });
}));
// collegamento di un nome a una persona solo in una sede (vince sul collegamento generale). userId vuoto = togli.
app.post('/api/liste/alias-sede', needUser, need('liste'), wrap(async (req, res) => {
  const nome = str(req.body.nome, 80).toUpperCase(); if (!nome) return bad(res, 400, 'Nome mancante.');
  const sede = sedeOk(req, 'liste', str(req.body.sedeId, 60)); if (!sede) return bad(res, 400, 'Sede non valida.');
  const uid = str(req.body.userId, 60);
  if (!uid) { await db.q('delete from alias_commerciali_sede where nome = $1 and sede_id = $2', [nome, sede.id]); return res.json({ ok: true }); }
  const { rows: [u] } = await store.q(`select id, first_name, last_name from users where id = $1`, [uid]);
  if (!u) return bad(res, 400, 'Persona non trovata.');
  await db.q(`insert into alias_commerciali_sede (nome, sede_id, user_id, user_nome) values ($1,$2,$3,$4)
    on conflict (nome, sede_id) do update set user_id = excluded.user_id, user_nome = excluded.user_nome`, [nome, sede.id, u.id, nomeDi(u).toUpperCase()]);
  res.json({ ok: true });
}));
// setter di Gestione lead: persone di Gestione accessi. togli = non è più setter (i lead che ha fissato restano a suo nome).
app.post('/api/liste/setter', needUser, need('liste'), wrap(async (req, res) => {
  const uid = str(req.body.userId, 60);
  const { rows: [u] } = await store.q(`select id, first_name, last_name from users where id = $1`, [uid]);
  if (!u) return bad(res, 400, 'Persona non trovata.');
  await db.q(`insert into setter (user_id, nome, attivo) values ($1,$2,$3) on conflict (user_id) do update set nome = excluded.nome, attivo = excluded.attivo`, [u.id, nomeDi(u), !req.body.togli]);
  setCache = null;
  res.json({ ok: true, setter: await setterList() });
}));
app.put('/api/liste/azienda', needUser, need('liste'), wrap(async (req, res) => {
  await impSet('fin_azienda', str(req.body.azienda, 80) || null); finCache.clear(); res.json({ ok: true });
}));

// importazione dal vecchio foglio Google: prima l'anteprima (niente si salva), poi la conferma
const anteprime = new Map();
// importazione dal vecchio foglio Google chiusa (novembre 2026): i dati sono già nel CRM e non si devono più sostituire
const IMPORT_CHIUSA = true;
app.post('/api/liste/importa/*', (req, res, next) => IMPORT_CHIUSA ? bad(res, 410, 'L’importazione dal vecchio foglio Google è chiusa: i dati sono già nel CRM.') : next());
app.post('/api/liste/importa/anteprima', needUser, need('liste'), (req, res, next) => upload.single('file')(req, res, err => {
  if (err) return bad(res, 400, err.code === 'LIMIT_FILE_SIZE' ? 'Il file è troppo grande (massimo 40 MB).' : 'Caricamento non valido.');
  next();
}), wrap(async (req, res) => {
  if (!req.file) return bad(res, 400, 'Scegli il file .xlsx.');
  const anno = parseInt(req.body.anno, 10) || 2026;
  const p = await importa.prepara(req.file.buffer, await tutteLeSedi(), anno);
  if (!p.righe.length) return bad(res, 400, 'Nel file non ho trovato righe da importare (fogli «Dati Grezzi», colonne A–O).');
  const token = db.newId();
  for (const [k, v] of anteprime) if (Date.now() - v.t > 30 * 60e3) anteprime.delete(k);
  anteprime.set(token, { t: Date.now(), p, anno, file: str(req.file.originalname, 120), uid: req.me.id });
  const { rows: [g] } = await db.q(`select count(*)::int as n from preventivi where origine = 'import'`);
  res.json({ token, anno, righe: p.righe.length, riepilogo: p.riepilogo, scartate: p.scartate, marketingNuovi: p.marketing.length, fogli: p.fogli, giaImportate: g.n });
}));
app.post('/api/liste/importa/conferma', needUser, need('liste'), wrap(async (req, res) => {
  const a = anteprime.get(str(req.body.token, 60));
  if (!a || a.uid !== req.me.id) return bad(res, 400, 'Anteprima scaduta: ricarica il file.');
  const { rows: [g] } = await db.q(`select count(*)::int as n from preventivi where origine = 'import'`);
  if (g.n && !req.body.sostituisci) return bad(res, 409, 'Ci sono già righe importate prima: conferma di sostituirle.');
  const client = await db.pool.connect();
  const impId = db.newId();
  try {
    await client.query('begin');
    if (g.n) {
      // le righe importate prima non si cancellano: vanno in archivio
      await client.query('create table if not exists preventivi_archivio (like preventivi including defaults)');
      await client.query(`alter table preventivi_archivio add column if not exists archiviato_il timestamptz default now()`);
      await client.query(`insert into preventivi_archivio select p.*, now() from preventivi p where origine = 'import'`);
      await client.query(`delete from preventivi where origine = 'import'`);
    }
    const R = a.p.righe, C = ['id', 'sede_id', 'sede_nome', 'data', 'anno', 'mese', 'paziente', 'tipo_ov', 'marketing', 'pdc', 'esito', 'pagato', 'anno_nascita', 'tipo_pdc', 'note', 'commerciale', 'medico', 'origine', 'import_id', 'creato_da', 'aggiornato_da'];
    for (let i = 0; i < R.length; i += 500) {
      const parte = R.slice(i, i + 500), vals = [], ph = [];
      parte.forEach((r, j) => {
        ph.push('(' + C.map((_, k) => '$' + (j * C.length + k + 1)).join(',') + ')');
        vals.push(db.newId(), r.sede_id, r.sede_nome, r.data, r.anno, r.mese, r.paziente, r.tipo_ov, r.marketing, r.pdc, r.esito, r.pagato, r.anno_nascita, r.tipo_pdc, r.note, r.commerciale, r.medico, 'import', impId, req.me.id, req.me.id);
      });
      await client.query(`insert into preventivi (${C.join(',')}) values ${ph.join(',')}`, vals);
    }
    // voci nuove negli elenchi (tipi, marketing, tipi PDC): si aggiungono, niente si toglie
    const nuove = [['tipo_ov', R.map(r => r.tipo_ov)], ['marketing', [...R.map(r => r.marketing), ...a.p.marketing]], ['tipo_pdc', R.map(r => r.tipo_pdc)]];
    // i tipi di piano di cura scritti a mano nel vecchio foglio restano per i filtri, ma nascosti dal modulo
    for (const [t, vs] of nuove) for (const v of new Set(vs.filter(Boolean))) await client.query('insert into liste (tipo, valore, attivo) values ($1,$2,$3) on conflict do nothing', [t, v, t !== 'tipo_pdc']);
    await client.query('insert into importazioni (id, file, righe, riepilogo, fatto_da) values ($1,$2,$3,$4,$5)',
      [impId, a.file, R.length, JSON.stringify({ sedi: a.p.riepilogo, scartate: a.p.scartate, anno: a.anno }), req.me.nome]);
    await client.query('commit');
  } catch (e) { await client.query('rollback').catch(() => {}); throw e; } finally { client.release(); }
  anteprime.delete(str(req.body.token, 60));
  console.log(`CRM: importate ${a.p.righe.length} righe dal foglio (${a.p.riepilogo.length} sedi).`);
  res.json({ ok: true, righe: a.p.righe.length });
}));

/* ============ GESTIONE LEAD (setter) ============ */
// Nomi, telefoni, info e note dei lead sono dati personali: restano qui (database su Render) e nella sezione, mai nei KPI di vendita, nell'AI o nei log.
const LEAD_COL = `id, nome, cognome, telefono, info, marketing, note, esito, to_char(data_lead, 'YYYY-MM-DD') as data_lead, to_char(data_fissato, 'YYYY-MM-DD') as data_fissato,
  to_char(data_app, 'YYYY-MM-DD') as data_app, setter_id, setter_nome, origine, chiamate, ultima_chiamata, creato_il, sede_id, sede_nome`;
const conLavoro = r => r && ({ ...r, lavoro: LD.statoLavoro(r) });
const puoCancLead = req => req.me.cancella;
const leadUno = async id => conLavoro((await db.q(`select ${LEAD_COL} from leads where id = $1`, [id])).rows[0] || null);
// campi di un lead dal modulo o dalla tabella (solo quelli mandati). r = la riga com'è ora (per la modifica).
async function campiLead(b, req, r = {}) {
  const set = {}, L = await liste();
  if (b.nome !== undefined) set.nome = str(b.nome, 80).toUpperCase();
  if (b.cognome !== undefined) set.cognome = str(b.cognome, 80).toUpperCase();
  if (b.telefono !== undefined) set.telefono = str(b.telefono, 40);
  if (b.info !== undefined) set.info = String(b.info ?? '').trim().slice(0, 2000);
  if (b.note !== undefined) set.note = String(b.note ?? '').trim().slice(0, 4000);
  if (b.marketing !== undefined) {
    const mk = str(b.marketing, 80).toUpperCase();
    if (mk !== r.marketing && !L.marketing.some(x => x.valore === mk && x.attivo !== false)) throw fail(400, 'Scegli il canale marketing.');
    set.marketing = mk;
  }
  for (const [k, c] of [['dataLead', 'data_lead'], ['dataFissato', 'data_fissato'], ['dataApp', 'data_app']]) if (b[k] !== undefined) {
    const v = str(b[k], 10); if (v && !isDate(v)) throw fail(400, 'Data non valida.');
    if (c === 'data_lead' && !v) throw fail(400, 'Scrivi la data di arrivo del lead.');
    set[c] = v || null;
  }
  if (b.esito !== undefined) { const e = str(b.esito, 40).toUpperCase(); if (!LD.ESITI.includes(e)) throw fail(400, 'Esito della chiamata non valido.'); set.esito = e; }
  // sede per cui ha lasciato il lead (facoltativa; vuota = non indicata)
  if (b.sede !== undefined) {
    const sid = str(b.sede, 60);
    if (!sid) { set.sede_id = null; set.sede_nome = ''; }
    else if (sid !== r.sede_id) { const s = (await tutteLeSedi()).find(x => x.id === sid); if (!s) throw fail(400, 'Sede non valida.'); set.sede_id = s.id; set.sede_nome = s.nome; }
  }
  if (b.setter !== undefined) {
    const sid = str(b.setter, 60);
    if (!sid) { set.setter_id = null; set.setter_nome = ''; }
    else if (sid !== r.setter_id) { const s = (await setterList()).find(x => x.user_id === sid); if (!s) throw fail(400, 'Scegli il setter.'); set.setter_id = s.user_id; set.setter_nome = s.nome; }
  }
  // appuntamento fissato: servono il setter e il giorno in cui è stato fissato (se mancano: oggi e chi sta scrivendo, se è un setter)
  const fin = { ...r, ...set };
  if (fin.esito === LD.FISSATO) {
    if (!fin.data_fissato) set.data_fissato = oggi();
    if (!fin.setter_id) {
      const me = (await setterList()).find(x => x.user_id === req.me.id);
      if (!me) throw fail(400, "Appuntamento fissato: scegli il setter che l'ha fissato.");
      set.setter_id = me.user_id; set.setter_nome = me.nome;
    }
  }
  return set;
}
app.get('/api/lead', needUser, need('lead'), wrap(async (req, res) => {
  const { rows } = await db.q(`select ${LEAD_COL} from leads order by data_lead desc, creato_il desc`);
  res.set('Cache-Control', 'no-store');
  res.json({ righe: rows.map(conLavoro), sedi: await tutteLeSedi(), setter: await setterList(), esiti: LD.ESITI, cancella: puoCancLead(req) });
}));
app.post('/api/lead', needUser, need('lead'), wrap(async (req, res) => {
  const b = req.body || {};
  if (str(b.nome, 80).length < 2 || str(b.cognome, 80).length < 2) return bad(res, 400, 'Scrivi nome e cognome del lead.');
  if (LD.normTel(b.telefono).length < 6) return bad(res, 400, 'Scrivi il numero di telefono.');
  if (!str(b.marketing, 80)) return bad(res, 400, 'Scegli il canale marketing di arrivo.');
  const set = await campiLead({ esito: 'DA CHIAMARE', dataLead: oggi(), ...b }, req);
  // stesso numero già presente: si avvisa (si può salvare lo stesso)
  if (!b.forza) {
    const tel = LD.normTel(set.telefono);
    const { rows } = await db.q(`select nome, cognome, to_char(data_lead, 'DD/MM/YYYY') as d, telefono from leads where right(regexp_replace(telefono, '\\D', '', 'g'), 9) = right($1, 9)`, [tel]);
    const doppio = rows.find(x => LD.normTel(x.telefono) === tel);
    if (doppio) return bad(res, 409, `C'è già un lead con questo numero: ${doppio.cognome} ${doppio.nome} (arrivato il ${doppio.d}).`);
  }
  const id = db.newId(), cols = Object.keys(set);
  await db.q(`insert into leads (id, ${cols.join(', ')}, origine, creato_da, aggiornato_da) values ($1, ${cols.map((_, i) => '$' + (i + 2)).join(', ')}, 'manuale', $${cols.length + 2}, $${cols.length + 2})`,
    [id, ...cols.map(k => set[k]), req.me.id]);
  res.json({ ok: true, riga: await leadUno(id) });
}));
app.patch('/api/lead/:id', needUser, need('lead'), wrap(async (req, res) => {
  const id = str(req.params.id, 60), r = await leadUno(id); if (!r) return bad(res, 404, 'Lead non trovato.');
  const set = await campiLead(req.body || {}, req, r);
  if (set.nome !== undefined && set.nome.length < 2) return bad(res, 400, 'Scrivi il nome.');
  if (set.cognome !== undefined && set.cognome.length < 2) return bad(res, 400, 'Scrivi il cognome.');
  const cols = Object.keys(set).filter(k => set[k] !== r[k] && !['lavoro', 'chiamate', 'ultima_chiamata', 'creato_il'].includes(k));
  if (cols.length) await db.q(`update leads set ${cols.map((k, i) => `${k} = $${i + 2}`).join(', ')}, aggiornato_da = $${cols.length + 2}, aggiornato_il = now() where id = $1`,
    [id, ...cols.map(k => set[k]), req.me.id]);
  // chiamata: ogni esito scelto nella tabella (anche uguale al precedente) o il pulsante «Chiamato» → contatore +1 e ora dell'ultima chiamata
  if (req.body?.chiamata === true) {
    const { rows: [c] } = await db.q(`update leads set chiamate = chiamate + 1, ultima_chiamata = now() where id = $1 returning chiamate, esito`, [id]);
    await db.q(`insert into lead_chiamate (lead_id, esito, n, chi_id, chi_nome) values ($1,$2,$3,$4,$5)`, [id, c.esito, c.chiamate, req.me.id, req.me.nome]);
  }
  res.json({ ok: true, riga: await leadUno(id) });
}));
app.delete('/api/lead/:id', needUser, need('lead'), wrap(async (req, res) => {
  if (!puoCancLead(req)) return bad(res, 403, 'Solo Marco può cancellare i lead.');
  const id = str(req.params.id, 60);
  const { rows: [r] } = await db.q('select to_jsonb(l) as dati from leads l where id = $1', [id]); if (!r) return bad(res, 404, 'Lead non trovato.');
  await db.q(`insert into leads_cancellati (id, dati, cancellato_da) values ($1,$2,$3) on conflict (id) do update set dati = excluded.dati, cancellato_da = excluded.cancellato_da, cancellato_il = now()`, [id, r.dati, req.me.nome]);
  await db.q('delete from leads where id = $1', [id]);
  res.json({ ok: true });
}));
// caricamento da Excel (.xlsx) o .csv: prima l'anteprima delle colonne (niente si salva), poi la conferma con le colonne scelte
const antLead = new Map();
app.post('/api/lead/importa/anteprima', needUser, need('lead'), (req, res, next) => upload.single('file')(req, res, err => {
  if (err) return bad(res, 400, err.code === 'LIMIT_FILE_SIZE' ? 'Il file è troppo grande (massimo 40 MB).' : 'Caricamento non valido.');
  next();
}), wrap(async (req, res) => {
  if (!req.file) return bad(res, 400, 'Scegli il file Excel (.xlsx) o .csv.');
  const t = await LD.leggiTabella(req.file.buffer);
  if (!t.dati.length) return bad(res, 400, 'Nel file non ci sono righe sotto le intestazioni.');
  for (const [k, v] of antLead) if (Date.now() - v.t > 30 * 60e3) antLead.delete(k);
  const token = db.newId();
  antLead.set(token, { t: Date.now(), tab: t, uid: req.me.id, file: str(req.file.originalname, 120) });
  res.json({ token, righe: t.dati.length, campi: LD.CAMPI, colonne: t.titoli.map((titolo, i) => ({ i, titolo, campo: LD.suggerisci(titolo), esempi: t.dati.slice(0, 3).map(r => str(r[i], 60)) })) });
}));
app.post('/api/lead/importa/conferma', needUser, need('lead'), wrap(async (req, res) => {
  const a = antLead.get(str(req.body.token, 60));
  if (!a || a.uid !== req.me.id) return bad(res, 400, 'Anteprima scaduta: ricarica il file.');
  const mappa = req.body.mappa || {};
  const L = await liste(), canali = new Set(L.marketing.filter(x => x.attivo !== false).map(x => x.valore));
  const def = str(req.body.canale, 80).toUpperCase();
  if (def && !canali.has(def)) return bad(res, 400, 'Canale di riserva non valido.');
  const { rows: esist } = await db.q('select telefono from leads');
  const visti = new Set(esist.map(r => LD.normTel(r.telefono)).filter(Boolean));
  const sedi = await tutteLeSedi(), sedeDef = sedi.find(s => s.id === str(req.body.sede, 60)) || null;
  const p = LD.preparaImport(a.tab, mappa, { canali, def, oggi: oggi(), visti, sedi, sedeDef });
  if (p.errore) return bad(res, 400, p.errore);
  const impId = db.newId(), C = ['id', 'nome', 'cognome', 'telefono', 'info', 'marketing', 'note', 'data_lead', 'sede_id', 'sede_nome', 'origine', 'import_id', 'creato_da', 'aggiornato_da'];
  const client = await db.pool.connect();
  try {
    await client.query('begin');
    for (let i = 0; i < p.righe.length; i += 400) {
      const parte = p.righe.slice(i, i + 400), vals = [], ph = [];
      parte.forEach((r, j) => {
        ph.push('(' + C.map((_, k) => '$' + (j * C.length + k + 1)).join(',') + ')');
        vals.push(db.newId(), r.nome, r.cognome, r.telefono, r.info, r.marketing, r.note, r.data_lead, r.sede_id, r.sede_nome, 'excel', impId, req.me.id, req.me.id);
      });
      await client.query(`insert into leads (${C.join(',')}) values ${ph.join(',')}`, vals);
    }
    await client.query('commit');
  } catch (e) { await client.query('rollback').catch(() => {}); throw e; } finally { client.release(); }
  antLead.delete(str(req.body.token, 60));
  res.json({ ok: true, inseriti: p.righe.length, doppioni: p.doppioni, scartate: p.scartate, senzaCanale: p.senzaCanale });
}));
// dashboard dei setter: chiamate, appuntamenti e, per chi ha l'appuntamento, cosa dice il CRM (cercato per nome e cognome)
// appuntamenti (fissati e disdetti) → visita nel CRM; il disdetto si cerca lo stesso: se c'è, si è presentato comunque
async function visiteLead(leads) {
  const fiss = leads.filter(l => LD.CON_APP.includes(l.esito));
  const date = fiss.flatMap(l => [l.data_fissato, l.data_app, l.data_lead]).filter(Boolean).sort();
  let prev = [];
  if (date.length) prev = (await db.q(`select sede_nome, to_char(data, 'YYYY-MM-DD') as data, paziente, esito, pagato::float, pdc::float, tipo_ov from preventivi where data >= $1`, [LD.giorni(date[0], -7)])).rows;
  return new Map(LD.confronta(fiss, prev, oggi()).map(v => [v.id, v]));
}
// Dataset di Gestione lead per Chiedi al CRM, senza dati personali: il lead è un codice (L1, L2…), le note sono ripulite (LD.oscura).
async function datiLeadAI() {
  const { rows: leads } = await db.q(`select ${LEAD_COL}, info, note from leads order by creato_il`);
  const visite = await visiteLead(leads);
  const cod = new Map(leads.map((l, i) => [l.id, 'L' + (i + 1)]));
  // tutti i nomi e cognomi conosciuti (lead e pazienti del CRM): si tolgono dalle note prima di mandarle all'AI
  const nomi = new Set();
  for (const l of leads) LD.parole(`${l.nome || ''} ${l.cognome || ''}`).forEach(w => nomi.add(w));
  for (const r of (await db.q(`select distinct paziente from preventivi where paziente <> ''`)).rows) LD.parole(r.paziente).forEach(w => nomi.add(w));
  const { rows: ch } = await db.q(`select c.lead_id, c.esito, c.n, c.chi_nome, to_char(c.quando at time zone 'Europe/Rome', 'YYYY-MM-DD') as data,
    extract(hour from c.quando at time zone 'Europe/Rome')::int as ora, extract(isodow from c.quando at time zone 'Europe/Rome')::int as dow, coalesce(l.marketing, '') as canale, coalesce(l.sede_nome, '') as sede
    from lead_chiamate c join leads l on l.id = c.lead_id order by c.quando`);
  const GIORNI = ['', 'lunedì', 'martedì', 'mercoledì', 'giovedì', 'venerdì', 'sabato', 'domenica'], breve = s => String(s || '').replace(/^to\s*smile\s*/i, '') || 'Non indicata';
  const prima = new Map(); for (const c of ch) if (!prima.has(c.lead_id)) prima.set(c.lead_id, c);
  const { rows: pq } = await db.q(`select lead_id, min(quando) as t from lead_chiamate group by 1`);
  const primaT = new Map(pq.map(p => [p.lead_id, p.t]));
  const risposto = new Set(ch.filter(c => LD.RISPOSTE.includes(c.esito)).map(c => c.lead_id));
  const chiamate = ch.map(c => ({ data: c.data, anno: +c.data.slice(0, 4), mese: +c.data.slice(5, 7), giorno: GIORNI[c.dow], ora: c.ora, setter: c.chi_nome || 'Non indicato', esito: c.esito,
    n_chiamata: c.n, risposto: LD.RISPOSTE.includes(c.esito) ? 1 : 0, canale: c.canale || 'N/D', sede: breve(c.sede), lead: cod.get(c.lead_id) }));
  const lead = leads.map(l => {
    const v = visite.get(l.id), app = LD.CON_APP.includes(l.esito), t = primaT.get(l.id);
    return { lead: cod.get(l.id), arrivato: l.data_lead, anno: +String(l.data_lead).slice(0, 4), mese: +String(l.data_lead).slice(5, 7), canale: l.marketing || 'N/D', sede: breve(l.sede_nome),
      origine: l.origine, esito: l.esito, chiamate: l.chiamate || 0, risposto: risposto.has(l.id) || LD.RISPOSTE.includes(l.esito) ? 1 : 0, stato_lavoro: LD.statoLavoro(l).stato,
      ore_alla_prima_chiamata: t ? Math.round((new Date(t) - new Date(l.creato_il)) / 36e4) / 10 : null,
      setter: l.setter_nome || '', appuntamento: app ? 1 : 0, fissato_il: l.data_fissato || '', data_appuntamento: l.data_app || '', disdetto: l.esito === LD.DISDETTO ? 1 : 0,
      visita: v ? (v.stato === 'trovato' ? 'presentato' : v.stato) : '', presentato: v?.stato === 'trovato' ? 1 : 0, esito_visita: v?.esito || '', incassato: v?.incassato || 0,
      note: LD.oscura(l.note, l, nomi), info: LD.oscura(l.info, l, nomi) };
  });
  return { chiamate, lead };
}
app.get('/api/lead/dashboard', needUser, need('lead'), wrap(async (req, res) => {
  const { rows: leads } = await db.q(`select id, nome, cognome, marketing, esito, to_char(data_lead, 'YYYY-MM-DD') as data_lead, to_char(data_fissato, 'YYYY-MM-DD') as data_fissato,
    to_char(data_app, 'YYYY-MM-DD') as data_app, setter_id, setter_nome, sede_nome, creato_il, to_char(creato_il at time zone 'Europe/Rome', 'YYYY-MM-DD') as caricato from leads`);
  const visite = await visiteLead(leads);
  res.set('Cache-Control', 'no-store');
  const { rows: lav } = await db.q(`select ${LEAD_COL} from leads`);
  // chiamate per giorno, chi ha chiamato, esito dato in quella chiamata e canale del lead (per esiti, performance setter e profilazione)
  const { rows: chiamate } = await db.q(`select to_char(c.quando at time zone 'Europe/Rome', 'YYYY-MM-DD') as data, c.chi_nome, c.esito, coalesce(l.marketing, '') as marketing, coalesce(l.sede_nome, '') as sede, count(*)::int as n
    from lead_chiamate c left join leads l on l.id = c.lead_id group by 1, 2, 3, 4, 5`);
  // lead che hanno risposto almeno una volta (una chiamata con esito appuntamento, da richiamare o non interessato)
  const { rows: risp } = await db.q(`select distinct lead_id from lead_chiamate where esito = any($1)`, [LD.RISPOSTE]);
  const risposto = new Set(risp.map(r => r.lead_id));
  const stati = new Map(lav.map(l => [l.id, { stato: LD.statoLavoro(l).stato, n: l.chiamate }]));
  // prima chiamata di ogni lead (quando e chi), per il tempo dal caricamento alla prima chiamata.
  // Le chiamate si contano da quando c'è il contatore: valgono solo i lead caricati da quel momento (inizio_conteggio).
  const { rows: prime } = await db.q(`select lead_id, min(quando) as prima, (array_agg(chi_nome order by quando))[1] as chi from lead_chiamate group by lead_id`);
  const prima = new Map(prime.map(p => [p.lead_id, p]));
  const { rows: [ini] } = await db.q('select min(quando) as t from lead_chiamate');
  res.json({ oggi: oggi(), ora: new Date().toISOString(), sedi: await tutteLeSedi(), setter: await setterList(), chiamate, risposte: LD.RISPOSTE, inizio_conteggio: ini?.t || null, senza48: LD.CANALI_SENZA_48H,
    righe: leads.map(l => ({ ...l, senza48: LD.senza48(l.marketing), prima_chiamata: prima.get(l.id)?.prima || null, prima_chi: prima.get(l.id)?.chi || '', lavoro: stati.get(l.id)?.stato, n_chiamate: stati.get(l.id)?.n || 0, risposto: risposto.has(l.id) || LD.RISPOSTE.includes(l.esito), visita: visite.get(l.id) || null })) });
}));

/* ============ LEAD DA META (Facebook / Instagram) ============ */
// Meta chiama questo indirizzo: https://appgestione.it/crm/api/meta/webhook (verifica con META_VERIFY_TOKEN, firma con META_APP_SECRET).
// Il lead entra in Gestione lead: canale LEAD FACEBOOK, sede dal modulo o dalla campagna (scritta nelle info), setter scelto per quella sede in Liste.
app.get('/api/meta/webhook', (req, res) => {
  const ok = req.query['hub.mode'] === 'subscribe' && process.env.META_VERIFY_TOKEN && req.query['hub.verify_token'] === process.env.META_VERIFY_TOKEN;
  return ok ? res.type('text/plain').send(String(req.query['hub.challenge'] || '')) : res.sendStatus(403);
});
app.post('/api/meta/webhook', (req, res) => {
  if (!META.firmaOk(req.rawBody, req.get('x-hub-signature-256'))) return res.sendStatus(403);
  res.sendStatus(200); // si risponde subito, il lead si legge dopo
  for (const e of req.body?.entry || []) for (const c of e.changes || []) {
    if (c.field !== 'leadgen' || !c.value?.leadgen_id) continue;
    metaLead(String(c.value.leadgen_id), String(c.value.page_id || e.id || ''), c.value.form_id).catch(x => console.error('CRM Meta:', x.message));
  }
});
async function metaLead(leadgenId, pageId, formId, dato = null) {
  // una volta sola per lead di Meta
  // se l'altra volta era andato in errore (o si era fermato a metà da più di 10 minuti) si riprova: nessun lead resta indietro
  const { rowCount } = await db.q(`insert into meta_lead (leadgen_id, pagina, esito) values ($1, $2, 'in corso')
    on conflict (leadgen_id) do update set esito = 'in corso', ricevuto_il = now()
    where meta_lead.esito like 'errore%' or (meta_lead.esito = 'in corso' and meta_lead.ricevuto_il < now() - interval '10 minutes')`, [leadgenId, pageId]);
  if (!rowCount) return 'già ricevuto';
  try {
    const token = META.chiavePagina(pageId);
    if (!token) throw new Error('manca la chiave della pagina ' + pageId);
    const L = dato || await META.leggiLead(leadgenId, token);
    const f = META.campi(L.field_data);
    const modulo = await META.nomeModulo(L.form_id || formId, token);
    const { sede, come } = META.sedeDa(await tutteLeSedi(), f.sede, [L.campaign_name, L.adset_name, L.ad_name, modulo]);
    const tel = LD.normTel(f.telefono);
    // stesso telefono già in Gestione lead: non si crea un doppione
    if (tel.length >= 6) {
      const { rows } = await db.q(`select id, telefono, origine from leads where right(regexp_replace(telefono, '\\D', '', 'g'), 9) = right($1, 9)`, [tel]);
      const d = rows.find(x => LD.normTel(x.telefono) === tel);
      if (d) {
        // stessa persona da un'altra campagna: niente doppione, ma sul lead che c'è già si scrive che è tornata (si aggiunge, non si toglie nulla)
        const nota = `Di nuovo da Meta il ${new Intl.DateTimeFormat('it-IT', { timeZone: 'Europe/Rome', day: '2-digit', month: '2-digit', year: 'numeric' }).format(L.created_time ? new Date(L.created_time) : new Date())}${L.campaign_name ? ' · campagna ' + L.campaign_name : ''}`;
        // solo sui lead arrivati da Meta (chi l'ha inserito a mano dallo stesso modulo non si tocca)
        if (d.origine === 'meta') await db.q(`update leads set info = left(concat_ws(' · ', nullif(info, ''), $2::text), 4000) where id = $1`, [d.id, nota]);
        await db.q(`update meta_lead set lead_id = $2, esito = 'doppione' where leadgen_id = $1`, [leadgenId, d.id]); return 'doppione';
      }
    }
    const perSede = (await imp('meta_setter_sede')) || {};
    const setter = sede && perSede[sede.id] ? (await setterList()).find(x => x.user_id === perSede[sede.id]) : null;
    const info = [
      sede ? `Sede: ${sede.nome} (${come})` : 'Sede: da scegliere',
      L.campaign_name && `Campagna: ${L.campaign_name}`, modulo && `Modulo: ${modulo}`, f.email && `Email: ${f.email}`, ...f.altre,
    ].filter(Boolean).join(' · ').slice(0, 2000);
    const data = L.created_time ? new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Rome' }).format(new Date(L.created_time)) : oggi();
    const id = db.newId();
    await db.q(`insert into leads (id, nome, cognome, telefono, info, marketing, esito, data_lead, setter_id, setter_nome, origine, creato_da, aggiornato_da)
      values ($1,$2,$3,$4,$5,'LEAD FACEBOOK','DA CHIAMARE',$6,$7,$8,'meta','meta','meta')`,
      [id, str(f.nome, 80).toUpperCase(), str(f.cognome, 80).toUpperCase(), str(f.telefono, 40), info, data, setter?.user_id || null, setter?.nome || '']);
    await db.q(`update meta_lead set lead_id = $2, esito = 'inserito' where leadgen_id = $1`, [leadgenId, id]);
    console.log('CRM Meta: nuovo lead inserito' + (sede ? ` (${sede.nome})` : ' (sede da scegliere)'));
    return 'inserito';
  } catch (e) {
    await db.q(`update meta_lead set esito = $2 where leadgen_id = $1`, [leadgenId, ('errore: ' + e.message).slice(0, 300)]);
    throw e;
  }
}
// Liste: stato del collegamento, setter per sede, recupero dei lead degli ultimi giorni (se un avviso di Meta si fosse perso)
app.get('/api/meta/stato', needUser, need('liste'), wrap(async (req, res) => {
  const { rows } = await db.q(`select esito, count(*)::int as n, max(ricevuto_il) as ultimo from meta_lead group by 1`);
  res.json({ configurato: META.configurato(), pagine: META.pagine().length || (process.env.META_PAGE_TOKEN ? 1 : 0), conteggi: rows,
    setterSede: (await imp('meta_setter_sede')) || {}, sedi: await tutteLeSedi(), setter: await setterList() });
}));
app.put('/api/meta/setter-sede', needUser, need('liste'), wrap(async (req, res) => {
  const sede = (await tutteLeSedi()).find(s => s.id === str(req.body.sedeId, 60)); if (!sede) return bad(res, 400, 'Sede non valida.');
  const uid = str(req.body.userId, 60), m = (await imp('meta_setter_sede')) || {};
  if (uid && !(await setterList()).some(x => x.user_id === uid)) return bad(res, 400, 'Scegli un setter dell\'elenco.');
  if (uid) m[sede.id] = uid; else delete m[sede.id];
  await impSet('meta_setter_sede', m);
  res.json({ ok: true, setterSede: m });
}));
// recupero: tutti i moduli (anche archiviati) di tutte le pagine, tutti i lead dei giorni indicati (pagina per pagina): chi c'è già si salta
async function recuperaMeta(giorni) {
  const da = Math.floor(Date.now() / 1000) - giorni * 86400;
  const conta = { inserito: 0, doppione: 0, 'già ricevuto': 0, errori: 0 };
  for (const pageId of META.pagine().length ? META.pagine() : ['']) {
    const token = META.chiavePagina(pageId);
    const pid = pageId || (await META.graph('me?fields=id', token)).id;
    const forms = await META.tutti(`${pid}/leadgen_forms?fields=id,status&limit=100`, token);
    for (const fm of forms) {
      const filtro = encodeURIComponent(JSON.stringify([{ field: 'time_created', operator: 'GREATER_THAN', value: da }]));
      let lst = [];
      try { lst = await META.tutti(`${fm.id}/leads?fields=id,created_time,field_data,ad_name,adset_name,campaign_name,form_id&limit=200&filtering=${filtro}`, token); }
      catch (e) { conta.errori++; console.warn('CRM Meta, recupero modulo:', e.message); continue; }
      for (const l of lst) {
        try { conta[await metaLead(String(l.id), pid, fm.id, l)]++; } catch { conta.errori++; }
      }
    }
  }
  return conta;
}
app.post('/api/meta/recupera', needUser, need('liste'), wrap(async (req, res) => {
  if (!META.configurato()) return bad(res, 400, 'Collegamento con Meta non ancora configurato.');
  const giorni = Math.min(30, Math.max(1, parseInt(req.body.giorni, 10) || 7));
  res.json({ ok: true, ...(await recuperaMeta(giorni)) });
}));
// lead di Meta entrati senza nome (campo del modulo non riconosciuto): si rilegge il lead da Meta e si scrive il nome.
// Si riempiono solo nome e cognome vuoti: niente altro si tocca.
async function completaNomiMeta() {
  const { rows } = await db.q(`select m.leadgen_id, m.pagina, l.id from meta_lead m join leads l on l.id = m.lead_id
    where l.origine = 'meta' and coalesce(trim(l.nome), '') = '' and coalesce(trim(l.cognome), '') = '' limit 300`);
  let n = 0, senzaChiave = 0, senzaNome = 0, errori = 0;
  for (const r of rows) {
    try {
      const token = META.chiavePagina(r.pagina); if (!token) { senzaChiave++; continue; }
      const f = META.campi((await META.leggiLead(r.leadgen_id, token)).field_data);
      if (!f.nome && !f.cognome) { senzaNome++; continue; }
      const { rowCount } = await db.q(`update leads set nome = $2, cognome = $3 where id = $1 and coalesce(trim(nome), '') = '' and coalesce(trim(cognome), '') = ''`,
        [r.id, str(f.nome, 80).toUpperCase(), str(f.cognome, 80).toUpperCase()]);
      n += rowCount;
    } catch (e) { errori++; if (errori === 1) console.warn('CRM Meta, nome del lead:', e.message); }
  }
  const { rows: [t] } = await db.q(`select count(*)::int as n from leads where origine = 'meta' and coalesce(trim(nome), '') = '' and coalesce(trim(cognome), '') = ''`);
  if (rows.length || t.n) console.log(`CRM Meta, nomi: ${rows.length} lead senza nome collegati a Meta (${t.n} in tutto), scritti ${n}, senza chiave ${senzaChiave}, nome non trovato ${senzaNome}, errori ${errori}`);
}
setTimeout(() => { if (META.configurato()) completaNomiMeta().catch(e => console.warn('CRM Meta, nomi:', e.message)); }, 30e3).unref();
// rete di sicurezza: ogni ora si ripassano i lead degli ultimi 3 giorni (se un avviso di Meta si è perso, il lead entra lo stesso)
setInterval(() => {
  if (!META.configurato()) return;
  completaNomiMeta().catch(e => console.warn('CRM Meta, nomi:', e.message));
  recuperaMeta(3).then(c => { if (c.inserito || c.errori) console.log(`CRM Meta, controllo orario: ${c.inserito} lead recuperati${c.errori ? `, ${c.errori} errori` : ''}`); })
    .catch(e => console.warn('CRM Meta, controllo orario:', e.message));
}, 60 * 60000).unref();

/* ---------- pagine ---------- */
app.get('/', (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!req.me) return res.redirect(accessi.loginUrl(`${req.protocol}://${req.get('host')}${req.originalUrl}`));
  if (!Object.keys(req.me.perm).length) return res.redirect(`${accessi.publicUrl()}/?noaccess=crm`);
  res.sendFile(path.join(PUB, 'app.html'));
});
app.use(express.static(PUB, { index: false, maxAge: '1h' }));
app.use((err, req, res, next) => {
  if (err.status && err.status < 500) return bad(res, err.status, err.message);
  console.error('CRM Commerciale:', err.message);
  bad(res, err.status || 500, err.status ? err.message : 'Errore del server. Riprova.');
});

// Una volta sola (novembre 2026): CRM Commerciale a tutti i RAP e RUL attivi, come Commerciale/Operatore con le sedi
// della loro anagrafica (Inserimento, Richiami, Dashboard, Chiedi; Liste no), e una notifica. Chi ha già una micro app non si tocca.
async function attivaCommerciali() {
  if (!(await db.q(`insert into impostazioni (k, v) values ('_attiva_rap_rul_2026_11', 'true') on conflict do nothing`)).rowCount) return;
  const tutte = await tutteLeSedi();
  const { rows: us } = await store.q(`select id, sedi from users where status = 'active' and not owner and figura in ('RAP', 'RUL')`);
  const attivati = [];
  for (const u of us) {
    const enti = tutte.filter(s => Array.isArray(u.sedi) && u.sedi.includes(s.id));
    const { rows: ha } = await store.q(`select app from user_apps where user_id = $1 and app like 'crm%'`, [u.id]);
    let nuovo = false;
    for (const k of ['crm_preventivi', 'crm_richiami', 'crm_dashboard', 'crm_chiedi']) {
      if (ha.some(r => r.app === k)) continue;
      await store.setAppRole(u.id, k, 'user', { livello: 'operatore', ente: enti[0]?.id || null, enteNome: enti[0]?.nome || null, enti });
      nuovo = true;
    }
    if (nuovo) attivati.push(u.id);
  }
  let raggiunti = 0;
  if (attivati.length) {
    try {
      const r = await require('../accessi/lib/notifiche').notifica(attivati, 'crm_richiami', { title: 'Nuovo: CRM Commerciale',
        body: 'Da oggi trovi tra le tue app il CRM Commerciale: inserimento preventivi, richiami dei pazienti, dashboard e domande sui numeri. Il vecchio foglio Google non si usa più, e da oggi non si usa più nemmeno il link dato da Marco a suo tempo.',
        url: 'https://appgestione.it/crm/' });
      raggiunti = r.raggiunti.size;
    } catch (e) { console.warn('CRM: notifica non inviata:', e.message); }
  }
  console.log(`CRM: attivato a ${attivati.length} commerciali (RAP/RUL su ${us.length}); notifica arrivata a ${raggiunti}.`);
}
// Setter di Gestione lead: Ilaria Sanna e Silvia Loi, se sono in Gestione accessi (altrimenti si aggiungono da Liste).
async function semi() {
  // Cabras: tutte le righe del vecchio foglio vanno a Luca Annunziata (l'errore era solo nella compilazione del foglio;
  // nell'app si sceglie nome e cognome). Si scrive sulle righe, con lo storico. Se Luca Annunziata non è in Gestione accessi si riprova al prossimo avvio.
  if (!(await imp('_cabras_import_annunziata'))) {
    const cabras = (await tutteLeSedi()).find(s => K.normSede(s.nome) === 'cabras');
    const { rows } = await store.q(`select id, first_name, last_name from users where lower(trim(first_name)) = 'luca' and lower(trim(last_name)) = 'annunziata'`);
    if (cabras && rows.length === 1) {
      const u = rows[0], nome = nomeDi(u).toUpperCase();
      const client = await db.pool.connect();
      try {
        await client.query('begin');
        await client.query(`insert into storico (preventivo_id, chi, campo, prima, dopo)
          select id, 'Correzione Cabras → Luca Annunziata', 'commerciale', commerciale, $2 from preventivi where sede_id = $1 and origine = 'import' and commerciale is distinct from $2`, [cabras.id, nome]);
        const { rowCount } = await client.query(`update preventivi set commerciale_id = $2, commerciale = $3, aggiornato_il = now()
          where sede_id = $1 and origine = 'import' and (commerciale is distinct from $3 or commerciale_id is distinct from $2)`, [cabras.id, u.id, nome]);
        await client.query(`insert into impostazioni (k, v) values ('_cabras_import_annunziata', 'true') on conflict (k) do update set v = excluded.v`);
        await client.query('commit');
        console.log(`CRM: Cabras, ${rowCount} righe del vecchio foglio assegnate a Luca Annunziata.`);
      } catch (e) { await client.query('rollback').catch(() => {}); throw e; } finally { client.release(); }
    } else console.warn('CRM: Cabras → Luca Annunziata non fatto: ' + (cabras ? `in Gestione accessi ci sono ${rows.length} persone «Luca Annunziata» (ne serve una).` : 'sede Cabras non trovata.'));
  }
  if ((await db.q(`insert into impostazioni (k, v) values ('_seme_setter_2026_11', 'true') on conflict do nothing`)).rowCount) {
    let n = 0;
    for (const [f, l] of [['ilaria', 'sanna'], ['silvia', 'loi']]) {
      const { rows } = await store.q(`select id, first_name, last_name from users where lower(trim(first_name)) = $1 and lower(trim(last_name)) = $2`, [f, l]);
      if (rows.length === 1) { await db.q(`insert into setter (user_id, nome) values ($1,$2) on conflict (user_id) do nothing`, [rows[0].id, nomeDi(rows[0])]); n++; }
    }
    setCache = null;
    console.log(`CRM: setter di Gestione lead impostati: ${n} su 2.`);
  }
}
async function start() { await db.migrate(); await semi().catch(e => console.warn('CRM: impostazioni iniziali non riuscite:', e.message));
  assegnaMedici().then(n => n && console.log(`CRM: medici registrati collegati a ${n} righe del vecchio foglio.`)).catch(e => console.warn('CRM: assegnazione medici non riuscita:', e.message)); attivaCommerciali().catch(async e => {
  console.warn('CRM: attivazione commerciali non riuscita (si riprova al prossimo avvio):', e.message);
  await db.q(`delete from impostazioni where k = '_attiva_rap_rul_2026_11'`).catch(() => {});
}); }
module.exports = { app, start };

// CONTROLLO TEMPORANEO (da togliere): un caso segnalato, riconosciuto dall'impronta (hash) del cognome, senza scrivere il nome nel codice.
// Nel log solo date, esiti, importi, conteggi di parole: MAI nomi.
setTimeout(async () => {
  try {
    const H = '10f4b435d036d7891a3aeb752f8b84a3e88dced66e1bcaf139709bd600c875b9', hh = w => require('crypto').createHash('sha256').update(w).digest('hex');
    const { rows: leads } = await db.q(`select id, nome, cognome, esito, setter_nome, marketing, sede_nome, to_char(data_lead, 'YYYY-MM-DD') as data_lead, to_char(data_fissato, 'YYYY-MM-DD') as data_fissato,
      to_char(data_app, 'YYYY-MM-DD') as data_app from leads`);
    const { rows: prev } = await db.q(`select sede_nome, to_char(data, 'YYYY-MM-DD') as data, paziente, esito, pagato::float as pagato, pdc::float as pdc, tipo_ov, to_char(creato_il, 'YYYY-MM-DD') as creato from preventivi`);
    const L = leads.filter(l => LD.parole(`${l.nome} ${l.cognome}`).some(w => hh(w) === H));
    const P = prev.filter(p => LD.parole(p.paziente).some(w => hh(w) === H));
    const vis = await visiteLead(L);
    const dist = (a, b) => { const d = Array.from({ length: a.length + 1 }, (_, i) => [i]); for (let j = 1; j <= b.length; j++) d[0][j] = j;
      for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)); return d[a.length][b.length]; };
    console.log(`CRM caso lead: ${L.length} lead, ${P.length} righe CRM`);
    L.forEach((l, i) => {
      const pw = LD.parole(`${l.nome} ${l.cognome}`), v = vis.get(l.id) || {};
      console.log(`CRM caso lead L${i + 1}: parole ${pw.length} (nome ${LD.parole(l.nome).length}, cognome ${LD.parole(l.cognome).length}) · esito ${l.esito} · setter ${l.setter_nome} · canale ${l.marketing} · sede ${l.sede_nome} · lead ${l.data_lead} fissato ${l.data_fissato} app ${l.data_app} · visita ${v.stato} ${v.esito || ''} inc ${v.incassato}`);
      P.forEach((p, j) => { const pk = LD.parole(p.paziente);
        console.log(`CRM caso lead L${i + 1}-P${j + 1}: ${p.data} (creato ${p.creato}) ${p.esito} pagato ${p.pagato} pdc ${p.pdc} ${p.tipo_ov} ${p.sede_nome} · parole ${pk.length} · parole del lead presenti ${pw.filter(w => pk.includes(w)).length}/${pw.length} · mancanti: ${pw.filter(w => !pk.includes(w)).map(w => 'distanza minima ' + Math.min(...pk.map(x => dist(w, x)))).join(', ') || '-'}`); });
    });
  } catch (e) { console.warn('CRM caso lead:', e.message); }
}, 90e3).unref();
