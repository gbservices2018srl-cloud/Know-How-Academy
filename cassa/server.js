// REC — server (stesso servizio delle altre app, all'indirizzo appgestione.it/cassa/): Gestione Cassa UL e Produzione di UL.
// Micro app dentro il riquadro «REC». Permessi dal pannello Gestione accessi (ognuna la sua: cassa, produzione):
//   Amministratore = tutte le sedi + pannello di riepilogo; Operatore = le sedi scelte in Gestione accessi.
// Uscite di cassa: importo e nota, la data si mette da sola (oggi). Chiusura di cassa: contanti, POS e assegni per giorno.
const path = require('path');
const express = require('express');
const db = require('./lib/db');
const accessi = require('../accessi/server');
const finanza = require('../lib/finanza');
const store = accessi.store;

const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use((req, res, next) => { res.set({ 'X-Frame-Options': 'DENY', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin' }); next(); });
// la nuova uscita porta la foto della fattura: per quella sola richiesta il limite è più alto
const jsonPiccolo = express.json({ limit: '200kb' }), jsonFattura = express.json({ limit: '9mb' });
app.use((req, res, next) => (req.method === 'POST' && req.path === '/api/uscite' ? jsonFattura : jsonPiccolo)(req, res, next));

const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const bad = (res, code, msg) => res.status(code).json({ error: msg });
const str = (v, max = 200) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const isDate = s => /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(Date.parse(s + 'T00:00:00Z'));
const oggi = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Rome' }).format(new Date());
const addG = (g, n) => { const d = new Date(g + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
// importi: "1.234,56", "1234,56", "7.000" (migliaia) o "1234.56"
const euro = v => { let s = String(v ?? '').trim().replace(/[€\s]/g, ''); if (s === '') return 0; s = s.includes(',') || /^\d{1,3}(\.\d{3})+$/.test(s) ? s.replace(/\./g, '').replace(',', '.') : s; const n = Number(s); return isFinite(n) && n >= 0 ? Math.round(n * 100) / 100 : null; };
const num = v => Number(v) || 0;
const PUB = path.join(__dirname, 'public');
const KEY = 'cassa', KEY_P = 'produzione', KEY_K = 'kpi';
const METODI = { contanti: 'Contanti', pos: 'POS', assegno: 'Assegno' };
// voci del Consuntivo (Gestione finanziaria, To Smile) a cui l'amministratore associa le spese di cassa
const VOCI = ['Spese per unità locali', 'Cancelleria', 'Farmacia', 'Marche da bollo', 'Sponsor territoriali'];
// quanti giorni indietro l'operatore può fare o correggere una chiusura (l'amministratore sempre)
const GIORNI_CHIUSURA = 7;

/* ---------- chi sta usando l'app ---------- */
let sediCache = null, sediT = 0;
async function tutteLeSedi() {
  if (!sediCache || Date.now() - sediT > 60000) {
    sediCache = (await store.listSedi()).filter(s => s.attiva !== false).map(s => ({ id: s.id, nome: s.nome }));
    sediT = Date.now();
  }
  return sediCache;
}
// una sede nuova in Gestione accessi compare subito
store.events.on('sedi', () => { sediCache = null; });
app.use(wrap(async (req, res, next) => {
  const c = await store.check(accessi.readCookie(req));
  if (!c) return next();
  const u = c.user, owner = !!u.owner;
  const tutte = await tutteLeSedi();
  const spente = await store.appSpente();
  let lv = null;
  const permDi = async k => {
    const role = owner ? 'admin' : c.apps[k];
    if (role === 'admin') return { admin: true, sedi: tutte };
    if (!role || spente.has(k)) return null;
    lv = lv || await store.livelliOf(u.id);
    const mie = (lv[k]?.enti || []).map(e => e.id);
    return { admin: false, sedi: tutte.filter(s => mie.includes(s.id)) };
  };
  // Gestione Cassa: l'operatore inserisce per le sue sedi; l'amministratore guarda il pannello (tutte le sedi), non inserisce
  const pc = owner ? null : await permDi(KEY);
  const pan = owner || c.apps[KEY] === 'admin' ? { admin: true, sedi: tutte } : null;
  req.me = { id: u.id, nome: `${u.first_name || ''} ${u.last_name || ''}`.trim() || u.email, perm: pc && !pc.admin ? pc : null, pan, prod: await permDi(KEY_P), kpi: await permDi(KEY_K), u, apps: c.apps };
  next();
}));
const needUser = (req, res, next) => req.me?.perm ? next() : bad(res, req.me ? 403 : 401, req.me ? 'Non sei abilitato a Gestione Cassa UL.' : 'Accesso richiesto');
const needProd = (req, res, next) => req.me?.prod ? next() : bad(res, req.me ? 403 : 401, req.me ? 'Non sei abilitato a Produzione di UL.' : 'Accesso richiesto');
const needAny = (req, res, next) => req.me?.perm || req.me?.pan || req.me?.prod ? next() : bad(res, req.me ? 403 : 401, req.me ? 'Non sei abilitato a REC.' : 'Accesso richiesto');
const needAdmin = (req, res, next) => req.me?.pan ? next() : bad(res, 403, 'Solo per l\'amministrazione.');
// per guardare: le sedi di chi inserisce, oppure tutte per il Pannello cassa
const needVedere = (req, res, next) => req.me?.perm || req.me?.pan ? next() : bad(res, req.me ? 403 : 401, req.me ? 'Non sei abilitato alla cassa.' : 'Accesso richiesto');
const sediVedere = req => req.me.pan ? req.me.pan.sedi : req.me.perm.sedi;
const sedeOk = (req, id) => req.me.perm?.sedi.find(s => s.id === id) || null;
const sedeVedere = (req, id) => sediVedere(req).find(s => s.id === id) || null;
app.use('/api', (req, res, next) => (['GET', 'HEAD', 'DELETE'].includes(req.method) || req.is('application/json')) ? next() : bad(res, 415, 'Formato non valido'));
const log = (cosa, rif, chi, prima, dopo) => db.q('insert into storico (cosa, rif, chi, prima, dopo) values ($1,$2,$3,$4,$5)', [cosa, rif, chi, prima ? JSON.stringify(prima) : null, dopo ? JSON.stringify(dopo) : null]).catch(() => {});

// periodo: "2026-11" (un mese) oppure "2026" (tutto l'anno)
function periodo(p) {
  const s = str(p, 7);
  if (/^\d{4}-\d{2}$/.test(s)) { const [y, m] = s.split('-').map(Number); return { dal: s + '-01', al: new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10), chiave: s }; }
  if (/^\d{4}$/.test(s)) return { dal: s + '-01-01', al: s + '-12-31', chiave: s };
  const o = oggi().slice(0, 7); return periodo(o);
}
// quali sedi guardare: una sola, oppure tutte quelle della persona
function sediRichieste(req) {
  const s = str(req.query.sede, 60);
  if (s && s !== 'tutte') { const x = sedeVedere(req, s); return x ? [x] : null; }
  return sediVedere(req);
}

/* ---------- stato ---------- */
app.get('/api/stato', needAny, (req, res) => {
  res.json({ me: { id: req.me.id, nome: req.me.nome }, cassa: !!req.me.perm, pannello: !!req.me.pan, admin: false, sedi: req.me.perm?.sedi || [], tutteSedi: req.me.pan?.sedi || [],
    prod: req.me.prod ? { admin: req.me.prod.admin, sedi: req.me.prod.sedi } : null, oggi: oggi(), giorniChiusura: GIORNI_CHIUSURA, home: accessi.publicUrl() });
});

/* ============ USCITE DI CASSA ============ */
const formaU = r => ({ id: r.id, sede: r.sede_id, sedeNome: r.sede_nome, data: r.data, importo: num(r.importo), nota: r.nota, chi: r.creato_nome, il: r.creato_il,
  metodo: r.metodo || 'contanti', fattura: r.fattura_nome ? { nome: r.fattura_nome, scaricata: r.fattura_scaricata, da: r.fattura_scaricata_da || '' } : null, annullata: r.annullata, annullataMotivo: r.annullata_motivo || '', mia: false,
  voce: r.voce || '', inviata: r.inviata_voce ? { voce: r.inviata_voce, importo: num(r.inviata_importo), il: r.inviata_il } : null, statoInvio: statoInvio(r) });
// cosa deve esserci nel Consuntivo per questa spesa, e cosa c'è già (mandato prima)
const voluto = r => !r.annullata && r.voce ? { voce: r.voce, importo: num(r.importo), anno: Number(String(r.data).slice(0, 4)), mese: Number(String(r.data).slice(5, 7)) } : null;
const mandato = r => r.inviata_voce ? { voce: r.inviata_voce, importo: num(r.inviata_importo), anno: r.inviata_anno, mese: r.inviata_mese } : null;
const uguali = (a, b) => (!a && !b) || (a && b && a.voce === b.voce && a.importo === b.importo && a.anno === b.anno && a.mese === b.mese);
function statoInvio(r) {
  const v = voluto(r), m = mandato(r);
  if (uguali(v, m)) return m ? 'nel_consuntivo' : (r.annullata ? '' : 'senza_voce');
  return v ? 'da_mandare' : 'da_togliere';
}
app.get('/api/uscite', needVedere, wrap(async (req, res) => {
  const sedi = sediRichieste(req); if (!sedi) return bad(res, 403, 'Sede non tua.');
  const p = periodo(req.query.periodo);
  const { rows } = await db.q(`select id, sede_id, sede_nome, data, importo, nota, metodo, creato_da, creato_nome, creato_il, annullata, annullata_motivo, voce, inviata_voce, inviata_importo, inviata_anno, inviata_mese, inviata_il,
      fattura_nome, fattura_scaricata, fattura_scaricata_da from uscite where sede_id = any($1) and data between $2 and $3 order by data desc, creato_il desc`, [sedi.map(s => s.id), p.dal, p.al]);
  const g = oggi();
  const lista = rows.map(r => ({ ...formaU(r), puoiAnnullare: !r.annullata && (!!req.me.pan || (r.creato_da === req.me.id && r.data === g)) }));
  const valide = rows.filter(r => !r.annullata);
  const perMetodo = {}; for (const k of Object.keys(METODI)) perMetodo[k] = valide.filter(r => (r.metodo || 'contanti') === k).reduce((s, r) => s + num(r.importo), 0);
  res.json({ periodo: p.chiave, uscite: lista, perMetodo, totale: valide.reduce((s, r) => s + num(r.importo), 0),
    totaleOggi: valide.filter(r => r.data === g).reduce((s, r) => s + num(r.importo), 0) });
}));
app.post('/api/uscite', needUser, wrap(async (req, res) => {
  const b = req.body || {};
  const sede = sedeOk(req, str(b.sede, 60)); if (!sede) return bad(res, 400, 'Scegli la sede.');
  const importo = euro(b.importo); if (!importo) return bad(res, 400, 'Scrivi l\'importo dell\'uscita (più di 0 €).');
  if (importo > 100000) return bad(res, 400, 'Importo troppo alto: controlla le cifre.');
  const nota = String(b.nota ?? '').trim().slice(0, 1000); if (nota.length < 3) return bad(res, 400, 'Scrivi a cosa si riferisce l\'uscita.');
  const metodo = str(b.metodo, 20); if (!METODI[metodo]) return bad(res, 400, 'Scegli come hai pagato: contanti, POS o assegno.');
  // foto della fattura obbligatoria (immagine o PDF)
  const fm = /^data:(image\/(?:jpeg|png|webp)|application\/pdf);base64,([A-Za-z0-9+/=]+)$/.exec(String(b.fattura || ''));
  if (!fm) return bad(res, 400, 'Allega la foto della fattura.');
  const fbuf = Buffer.from(fm[2], 'base64'); if (fbuf.length > 6 * 1024 * 1024) return bad(res, 400, 'La fattura è troppo pesante (massimo 6 MB).');
  const fnome = (str(b.fatturaNome, 120).replace(/[^\w.\- ]/g, '') || 'fattura') .replace(/\.[a-z0-9]+$/i, '') + (fm[1] === 'application/pdf' ? '.pdf' : fm[1] === 'image/png' ? '.png' : '.jpg');
  const id = db.newId();
  // la data è sempre quella di oggi: si compila da sola
  await db.q(`insert into uscite (id, sede_id, sede_nome, data, importo, nota, metodo, creato_da, creato_nome, fattura, fattura_tipo, fattura_nome) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
    [id, sede.id, sede.nome, oggi(), importo, nota, metodo, req.me.id, req.me.nome, fbuf, fm[1], fnome]);
  log('uscita', id, req.me.nome, null, { sede: sede.nome, importo, nota, metodo });
  res.json({ ok: true, id });
}));
// l'amministrazione scarica la fattura: appena lo scarico è finito, la foto si cancella dal server (restano chi e quando)
app.get('/api/uscite/:id/fattura', needAdmin, wrap(async (req, res) => {
  const id = str(req.params.id, 60);
  const { rows: [r] } = await db.q('select sede_nome, data, fattura, fattura_tipo, fattura_nome, fattura_scaricata, fattura_scaricata_da from uscite where id = $1', [id]);
  if (!r) return bad(res, 404, 'Uscita non trovata.');
  if (!r.fattura) return bad(res, 410, r.fattura_scaricata ? `Fattura già scaricata il ${new Date(r.fattura_scaricata).toLocaleString('it-IT', { timeZone: 'Europe/Rome' })} da ${r.fattura_scaricata_da}: non è più sul server.` : 'Questa uscita non ha la fattura.');
  const nome = `Fattura ${r.sede_nome} ${r.data} ${r.fattura_nome}`.replace(/[^\w.\- ]/g, '');
  res.set({ 'Content-Type': r.fattura_tipo || 'application/octet-stream', 'Content-Disposition': `attachment; filename="${nome}"`, 'Cache-Control': 'no-store' });
  res.on('finish', () => {
    db.q('update uscite set fattura = null, fattura_scaricata = now(), fattura_scaricata_da = $2 where id = $1 and fattura is not null', [id, req.me.nome])
      .then(() => log('fattura_scaricata', id, req.me.nome, null, { nome: r.fattura_nome })).catch(e => console.warn('Fattura non cancellata:', e.message));
  });
  res.end(r.fattura);
}));
// l'amministratore associa la spesa a una voce del Consuntivo ('' = nessuna)
app.put('/api/uscite/:id/voce', needAdmin, wrap(async (req, res) => {
  const voce = str(req.body?.voce, 60);
  if (voce && !VOCI.includes(voce)) return bad(res, 400, 'Voce non valida.');
  const { rowCount } = await db.q('update uscite set voce = $2 where id = $1', [req.params.id, voce || null]);
  if (!rowCount) return bad(res, 404, 'Uscita non trovata.');
  res.json({ ok: true });
}));
// manda nel Consuntivo le spese da allineare (aggiunge, oppure toglie se annullate o con la voce cambiata)
async function inviaUscite(ids) {
  const { rows } = await db.q('select * from uscite where id = any($1)', [ids]);
  const daFare = rows.filter(r => !uguali(voluto(r), mandato(r)));
  if (!daFare.length) return { ok: true, mandate: 0 };
  const az = await finanza.aziendaToSmile();
  if (!az) throw Object.assign(new Error('Non trovo l\'azienda To Smile in Gestione finanziaria.'), { status: 400 });
  const perAnno = new Map();
  for (const r of daFare) {
    const v = voluto(r), m = mandato(r);
    for (const x of [m && { ...m, delta: -m.importo }, v && { ...v, delta: v.importo }].filter(Boolean)) {
      if (!perAnno.has(x.anno)) perAnno.set(x.anno, []);
      perAnno.get(x.anno).push({ r, ...x });
    }
  }
  let mandate = 0;
  for (const [anno, lista] of perAnno) {
    const cons = await finanza.chiama(`/api/_appgestione/consuntivo?azienda=${encodeURIComponent(az)}&anno=${anno}&mese=1`);
    if (cons.annoNelGestionale !== anno) throw Object.assign(new Error(`Nella Gestione finanziaria il consuntivo aperto è del ${cons.annoNelGestionale}: le spese del ${anno} non si possono mandare.`), { status: 409 });
    const movimenti = lista.map(x => {
      const f = sedeFin(cons, x.r.sede_nome);
      if (!f) throw Object.assign(new Error(`La sede ${x.r.sede_nome} non c'è in Gestione finanziaria (controlla che abbia lo stesso nome).`), { status: 400 });
      return { sedeId: f.id, mese: x.mese, voce: x.voce, delta: x.delta };
    });
    await finanza.scrivi('/api/_appgestione/costi-cassa', { azienda: az, anno, movimenti });
    const fatte = new Set(lista.map(x => x.r.id));
    for (const r of daFare.filter(r => fatte.has(r.id))) {
      const v = voluto(r);
      await db.q(`update uscite set inviata_voce = $2, inviata_importo = $3, inviata_anno = $4, inviata_mese = $5, inviata_il = now() where id = $1`,
        [r.id, v?.voce || null, v?.importo ?? null, v?.anno ?? null, v?.mese ?? null]);
      mandate++;
    }
  }
  return { ok: true, mandate };
}
app.post('/api/uscite/invia', needAdmin, wrap(async (req, res) => {
  const ids = (Array.isArray(req.body?.ids) ? req.body.ids : []).map(x => str(x, 60)).filter(Boolean).slice(0, 500);
  if (!ids.length) return bad(res, 400, 'Nessuna spesa da mandare.');
  try {
    const x = await inviaUscite(ids);
    log('spese mandate nel consuntivo', ids.length + ' spese', req.me.nome, null, { mandate: x.mandate });
    res.json(x);
  } catch (e) { bad(res, e.status || 502, finanza.messaggio(e)); }
}));
// quali delle voci ci sono davvero nella Gestione finanziaria
app.get('/api/voci', needAdmin, wrap(async (req, res) => {
  try {
    const az = await finanza.aziendaToSmile();
    const v = az && await finanza.chiama(`/api/_appgestione/voci?azienda=${encodeURIComponent(az)}&nomi=${encodeURIComponent(VOCI.join('|'))}`);
    res.json({ voci: VOCI, mancanti: v ? VOCI.filter(n => !v.voci?.[n]) : [], errore: az ? null : 'Non trovo l\'azienda To Smile in Gestione finanziaria.' });
  } catch (e) { res.json({ voci: VOCI, mancanti: [], errore: finanza.messaggio(e) }); }
}));
app.post('/api/uscite/:id/annulla', needVedere, wrap(async (req, res) => {
  const { rows: [r] } = await db.q('select * from uscite where id = $1', [req.params.id]);
  if (!r || !sedeVedere(req, r.sede_id)) return bad(res, 404, 'Uscita non trovata.');
  if (r.annullata) return bad(res, 400, 'È già annullata.');
  if (!req.me.pan && !(r.creato_da === req.me.id && r.data === oggi())) return bad(res, 403, 'Puoi annullare solo le uscite che hai registrato tu oggi. Per le altre chiedi all\'amministrazione.');
  const motivo = str(req.body?.motivo, 300);
  await db.q(`update uscite set annullata = true, annullata_da = $2, annullata_il = now(), annullata_motivo = $3 where id = $1`, [r.id, req.me.nome, motivo]);
  log('uscita annullata', r.id, req.me.nome, { importo: num(r.importo), nota: r.nota }, { motivo });
  // se era già nel Consuntivo, si toglie subito
  let tolta = null;
  if (r.inviata_voce) { try { await inviaUscite([r.id]); tolta = true; } catch (e) { tolta = false; console.warn('REC: storno non riuscito:', e.message); } }
  res.json({ ok: true, tolta });
}));

/* ============ CHIUSURA DI CASSA ============ */
// Contanti: è quello che c'è davvero nel cassetto a fine giornata (già dopo uscite e versamenti): non si toglie niente.
// Nel periodo i contanti NON si sommano: conta l'ultima chiusura; per ogni giorno si vede quanto è cambiato dal giorno prima.
// Assegni: quelli della chiusura MENO le uscite pagate con assegno e gli assegni versati in banca (approvati). Il POS resta com'è.
const formaC = r => ({ sede: r.sede_id, sedeNome: r.sede_nome, data: r.data, contanti: num(r.contanti), pos: num(r.pos), assegni: num(r.assegni),
  totale: num(r.contanti) + num(r.pos) + num(r.assegni), note: r.note, chi: r.aggiornato_nome || r.creato_nome, il: r.aggiornato_il });
async function giorniCassa(ids, dal, al) {
  const [{ rows: ch }, { rows: us }, { rows: vs }, { rows: pr }, { rows: uc }] = await Promise.all([
    db.q(`select * from chiusure where sede_id = any($1) and data between $2 and $3`, [ids, dal, al]),
    db.q(`select sede_id, sede_nome, data, sum(importo) as t, sum(importo) filter (where metodo = 'contanti') as c, sum(importo) filter (where metodo = 'assegno') as a
      from uscite where sede_id = any($1) and data between $2 and $3 and not annullata group by sede_id, sede_nome, data`, [ids, dal, al]),
    db.q(`select sede_id, sede_nome, data, sum(contanti) as c, sum(assegni) as a from versamenti where sede_id = any($1) and data between $2 and $3 and stato = 'approvato'
      group by sede_id, sede_nome, data`, [ids, dal, al]),
    db.q(`select distinct on (sede_id) sede_id, contanti from chiusure where sede_id = any($1) and data < $2 order by sede_id, data desc`, [ids, dal]),
    db.q(`select sede_id, data, nota, importo from uscite where sede_id = any($1) and data between $2 and $3 and not annullata and metodo = 'contanti' order by creato_il`, [ids, dal, al]),
  ]);
  const g = new Map(), k = (s, d) => s + '|' + d;
  const giorno = (s, nome, d) => { if (!g.has(k(s, d))) g.set(k(s, d), { sede: s, sedeNome: nome, data: d, fatta: false, inseriti: { contanti: 0, pos: 0, assegni: 0 },
    usciteTot: 0, uscite: { contanti: 0, assegni: 0 }, versati: { contanti: 0, assegni: 0 }, note: '', chi: '', il: null }); return g.get(k(s, d)); };
  for (const r of ch) Object.assign(giorno(r.sede_id, r.sede_nome, r.data), { fatta: true, inseriti: { contanti: num(r.contanti), pos: num(r.pos), assegni: num(r.assegni) },
    note: r.note, chi: r.aggiornato_nome || r.creato_nome, il: r.aggiornato_il });
  for (const r of us) { const x = giorno(r.sede_id, r.sede_nome, r.data); x.usciteTot = num(r.t); x.uscite = { contanti: num(r.c), assegni: num(r.a) }; }
  for (const r of vs) giorno(r.sede_id, r.sede_nome, r.data).versati = { contanti: num(r.c), assegni: num(r.a) };
  // le singole spese pagate in contanti del giorno (cosa e quanto), per vederle sotto i contanti
  for (const r of uc) { const x = g.get(k(r.sede_id, r.data)); if (x) (x.speseContanti = x.speseContanti || []).push({ nota: r.nota, importo: num(r.importo) }); }
  // un giorno senza chiusura compare solo se ha tolto contanti/assegni (uscite o versamenti)
  const prima = new Map(pr.map(r => [r.sede_id, num(r.contanti)]));   // cassetto dell'ultima chiusura prima del periodo
  const L = [...g.values()].filter(x => x.fatta || x.uscite.contanti || x.uscite.assegni || x.versati.contanti || x.versati.assegni)
    .sort((a, b) => a.sede.localeCompare(b.sede) || a.data.localeCompare(b.data));
  for (const x of L) {
    x.contanti = x.fatta ? x.inseriti.contanti : null;
    const p = prima.get(x.sede);
    x.varContanti = x.fatta && p != null ? Math.round((x.contanti - p) * 100) / 100 : null;   // + o − rispetto alla chiusura prima
    if (x.fatta) prima.set(x.sede, x.contanti);
    x.assegni = x.inseriti.assegni - x.uscite.assegni - x.versati.assegni;
    x.pos = x.inseriti.pos; x.totale = (x.contanti || 0) + x.pos + x.assegni;
  }
  return L.sort((a, b) => b.data.localeCompare(a.data) || a.sedeNome.localeCompare(b.sedeNome));
}
// contanti nel periodo: per ogni sede quelli dell'ultima chiusura (non la somma dei giorni)
function cassetto(lista) {
  const ult = new Map();
  for (const x of lista) if (x.fatta && (!ult.has(x.sede) || x.data > ult.get(x.sede).data)) ult.set(x.sede, x);
  return [...ult.values()].reduce((s, x) => s + x.contanti, 0);
}
app.get('/api/chiusure', needVedere, wrap(async (req, res) => {
  const sedi = sediRichieste(req); if (!sedi) return bad(res, 403, 'Sede non tua.');
  const p = periodo(req.query.periodo), ids = sedi.map(s => s.id);
  const lista = await giorniCassa(ids, p.dal, p.al);
  const { rows: [u] } = await db.q(`select coalesce(sum(importo),0) as t from uscite where sede_id = any($1) and data between $2 and $3 and not annullata`, [ids, p.dal, p.al]);
  const tot = f => lista.reduce((s, r) => s + f(r), 0);
  const cont = cassetto(lista);
  res.json({ periodo: p.chiave, chiusure: lista.map(r => ({ ...r, usciteDett: r.uscite, uscite: r.usciteTot })), totali: { contanti: cont, pos: tot(r => r.pos), assegni: tot(r => r.assegni), totale: cont + tot(r => r.pos) + tot(r => r.assegni),
    uscite: num(u.t), versatiContanti: tot(r => r.versati.contanti), versatiAssegni: tot(r => r.versati.assegni), giorni: lista.filter(r => r.fatta).length } });
}));
app.get('/api/chiusura', needUser, wrap(async (req, res) => {
  const sede = sedeOk(req, str(req.query.sede, 60)); if (!sede) return bad(res, 400, 'Scegli la sede.');
  const data = str(req.query.data, 10); if (!isDate(data)) return bad(res, 400, 'Data non valida.');
  const [{ rows: [r] }, { rows: [u] }, { rows: [v] }] = await Promise.all([
    db.q('select * from chiusure where sede_id = $1 and data = $2', [sede.id, data]),
    db.q(`select coalesce(sum(importo),0) as t, count(*)::int as n, coalesce(sum(importo) filter (where metodo = 'contanti'),0) as c, coalesce(sum(importo) filter (where metodo = 'assegno'),0) as a
      from uscite where sede_id = $1 and data = $2 and not annullata`, [sede.id, data]),
    db.q(`select coalesce(sum(contanti),0) as c, coalesce(sum(assegni),0) as a from versamenti where sede_id = $1 and data = $2 and stato = 'approvato'`, [sede.id, data]),
  ]);
  res.json({ chiusura: r ? formaC(r) : null, uscite: num(u.t), usciteN: u.n, usciteC: num(u.c), usciteA: num(u.a), versatiC: num(v.c), versatiA: num(v.a) });
}));
app.put('/api/chiusura', needUser, wrap(async (req, res) => {
  const b = req.body || {};
  const sede = sedeOk(req, str(b.sede, 60)); if (!sede) return bad(res, 400, 'Scegli la sede.');
  const data = str(b.data, 10) || oggi(); if (!isDate(data)) return bad(res, 400, 'Data non valida.');
  if (data > oggi()) return bad(res, 400, 'Non si chiude la cassa di un giorno che deve ancora venire.');
  if (data < addG(oggi(), -GIORNI_CHIUSURA)) return bad(res, 403, `Puoi chiudere o correggere solo gli ultimi ${GIORNI_CHIUSURA} giorni. Per le date più vecchie chiedi all'amministrazione.`);
  const contanti = euro(b.contanti), pos = euro(b.pos), assegni = euro(b.assegni);
  if (contanti == null || pos == null || assegni == null) return bad(res, 400, 'Controlla gli importi: solo numeri, anche 0.');
  if (contanti + pos + assegni > 1000000) return bad(res, 400, 'Importo troppo alto: controlla le cifre.');
  const note = String(b.note ?? '').trim().slice(0, 1000);
  const { rows: [prima] } = await db.q('select * from chiusure where sede_id = $1 and data = $2', [sede.id, data]);
  await db.q(`insert into chiusure (sede_id, data, sede_nome, contanti, pos, assegni, note, creato_da, creato_nome, aggiornato_da, aggiornato_nome)
      values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$8,$9)
    on conflict (sede_id, data) do update set contanti = excluded.contanti, pos = excluded.pos, assegni = excluded.assegni, note = excluded.note,
      sede_nome = excluded.sede_nome, aggiornato_da = excluded.aggiornato_da, aggiornato_nome = excluded.aggiornato_nome, aggiornato_il = now()`,
    [sede.id, data, sede.nome, contanti, pos, assegni, note, req.me.id, req.me.nome]);
  log(prima ? 'chiusura corretta' : 'chiusura', sede.id + '|' + data, req.me.nome, prima ? formaC(prima) : null, { contanti, pos, assegni, note });
  res.json({ ok: true, corretta: !!prima });
}));

/* ============ VERSAMENTI IN BANCA ============ */
const formaV = r => ({ id: r.id, sede: r.sede_id, sedeNome: r.sede_nome, data: r.data, contanti: num(r.contanti), assegni: num(r.assegni), totale: num(r.contanti) + num(r.assegni),
  assegniRighe: r.assegni_righe || [], nota: r.nota, stato: r.stato, chi: r.creato_nome, il: r.creato_il, decisoDa: r.deciso_nome || '', decisoIl: r.deciso_il, notaAdmin: r.nota_admin || '' });
async function adminCassa() {
  const { rows } = await store.q(`select u.id from users u where u.status = 'active' and (u.owner or exists (select 1 from user_apps a where a.user_id = u.id and a.app = $1 and a.role = 'admin' and not a.sospesa))`, [KEY]);
  return rows.map(r => r.id);
}
const avvisaCassa = (ids, payload) => require('../accessi/lib/notifiche').notifica(ids, KEY, payload).catch(e => console.warn('REC notifica:', e.message));
app.get('/api/versamenti', needVedere, wrap(async (req, res) => {
  const sedi = sediRichieste(req); if (!sedi) return bad(res, 403, 'Sede non tua.');
  const p = periodo(req.query.periodo), ids = sedi.map(s => s.id);
  const { rows } = await db.q(`select * from versamenti where sede_id = any($1) and data between $2 and $3 and stato <> 'annullato' order by data desc, creato_il desc`, [ids, p.dal, p.al]);
  // all'amministrazione anche tutti quelli da approvare, di qualunque periodo
  const attesa = req.me.pan ? (await db.q(`select * from versamenti where stato = 'attesa' order by creato_il`)).rows.map(formaV) : [];
  res.json({ periodo: p.chiave, versamenti: rows.map(r => ({ ...formaV(r), puoiAnnullare: r.stato === 'attesa' && r.creato_da === req.me.id })), attesa });
}));
app.post('/api/versamenti', needUser, wrap(async (req, res) => {
  const b = req.body || {};
  const sede = sedeOk(req, str(b.sede, 60)); if (!sede) return bad(res, 400, 'Scegli la sede.');
  const contanti = euro(b.contanti);
  if (contanti == null) return bad(res, 400, 'Controlla l\'importo dei contanti: solo numeri, anche 0.');
  // assegni: uno per riga, con nome e cognome del paziente che l'ha dato (obbligatorio)
  const righe = (Array.isArray(b.assegniRighe) ? b.assegniRighe : []).slice(0, 50).map(x => ({ paziente: str(x?.paziente, 120), importo: euro(x?.importo) }))
    .filter(x => x.paziente || x.importo);
  for (const x of righe) {
    if (x.paziente.split(' ').filter(Boolean).length < 2) return bad(res, 400, 'Per ogni assegno scrivi nome e cognome del paziente che l\'ha dato.');
    if (!(x.importo > 0)) return bad(res, 400, `Scrivi l'importo dell'assegno di ${x.paziente}.`);
  }
  const assegni = Math.round(righe.reduce((s, x) => s + x.importo, 0) * 100) / 100;
  if (!(contanti + assegni > 0)) return bad(res, 400, 'Scrivi quanto hai versato in contanti e/o in assegni.');
  if (contanti + assegni > 1000000) return bad(res, 400, 'Importo troppo alto: controlla le cifre.');
  const nota = String(b.nota ?? '').trim().slice(0, 500);
  const id = db.newId();
  await db.q(`insert into versamenti (id, sede_id, sede_nome, data, contanti, assegni, assegni_righe, nota, creato_da, creato_nome) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [id, sede.id, sede.nome, oggi(), contanti, assegni, JSON.stringify(righe), nota, req.me.id, req.me.nome]);
  // nello storico solo gli importi, non i nomi dei pazienti
  log('versamento', id, req.me.nome, null, { sede: sede.nome, contanti, assegni, nAssegni: righe.length });
  avvisaCassa(await adminCassa(), { title: 'Versamento in banca da approvare', body: `${sede.nome}: contanti ${euroTxt(contanti)}, assegni ${euroTxt(assegni)} (da ${req.me.nome}).`, url: 'https://appgestione.it/cassa/?v=pannello' });
  res.json({ ok: true, id });
}));
app.post('/api/versamenti/:id/annulla', needUser, wrap(async (req, res) => {
  const { rowCount } = await db.q(`update versamenti set stato = 'annullato' where id = $1 and creato_da = $2 and stato = 'attesa'`, [req.params.id, req.me.id]);
  if (!rowCount) return bad(res, 400, 'Si può annullare solo un versamento tuo ancora da approvare.');
  res.json({ ok: true });
}));
app.post('/api/versamenti/:id/decidi', needAdmin, wrap(async (req, res) => {
  const ok = !!req.body?.ok, nota = str(req.body?.nota, 300);
  const { rows: [r] } = await db.q(`update versamenti set stato = $2, deciso_da = $3, deciso_nome = $4, deciso_il = now(), nota_admin = $5 where id = $1 and stato = 'attesa' returning *`,
    [req.params.id, ok ? 'approvato' : 'rifiutato', req.me.id, req.me.nome, nota || null]);
  if (!r) return bad(res, 400, 'Questo versamento non è più da approvare.');
  log(ok ? 'versamento approvato' : 'versamento rifiutato', r.id, req.me.nome, null, { nota });
  avvisaCassa([r.creato_da], { title: ok ? 'Versamento approvato' : 'Versamento non approvato', body: `${r.sede_nome}, versamento del ${String(r.data).split('-').reverse().join('/')}: ${ok ? 'approvato' : 'non approvato' + (nota ? ' (' + nota + ')' : '')}.`, url: 'https://appgestione.it/cassa/?v=uscite' });
  res.json({ ok: true });
}));

/* ============ PANNELLO (amministrazione) ============ */
app.get('/api/pannello', needAdmin, wrap(async (req, res) => {
  const p = periodo(req.query.periodo), sedi = req.me.pan.sedi, ids = sedi.map(s => s.id);
  const [{ rows: us }, giorni] = await Promise.all([
    db.q(`select sede_id, sum(importo) as t, count(*)::int as n, sum(importo) filter (where metodo = 'contanti') as uc, sum(importo) filter (where metodo = 'pos') as up,
      sum(importo) filter (where metodo = 'assegno') as ua from uscite where sede_id = any($1) and data between $2 and $3 and not annullata group by sede_id`, [ids, p.dal, p.al]),
    giorniCassa(ids, p.dal, p.al),
  ]);
  const U = new Map(us.map(r => [r.sede_id, r]));
  const righe = sedi.map(s => {
    const u = U.get(s.id) || {}, gg = giorni.filter(x => x.sede === s.id), somma = f => gg.reduce((a, x) => a + f(x), 0);
    const fatte = gg.filter(x => x.fatta);
    const r = { sede: s.id, nome: s.nome, uscite: num(u.t), usciteN: u.n || 0, usciteMetodo: { contanti: num(u.uc), pos: num(u.up), assegno: num(u.ua) },
      contanti: cassetto(gg), pos: somma(x => x.pos), assegni: somma(x => x.assegni), versati: somma(x => x.versati.contanti + x.versati.assegni),
      giorni: fatte.length, ultima: fatte.length ? fatte.map(x => x.data).sort().pop() : null };
    r.incassi = r.contanti + r.pos + r.assegni;
    return r;
  });
  const tot = k => righe.reduce((s, r) => s + r[k], 0);
  // chiusure mancanti di ieri (solo guardando il mese in corso)
  const ieri = addG(oggi(), -1);
  const { rows: fatteIeri } = await db.q('select sede_id from chiusure where data = $1', [ieri]);
  res.json({ periodo: p.chiave, righe, totali: { uscite: tot('uscite'), usciteN: tot('usciteN'), contanti: tot('contanti'), pos: tot('pos'), assegni: tot('assegni'), incassi: tot('incassi'), versati: tot('versati'), giorni: tot('giorni') },
    ieri, senzaChiusuraIeri: sedi.filter(s => !fatteIeri.some(f => f.sede_id === s.id)).map(s => s.nome) });
}));

// sede della suite → sede della Gestione finanziaria (Sestu = la sede direzionale, se il nome non coincide)
const sedeFin = (cons, nome) => finanza.trova(cons.sedi, nome) || (/sestu/i.test(nome) ? (cons.sedi || []).find(x => x.id === cons.direzione?.sedeId) : null);

/* ============ PRODUZIONE DI UL ============ */
// la produzione del mese di ogni sede non si carica più a mano: si allinea da sola a quella del Consuntivo
// della Gestione finanziaria (che arriva da AlfaDocs). La tabella resta perché serve alle classifiche delle REC.
const formaP = r => ({ sede: r.sede_id, sedeNome: r.sede_nome, anno: r.anno, mese: r.mese, valore: num(r.valore), stato: r.stato,
  daConsuntivo: r.deciso_nome === 'Gestione finanziaria', nota: r.nota_admin || '' });
const euroTxt = n => (Math.round(n * 100) / 100).toLocaleString('it-IT', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ' €';
// allinea la tabella al Consuntivo: per ogni sede e mese con produzione > 0 la riga diventa quel valore (approvata).
// Non si cancella mai nulla: i mesi senza produzione nel Consuntivo restano come sono.
const allineati = new Map();
async function allineaProduzione(anno, forza = false) {
  if (!forza && Date.now() - (allineati.get(anno) || 0) < 5 * 60000) return;
  allineati.set(anno, Date.now());
  const az = await finanza.aziendaToSmile(); if (!az) return;
  const cons = await finanza.chiama(`/api/_appgestione/consuntivo?azienda=${encodeURIComponent(az)}&anno=${anno}&mese=1`);
  if (!cons || cons.annoNelGestionale !== anno) return;
  const sedi = (await store.listSedi()).filter(s => s.attiva !== false);
  for (const s of sedi) {
    const f = sedeFin(cons, s.nome); const mesi = f?.produzioneMesi; if (!mesi) continue;
    for (let m = 1; m <= 12; m++) {
      const v = Math.round(num(mesi[m - 1]) * 100) / 100; if (!(v > 0)) continue;
      await db.q(`insert into produzione (sede_id, anno, mese, sede_nome, valore, stato, inviato_nome, deciso_nome, deciso_il, errore)
          values ($1,$2,$3,$4,$5,'approvata','Gestione finanziaria','Gestione finanziaria',now(),'')
        on conflict (sede_id, anno, mese) do update set valore = excluded.valore, sede_nome = excluded.sede_nome, stato = 'approvata',
          deciso_nome = 'Gestione finanziaria', deciso_il = now(), nota_admin = null, errore = ''
        where produzione.valore is distinct from excluded.valore or produzione.stato <> 'approvata'`, [s.id, anno, m, s.nome, v]);
    }
  }
}
app.get('/api/produzione', needProd, wrap(async (req, res) => {
  const anno = parseInt(req.query.anno, 10) || Number(oggi().slice(0, 4));
  try { await allineaProduzione(anno); } catch (e) { console.warn('REC produzione (allineamento):', finanza.messaggio(e)); }
  const sedi = req.me.prod.sedi, ids = sedi.map(s => s.id);
  const { rows } = await db.q('select * from produzione where sede_id = any($1) and anno = $2 order by sede_nome, mese', [ids, anno]);
  // fatturato del mese di ogni sede (Consuntivo), per la percentuale produzione / fatturato del MESE PRIMA
  // (gennaio: dicembre dell'anno prima, dalle Statistiche storiche)
  const fatt = {}, fattPrec = {};
  try {
    const az = await finanza.aziendaToSmile();
    const cons = az && await finanza.chiama(`/api/_appgestione/consuntivo?azienda=${encodeURIComponent(az)}&anno=${anno}&mese=1`);
    if (cons && cons.annoNelGestionale === anno) for (const s of sedi) { const f = sedeFin(cons, s.nome); if (Array.isArray(f?.fatturatoMesi)) fatt[s.id] = f.fatturatoMesi.map(v => Math.round(num(v) * 100) / 100); if (f?.fatturatoDicPrec != null) fattPrec[s.id] = num(f.fatturatoDicPrec); }
  } catch (e) { console.warn('REC produzione (fatturato):', finanza.messaggio(e)); }
  res.json({ anno, sedi, righe: rows.map(formaP), fatturato: fatt, fatturatoDicPrec: fattPrec, oggi: oggi() });
}));
/* ============ PENDING (da AlfaDocs: incassato − eseguito dei piani di cura, vedi suite/alfadocs-pending.js) ============ */
const CAT_BASE = ['Generalistica', 'Implantologia', 'Ortodonzia', 'Igiene', 'Protesi generale', 'Protesi implantare'];
const CAT_FINE = ['Polispecialistica', 'Senza categoria', 'VOCI VECCHIE NON ASSOCIABILI AL LISTINO ATTUALE'];
// sede di AlfaDocs (es. «CABRAS», «POLIMEDICA CABRAS») → sede dell'app; la Polimedica senza sede sua va nella sede dentale
function sedeAlfa(sedi, n) {
  // «POLIMEDICA CAPOTERRA» → la sede della Polimedica (es. «POLIMED CAPOT»), se c'è; altrimenti la sede dentale
  const m = String(n).match(/^POLIMEDICA\s+(.+)$/i);
  if (m) { const luogo = finanza.normSede(m[1]).slice(0, 5); const p = sedi.filter(x => /^polimed/.test(finanza.normSede(x.nome)) && finanza.normSede(x.nome).includes(luogo)); if (p.length === 1) return p[0]; }
  return finanza.trova(sedi, n) || null;
}
app.get('/api/pending', needProd, wrap(async (req, res) => {
  const sedi = req.me.prod.sedi;
  let righe = [], info = [];
  try {
    righe = (await db.q(`select sede, paziente, nome, tipo, categoria, euro::float8 as euro, eseguito::float8 as eseguito, incassato::float8 as incassato from suite.pending_righe where slug = 'tosmile' and abs(incassato - eseguito) > 5`)).rows; // differenze fino a 5 € (bollo, arrotondamenti) non contano
    info = (await db.q(`select sede, aggiornato, errore from suite.pending_sedi where slug = 'tosmile'`)).rows;
  } catch { /* tabelle non ancora create: il primo aggiornamento non è ancora finito */ }
  const sedeDi = n => sedeAlfa(sedi, n);
  // pazienti esclusi dai totali (restano in elenco finché in AlfaDocs incassato ed eseguito non tornano pari)
  await db.q(`create table if not exists pending_esclusi (k text primary key, da text not null default '', quando timestamptz not null default now())`);
  const esc = new Set((await db.q('select k from pending_esclusi')).rows.map(r => r.k));
  const P = {}, I = [], tutteK = new Set();
  for (const r of righe) {
    const z = `${r.sede}|${r.paziente}`; tutteK.add(z);
    const s = sedeDi(r.sede); if (!s) continue;
    // esclusione: di tutto il paziente (chiave «sede|paziente») o solo di una branca (chiave «sede|paziente|categoria»)
    if (r.tipo === 'pending') { const k = `${s.id}|${r.paziente}|${r.categoria}`, zc = `${z}|${r.categoria}`; tutteK.add(zc);
      (P[k] = P[k] || { s: s.id, z, zc, x: esc.has(z) || esc.has(zc), xk: esc.has(z) ? z : zc, n: r.nome || 'Paziente senza nome', c: r.categoria, e: 0 }).e += r.euro; }
    else I.push({ s: s.id, z, x: esc.has(z), n: r.nome || 'Paziente senza nome', es: r.eseguito, inc: r.incassato, e: r.euro });
  }
  // esclusione di chi non ha più differenze in AlfaDocs: non serve più
  if (righe.length) { const via = [...esc].filter(k => !tutteK.has(k)); if (via.length) await db.q('delete from pending_esclusi where k = any($1)', [via]); }
  const usate = new Set(Object.values(P).map(x => x.c));
  const categorie = [...CAT_BASE, ...[...usate].filter(c => !CAT_BASE.includes(c) && !CAT_FINE.includes(c)).sort(), ...CAT_FINE.filter(c => usate.has(c))];
  const agg = info.map(x => x.aggiornato).filter(Boolean).sort().pop() || null;
  res.set('Cache-Control', 'no-store').json({ sedi, categorie, pending: Object.values(P).map(x => ({ ...x, e: Math.round(x.e * 100) / 100 })),
    incassare: I.sort((a, b) => b.e - a.e), aggiornato: agg, admin: !!req.me.prod.admin, errori: req.me.prod.admin ? info.filter(x => x.errore).map(x => `${x.sede}: ${x.errore}`) : [] });
}));
// scheda del paziente nel Pending: le prestazioni ancora da fare dei suoi piani in pending
app.get('/api/pending/voci', needProd, wrap(async (req, res) => {
  const k = String(req.query.k || ''), i = k.indexOf('|'), sedeA = k.slice(0, i), paz = k.slice(i + 1);
  if (i < 0 || !finanza.trova(req.me.prod.sedi, sedeA.replace(/^POLIMEDICA\s+/i, '')) && !finanza.trova(req.me.prod.sedi, sedeA)) return bad(res, 403, 'Sede non tua.');
  let voci = [], piani = [];
  try {
    voci = (await db.q(`select piano, voce, categoria, valore::float8 as valore from suite.pending_voci where slug = 'tosmile' and sede = $1 and paziente = $2 order by piano, categoria, voce`, [sedeA, paz])).rows;
    piani = (await db.q(`select distinct on (piano) piano, eseguito::float8 as eseguito, incassato::float8 as incassato from suite.pending_piani where slug = 'tosmile' and sede = $1 and paziente = $2 and piano = any($3)`,
      [sedeA.replace(/^POLIMEDICA\s+/i, ''), paz, [...new Set(voci.map(v => v.piano))]])).rows;
  } catch { /* tabelle non ancora create */ }
  res.set('Cache-Control', 'no-store').json({ voci, piani });
}));
app.post('/api/pending/escludi', needProd, wrap(async (req, res) => {
  const k = String(req.body.k || '').slice(0, 200), sedeA = k.split('|')[0];
  const s = finanza.trova(req.me.prod.sedi, sedeA); if (!s) return bad(res, 403, 'Sede non tua.');
  await db.q(`create table if not exists pending_esclusi (k text primary key, da text not null default '', quando timestamptz not null default now())`);
  if (req.body.escludi) await db.q(`insert into pending_esclusi (k, da) values ($1,$2) on conflict (k) do update set da = excluded.da, quando = now()`, [k, req.me.nome || '']);
  else await db.q('delete from pending_esclusi where k = $1', [k]);
  res.json({ ok: true });
}));
/* ============ RIFACIMENTI (da AlfaDocs ogni notte + aggiunti a mano; vedi suite/rifacimenti.js) ============ */
const RIF = require('../suite/rifacimenti');
// tipi di rifacimento = categorie del Listino & margini (come nel Pending)
const TIPI_RIF = RIF.CATEGORIE;
setTimeout(() => RIF.allineaTipi().catch(e => console.warn('Rifacimenti, tipi:', e.message)), 50e3).unref();
// medici (etichetta MEDICO) per sede, da Gestione accessi
async function mediciPerSede(sedi) {
  const { rows } = await store.q(`select first_name, last_name, sedi from users where status = 'active' and figura = 'Medico'`);
  const out = {}; for (const s of sedi) out[s.id] = rows.filter(u => (u.sedi || []).map(String).includes(String(s.id))).map(u => `${u.first_name || ''} ${u.last_name || ''}`.trim()).filter(Boolean).sort((a, b) => a.localeCompare(b, 'it'));
  return out;
}
app.get('/api/rifacimenti', needProd, wrap(async (req, res) => {
  await RIF.migrate();
  const sedi = req.me.prod.sedi, anno = /^\d{4}$/.test(req.query.anno || '') ? +req.query.anno : +oggi().slice(0, 4);
  const { rows } = await db.q(`select id, sede, to_char(data, 'YYYY-MM-DD') as data, paziente, medico, medico_orig, tipo, origine from suite.rifacimenti
    where not tolto and extract(year from data) = $1 order by data desc`, [anno]);
  const { rows: anni } = await db.q(`select distinct extract(year from data)::int as a from suite.rifacimenti where not tolto order by 1`);
  const out = [];
  for (const r of rows) { const s = finanza.trova(sedi, r.sede); if (s) out.push({ ...r, s: s.id }); }
  const tipi = [...new Set([...rows.filter(r => r.origine === 'alfadocs').map(r => r.tipo), ...TIPI_RIF])];
  res.set('Cache-Control', 'no-store').json({ anno, anni: [...new Set([...anni.map(x => x.a), anno])].sort(), sedi, righe: out, tipi, medici: await mediciPerSede(sedi), admin: !!req.me.prod.admin });
}));
app.post('/api/rifacimenti', needProd, wrap(async (req, res) => {
  await RIF.migrate();
  const b = req.body || {}, s = req.me.prod.sedi.find(x => x.id === b.sede);
  if (!s) return bad(res, 403, 'Scegli una delle tue sedi.');
  const paziente = String(b.paziente || '').replace(/\s+/g, ' ').trim().slice(0, 120), tipo = String(b.tipo || '').trim().slice(0, 60);
  if (!paziente) return bad(res, 400, 'Scrivi nome e cognome del paziente.');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(b.data || '')) return bad(res, 400, 'Data non valida.');
  if (!tipo) return bad(res, 400, 'Scegli il tipo di rifacimento.');
  const id = 'man:' + require('crypto').randomUUID();
  await db.q(`insert into suite.rifacimenti (id, sede, data, paziente, medico, medico_orig, tipo, origine, creato_da) values ($1,$2,$3,$4,$5,$6,$7,'manuale',$8)`,
    [id, s.nome, b.data, paziente, String(b.medico || '').slice(0, 120), String(b.medico_orig || '').slice(0, 120), tipo, req.me.nome]);
  res.json({ ok: true, id });
}));
// medico che aveva fatto il lavoro (anche sui rifacimenti arrivati da AlfaDocs); l'amministratore può togliere un rifacimento (resta salvato, non si vede più)
app.put('/api/rifacimenti/:id', needProd, wrap(async (req, res) => {
  await RIF.migrate();
  const { rows: [r] } = await db.q('select sede from suite.rifacimenti where id = $1', [req.params.id]);
  if (!r || !finanza.trova(req.me.prod.sedi, r.sede)) return bad(res, 404, 'Rifacimento non trovato.');
  if (req.body.tolto === true) { if (!req.me.prod.admin) return bad(res, 403, 'Solo l\'amministratore.'); await db.q('update suite.rifacimenti set tolto = true where id = $1', [req.params.id]); return res.json({ ok: true }); }
  await db.q('update suite.rifacimenti set medico_orig = $2 where id = $1', [req.params.id, String(req.body.medico_orig || '').slice(0, 120)]);
  res.json({ ok: true });
}));
/* ============ PRESTAZIONI ANALITICHE (prestazioni eseguite in AlfaDocs per gruppo, dal 2026; vedi suite/prestazioni.js) ============ */
const PREST = require('../suite/prestazioni');
app.get('/api/prestazioni', needProd, wrap(async (req, res) => {
  const sedi = req.me.prod.sedi, anno = Math.max(2026, /^\d{4}$/.test(req.query.anno || '') ? +req.query.anno : +oggi().slice(0, 4));
  const R = [];
  for (const r of await PREST.righe(anno)) { const s = finanza.trova(sedi, r.sede); if (s) R.push({ s: s.id, m: +r.mese.slice(5, 7), voce: r.voce, n: r.n, euro: r.euro, g: PREST.gruppo(r.voce) }); }
  // mesi ancora da leggere da AlfaDocs (il primo recupero dei mesi passati richiede qualche ora)
  const fatti = await PREST.fatti(), ora = oggi(), ultimo = anno === +ora.slice(0, 4) ? +ora.slice(5, 7) : 12;
  const sediAD = require('../lib/alfadocs').chiavi().filter(k => finanza.trova(sedi, k));
  let mancano = 0; for (let m = 1; m <= ultimo; m++) for (const k of sediAD) if (!fatti.has(`${k}|${anno}-${String(m).padStart(2, '0')}`)) mancano++;
  const anni = []; for (let y = 2026; y <= +ora.slice(0, 4); y++) anni.push(y);
  res.set('Cache-Control', 'no-store').json({ anno, anni, sedi, gruppi: PREST.ORDINE.map(g => ({ id: g.id, nome: g.nome })), righe: R, mancano, ultimo, admin: !!req.me.prod.admin });
}));
/* ============ ORE BUCA (agende AlfaDocs: spazi vuoti + assenti sulle ore aperte; vedi lib/alfadocs.js · oreBuca) ============ */
const BUCA = require('../suite/ore-buca');
app.get('/api/orebuca', needProd, wrap(async (req, res) => {
  const sedi = req.me.prod.sedi, ora = oggi(), d0 = new Date(ora + 'T12:00:00Z'); d0.setUTCDate(d0.getUTCDate() - 1);
  const ieri = d0.toISOString().slice(0, 10), giorno = x => /^\d{4}-\d{2}-\d{2}$/.test(x || '') ? x : null;
  // si parte dal primo giorno in cui AlfaDocs ha gli spazi liberi (per le sedi di questa persona)
  const ini = (await BUCA.inizi()).filter(r => finanza.trova(sedi, r.sede)).map(r => r.da).sort(), min = ini[0] || `${ora.slice(0, 4)}-01-01`;
  let da = giorno(req.query.da) || (min > `${ora.slice(0, 4)}-01-01` ? min : `${ora.slice(0, 4)}-01-01`), a = giorno(req.query.a) || ieri;
  if (da < min) da = min; if (a > ieri) a = ieri; if (a < da) a = da;
  const sediAD = require('../lib/alfadocs').chiavi().filter(k => finanza.trova(sedi, k));
  const { tot, mesi } = await BUCA.periodo(da, a), id = n => finanza.trova(sedi, n)?.id;
  const fatti = await BUCA.fatti();
  let mancano = 0; for (let m = '2026-01'; m < ora.slice(0, 7); m = new Date(Date.UTC(+m.slice(0, 4), +m.slice(5, 7), 1)).toISOString().slice(0, 7)) for (const k of sediAD) if (!fatti.has(`${k}|${m}`)) mancano++;
  res.set('Cache-Control', 'no-store').json({ da, a, min, max: ieri, mancano, sedi: sedi.filter(s => sediAD.some(k => finanza.trova([s], k))),
    righe: tot.filter(r => id(r.sede)).map(r => ({ s: id(r.sede), op: r.operatore, giorni: r.giorni, liberi: r.liberi, lavorate: r.lavorate, assenti: r.assenti, disdette: r.disdette })),
    mesi: mesi.filter(r => id(r.sede)).map(r => ({ s: id(r.sede), mese: r.mese, liberi: r.liberi, lavorate: r.lavorate, assenti: r.assenti, disdette: r.disdette })) });
}));
/* ============ KPI DI STUDIO (solo lettura: numeri presi dalle altre app) ============ */
// Fatturato, produzione, margine e costi: Consuntivo della Gestione finanziaria (anno aperto).
// Pending: Gestione Receptionist (a oggi, senza gli esclusi). Rifacimenti: Gestione Receptionist.
// Ticket medio e % concretizzazione: CRM (stesse regole della Dashboard dati). Ticket attivati e costi: Ticket assistenza.
const crmDb = require('../crm/lib/db');
const needKpi = (req, res, next) => req.me?.kpi ? next() : bad(res, req.me ? 403 : 401, req.me ? 'Non sei abilitato a Pannello di controllo.' : 'Accesso richiesto');
const kpiCache = new Map();
async function inCache(k, fn) { const c = kpiCache.get(k); if (c && Date.now() - c.t < 120000) return c.v; const v = await fn(); kpiCache.set(k, { t: Date.now(), v }); return v; }
app.get('/api/kpi', needKpi, wrap(async (req, res) => {
  const P = req.me.kpi, tutte = P.sedi, anno = /^\d{4}$/.test(req.query.anno || '') ? +req.query.anno : +oggi().slice(0, 4);
  // mesi scelti (es. «1,3,5»); nessuno = tutto l'anno
  const mesi = [...new Set(String(req.query.mesi || req.query.mese || '').split(',').map(x => parseInt(x, 10)).filter(m => m >= 1 && m <= 12))];
  const sid = str(req.query.sede, 60), una = sid && sid !== 'tutte' ? tutte.find(s => s.id === sid) : null;
  if (sid && sid !== 'tutte' && !una) return bad(res, 403, 'Sede non tua.');
  const nelPeriodo = m => !mesi.length || mesi.includes(m);
  const out = { anno, mesi, sede: una?.id || 'tutte', errori: [] };
  // dati letti una volta sola, poi sommati per le sedi che servono (riquadri e tabella per sede)
  let K = null, PEND = null, RIFR = null, CRM = null, TK = null;
  try {
    const az = await finanza.aziendaToSmile();
    K = az && await inCache('fin', () => finanza.chiama(`/api/_appgestione/kpi?azienda=${encodeURIComponent(az)}`));
    if (!K || K.anno !== anno) { out.errori.push(`Nella Gestione finanziaria il Consuntivo aperto non è del ${anno}.`); K = null; } else out.voci = K.voci;
  } catch (e) { out.errori.push('Gestione finanziaria: ' + finanza.messaggio(e)); }
  try { // pending a oggi, senza i pazienti esclusi
    const { rows } = await db.q(`select sede, paziente, categoria, euro::float8 as euro from suite.pending_righe where slug = 'tosmile' and tipo = 'pending' and abs(incassato - eseguito) > 5`);
    await db.q(`create table if not exists pending_esclusi (k text primary key, da text not null default '', quando timestamptz not null default now())`);
    const esc = new Set((await db.q('select k from pending_esclusi')).rows.map(r => r.k));
    PEND = rows.filter(r => !esc.has(`${r.sede}|${r.paziente}`) && !esc.has(`${r.sede}|${r.paziente}|${r.categoria}`));
  } catch { /* resta vuoto */ }
  try { await RIF.migrate(); RIFR = (await db.q(`select sede, extract(month from data)::int as m from suite.rifacimenti where not tolto and extract(year from data) = $1`, [anno])).rows.filter(r => nelPeriodo(r.m)); } catch { /* resta vuoto */ }
  try { // CRM: ticket medio = incassato ÷ accettati; % concretizzazione = accettati ÷ presentati (senza i pagamenti dilazionati)
    CRM = (await crmDb.q(`select sede_id, count(*)::int as presentati, count(*) filter (where esito = 'A')::int as accettati,
        coalesce(sum(pagato) filter (where esito = 'A'), 0)::float8 as pagato from preventivi
      where sede_id = any($1) and anno = $2 and (cardinality($3::int[]) = 0 or mese = any($3::int[])) and upper(trim(coalesce(tipo_ov, ''))) <> 'PAGAMENTO DILAZIONATO' group by 1`,
      [tutte.map(s => s.id), anno, mesi])).rows;
  } catch { out.errori.push('CRM: lettura non riuscita.'); }
  try { TK = (await inCache('tk' + anno, () => accessi.ticketKpi(req.me.u, anno))).filter(r => nelPeriodo(r.mese)); } // ticket aperti nel periodo e loro costi
  catch (e) { out.errori.push(e.message || 'Ticket assistenza non raggiungibile.'); }
  const calcola = (sedi, intera) => {
    const ids = sedi.map(s => s.id), o = {};
    if (K) {
      const fin = intera ? K.sedi : [...new Map(sedi.map(s => sedeFin(K, s.nome)).filter(Boolean).map(f => [f.id, f])).values()];
      const t = { fatturato: 0, produzione: 0, costi: 0, fissi: 0, variabili: 0, medici: 0, laboratorio: 0, materiale: 0, personale: 0 };
      // fatturato del mese prima di ogni mese scelto (per la % di produzione: produzione del mese ÷ fatturato del mese prima)
      let fattPrima = 0, primaOk = true;
      for (const f of fin) f.mesi.forEach((x, i) => { if (!nelPeriodo(i + 1)) return; for (const k in t) t[k] += num(x[k]);
        if (i > 0) fattPrima += num(f.mesi[i - 1].fatturato); else if (f.fattDicPrec != null) fattPrima += num(f.fattDicPrec); else if (num(x.produzione)) primaOk = false; });
      t.fattPrima = primaOk ? fattPrima : null;
      o.fin = t;
    }
    o.pending = PEND ? PEND.filter(r => sedeAlfa(sedi, r.sede)).reduce((a, r) => a + r.euro, 0) : null;
    o.rifacimenti = RIFR ? RIFR.filter(r => finanza.trova(sedi, r.sede)).length : null;
    if (CRM) { const c = CRM.filter(r => ids.includes(r.sede_id)).reduce((a, r) => ({ p: a.p + r.presentati, a: a.a + r.accettati, e: a.e + r.pagato }), { p: 0, a: 0, e: 0 });
      o.crm = { presentati: c.p, accettati: c.a, ticket: c.a ? c.e / c.a : null, perc: c.p ? c.a / c.p : null }; }
    if (TK) { const q = TK.filter(r => intera || ids.includes(r.sede)); o.ticket = { n: q.reduce((a, r) => a + r.n, 0), costo: q.reduce((a, r) => a + num(r.costo), 0) }; }
    return o;
  };
  Object.assign(out, calcola(una ? [una] : tutte, !una && P.admin));
  // benchmark dal Budget della Gestione finanziaria (in %; ticket medio in €): della sede scelta o di tutta l'azienda
  const inPct = b => b && { margine: b.margine * 100, medici: b.medici * 100, laboratorio: b.laboratorio * 100, materiale: b.materiale * 100, personale: b.personale * 100,
    ticket: b.ticket || null, conc: b.conc != null ? b.conc * 100 : null };
  const budSede = s => { const f = K?.budget && sedeFin(K, s.nome); return f ? inPct(K.budget.sedi?.[f.id]) : null; };
  out.budget = una ? budSede(una) : inPct(K?.budget?.tot);
  // liquidità: solo nel totale dell'azienda (amministratore, tutte le sedi): saldo dei conti dell'ultimo mese compilato
  // fino alla fine del periodo (es. dicembre non ancora compilato → saldo di novembre)
  if (!una && P.admin && K && Array.isArray(K.liquidita)) {
    const fine = mesi.length ? Math.max(...mesi) : 12;
    const m = [...K.liquidita.keys()].filter(i => K.liquidita[i] != null && i + 1 <= fine).pop();
    out.liquidita = m == null ? { val: null } : { val: K.liquidita[m], mese: m + 1 };
  }
  // tabella in fondo: ogni sede con i suoi KPI (solo quando si guardano tutte le sedi)
  if (!una && tutte.length > 1) out.perSede = tutte.map(s => ({ id: s.id, nome: s.nome, ...calcola([s], false), budget: budSede(s) }));
  // dove porta ogni riquadro: si apre solo se la persona è abilitata a quella sezione
  const A = req.me.apps || {}, home = accessi.publicUrl();
  out.link = { finanza: A.finanza ? 'https://finanza.appgestione.it' : null, produzione: req.me.prod ? './?v=produzione' : null,
    pending: req.me.prod ? './?v=pending' : null, rifacimenti: req.me.prod ? './?v=rifacimenti' : null,
    crm: A.crm_dashboard ? '../crm/?v=dashboard' : null, ticket: A.ticket ? `${home}/sso/ticket` : null };
  res.set('Cache-Control', 'no-store').json(out);
}));
// benchmark (li decide l'amministratore): verde se il valore è uguale o migliore, rosso se è peggiore.
// Per i costi «migliore» vuol dire più basso. Percentuali in %, ticket medio in €. Vuoto = nessun colore.
// (prima si usano i valori del Budget della Gestione finanziaria, vedi /api/kpi; qui quelli scritti a mano che li sostituiscono)
const BENCH_K = ['prod', 'ticket', 'conc', 'margine', 'medici', 'personale', 'laboratorio', 'materiale'];
async function benchmark() {
  await db.q('create table if not exists kpi_benchmark (k text primary key, v numeric, da text not null default \'\', quando timestamptz not null default now())');
  const { rows } = await db.q('select k, v::float8 as v from kpi_benchmark');
  // valori scritti a mano nel Pannello: vincono sul Budget (vuoto = si usa il Budget). La % di produzione non è nel Budget: 85% se non scritta.
  const b = { prod: 85 }; for (const r of rows) if (BENCH_K.includes(r.k) && r.v != null) b[r.k] = r.v; return b;
}
app.get('/api/kpi/stato', needKpi, wrap(async (req, res) => res.json({ sedi: req.me.kpi.sedi, admin: req.me.kpi.admin, oggi: oggi(), home: accessi.publicUrl(), nome: req.me.nome, bench: await benchmark() })));
app.post('/api/kpi/benchmark', needKpi, wrap(async (req, res) => {
  if (!req.me.kpi.admin) return bad(res, 403, 'Solo l\'amministratore cambia i benchmark.');
  await benchmark();
  for (const k of BENCH_K) {
    if (!(k in (req.body || {}))) continue;
    const raw = String(req.body[k] ?? '').replace(',', '.').trim(), v = raw === '' ? null : Number(raw);
    if (v != null && !(isFinite(v) && v >= -1000 && v <= 1e7)) return bad(res, 400, 'Valore non valido.');
    await db.q(`insert into kpi_benchmark (k, v, da) values ($1, $2, $3) on conflict (k) do update set v = excluded.v, da = excluded.da, quando = now()`, [k, v, req.me.nome || '']);
  }
  log('kpi_benchmark', '', req.me.nome || '', null, req.body);
  res.json({ bench: await benchmark() });
}));
/* ---------- pagine ---------- */
app.get('/kpi', (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!req.me) return res.redirect(accessi.loginUrl(`${req.protocol}://${req.get('host')}${req.originalUrl}`));
  if (!req.me.kpi) return res.redirect(`${accessi.publicUrl()}/?noaccess=kpi`);
  res.sendFile(path.join(PUB, 'kpi.html'));
});
app.get('/', (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!req.me) return res.redirect(accessi.loginUrl(`${req.protocol}://${req.get('host')}${req.originalUrl}`));
  if (!req.me.perm && !req.me.pan && !req.me.prod) return res.redirect(`${accessi.publicUrl()}/?noaccess=rec`);
  res.sendFile(path.join(PUB, 'app.html'));
});
app.use(express.static(PUB, { index: false, maxAge: '1h' }));
app.use((err, req, res, next) => {
  if (err.status && err.status < 500) return bad(res, err.status, err.message);
  console.error('REC:', err.message);
  bad(res, err.status || 500, 'Errore del server. Riprova.');
});

// Azzeramento di Gestione Cassa dopo le prove (chiesto il 16/11/2026), una volta sola:
// 1) le spese di prova già mandate nel Consuntivo si tolgono (storno); 2) uscite, chiusure e versamenti si copiano
// in tabelle di riserva (*_prove, non usate dall'app) e poi si svuotano. La Produzione di UL non si tocca.
async function azzeraProve() {
  const FLAG = '_azzera_cassa_2026_11_16';
  await db.q('create table if not exists flags (k text primary key, il timestamptz not null default now())');
  if ((await db.q('select 1 from flags where k = $1', [FLAG])).rowCount) return;
  const { rows: mandate } = await db.q('select id from uscite where inviata_voce is not null');
  if (mandate.length) {
    await db.q('update uscite set annullata = true where id = any($1)', [mandate.map(r => r.id)]);
    await inviaUscite(mandate.map(r => r.id)); // se la Gestione finanziaria non risponde, si ferma qui e riprova al prossimo avvio
  }
  const c = await db.pool.connect();
  try {
    await c.query('begin');
    const n = {};
    for (const t of ['uscite', 'chiusure', 'versamenti']) {
      await c.query(`create table if not exists ${t}_prove as select * from ${t} where false`);
      await c.query(`insert into ${t}_prove select * from ${t}`);
      n[t] = (await c.query(`delete from ${t}`)).rowCount;
    }
    await c.query(`delete from storico where cosa not like 'produzione%'`);
    await c.query('insert into flags (k) values ($1)', [FLAG]);
    await c.query('commit');
    console.log(`REC: Gestione Cassa azzerata (uscite ${n.uscite}, chiusure ${n.chiusure}, versamenti ${n.versamenti}; tolte dal consuntivo ${mandate.length}).`);
  } catch (e) { await c.query('rollback').catch(() => {}); throw e; } finally { c.release(); }
}
async function start() {
  await db.migrate();
  azzeraProve().catch(e => console.warn('REC: azzeramento non riuscito, riprovo al prossimo avvio:', e.message));
}
module.exports = { app, start, allineaProduzione };
