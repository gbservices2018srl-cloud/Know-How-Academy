// AlfaDocs → Consuntivo di Gestione finanziaria (To Smile): fatturato netto (fatture) e produzione di ogni sede, dall'1 del mese a oggi.
// Ogni notte alle 03:30 (e con «Aggiorna adesso»); il giorno 1 si chiude anche il mese appena finito.
// Si scrive solo il mese indicato; Gestione finanziaria salva prima una copia e segnala i numeri scritti a mano diversi.
const { Pool } = require('pg');
const S = require('../lib/suite');
const AD = require('../lib/alfadocs');
const FIN = require('../lib/finanza');
const PENDING = require('./alfadocs-pending');
const RIF = require('./rifacimenti');
const PREST = require('./prestazioni');
const BUCA = require('./ore-buca');

const url = process.env.DATABASE_URL || '';
const pool = new Pool({ connectionString: url, ssl: process.env.PGSSL === 'true' || /\.render\.com/.test(url) ? { rejectUnauthorized: false } : false, max: 2 });
const q = (t, p) => pool.query(t, p);
let pronto = null;
const migrate = () => pronto || (pronto = q(`create schema if not exists suite;
  create table if not exists suite.alfadocs_mappa (slug text not null, sede text not null, site_id text not null, primary key (slug, sede));
  create table if not exists suite.alfadocs_esiti (slug text not null, mese text not null, sede text not null, incassato numeric, produzione numeric,
    prestazioni int, stato text not null default '', errore text not null default '', aggiornato timestamptz not null default now(), primary key (slug, mese, sede));
  create table if not exists suite.alfadocs_differenze (id serial primary key, slug text not null, mese text not null, sede text not null, site_id text not null,
    campo text not null, prima numeric not null, alfadocs numeric not null, il timestamptz not null default now(), esito text not null default '');
  -- listini AlfaDocs della polispecialistica (imparati dai piani delle sue fatture): la produzione dei piani con quel listino va alla polispecialistica
  create table if not exists suite.alfadocs_poli_listini (slug text not null, sede text not null, listino text not null, visto timestamptz not null default now(),
    primary key (slug, sede, listino))`));
const SLUG = 'tosmile';
const roma = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Rome' }).format(new Date());
const fineMese = (anno, mese) => new Date(Date.UTC(anno, mese, 0)).toISOString().slice(0, 10);
const ieri = () => { const d = new Date(roma() + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() - 1); return d.toISOString().slice(0, 10); };
// Ore buca di una sede in un mese: fino a ieri (oggi e i giorni dopo non sono ancora «buca»)
async function salvaOreBuca(sede, da, a) {
  const fino = a < ieri() ? a : ieri(); if (fino < da) return null;
  const R = await AD.oreBuca(AD.chiaveDi(sede), da, fino);
  await BUCA.salva(sede, da, fino, R);
  return R;
}

let corsa = null; // aggiornamento in corso (uno alla volta)
const stato = { inCorso: false, sedeInCorso: '', fase: '', iniziato: null, finito: null, errore: '' };

async function sediFinanza(anno, mese) {
  const az = await FIN.aziendaToSmile(); if (!az) throw new Error('Non trovo l’azienda To Smile in Gestione finanziaria.');
  const c = await FIN.chiama(`/api/_appgestione/consuntivo?azienda=${encodeURIComponent(az)}&anno=${anno}&mese=${mese}`);
  return { azienda: az, anno: c.annoNelGestionale, sedi: (c.sedi || []).map(s => ({ id: s.id, nome: s.nome })) };
}
// la polispecialistica dentro la chiave di una sede (es. «POLIMEDICA CABRAS»): riga a parte, va nella sua sede del consuntivo
const nomePoli = sede => 'POLIMEDICA ' + sede;
async function righePoli() { await migrate(); return (await q(`select distinct sede from suite.alfadocs_esiti where slug = $1 and sede like 'POLIMEDICA %'
  union select sede from suite.alfadocs_mappa where slug = $1 and sede like 'POLIMEDICA %'`, [SLUG])).rows.map(r => r.sede); }
async function mappa() { await migrate(); return Object.fromEntries((await q('select sede, site_id from suite.alfadocs_mappa where slug = $1', [SLUG])).rows.map(r => [r.sede, r.site_id])); }

// aggiorna un mese (anno, mese 1-12) per tutte le sedi con la chiave
async function aggiornaMese(anno, mese, finoA) {
  const da = `${anno}-${String(mese).padStart(2, '0')}-01`, a = finoA || fineMese(anno, mese), chiaveMese = da.slice(0, 7);
  const fin = await sediFinanza(anno, mese), M = await mappa();
  if (fin.anno !== anno) throw new Error(`In Gestione finanziaria il consuntivo aperto è del ${fin.anno}: il ${anno} non si aggiorna.`);
  const daScrivere = [];
  const errore = (sede, m) => q(`insert into suite.alfadocs_esiti (slug, mese, sede, stato, errore) values ($1,$2,$3,'errore',$4)
    on conflict (slug, mese, sede) do update set stato = 'errore', errore = excluded.errore, aggiornato = now()`, [SLUG, chiaveMese, sede, String(m).slice(0, 300)]);
  // la polispecialistica va SOLO in una sede di Gestione finanziaria che ha «polimed» nel nome (mai nella sede dentale)
  const sitoPoli = nome => {
    const sede = FIN.normSede(nome.replace(/^POLIMEDICA /, '')), pol = fin.sedi.filter(s => /polimed/.test(FIN.normSede(s.nome)));
    const k = s => FIN.normSede(s.nome).replace(/polimedica|polimed/g, '');
    const c = pol.filter(s => k(s) && (k(s) === sede || sede.startsWith(k(s)) || k(s).startsWith(sede.slice(0, 5))));
    return c.length === 1 ? c[0] : null;
  };
  const sito = nome => M[nome] ? fin.sedi.find(s => s.id === M[nome]) : nome.startsWith('POLIMEDICA ') ? sitoPoli(nome) : FIN.trova(fin.sedi, nome);
  for (const sede of AD.chiavi()) {
    stato.sedeInCorso = sede;
    const site = sito(sede);
    try {
      if (!site) throw new Error('scegli a quale sede del consuntivo va');
      const noti = (await q('select listino from suite.alfadocs_poli_listini where slug = $1 and sede = $2', [SLUG, sede])).rows.map(r => r.listino);
      const t0 = Date.now(); console.log(`AlfaDocs → Consuntivo: ${chiaveMese} · ${sede} · inizio`);
      const r = await AD.calcola(AD.chiaveDi(sede), da, a, f => { stato.fase = f; }, noti, sede);
      console.log(`AlfaDocs → Consuntivo: ${chiaveMese} · ${sede} · fatto in ${Math.round((Date.now() - t0) / 1000)} s (${r.pazienti} pazienti, ${r.piani} piani di cura, ${r.prestazioni} prestazioni eseguite)`);
      await PENDING.ricordaPiani(sede, r.pianiIds).catch(e => console.warn('Pending (piani):', e.message));
      await RIF.salvaAlfaDocs(sede, r.rifacimenti).catch(e => console.warn('Rifacimenti:', e.message));
      if (anno >= 2026) await PREST.salva(sede, chiaveMese, r.voci).catch(e => console.warn('Prestazioni analitiche:', e.message));
      if (anno >= 2026) await salvaOreBuca(sede, da, a).catch(e => console.warn('Ore buca:', e.message));
      // nel Consuntivo il «fatturato» è il fatturato NETTO delle fatture (non gli incassi); la polispecialistica è tolta e va nella sua sede
      daScrivere.push({ sede, siteId: site.id, incassato: r.fatturato, produzione: r.produzione, prestazioni: r.prestazioni });
      for (const l of r.poli.listini) await q(`insert into suite.alfadocs_poli_listini (slug, sede, listino) values ($1,$2,$3)
        on conflict (slug, sede, listino) do update set visto = now()`, [SLUG, sede, l]);
      if (r.poli.fatturato || r.poli.produzione || r.poli.listini.length) {
        const np = nomePoli(sede), sp = sito(np);
        if (sp) daScrivere.push({ sede: np, siteId: sp.id, incassato: r.poli.fatturato, produzione: r.poli.produzione, prestazioni: r.poli.prestazioni });
        else await q(`insert into suite.alfadocs_esiti (slug, mese, sede, incassato, produzione, prestazioni, stato, errore) values ($1,$2,$3,$4,$5,$6,'errore',$7)
          on conflict (slug, mese, sede) do update set incassato = excluded.incassato, produzione = excluded.produzione, prestazioni = excluded.prestazioni, stato = 'errore', errore = excluded.errore, aggiornato = now()`,
          [SLUG, chiaveMese, np, r.poli.fatturato, r.poli.produzione, r.poli.prestazioni, 'scegli a quale sede del consuntivo va (o creala in Gestione finanziaria)']);
      }
    } catch (e) {
      console.warn(`AlfaDocs → Consuntivo: ${chiaveMese} · ${sede} · errore: ${e.message}`);
      await errore(sede, e.message);
    }
  }
  if (!daScrivere.length) return;
  const r = await FIN.scrivi('/api/_appgestione/alfadocs', { azienda: fin.azienda, anno, mese, sedi: daScrivere.map(x => ({ sedeId: x.siteId, incassato: x.incassato, produzione: x.produzione })) });
  for (const x of daScrivere) {
    await q(`insert into suite.alfadocs_esiti (slug, mese, sede, incassato, produzione, prestazioni, stato, errore) values ($1,$2,$3,$4,$5,$6,'ok','')
      on conflict (slug, mese, sede) do update set incassato = excluded.incassato, produzione = excluded.produzione, prestazioni = excluded.prestazioni, stato = 'ok', errore = '', aggiornato = now()`,
      [SLUG, chiaveMese, x.sede, x.incassato, x.produzione, x.prestazioni]);
  }
  for (const d of r.differenze || []) {
    const sede = (daScrivere.find(x => x.siteId === d.sedeId) || {}).sede || '';
    await q(`insert into suite.alfadocs_differenze (slug, mese, sede, site_id, campo, prima, alfadocs) values ($1,$2,$3,$4,$5,$6,$7)`, [SLUG, chiaveMese, sede, d.sedeId, d.campo, d.prima, d.alfadocs]);
  }
  // REC · Produzione di UL: la tabella (che serve alle classifiche) si allinea subito al Consuntivo
  try { await require('../cassa/server').allineaProduzione(anno, true); } catch (e) { console.warn('AlfaDocs → REC produzione:', e.message); }
  console.log(`AlfaDocs → Consuntivo: ${chiaveMese} aggiornato per ${daScrivere.length} sedi (${daScrivere.map(x => x.sede).join(', ')})${(r.differenze || []).length ? `, ${r.differenze.length} differenze da vedere` : ''}`);
}
// una lettura di AlfaDocs alla volta (aggiornamento e recupero dei mesi passati non si sovrappongono)
let fila = Promise.resolve();
const inFila = fn => { const p = fila.then(fn); fila = p.catch(() => {}); return p; };
function aggiorna(ancheMesePrima = false) {
  if (corsa) return corsa;
  stato.inCorso = true; stato.errore = ''; stato.iniziato = new Date().toISOString();
  corsa = inFila(async () => {
    await migrate();
    const oggi = roma(), anno = +oggi.slice(0, 4), mese = +oggi.slice(5, 7);
    // il giorno 1 (e il 2, se la notte prima non è andata) si chiude il mese appena finito
    if (ancheMesePrima || +oggi.slice(8, 10) <= 2) { const pa = mese === 1 ? anno - 1 : anno, pm = mese === 1 ? 12 : mese - 1; await aggiornaMese(pa, pm).catch(e => console.error('AlfaDocs → Consuntivo (mese finito):', e.message)); }
    await aggiornaMese(anno, mese, oggi);
    // poi il Pending dell'app REC (stessi dati AlfaDocs)
    stato.sedeInCorso = 'Pending'; await PENDING.aggiorna(f => { stato.fase = f; }).catch(e => console.error('Pending:', e.message));
  }).catch(e => { stato.errore = e.message; console.error('AlfaDocs → Consuntivo:', e.message); }).finally(() => { corsa = null; stato.inCorso = false; stato.sedeInCorso = ''; stato.fase = ''; stato.finito = new Date().toISOString(); });
  return corsa;
}

function monta(app, { wrap, bad }) {
  if (S.TENANT) return; // per ora solo To Smile
  const soloTitolare = (req, res, next) => req.user?.owner ? next() : bad(res, 403, 'Solo il proprietario.');
  app.get('/api/collegamenti/alfadocs/consuntivo', soloTitolare, wrap(async (req, res) => {
    await migrate();
    const oggi = roma(), anno = +oggi.slice(0, 4), mese = +oggi.slice(5, 7), chiaveMese = oggi.slice(0, 7);
    let fin = null, errFin = '';
    try { fin = await sediFinanza(anno, mese); } catch (e) { errFin = FIN.messaggio(e); }
    const M = await mappa();
    const esiti = Object.fromEntries((await q('select * from suite.alfadocs_esiti where slug = $1 and mese = $2', [SLUG, chiaveMese])).rows.map(r => [r.sede, r]));
    const poliNomi = new Set(await righePoli());
    const { rows: lis } = await q('select sede, listino from suite.alfadocs_poli_listini where slug = $1', [SLUG]);
    const sedi = AD.chiavi().flatMap(s => [s, ...(poliNomi.has(nomePoli(s)) ? [nomePoli(s)] : [])]).map(sede => {
      const site = fin ? (M[sede] ? fin.sedi.find(s => s.id === M[sede]) : FIN.trova(fin.sedi, sede)) : null;
      const e = esiti[sede];
      return { sede, siteId: site?.id || '', sceltaAMano: !!M[sede], incassato: e ? Number(e.incassato) : null, produzione: e ? Number(e.produzione) : null,
        prestazioni: e?.prestazioni ?? null, stato: e?.stato || '', errore: e?.errore || '', aggiornato: e?.aggiornato || null,
        listiniPoli: sede.startsWith('POLIMEDICA ') ? lis.filter(o => nomePoli(o.sede) === sede).length : 0 };
    });
    const { rows: diff } = await q(`select id, mese, sede, campo, prima, alfadocs, il from suite.alfadocs_differenze where slug = $1 and esito = '' order by il`, [SLUG]);
    res.set('Cache-Control', 'no-store').json({ mese: chiaveMese, sedi, sediConsuntivo: fin?.sedi || [], errFin, stato,
      differenze: diff.map(d => ({ ...d, prima: Number(d.prima), alfadocs: Number(d.alfadocs) })) });
  }));
  app.post('/api/collegamenti/alfadocs/consuntivo/aggiorna', soloTitolare, (req, res) => { aggiorna(true); res.json({ ok: true, stato }); });  // a mano: anche il mese prima
  app.put('/api/collegamenti/alfadocs/consuntivo/mappa', soloTitolare, wrap(async (req, res) => {
    await migrate();
    const sede = String(req.body?.sede || ''), site = String(req.body?.siteId || '');
    if (!AD.chiavi().includes(sede) && !AD.chiavi().some(k => nomePoli(k) === sede)) return bad(res, 400, 'Sede non valida.');
    if (site) await q(`insert into suite.alfadocs_mappa (slug, sede, site_id) values ($1,$2,$3) on conflict (slug, sede) do update set site_id = excluded.site_id`, [SLUG, sede, site]);
    else await q('delete from suite.alfadocs_mappa where slug = $1 and sede = $2', [SLUG, sede]); // torna alla scelta automatica per nome
    res.json({ ok: true });
  }));
  // differenza: «visto» oppure «rimetti il mio valore» (la casella resta a mano per quel mese)
  app.post('/api/collegamenti/alfadocs/consuntivo/differenza/:id', soloTitolare, wrap(async (req, res) => {
    await migrate();
    const { rows: [d] } = await q(`select * from suite.alfadocs_differenze where id = $1 and slug = $2 and esito = ''`, [parseInt(req.params.id, 10) || 0, SLUG]);
    if (!d) return bad(res, 404, 'Differenza già gestita.');
    if (req.body?.azione === 'ripristina') {
      const az = await FIN.aziendaToSmile();
      try { await FIN.scrivi('/api/_appgestione/alfadocs/ripristina', { azienda: az, anno: +d.mese.slice(0, 4), mese: +d.mese.slice(5, 7), sedeId: d.site_id, campo: d.campo, valore: Number(d.prima) }); }
      catch (e) { return bad(res, 502, FIN.messaggio(e)); }
    }
    await q(`update suite.alfadocs_differenze set esito = $2 where id = $1`, [d.id, req.body?.azione === 'ripristina' ? 'ripristinato' : 'visto']);
    res.json({ ok: true });
  }));
}
// Prestazioni analitiche: i mesi del 2026 già chiusi (prima che esistesse la sezione) si leggono da AlfaDocs una volta sola,
// sede per sede, senza scrivere niente nel Consuntivo. Se il servizio riparte, riprende da dove era arrivato.
async function recuperaPrestazioni() {
  if (S.TENANT || !AD.configurato()) return;
  const oggi = roma(), anno = +oggi.slice(0, 4), meseOra = +oggi.slice(5, 7);
  if (anno < 2026) return;
  const noti = await PREST.fatti();
  const da = [];
  for (let y = 2026; y <= anno; y++) for (let m = 1; m <= (y === anno ? meseOra : 12); m++) for (const sede of AD.chiavi()) {
    const k = `${y}-${String(m).padStart(2, '0')}`; if (!noti.has(`${sede}|${k}`)) da.push({ sede, y, m, k });
  }
  if (!da.length) return;
  console.log(`Prestazioni analitiche: recupero di ${da.length} mesi-sede da AlfaDocs`);
  for (const x of da) {
    await inFila(async () => {
      const t0 = Date.now(), corrente = x.y === anno && x.m === meseOra;
      const lis = (await q('select listino from suite.alfadocs_poli_listini where slug = $1 and sede = $2', [SLUG, x.sede])).rows.map(r => r.listino);
      const r = await AD.calcola(AD.chiaveDi(x.sede), `${x.k}-01`, corrente ? oggi : fineMese(x.y, x.m), () => {}, lis, x.sede);
      await PREST.salva(x.sede, x.k, r.voci);
      console.log(`Prestazioni analitiche: ${x.k} · ${x.sede} · ${r.voci.reduce((a, v) => a + v.n, 0)} prestazioni in ${Math.round((Date.now() - t0) / 1000)} s`);
    }).catch(e => console.warn(`Prestazioni analitiche: ${x.k} · ${x.sede} · errore: ${e.message}`));
  }
  console.log('Prestazioni analitiche: recupero finito');
  await PREST.riepilogo(anno).catch(() => {});
}
// Ore buca: i mesi del 2026 (fino a ieri) si leggono una volta sola; poi li aggiorna la notte
async function recuperaOreBuca() {
  if (S.TENANT || !AD.configurato()) return;
  const oggi = roma(), anno = +oggi.slice(0, 4), meseOra = +oggi.slice(5, 7);
  const noti = await BUCA.fatti(), da = [];
  for (let y = 2026; y <= anno; y++) for (let m = 1; m <= (y === anno ? meseOra : 12); m++) for (const sede of AD.chiavi()) {
    const k = `${y}-${String(m).padStart(2, '0')}`; if (!noti.has(`${sede}|${k}`)) da.push({ sede, k, fine: fineMese(y, m) });
  }
  if (!da.length) return;
  console.log(`Ore buca: recupero di ${da.length} mesi-sede da AlfaDocs`);
  for (const x of da) {
    await inFila(async () => { const t0 = Date.now(), R = await salvaOreBuca(x.sede, `${x.k}-01`, x.fine);
      if (R) console.log(`Ore buca: ${x.k} · ${x.sede} · ${R.length} giorni-medico, spazi liberi letti ${R.spazi}, ore libere ${Math.round(R.reduce((t, r) => t + r.liberi, 0) / 60)}, lavorate ${Math.round(R.reduce((t, r) => t + r.lavorate, 0) / 60)} · ${Math.round((Date.now() - t0) / 1000)} s`); })
      .catch(e => console.warn(`Ore buca: ${x.k} · ${x.sede} · errore: ${e.message}`));
  }
  console.log('Ore buca: recupero finito');
}
// ogni 10 minuti: alle 03:30 (ora italiana) parte l'aggiornamento della notte, una volta al giorno
let fattoIl = '';
function pianifica() {
  if (S.TENANT) return;
  setTimeout(() => recuperaOreBuca().catch(e => console.warn('Ore buca (recupero):', e.message))
    .then(() => recuperaPrestazioni()).catch(e => console.warn('Prestazioni analitiche (recupero):', e.message)), 4 * 60000).unref();
  setInterval(() => {
    if (!AD.configurato()) return;
    const ora = new Intl.DateTimeFormat('it-IT', { timeZone: 'Europe/Rome', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date());
    const g = roma();
    if (ora >= '03:30' && ora < '05:00' && fattoIl !== g) { fattoIl = g; aggiorna(); }
  }, 10 * 60000).unref();
}
module.exports = { monta, pianifica, aggiorna };
