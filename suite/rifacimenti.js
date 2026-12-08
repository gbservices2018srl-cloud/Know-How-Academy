// Rifacimenti (app REC): quelli eseguiti in AlfaDocs (voci di listino «rifacimento…», letti dal Consuntivo ogni notte)
// e quelli aggiunti a mano nell'app REC. Una sola tabella: suite.rifacimenti (origine 'alfadocs' o 'manuale').
// Nomi dei pazienti solo in questa tabella (li legge l'app REC), mai nei log.
const { Pool } = require('pg');
const AD = require('../lib/alfadocs');
const FIN = require('../lib/finanza');
const CAT = require('../lib/categorie');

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

// tipo = categoria del Listino & margini della voce rifatta (come nel Pending): «Rifacimento Corona definitiva su impianto»
// → voce «Corona definitiva su impianto» → «Protesi implantare». Listino letto una volta ogni 30 minuti.
const voceDi = voce => String(voce).replace(/^\s*rifaciment[oi]\s*(di|del|della|dello|dei|delle)?\s*/i, '').replace(/\s+/g, ' ').trim() || String(voce).trim();
let cls = null, clsT = 0;
async function classificatore() {
  if (cls && Date.now() - clsT < 30 * 60e3) return cls;
  let listino = [];
  try { const az = await FIN.aziendaToSmile(); if (az) listino = (await FIN.chiama(`/api/_appgestione/listino?azienda=${encodeURIComponent(az)}`)).listino || []; }
  catch (e) { console.warn('Rifacimenti: listino non letto:', FIN.messaggio(e)); }
  cls = CAT.classificatore(listino); clsT = Date.now();
  return cls;
}
const CATEGORIE = ['Generalistica', 'Implantologia', 'Ortodonzia', 'Igiene', 'Protesi generale', 'Protesi implantare'];
// rifacimenti già salvati da AlfaDocs con il nome della voce come tipo: si passano alla categoria (una volta)
async function allineaTipi() {
  await migrate();
  const { rows } = await q(`select id, tipo from suite.rifacimenti where origine = 'alfadocs' and not (tipo = any($1)) and tipo <> $2 and tipo <> $3`, [CATEGORIE, CAT.SENZA, CAT.VECCHIE]);
  if (!rows.length) return;
  const c = await classificatore();
  for (const r of rows) await q('update suite.rifacimenti set tipo = $2 where id = $1', [r.id, c(voceDi(r.tipo))]);
  console.log(`Rifacimenti: ${rows.length} passati alla categoria del listino`);
}

// dal Consuntivo: rifacimenti eseguiti in AlfaDocs per una sede (si aggiornano, mai doppi)
async function salvaAlfaDocs(sede, lista) {
  if (!lista?.length) return;
  await migrate();
  const chiave = AD.chiaveDi(sede), c = await classificatore();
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
      ['ad:' + sede + ':' + r.id, sede, r.data, r.paziente || '', nome, r.medico || '', c(voceDi(r.voce))]);
  }
  console.log(`Rifacimenti ${sede}: ${lista.length} da AlfaDocs`);
}
module.exports = { migrate, salvaAlfaDocs, allineaTipi, CATEGORIE };
