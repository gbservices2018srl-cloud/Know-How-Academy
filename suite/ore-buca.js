// Ore buca (app REC, Gestione della produzione): per sede, mese e operatore, minuti liberi, lavorati, assenti e disdetti presi da AlfaDocs
// (vedi lib/alfadocs.js · oreBuca). Solo nomi dello staff e numeri: nessun dato dei pazienti. Si aggiorna con AlfaDocs ogni notte.
const { Pool } = require('pg');
const url = process.env.DATABASE_URL || '';
const pool = new Pool({ connectionString: url, ssl: process.env.PGSSL === 'true' || /\.render\.com/.test(url) ? { rejectUnauthorized: false } : false, max: 2 });
const q = (t, p) => pool.query(t, p);
const SLUG = 'tosmile';
let pronto = null;
const migrate = () => pronto || (pronto = q(`create schema if not exists suite;
  create table if not exists suite.ore_buca (slug text not null, sede text not null, mese text not null, operatore text not null,
    giorni int not null default 0, liberi int not null default 0, lavorate int not null default 0, assenti int not null default 0, disdette int not null default 0,
    aggiornato timestamptz not null default now(), primary key (slug, sede, mese, operatore));
  create table if not exists suite.ore_buca_mesi (slug text not null, sede text not null, mese text not null, fino text not null default '',
    fatto timestamptz not null default now(), primary key (slug, sede, mese))`));

// salva gli operatori di una sede in un mese ('YYYY-MM'), letti fino al giorno «fino»: chi non c'è più va a zero (non si cancella niente)
async function salva(sede, mese, ops, fino) {
  await migrate();
  for (const o of ops) await q(`insert into suite.ore_buca (slug, sede, mese, operatore, giorni, liberi, lavorate, assenti, disdette) values ($1,$2,$3,$4,$5,$6,$7,$8,$9)
    on conflict (slug, sede, mese, operatore) do update set giorni = excluded.giorni, liberi = excluded.liberi, lavorate = excluded.lavorate,
      assenti = excluded.assenti, disdette = excluded.disdette, aggiornato = now()`, [SLUG, sede, mese, o.nome.slice(0, 120), o.giorni, o.liberi, o.lavorate, o.assenti, o.disdette]);
  await q(`update suite.ore_buca set giorni = 0, liberi = 0, lavorate = 0, assenti = 0, disdette = 0, aggiornato = now()
    where slug = $1 and sede = $2 and mese = $3 and giorni <> 0 and not (operatore = any($4))`, [SLUG, sede, mese, ops.map(o => o.nome.slice(0, 120))]);
  await q(`insert into suite.ore_buca_mesi (slug, sede, mese, fino) values ($1,$2,$3,$4) on conflict (slug, sede, mese) do update set fino = excluded.fino, fatto = now()`, [SLUG, sede, mese, fino]);
}
// mesi già letti per intero (quello in corso si rilegge ogni notte)
async function fatti() { await migrate(); return new Set((await q('select sede, mese from suite.ore_buca_mesi where slug = $1', [SLUG])).rows.map(r => `${r.sede}|${r.mese}`)); }
async function righe(anno) {
  await migrate();
  return (await q(`select sede, mese, operatore, giorni, liberi, lavorate, assenti, disdette from suite.ore_buca where slug = $1 and giorni > 0 and mese like $2`, [SLUG, `${anno}-%`])).rows;
}
module.exports = { migrate, salva, fatti, righe };
