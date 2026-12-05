// Rifacimenti (app REC): quelli eseguiti in AlfaDocs (voci di listino «rifacimento…», letti dal Consuntivo ogni notte)
// e quelli aggiunti a mano nell'app REC. Una sola tabella: suite.rifacimenti (origine 'alfadocs' o 'manuale').
// Nomi dei pazienti solo in questa tabella (li legge l'app REC), mai nei log.
const { Pool } = require('pg');
const AD = require('../lib/alfadocs');

const url = process.env.DATABASE_URL || '';
const pool = new Pool({ connectionString: url, ssl: process.env.PGSSL === 'true' || /\.render\.com/.test(url) ? { rejectUnauthorized: false } : false, max: 2 });
const q = (t, p) => pool.query(t, p);
let pronto = null;
const migrate = () => pronto || (pronto = q(`create schema if not exists suite;
  create table if not exists suite.rifacimenti (id text primary key, sede text not null, data date not null, paziente_id text not null default '', paziente text not null default '',
    medico text not null default '', tipo text not null default '', origine text not null default 'manuale', creato_da text not null default '', creato timestamptz not null default now(),
    tolto boolean not null default false);
  alter table suite.rifacimenti add column if not exists medico_orig text not null default ''; -- medico che aveva eseguito il lavoro rifatto
  create index if not exists rifacimenti_data on suite.rifacimenti (data)`));

// tipo dal nome della voce: «RIFACIMENTO PROTESICO» → «Protesico» (se non c'è altro resta la voce intera)
const tipoDi = voce => {
  const t = String(voce).replace(/rifaciment[oi]\s*(di|del|della|dello)?\s*/i, '').replace(/[-–:]+/g, ' ').replace(/\s+/g, ' ').trim();
  const x = t || String(voce).trim();
  return x.charAt(0).toUpperCase() + x.slice(1).toLowerCase();
};

// dal Consuntivo: rifacimenti eseguiti in AlfaDocs per una sede (si aggiornano, mai doppi)
async function salvaAlfaDocs(sede, lista) {
  if (!lista?.length) return;
  await migrate();
  const chiave = AD.chiaveDi(sede);
  const nomi = {};
  for (const r of lista) {
    if (!r.id) continue;
    let nome = '';
    if (r.paziente) {
      const { rows: [g] } = await q(`select paziente from suite.rifacimenti where paziente_id = $1 and sede = $2 and paziente <> '' limit 1`, [r.paziente, sede]);
      nome = g?.paziente || nomi[r.paziente] || (nomi[r.paziente] = await AD.nomePaziente(chiave, r.paziente).catch(() => ''));
    }
    await q(`insert into suite.rifacimenti (id, sede, data, paziente_id, paziente, medico, tipo, origine) values ($1,$2,$3,$4,$5,$6,$7,'alfadocs')
      on conflict (id) do update set data = excluded.data, paziente_id = excluded.paziente_id, paziente = case when excluded.paziente <> '' then excluded.paziente else suite.rifacimenti.paziente end,
      medico = case when excluded.medico <> '' then excluded.medico else suite.rifacimenti.medico end, tipo = excluded.tipo`,
      ['ad:' + sede + ':' + r.id, sede, r.data, r.paziente || '', nome, r.medico || '', tipoDi(r.voce)]);
  }
  console.log(`Rifacimenti ${sede}: ${lista.length} da AlfaDocs`);
}
module.exports = { migrate, salvaAlfaDocs, tipoDi };
