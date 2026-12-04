// Database PostgreSQL: tabelle, dati iniziali e amministratore dalle impostazioni di Render.
const { Pool, types } = require('pg');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');

// Le date restano testo "AAAA-MM-GG" (niente conversioni di fuso orario).
types.setTypeParser(1082, v => v);

// Con URL "External" di Render serve SSL; con URL "Internal" (stessa regione) no.
const url = process.env.DATABASE_URL || '';
const useSsl = process.env.PGSSL === 'true' || /\.render\.com/.test(url);
// Spazio separato nel database: il database è condiviso con le altre app del gruppo.
const SCHEMA = (process.env.CAL_DB_SCHEMA || 'calendario').replace(/[^a-z0-9_]/gi, '').toLowerCase() || 'calendario';
const pool = new Pool({
  connectionString: url,
  ssl: useSsl ? { rejectUnauthorized: false } : false,
  options: `-c search_path=${SCHEMA},public`,
});

const q = (text, params) => pool.query(text, params);
const newId = () => crypto.randomUUID();

async function migrate() {
  await q(`create schema if not exists ${SCHEMA}`);
  await q(`
    create table if not exists users (
      id text primary key,
      username text unique not null,
      name text not null default '',
      role text not null default 'staff' check (role in ('admin','staff')),
      password_hash text not null,
      active boolean not null default true,
      from_env boolean not null default false,
      last_login timestamptz,
      created_at timestamptz not null default now()
    );
    create table if not exists categories (
      id text primary key,
      name text not null,
      sort int not null default 0
    );
    create table if not exists user_categories (
      user_id text not null references users(id) on delete cascade,
      category_id text not null references categories(id) on delete cascade,
      primary key (user_id, category_id)
    );
    create table if not exists event_types (
      id text primary key,
      name text not null,
      color text not null default 'teal',
      sort int not null default 0
    );
    create table if not exists locations (
      id text primary key,
      name text not null,
      address text not null default '',
      sort int not null default 0
    );
    create table if not exists events (
      id text primary key,
      title text not null,
      type_id text references event_types(id) on delete set null,
      location_id text references locations(id) on delete set null,
      location_note text not null default '',
      start_date date not null,
      end_date date,
      all_day boolean not null default false,
      start_time time,
      end_time time,
      description text not null default '',
      link text not null default '',
      all_staff boolean not null default false,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      updated_by text
    );
    create index if not exists events_start_idx on events(start_date);
    alter table events add column if not exists rsvp boolean not null default true;
    create table if not exists rsvp (
      event_id text not null references events(id) on delete cascade,
      user_id text not null references users(id) on delete cascade,
      status text not null check (status in ('yes','no')),
      updated_at timestamptz not null default now(),
      primary key (event_id, user_id)
    );
    -- l'evento è stato spostato dopo la risposta: la risposta vecchia resta in "status" ma va confermata di nuovo
    alter table rsvp add column if not exists da_riconfermare boolean not null default false;
    create table if not exists push_subs (
      endpoint text primary key,
      user_id text not null references users(id) on delete cascade,
      p256dh text not null,
      auth text not null,
      device text not null default '',
      created_at timestamptz not null default now()
    );
    create index if not exists push_subs_user_idx on push_subs(user_id);
    create table if not exists reminders (
      id text primary key,
      event_id text not null references events(id) on delete cascade,
      sent_at timestamptz not null default now(),
      recipients int not null default 0,
      sent_by text
    );
    create table if not exists app_settings (
      key text primary key,
      value text not null
    );
    create table if not exists week_labels (
      week_start date primary key,
      label text not null
    );
    create table if not exists event_categories (
      event_id text not null references events(id) on delete cascade,
      category_id text not null references categories(id) on delete cascade,
      primary key (event_id, category_id)
    );
    alter table users add column if not exists sso_id text unique;
    -- persone invitate una per una (oltre o al posto delle categorie)
    create table if not exists event_users (
      event_id text not null references events(id) on delete cascade,
      user_id text not null references users(id) on delete cascade,
      primary key (event_id, user_id)
    );
    create index if not exists event_users_user_idx on event_users(user_id);
  `);
}

// Crea o aggiorna l'amministratore definito in ADMIN_USERNAME / ADMIN_PASSWORD.
async function ensureEnvAdmin() {
  const username = (process.env.CAL_ADMIN_USERNAME || process.env.ADMIN_USERNAME || '').trim().toLowerCase();
  const password = process.env.CAL_ADMIN_PASSWORD || process.env.ADMIN_PASSWORD || '';
  if (!username || !password) {
    console.warn('ATTENZIONE: imposta ADMIN_USERNAME e ADMIN_PASSWORD su Render per poter entrare come amministratore.');
    return;
  }
  let { rows } = await q('select * from users where username = $1', [username]);
  if (!rows.length) {
    // Nome utente cambiato su Render: rinomina l'amministratore principale invece di crearne un secondo.
    const prev = await q('select * from users where from_env = true order by created_at limit 1');
    if (prev.rows.length) {
      await q('update users set username = $2 where id = $1', [prev.rows[0].id, username]);
      await q(`delete from session where sess->>'uid' = $1`, [prev.rows[0].id]).catch(() => {});
      rows = [{ ...prev.rows[0], username }];
    }
  }
  if (!rows.length) {
    await q(`insert into users (id, username, name, role, password_hash, from_env)
             values ($1, $2, $3, 'admin', $4, true)`,
      [newId(), username, process.env.CAL_ADMIN_NAME || process.env.ADMIN_NAME || username, await bcrypt.hash(password, 12)]);
    console.log(`Amministratore "${username}" creato.`);
  } else {
    const u = rows[0];
    const same = await bcrypt.compare(password, u.password_hash);
    if (!same || u.role !== 'admin' || !u.from_env || !u.active) {
      await q('update users set password_hash = $2, role = $3, from_env = true, active = true where id = $1',
        [u.id, same ? u.password_hash : await bcrypt.hash(password, 12), 'admin']);
      console.log(`Amministratore "${username}" aggiornato dalle impostazioni.`);
    }
  }
}

// Al primo avvio crea le categorie dello staff e i tipi di evento più comuni (tutto modificabile dall'app).
async function seedIfEmpty() {
  if (process.env.CAL_SKIP_SEED === 'true') return;
  const { rows } = await q('select (select count(*) from categories)::int as c, (select count(*) from event_types)::int as t');
  if (!rows[0].c) {
    const cats = ['Medici', 'RUL', 'REC', 'ASO', 'Manager', 'Operation', 'Extra-ambulatoriali'];
    for (const [i, name] of cats.entries()) await q('insert into categories (id, name, sort) values ($1,$2,$3)', [newId(), name, i]);
  }
  if (!rows[0].t) {
    const tps = [['Formazione', 'teal'], ['Riunione', 'blue'], ['Evento aziendale', 'orange'], ['Congresso', 'purple'], ['Scadenza', 'red']];
    for (const [i, [name, color]] of tps.entries()) await q('insert into event_types (id, name, color, sort) values ($1,$2,$3,$4)', [newId(), name, color, i]);
  }
}

// Tipi aggiunti dopo il primo avvio (una volta sola: se poi vengono tolti dall'app, non ritornano)
async function tipiAggiunti() {
  for (const [chiave, nome, colore] of [['tipo_riunioni_aziendali', 'Riunioni aziendali', 'green']]) {
    const { rowCount } = await q(`insert into app_settings (key, value) values ($1, 'fatto') on conflict do nothing`, [chiave]);
    if (!rowCount) continue;
    const { rows } = await q('select 1 from event_types where lower(name) = lower($1)', [nome]);
    if (rows.length) continue;
    const { rows: [m] } = await q('select coalesce(max(sort), 0) + 1 as s from event_types');
    await q('insert into event_types (id, name, color, sort) values ($1,$2,$3,$4)', [newId(), nome, colore, m.s]);
  }
}

// Categorie per figura professionale (dall'accesso unico): una per figura, collegate per nome a quelle già presenti
// (es. "Medici", "Extra-ambulatoriali"); le persone ci entrano da sole in base alla loro figura.
const FIGURE = require('../../accessi/figure');
const norm = s => String(s || '').toLowerCase().replace(/[^a-z]/g, '').replace(/aa/g, 'a').replace(/(i|e)$/, ''); // "Extra-ambulatoriali" = "Extrambulatoriale"
async function categorieFigura() {
  await q('alter table categories add column if not exists figura text unique');
  await q('alter table locations add column if not exists centrale text unique'); // sedi del gruppo dal pannello accessi
  const { rows } = await q('select id, name, figura from categories');
  for (const f of FIGURE) {
    const gia = rows.find(c => c.figura === f.id);
    // categoria già collegata: il nome segue l'etichetta della lista unica (stessa etichetta in tutte le app)
    if (gia) { if (gia.name !== f.gruppo) await q('update categories set name = $2 where id = $1', [gia.id, f.gruppo]); continue; }
    if (f.ritirata) continue;
    const c = rows.find(c => !c.figura && [norm(f.id), norm(f.gruppo)].includes(norm(c.name)));
    if (c) { await q('update categories set figura = $2 where id = $1', [c.id, f.id]); c.figura = f.id; continue; }
    const { rows: m } = await q('select coalesce(max(sort), -1) + 1 as s from categories');
    await q('insert into categories (id, name, sort, figura) values ($1,$2,$3,$4)', [newId(), f.gruppo, m[0].s, f.id]);
  }
}

module.exports = { pool, q, newId, SCHEMA, migrate, ensureEnvAdmin, seedIfEmpty, categorieFigura, tipiAggiunti };
