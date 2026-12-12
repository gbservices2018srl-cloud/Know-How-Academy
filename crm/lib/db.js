// CRM Commerciale — database PostgreSQL (stesso database delle altre app, schema separato "crm", su Render in Europa).
// Una riga per preventivo presentato (come una riga dei vecchi fogli "Dati Grezzi <Sede>" del CRM su Google Sheets).
// Dati personali: paziente, anno di nascita e note. Non escono mai dal server: niente KPI, niente AI, niente log.
// Il telefono non si salva (i commerciali lo trovano nel gestionale dello studio).
const { Pool } = require('pg');
const crypto = require('crypto');

const url = process.env.DATABASE_URL || '';
const useSsl = process.env.PGSSL === 'true' || /\.render\.com/.test(url);
const SCHEMA = (process.env.CRM_DB_SCHEMA || 'crm').replace(/[^a-z0-9_]/gi, '').toLowerCase() || 'crm';
const pool = new Pool({ connectionString: url, ssl: useSsl ? { rejectUnauthorized: false } : false, options: `-c search_path=${SCHEMA},public`, max: 5 });
const q = (text, params) => pool.query(text, params);
const newId = () => crypto.randomUUID();

// elenchi iniziali (gli stessi del vecchio modulo); poi si cambiano dalla micro app Liste
const TIPO_OV = ['AMPLIAMENTO', 'ENTRO 30 GIORNI', 'IGIENE', 'N/D', 'OLD CONTACT', 'PAGAMENTO DILAZIONATO', 'PRIMA VISITA', 'REVISIONE', 'URGENZA'];
const MARKETING = ['ADS', 'CARD FIDELITY', 'CONVENZIONE BASKET SAN SPERATE', 'CONVENZIONE CARABINIERI', 'CONVENZIONI', 'DENTALNET',
  'ESTRATTI VECCHI CONTATTI', 'EVENTO TERRALBA', 'EVENTO VIVAIO TERR', 'FACEBOOK', 'FARMAINFORMA', 'FIDELITY', 'FIDELITY CARD',
  'GOLDEN TICKET', 'GOOGLE', 'INSTAGRAM', 'LEADS ELMAS', 'N/D', 'ORAL PRO', 'ORALPRO', 'ORTO DAY', 'OV INTERNA', 'PASSAPAROLA',
  'PAZIENTE DOTT LACONI', 'RADDOPPI', 'REFERRAL', 'REFERRAL STAFF', 'SARTIGLIA', 'SED', 'SHUT ADV', 'SPONTANEO', 'STRADA',
  'TELEMARKETING/OUTBOUND', 'UNISALUTE', 'VOLANTINAGGIO STAFF'];

async function migrate() {
  await q(`create schema if not exists ${SCHEMA}`);
  await q(`
    create table if not exists preventivi (
      id text primary key,
      sede_id text not null,
      sede_nome text not null default '',
      data date,
      anno smallint not null,
      mese smallint not null check (mese between 1 and 12),
      paziente text not null default '',
      tipo_ov text not null default '',
      marketing text not null default '',
      pdc numeric(12,2) not null default 0,
      esito text not null default '' check (esito in ('', 'A', 'S', 'R')),
      pagato numeric(12,2) not null default 0,
      anno_nascita smallint,
      tipo_pdc text not null default '',
      note text not null default '',
      commerciale_id text,
      commerciale text not null default '',
      medici_ids jsonb not null default '[]',
      medico text not null default '',
      origine text not null default 'app',
      import_id text,
      creato_da text not null default '',
      creato_il timestamptz not null default now(),
      aggiornato_da text not null default '',
      aggiornato_il timestamptz not null default now()
    );
    create index if not exists preventivi_sede_idx on preventivi(sede_id, anno, mese);
    create index if not exists preventivi_paz_idx on preventivi(lower(paziente));
    create table if not exists liste (
      tipo text not null check (tipo in ('tipo_ov', 'marketing', 'tipo_pdc')),
      valore text not null,
      canale text not null default '',
      attivo boolean not null default true,
      primary key (tipo, valore)
    );
    create table if not exists importazioni (
      id text primary key,
      file text not null default '',
      righe int not null default 0,
      riepilogo jsonb not null default '{}',
      fatto_da text not null default '',
      fatto_il timestamptz not null default now()
    );
    create table if not exists impostazioni (k text primary key, v jsonb not null);
    -- nome del commerciale scritto a mano nel vecchio foglio (es. "LUCA") → persona di Gestione accessi
    -- nome del paziente che ha mandato questo paziente (ambassador). Dato personale: mai nei KPI, nell'AI o nei log.
    alter table preventivi add column if not exists ambassador text not null default '';
    create table if not exists alias_commerciali (nome text primary key, user_id text not null, user_nome text not null default '');
    -- sedi di commerciali e medici nel CRM (Liste). sedi null = come in Gestione accessi.
    create table if not exists persone_sedi (user_id text primary key, sedi jsonb, aggiornato_da text not null default '', aggiornato_il timestamptz not null default now());
    create table if not exists storico (
      id bigserial primary key,
      preventivo_id text not null,
      chi text not null default '',
      campo text not null,
      prima text, dopo text,
      il timestamptz not null default now()
    );
    create index if not exists storico_prev_idx on storico(preventivo_id);
    -- canali CONVENZIONI ed EVENTO: nome del partner o dell'evento (non è un dato personale)
    alter table preventivi add column if not exists canale_info text not null default '';
    -- nome scritto a mano → persona, solo in una sede (es. "LUCA" a Cabras = Luca Annunziata). Vince sul collegamento generale.
    create table if not exists alias_commerciali_sede (nome text not null, sede_id text not null, user_id text not null default '', user_nome text not null default '', primary key (nome, sede_id));
    -- righe cancellate dai Richiami: non spariscono, restano qui intere (solo Marco può cancellare)
    create table if not exists preventivi_cancellati (id text primary key, dati jsonb not null, cancellato_da text not null default '', cancellato_il timestamptz not null default now());
    -- Gestione lead: setter (persone di Gestione accessi) e lead. Nomi e telefoni dei lead: mai nei KPI di vendita, nell'AI o nei log.
    create table if not exists setter (user_id text primary key, nome text not null default '', attivo boolean not null default true);
    create table if not exists leads (
      id text primary key,
      nome text not null default '',
      cognome text not null default '',
      telefono text not null default '',
      info text not null default '',
      marketing text not null default '',
      note text not null default '',
      esito text not null default 'DA CHIAMARE',
      data_lead date not null default current_date,
      data_fissato date,
      data_app date,
      setter_id text,
      setter_nome text not null default '',
      origine text not null default 'manuale',
      import_id text,
      creato_da text not null default '',
      creato_il timestamptz not null default now(),
      aggiornato_da text not null default '',
      aggiornato_il timestamptz not null default now()
    );
    create index if not exists leads_tel_idx on leads(telefono);
    -- contatore chiamate dei lead: ogni esito scelto (anche uguale al precedente) è una chiamata
    alter table leads add column if not exists chiamate integer not null default 0;
    alter table leads add column if not exists ultima_chiamata timestamptz;
    create table if not exists lead_chiamate (id bigserial primary key, lead_id text not null, quando timestamptz not null default now(), esito text not null default '', n integer not null default 0, chi_id text not null default '', chi_nome text not null default '');
    create index if not exists lead_chiamate_lead_idx on lead_chiamate(lead_id);
    -- sede per cui il lead ha lasciato il contatto (facoltativa)
    alter table leads add column if not exists sede_id text;
    alter table leads add column if not exists sede_nome text not null default '';
    create table if not exists leads_cancellati (id text primary key, dati jsonb not null, cancellato_da text not null default '', cancellato_il timestamptz not null default now());
    -- lead arrivati da Meta: uno per id di Meta (niente doppioni se Meta avvisa due volte); esito = inserito / doppione / errore
    create table if not exists meta_lead (leadgen_id text primary key, lead_id text, pagina text not null default '', esito text not null default '',
      ricevuto_il timestamptz not null default now());
  `);
  // elenchi iniziali, una volta sola
  const { rows: [n] } = await q('select count(*)::int as n from liste');
  if (!n.n) {
    for (const v of TIPO_OV) await q('insert into liste (tipo, valore) values ($1,$2) on conflict do nothing', ['tipo_ov', v]);
    for (const v of MARKETING) await q('insert into liste (tipo, valore) values ($1,$2) on conflict do nothing', ['marketing', v]);
  }
  // tipi di piano di cura scelti dalla direzione (una volta sola): le voci vecchie restano ma si nascondono dal modulo
  if ((await q(`insert into impostazioni (k, v) values ('_seme_tipo_pdc_2026_11', 'true') on conflict do nothing`)).rowCount) {
    const TIPI_PDC = ['ALL ON 4', 'PARODONTALE', 'IMPLANTARE', 'GENERALISTA (CONSERVATIVA, ENDO, EXO)', 'ORTODONTICO'];
    await q(`update liste set attivo = false where tipo = 'tipo_pdc' and not (valore = any($1))`, [TIPI_PDC]);
    for (const v of TIPI_PDC) await q(`insert into liste (tipo, valore, attivo) values ('tipo_pdc', $1, true) on conflict (tipo, valore) do update set attivo = true`, [v]);
  }
  // come nella vecchia dashboard: ORALPRO e ORAL PRO sono lo stesso canale (una volta sola; poi si cambia in Liste)
  if ((await q(`insert into impostazioni (k, v) values ('_seme_canali', 'true') on conflict do nothing`)).rowCount)
    await q(`update liste set canale = 'Oral Pro' where tipo = 'marketing' and valore in ('ORALPRO', 'ORAL PRO') and canale = ''`);
  // canale META per i lead che arrivano dalle inserzioni Facebook / Instagram (una volta sola; si aggiunge soltanto)
  if ((await q(`insert into impostazioni (k, v) values ('_seme_meta', 'true') on conflict do nothing`)).rowCount)
    await q(`insert into liste (tipo, valore, attivo) values ('marketing', 'META', true) on conflict do nothing`);
  // il canale dei lead dalle inserzioni si chiama «LEAD FACEBOOK» (una volta sola: META diventa LEAD FACEBOOK, anche sui lead arrivati da Meta)
  if ((await q(`insert into impostazioni (k, v) values ('_canale_lead_facebook', 'true') on conflict do nothing`)).rowCount) {
    if ((await q(`select 1 from liste where tipo = 'marketing' and valore = 'LEAD FACEBOOK'`)).rowCount) await q(`update liste set attivo = true where tipo = 'marketing' and valore = 'LEAD FACEBOOK'`);
    else if ((await q(`update liste set valore = 'LEAD FACEBOOK', attivo = true where tipo = 'marketing' and valore = 'META'`)).rowCount === 0)
      await q(`insert into liste (tipo, valore, attivo) values ('marketing', 'LEAD FACEBOOK', true) on conflict do nothing`);
    await q(`update leads set marketing = 'LEAD FACEBOOK' where marketing = 'META' and origine = 'meta'`);
  }
  // canali CONVENZIONI ed EVENTO nel modulo (una volta sola): con questi canali il nome del partner / dell'evento è obbligatorio
  if ((await q(`insert into impostazioni (k, v) values ('_seme_convenzioni_eventi', 'true') on conflict do nothing`)).rowCount)
    for (const v of ['CONVENZIONI', 'EVENTO']) await q(`insert into liste (tipo, valore, attivo) values ('marketing', $1, true) on conflict (tipo, valore) do update set attivo = true`, [v]);
}

module.exports = { q, pool, newId, migrate, SCHEMA };
