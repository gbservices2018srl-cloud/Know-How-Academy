// Ore buca (app REC, Gestione della produzione): per sede, GIORNO e operatore, minuti liberi, lavorati, assenti e disdetti presi da AlfaDocs
// (vedi lib/alfadocs.js · oreBuca). Solo nomi dello staff e numeri: nessun dato dei pazienti. Si aggiorna con AlfaDocs ogni notte.
// (La prima versione salvava per mese in suite.ore_buca: quella tabella resta com'è, non si usa più e non si cancella.)
const { Pool } = require('pg');
const url = process.env.DATABASE_URL || '';
const pool = new Pool({ connectionString: url, ssl: process.env.PGSSL === 'true' || /\.render\.com/.test(url) ? { rejectUnauthorized: false } : false, max: 2 });
const q = (t, p) => pool.query(t, p);
const SLUG = 'tosmile';
let pronto = null;
const migrate = () => pronto || (pronto = q(`create schema if not exists suite;
  create table if not exists suite.ore_buca_giorni (slug text not null, sede text not null, giorno date not null, operatore text not null,
    liberi int not null default 0, lavorate int not null default 0, assenti int not null default 0, disdette int not null default 0,
    aggiornato timestamptz not null default now(), primary key (slug, sede, giorno, operatore));
  create table if not exists suite.ore_buca_letti (slug text not null, sede text not null, mese text not null, fino text not null default '',
    fatto timestamptz not null default now(), primary key (slug, sede, mese))`));

// salva i giorni di una sede letti da «da» a «fino» (stesso mese): i giorni/operatori che non ci sono più vanno a zero (non si cancella niente)
async function salva(sede, da, fino, righe) {
  await migrate();
  for (const r of righe) await q(`insert into suite.ore_buca_giorni (slug, sede, giorno, operatore, liberi, lavorate, assenti, disdette) values ($1,$2,$3,$4,$5,$6,$7,$8)
    on conflict (slug, sede, giorno, operatore) do update set liberi = excluded.liberi, lavorate = excluded.lavorate, assenti = excluded.assenti,
      disdette = excluded.disdette, aggiornato = now()`, [SLUG, sede, r.giorno, r.nome.slice(0, 120), r.liberi, r.lavorate, r.assenti, r.disdette]);
  await q(`update suite.ore_buca_giorni set liberi = 0, lavorate = 0, assenti = 0, disdette = 0, aggiornato = now()
    where slug = $1 and sede = $2 and giorno between $3 and $4 and (liberi + lavorate + assenti + disdette) > 0
      and not (to_char(giorno, 'YYYY-MM-DD') || '|' || operatore = any($5))`, [SLUG, sede, da, fino, righe.map(r => `${r.giorno}|${r.nome.slice(0, 120)}`)]);
  await q(`insert into suite.ore_buca_letti (slug, sede, mese, fino) values ($1,$2,$3,$4) on conflict (slug, sede, mese) do update set fino = excluded.fino, fatto = now()`, [SLUG, sede, da.slice(0, 7), fino]);
}
async function fatti() { await migrate(); return new Set((await q('select sede, mese from suite.ore_buca_letti where slug = $1', [SLUG])).rows.map(r => `${r.sede}|${r.mese}`)); }
// AlfaDocs dà gli spazi liberi solo da una certa data in poi (nel 2026: dalla fine di settembre). Per ogni sede si conta solo
// dal primo giorno con spazi liberi: prima non si sa quante ore erano aperte e la % sarebbe falsa.
const INIZIO = `with inizio as (select sede, min(giorno) as da from suite.ore_buca_giorni where slug = $1 and liberi > 0 group by 1)`;
async function inizi() { await migrate(); return (await q(`${INIZIO} select sede, to_char(da, 'YYYY-MM-DD') as da from inizio`, [SLUG])).rows; }
// somme per sede e operatore tra due giorni (compresi), più il totale per mese per il grafico
async function periodo(da, a) {
  await migrate();
  const dove = `from suite.ore_buca_giorni g join inizio i on i.sede = g.sede where g.slug = $1 and g.giorno between $2 and $3 and g.giorno >= i.da`;
  const tot = (await q(`${INIZIO} select g.sede, g.operatore, count(*)::int as giorni, sum(liberi)::int as liberi, sum(lavorate)::int as lavorate, sum(assenti)::int as assenti, sum(disdette)::int as disdette
    ${dove} and (liberi + lavorate + assenti) > 0 group by 1, 2`, [SLUG, da, a])).rows;
  const mesi = (await q(`${INIZIO} select g.sede, to_char(g.giorno, 'YYYY-MM') as mese, sum(liberi)::int as liberi, sum(lavorate)::int as lavorate, sum(assenti)::int as assenti, sum(disdette)::int as disdette
    ${dove} group by 1, 2`, [SLUG, da, a])).rows;
  return { tot, mesi };
}
module.exports = { migrate, salva, fatti, periodo, inizi };
