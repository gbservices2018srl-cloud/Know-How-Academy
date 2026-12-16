// Pending dell'app REC (da AlfaDocs): per ogni piano di cura incassato − eseguito.
//   Pending      = piano ACCETTATO con incassato maggiore dell'eseguito; si divide per categoria secondo le prestazioni ancora da fare
//                  (categoria dal Listino & margini della Gestione finanziaria, vedi lib/categorie.js).
//   Da incassare = piano accettato o chiuso con eseguito maggiore dell'incassato.
// I piani si trovano dalle fatture (la prima volta gli ultimi 36 mesi, poi gli ultimi 2) e dai piani letti dal Consuntivo ogni mese.
// Si aggiorna dopo l'aggiornamento AlfaDocs → Consuntivo (ogni notte e con «Aggiorna adesso»).
// Nomi dei pazienti: solo in queste tabelle (le legge l'app REC), mai nei log.
const { Pool } = require('pg');
const AD = require('../lib/alfadocs');
const FIN = require('../lib/finanza');
const CAT = require('../lib/categorie');

const url = process.env.DATABASE_URL || '';
const pool = new Pool({ connectionString: url, ssl: process.env.PGSSL === 'true' || /\.render\.com/.test(url) ? { rejectUnauthorized: false } : false, max: 2 });
const q = (t, p) => pool.query(t, p);
const SLUG = 'tosmile', MESI_INIZIO = 36, SOGLIA = 5; // differenze fino a 5 € (bollo, arrotondamenti) non contano
let pronto = null;
const migrate = () => pronto || (pronto = q(`create schema if not exists suite;
  create table if not exists suite.pending_piani (slug text not null, sede text not null, piano text not null, paziente text not null default '', stato text not null default '',
    listino text not null default '', incassato numeric not null default 0, eseguito numeric not null default 0, controllato timestamptz, primary key (slug, sede, piano));
  create table if not exists suite.pending_pazienti (slug text not null, sede text not null, paziente text not null, nome text not null default '', primary key (slug, sede, paziente));
  create table if not exists suite.pending_righe (slug text not null, sede text not null, paziente text not null, nome text not null default '', tipo text not null,
    categoria text not null default '', euro numeric not null, eseguito numeric not null default 0, incassato numeric not null default 0);
  create index if not exists pending_righe_sede on suite.pending_righe (slug, sede);
  create table if not exists suite.pending_voci (slug text not null, sede text not null, paziente text not null, piano text not null, voce text not null default '',
    categoria text not null default '', valore numeric not null default 0);
  create index if not exists pending_voci_paz on suite.pending_voci (slug, sede, paziente);
  create table if not exists suite.pending_sedi (slug text not null, sede text not null, inizio_fatto boolean not null default false, aggiornato timestamptz,
    piani int not null default 0, errore text not null default '', primary key (slug, sede))`));
const oggi = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Rome' }).format(new Date());
const meno = mesi => { const d = new Date(); d.setUTCMonth(d.getUTCMonth() - mesi); return d.toISOString().slice(0, 10); };
const r2 = v => Math.round(v * 100) / 100;

// piani letti dal Consuntivo (id piano, id paziente): si ricordano per il Pending
async function ricordaPiani(sede, coppie) {
  if (!coppie?.length) return;
  await migrate();
  const ids = coppie.map(([p]) => String(p)), paz = coppie.map(([, x]) => x != null ? String(x) : '');
  await q(`insert into suite.pending_piani (slug, sede, piano, paziente) select $1, $2, p, z from unnest($3::text[], $4::text[]) as t(p, z)
    on conflict (slug, sede, piano) do update set paziente = case when excluded.paziente <> '' then excluded.paziente else suite.pending_piani.paziente end`, [SLUG, sede, ids, paz]);
}

async function listino() {
  try {
    const az = await FIN.aziendaToSmile(); if (!az) return [];
    return (await FIN.chiama(`/api/_appgestione/listino?azienda=${encodeURIComponent(az)}`)).listino || [];
  } catch (e) { console.warn('Pending: listino della Gestione finanziaria non letto:', FIN.messaggio(e)); return []; }
}

async function aggiornaSede(sede, cat, avanza) {
  const chiave = AD.chiaveDi(sede), B = await AD.base(chiave);
  const { rows: [st] } = await q('select inizio_fatto from suite.pending_sedi where slug = $1 and sede = $2', [SLUG, sede]);
  // 1) piani dalle fatture
  const fatti = !!st?.inizio_fatto;
  const nuovi = await AD.pianiDalleFatture(chiave, meno(fatti ? 2 : MESI_INIZIO), oggi(), f => avanza(`${sede}: ${f}`));
  await q(`insert into suite.pending_piani (slug, sede, piano) select $1, $2, unnest($3::text[]) on conflict do nothing`, [SLUG, sede, [...nuovi]]);
  // 2) situazione dei piani: si rileggono quelli aperti, non pari, appena trovati o non controllati da 30 giorni
  const { rows: da } = await q(`select piano from suite.pending_piani where slug = $1 and sede = $2 and (controllato is null or stato <> 'closed'
    or abs(incassato - eseguito) > $3 or controllato < now() - interval '30 days' or piano = any($4))`, [SLUG, sede, SOGLIA, [...nuovi].slice(-300)]);
  let k = 0;
  for (const { piano } of da) {
    if (++k % 50 === 0) avanza(`${sede}: piani ${k} su ${da.length}`);
    try {
      const s = await AD.situazionePiano(chiave, piano, B);
      await q(`update suite.pending_piani set stato = $3, paziente = case when $4 <> '' then $4 else paziente end, listino = $5, incassato = $6, eseguito = $7, controllato = now()
        where slug = $1 and sede = $2 and piano = $8`, [SLUG, sede, s.stato, s.paziente, s.listino, s.incassato, s.eseguito, piano]);
    } catch { /* piano non leggibile: si riprova la volta dopo */ }
  }
  // 3) righe del Pending e del Da incassare
  const poliL = new Set((await q('select listino from suite.alfadocs_poli_listini where slug = $1 and sede = $2', [SLUG, sede]).catch(() => ({ rows: [] }))).rows.map(r => r.listino));
  const { rows: piani } = await q(`select piano, paziente, stato, listino, incassato::float8 as inc, eseguito::float8 as ese from suite.pending_piani
    where slug = $1 and sede = $2 and paziente <> '' and ((stato = 'accepted' and incassato - eseguito > $3) or (stato in ('accepted', 'closed') and eseguito - incassato > $3))`, [SLUG, sede, SOGLIA]);
  const righe = [], voci = [];   // voci = prestazioni ancora da fare dei piani in pending (scheda del paziente nell'app REC)
  // prima si leggono le prestazioni da fare di tutti i piani in pending, poi si danno le categorie:
  // una voce vecchia (nome non più nel listino) prende la branca di una voce dello STESSO paziente con una parola importante uguale
  // (es. «Lembo …» vecchio → Chirurgia, se il paziente ha un «Lembo …» del listino nuovo): così non resta in «Voci vecchie» e conta una volta sola
  const FARE = new Map();
  for (const p of piani) if (p.inc - p.ese > SOGLIA) FARE.set(p.piano, await AD.daFareDelPiano(chiave, p.piano, B));
  const GENERICHE = new Set(['elemento', 'elementi', 'arcata', 'arcate', 'superiore', 'inferiore', 'definitiva', 'definitivo', 'provvisoria', 'provvisorio', 'singolo', 'singola',
    'dente', 'denti', 'completa', 'completo', 'parziale', 'compreso', 'compresa', 'esclusi', 'escluso', 'inclusi', 'incluso', 'seduta', 'sedute', 'quadrante', 'prestazione', 'terapia', 'trattamento']);
  const paroleForti = v => CAT.norm(v).split(' ').filter(w => w.length >= 5 && !GENERICHE.has(w));
  const branchePaz = new Map();   // paziente → parola → categoria (dalle sue voci già associate al listino)
  for (const p of piani) for (const e of FARE.get(p.piano) || []) {
    const c = cat(e.voce); if (c === CAT.VECCHIE || c === CAT.SENZA) continue;
    const m = branchePaz.get(p.paziente) || new Map(); for (const w of paroleForti(e.voce)) if (!m.has(w)) m.set(w, c); branchePaz.set(p.paziente, m);
  }
  const catPaz = (paz, voce) => { const c = cat(voce); if (c !== CAT.VECCHIE) return c; const m = branchePaz.get(paz); if (m) for (const w of paroleForti(voce)) if (m.has(w)) return m.get(w); return c; };
  for (const p of piani) {
    const sedeR = poliL.has(p.listino) ? 'POLIMEDICA ' + sede : sede, diff = p.inc - p.ese;
    if (diff > SOGLIA) {
      // pending diviso fra le categorie delle prestazioni ancora da fare (in proporzione al loro valore)
      const fare = FARE.get(p.piano) || [], quote = {};
      for (const e of fare) { const c = sedeR !== sede ? 'Polispecialistica' : catPaz(p.paziente, e.voce); quote[c] = (quote[c] || 0) + e.valore; voci.push([sedeR, p.paziente, p.piano, e.voce, c, e.valore]); }
      const tot = Object.values(quote).reduce((a, b) => a + b, 0);
      if (!tot) righe.push([sedeR, p.paziente, 'pending', sedeR !== sede ? 'Polispecialistica' : CAT.SENZA, r2(diff), p.ese, p.inc]);
      else for (const [c, v] of Object.entries(quote)) righe.push([sedeR, p.paziente, 'pending', c, r2(diff * v / tot), p.ese, p.inc]);
    } else righe.push([sedeR, p.paziente, 'incassare', '', r2(-diff), p.ese, p.inc]);
  }
  // 4) nomi dei pazienti (solo quelli che mancano)
  const pazienti = [...new Set(righe.map(r => r[1]))];
  const { rows: noti } = await q('select paziente from suite.pending_pazienti where slug = $1 and sede = $2 and paziente = any($3) and nome <> \'\'', [SLUG, sede, pazienti]);
  const giaNoti = new Set(noti.map(r => r.paziente));
  for (const z of pazienti.filter(x => !giaNoti.has(x))) {
    const nome = await AD.nomePaziente(chiave, z, B);
    if (nome) await q(`insert into suite.pending_pazienti (slug, sede, paziente, nome) values ($1,$2,$3,$4) on conflict (slug, sede, paziente) do update set nome = excluded.nome`, [SLUG, sede, z, nome]);
  }
  // 5) si sostituiscono le righe della sede (sono numeri calcolati: si rifanno ogni volta)
  const c = await pool.connect();
  try {
    await c.query('begin');
    await c.query(`delete from suite.pending_righe where slug = $1 and (sede = $2 or sede = $3)`, [SLUG, sede, 'POLIMEDICA ' + sede]);
    await c.query(`delete from suite.pending_voci where slug = $1 and (sede = $2 or sede = $3)`, [SLUG, sede, 'POLIMEDICA ' + sede]);
    for (const [s, z, piano, voce, categoria, valore] of voci)
      await c.query(`insert into suite.pending_voci (slug, sede, paziente, piano, voce, categoria, valore) values ($1,$2,$3,$4,$5,$6,$7)`, [SLUG, s, z, piano, voce.slice(0, 200), categoria, valore]);
    for (const [s, z, tipo, categoria, euro, ese, inc] of righe)
      await c.query(`insert into suite.pending_righe (slug, sede, paziente, nome, tipo, categoria, euro, eseguito, incassato)
        values ($1,$2,$3,coalesce((select nome from suite.pending_pazienti where slug = $1 and sede = $9 and paziente = $3), ''),$4,$5,$6,$7,$8)`, [SLUG, s, z, tipo, categoria, euro, ese, inc, sede]);
    await c.query(`insert into suite.pending_sedi (slug, sede, inizio_fatto, aggiornato, piani, errore) values ($1,$2,true,now(),$3,'')
      on conflict (slug, sede) do update set inizio_fatto = true, aggiornato = now(), piani = excluded.piani, errore = ''`, [SLUG, sede, da.length]);
    await c.query('commit');
  } catch (e) { await c.query('rollback').catch(() => {}); throw e; } finally { c.release(); }
  const P = righe.filter(r => r[2] === 'pending'), I = righe.filter(r => r[2] === 'incassare');
  console.log(`Pending ${sede}: ${da.length} piani controllati · pending ${new Set(P.map(r => r[1])).size} pazienti ${r2(P.reduce((a, r) => a + r[4], 0))} € · da incassare ${I.length} piani ${r2(I.reduce((a, r) => a + r[4], 0))} €`);
}

async function aggiorna(avanza = () => {}) {
  await migrate();
  const cat = CAT.classificatore(await listino());
  for (const sede of AD.chiavi()) {
    const t0 = Date.now();
    try { await aggiornaSede(sede, cat, avanza); console.log(`Pending ${sede}: fatto in ${Math.round((Date.now() - t0) / 1000)} s`); }
    catch (e) {
      console.warn(`Pending ${sede}: errore: ${e.message}`);
      await q(`insert into suite.pending_sedi (slug, sede, errore) values ($1,$2,$3) on conflict (slug, sede) do update set errore = excluded.errore`, [SLUG, sede, String(e.message).slice(0, 300)]).catch(() => {});
    }
  }
}
module.exports = { aggiorna, ricordaPiani, migrate };
