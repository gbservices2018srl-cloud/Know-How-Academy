// Accesso unico: utenti, permessi per app, sessioni e link per la password.
// Dati nello schema "accessi" del database del gruppo.
const { Pool, types } = require('pg');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const APPS = require('../apps');
const FIGURE = require('../figure');

types.setTypeParser(1082, v => v); // date come testo AAAA-MM-GG

const url = process.env.DATABASE_URL || '';
const useSsl = process.env.PGSSL === 'true' || /\.render\.com/.test(url);
const SCHEMA = (process.env.ACCESSI_DB_SCHEMA || 'accessi').replace(/[^a-z0-9_]/gi, '').toLowerCase() || 'accessi';
const pool = new Pool({
  connectionString: url,
  ssl: useSsl ? { rejectUnauthorized: false } : false,
  options: `-c search_path=${SCHEMA},public`,
});
const q = (text, params) => pool.query(text, params);
const events = new EventEmitter(); // 'deleted' (userId): le app collegate possono ripulire i loro profili

const APP_KEYS = APPS.map(a => a.key);
const SESSION_DAYS = 30;
// SESSIONI_DAL (data e ora): valgono solo gli accessi fatti dopo quel momento. Serve per far rientrare tutti con la password
// (per sicurezza), senza cancellare niente: le sessioni vecchie restano nel database ma non aprono più nulla.
const SESSIONI_DAL = () => { const t = Date.parse(process.env.SESSIONI_DAL || ''); return isFinite(t) ? new Date(t).toISOString() : '1970-01-01T00:00:00Z'; };
const sha = s => crypto.createHash('sha256').update(String(s)).digest('hex');
const randomToken = () => crypto.randomBytes(32).toString('base64url');
const ownerEmail = () => (process.env.ADMIN_USERNAME || '').trim().toLowerCase();

async function migrate() {
  await q(`create schema if not exists ${SCHEMA}`);
  await q(`
    create table if not exists users (
      id text primary key,
      first_name text not null default '',
      last_name text not null default '',
      birth_date date,
      email text unique not null,
      password_hash text,
      status text not null default 'pending' check (status in ('pending','active','disabled')),
      owner boolean not null default false,
      created_at timestamptz not null default now(),
      created_by text,
      approved_at timestamptz,
      last_login timestamptz
    );
    create table if not exists user_apps (
      user_id text not null references users(id) on delete cascade,
      app text not null,
      role text not null check (role in ('user','admin')),
      primary key (user_id, app)
    );
    create table if not exists sessions (
      token_hash text primary key,
      user_id text not null references users(id) on delete cascade,
      created_at timestamptz not null default now(),
      last_seen timestamptz not null default now(),
      expires_at timestamptz not null,
      agent text not null default ''
    );
    create index if not exists sessions_user_idx on sessions(user_id);
    create table if not exists sso_tickets (
      token_hash text primary key,
      user_id text,
      email text not null,
      app text not null,
      purpose text not null check (purpose in ('login','revoke')),
      data jsonb not null default '{}',
      expires_at timestamptz not null,
      used_at timestamptz
    );
    create table if not exists password_links (
      token_hash text primary key,
      user_id text not null references users(id) on delete cascade,
      purpose text not null default 'reset',
      expires_at timestamptz not null,
      used_at timestamptz
    );
  `);
  await q(`delete from sessions where expires_at < now()`);
  await q(`delete from password_links where expires_at < now() - interval '7 days'`);
  await q(`delete from sso_tickets where expires_at < now() - interval '1 day'`);
  // livello dentro l'app (Nuovalab, Ticket): ruolo e laboratorio/studio/medico/azienda scelti dal pannello accessi
  // email confermata: chi si registra conferma con un link; gli account già esistenti o creati dall'amministratore valgono come confermati
  await q(`alter table users add column if not exists email_verificata boolean;
    update users set email_verificata = true where email_verificata is null;
    alter table users alter column email_verificata set default false;`);
  await q(`alter table users add column if not exists figura text;
    alter table users add column if not exists cf text;
    alter table users add column if not exists albo_provincia text;
    alter table users add column if not exists albo_numero text;
    alter table users add column if not exists telefono text;
    alter table users add column if not exists residenza jsonb;
    alter table users add column if not exists iban_cifrato text;
    alter table users add column if not exists iban_fine text;
    alter table users add column if not exists contratto_tipo text;
    alter table users add column if not exists contratto_ore numeric;
    alter table users add column if not exists contratto_ok boolean not null default false;
    alter table users add column if not exists contratto_il timestamptz;
    alter table users add column if not exists profilo_il timestamptz;
    alter table users add column if not exists sedi_manuali jsonb; -- non più usata (le sedi dei medici sono in «sedi»): si lascia per non perdere dati
    alter table users add column if not exists sedi jsonb; -- sedi in cui lavora (id della scheda Sedi): fonte unica per tutte le app
    alter table users add column if not exists manager_ref text; -- solo RUL: il manager (o middle manager) che verifica la sua performance
    alter table user_apps add column if not exists livello text;
    alter table user_apps add column if not exists ente text;
    alter table user_apps add column if not exists ente_nome text;
    alter table user_apps add column if not exists enti jsonb; -- più studi: [{ id, nome }], il primo è anche in "ente"
    alter table sso_tickets drop constraint if exists sso_tickets_purpose_check;
    alter table sso_tickets add constraint sso_tickets_purpose_check check (purpose in ('login','revoke','catalog','sync','sedi','kpi'));`);
  // Sospensioni (il permesso resta, ma non vale finché non si riattiva), app spente per tutti tranne gli amministratori, storico
  await q(`alter table user_apps add column if not exists sospesa boolean not null default false;
    create table if not exists app_stato (app text primary key, spenta boolean not null default false, cambiata_il timestamptz, cambiata_da text);
    create table if not exists app_operazioni (
      id text primary key, quando timestamptz not null default now(), app text not null, azione text not null,
      chi text not null default '', persone int not null default 0, dettaglio jsonb not null default '{}',
      da text not null default '', annullata boolean not null default false
    );`);
  // Sotto-app con interruttore proprio: un vecchio "spenta" rimasto su una sotto-app (prima non contava) si azzera una volta sola
  await q(`create table if not exists migrazioni (k text primary key, fatta_il timestamptz not null default now())`);
  if ((await q(`insert into migrazioni (k) values ('sotto-app-interruttore') on conflict do nothing`)).rowCount)
    await q('update app_stato set spenta = false where spenta and app = any($1)', [APPS.filter(a => a.segue).map(a => a.key)]);
  await q(`create table if not exists app_auto (
      user_id text not null references users(id) on delete cascade,
      app text not null,
      dato_il timestamptz not null default now(),
      primary key (user_id, app)
    );`);
  // Nuove regole automatiche per figura (Nuovalab ai medici, Gestione ASO alle ASO): valgono per chi viene attivato da ora.
  // Le persone già attive restano come le ha impostate l'amministratore (si segnano come "già fatto").
  if ((await q(`insert into migrazioni (k) values ('auto-figura-nuovalab-aso') on conflict do nothing`)).rowCount) {
    for (const x of APPS.filter(x => x.autoFigura && x.key !== 'clinica'))
      await q(`insert into app_auto (user_id, app) select id, $1 from users where status <> 'pending' and figura = any($2) on conflict do nothing`, [x.key, [].concat(x.autoFigura)]);
  }
  // Calendario eventi con permesso proprio (prima seguiva Comunicazioni): chi è già attivo resta com'è (stesso ruolo di oggi),
  // l'accesso automatico da Utente vale solo per chi viene attivato da ora. Una volta sola.
  if ((await q(`insert into migrazioni (k) values ('calendario-permesso-proprio') on conflict do nothing`)).rowCount)
    await q(`insert into app_auto (user_id, app) select id, 'calendario' from users where status <> 'pending' on conflict do nothing`);
  // Calendario a tutti: ogni persona attiva che non l'ha lo riceve da Utente (chi l'ha già tiene il suo ruolo). Una volta sola.
  if ((await q(`insert into migrazioni (k) values ('calendario-a-tutti') on conflict do nothing`)).rowCount) {
    const { rowCount } = await q(`insert into user_apps (user_id, app, role) select id, 'calendario', 'user' from users where status = 'active' and not owner on conflict (user_id, app) do nothing`);
    console.log(`Calendario eventi acceso da Utente a ${rowCount} persone`);
  }
  // Compenso medici a tutti i medici e gli igienisti attivi (solo i loro compensi). Una volta sola: dopo vale la regola automatica.
  if (!process.env.TENANT_SLUG && (await q(`insert into migrazioni (k) values ('compensi-medici-igienisti') on conflict do nothing`)).rowCount) {   // solo To Smile
    const { rowCount } = await q(`insert into user_apps (user_id, app, role, livello) select id, 'compensi', 'user', 'medico' from users
      where status = 'active' and not owner and figura in ('Medico', 'Igienista') on conflict (user_id, app) do nothing`);
    await q(`insert into app_auto (user_id, app) select id, 'compensi' from users where status <> 'pending' and figura in ('Medico', 'Igienista') on conflict do nothing`);
    console.log(`Compenso medici acceso a ${rowCount} medici e igienisti`);
  }
  // Scheda personale (livello Dipendente) a tutte le partita IVA attive, medici e igienisti compresi. Una volta sola; chi l'ha già (anche sospesa) resta com'è.
  if (!process.env.TENANT_SLUG && (await q(`insert into migrazioni (k) values ('scheda-personale-piva') on conflict do nothing`)).rowCount) {   // solo To Smile
    const { rowCount } = await q(`insert into user_apps (user_id, app, role, livello) select id, 'turni', 'user', 'dipendente' from users
      where status = 'active' and not owner and contratto_tipo = 'piva' on conflict (user_id, app) do nothing`);
    console.log(`Scheda personale accesa a ${rowCount} partita IVA`);
  }
  // Sedi del gruppo: si gestiscono qui e vengono copiate in Turni, Calendario, Ticket e Nuovalab
  await q(`create table if not exists sedi (
      id text primary key,
      nome text not null,
      sigla text not null,
      indirizzo text not null default '',
      societa text not null default '',
      email text not null default '',
      riuniti int not null default 0,
      attiva boolean not null default true,
      sort int not null default 0,
      creata_il timestamptz not null default now()
    );
    create unique index if not exists sedi_sigla_idx on sedi (upper(sigla));
    -- nomi dei riuniti (tanti quanti "riuniti") e aspiratori della sede: li leggono Manutenzione attrezzature e le altre app
    alter table sedi add column if not exists riuniti_nomi jsonb not null default '[]';
    alter table sedi add column if not exists aspiratori jsonb not null default '[]';
    alter table sedi add column if not exists setup_non_serve jsonb not null default '[]';
    -- contatti utili (Gestione accessi → Sedi): li vedono in Info utili le persone delle sedi spuntate. «Togli» li archivia.
    create table if not exists contatti_utili (id text primary key, riferimento text not null, email text not null default '',
      telefono text not null default '', sedi jsonb not null default '[]', attivo boolean not null default true,
      sort int not null default 0, creato timestamptz not null default now());
    alter table contatti_utili add column if not exists ruolo text not null default '';
    -- convenzioni per il personale (Gestione accessi → Sedi): per sede e per tipo di contratto (dip = CCNL, piva = partita IVA)
    create table if not exists convenzioni (id text primary key, titolo text not null, descrizione text not null default '',
      link text not null default '', sedi jsonb not null default '[]', per jsonb not null default '["dip","piva"]',
      attivo boolean not null default true, sort int not null default 0, creato timestamptz not null default now());
    alter table convenzioni add column if not exists qr text not null default '';`);
  // Turni: la figura scelta prima nel permesso diventa la figura della persona
  await q(`update users u set figura = ua.ente from user_apps ua
    where ua.user_id = u.id and ua.app = 'turni' and u.figura is null and ua.ente = any($1)`, [FIGURE.map(f => f.id)]);
  await q(`update user_apps set livello = case when ente = 'nessuna' and livello = 'admin' then 'admin_no' else livello end,
    ente = null, ente_nome = null where app = 'turni' and ente is not null`);
}

// Il proprietario (ADMIN_USERNAME / ADMIN_PASSWORD su Render) è sempre attivo e amministratore di tutto.
async function ensureOwner() {
  const email = ownerEmail(), password = process.env.ADMIN_PASSWORD || '';
  if (!email || !password) { console.warn('Accesso unico: imposta ADMIN_USERNAME (email) e ADMIN_PASSWORD su Render.'); return; }
  let { rows } = await q('select * from users where email = $1', [email]);
  if (!rows.length) {
    const prev = await q('select * from users where owner order by created_at limit 1');
    if (prev.rows.length) { // email cambiata su Render: aggiorna il proprietario invece di crearne un secondo
      await q('update users set email = $2 where id = $1', [prev.rows[0].id, email]);
      rows = [{ ...prev.rows[0], email }];
    }
  }
  if (!rows.length) {
    const [first, ...rest] = String(process.env.ADMIN_NAME || 'Amministratore').trim().split(/\s+/);
    await q(`insert into users (id, first_name, last_name, email, password_hash, status, owner, approved_at)
             values ($1,$2,$3,$4,$5,'active',true,now())`,
      [crypto.randomUUID(), first, rest.join(' '), email, await bcrypt.hash(password, 12)]);
    console.log(`Accesso unico: amministratore "${email}" creato.`);
    return;
  }
  const u = rows[0];
  // cliente della suite: la password iniziale serve solo a creare l'amministratore; poi la cambia lui e non si rimette
  if (process.env.TENANT_SLUG) { await q(`update users set owner = true, status = 'active' where id = $1`, [u.id]); await q('update users set owner = false where owner and id <> $1', [u.id]); return; }
  const same = u.password_hash && await bcrypt.compare(password, u.password_hash);
  await q(`update users set owner = true, status = 'active', password_hash = $2 where id = $1`,
    [u.id, same ? u.password_hash : await bcrypt.hash(password, 12)]);
  await q('update users set owner = false where owner and id <> $1', [u.id]);
}

/* ---------- utenti ---------- */
const cleanEmail = s => String(s || '').trim().toLowerCase().slice(0, 160);
const validEmail = s => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(s);
const cleanName = s => String(s || '').trim().replace(/\s+/g, ' ').slice(0, 80);
function cleanDate(s) {
  const v = String(s || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return null;
  const d = new Date(v + 'T00:00:00Z');
  if (isNaN(d) || d.toISOString().slice(0, 10) !== v) return null;
  const y = d.getUTCFullYear(), now = new Date().getUTCFullYear();
  return y >= 1900 && y <= now ? v : null;
}

// Codice fiscale: formato e carattere di controllo (anche con omocodia)
const cleanFigura = s => FIGURE.some(f => f.id === s) ? s : null;
const cleanCf = s => String(s || '').toUpperCase().replace(/\s+/g, '').slice(0, 16);
const CF_DISPARI = { 0: 1, 1: 0, 2: 5, 3: 7, 4: 9, 5: 13, 6: 15, 7: 17, 8: 19, 9: 21, A: 1, B: 0, C: 5, D: 7, E: 9, F: 13, G: 15, H: 17, I: 19, J: 21,
  K: 2, L: 4, M: 18, N: 20, O: 11, P: 3, Q: 6, R: 8, S: 12, T: 14, U: 16, V: 10, W: 22, X: 25, Y: 24, Z: 23 };
function validCf(cf) {
  if (!/^[A-Z]{6}[0-9LMNPQRSTUV]{2}[ABCDEHLMPRST][0-9LMNPQRSTUV]{2}[A-Z][0-9LMNPQRSTUV]{3}[A-Z]$/.test(cf)) return false;
  let sum = 0;
  for (let i = 0; i < 15; i++) {
    const c = cf[i];
    sum += i % 2 === 0 ? CF_DISPARI[c] : (/\d/.test(c) ? +c : c.charCodeAt(0) - 65);
  }
  return String.fromCharCode(65 + sum % 26) === cf[15];
}
// Iscrizione all'albo (solo medici): provincia di 2 lettere e numero
const cleanProv = s => String(s || '').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 2);
const cleanAlbo = s => String(s || '').trim().replace(/\s+/g, '').slice(0, 20);

async function livelliOf(userId) {
  const { rows } = await q('select app, livello, ente, ente_nome, enti from user_apps where user_id = $1 and livello is not null', [userId]);
  return Object.fromEntries(rows.map(r => [r.app, { livello: r.livello, ente: r.ente, enteNome: r.ente_nome,
    enti: Array.isArray(r.enti) && r.enti.length ? r.enti : r.ente ? [{ id: r.ente, nome: r.ente_nome }] : [] }]));
}
// App date in automatico (apps.js → auto): chi ha una delle app indicate riceve anche questa come Utente,
// una volta sola (app_auto ricorda che è già stato fatto, così se l'amministratore la toglie non ritorna).
async function accessiAutomatici(userId = null) {
  for (const a of APPS.filter(x => x.auto?.length)) {
    // auto: 'tutti' = ogni persona attiva; altrimenti chi ha una delle app indicate
    const tutti = a.auto === 'tutti';
    const p = [a.key, tutti ? [] : a.auto]; if (userId) p.push(userId);
    const { rows } = await q(`select u.id from users u where u.status = 'active' and not u.owner ${userId ? 'and u.id = $3' : ''}
      and ($2::text[] = '{}' or exists (select 1 from user_apps x where x.user_id = u.id and x.app = any($2)))
      and not exists (select 1 from app_auto z where z.user_id = u.id and z.app = $1)`, p);
    for (const r of rows) {
      await q('insert into app_auto (user_id, app) values ($1,$2) on conflict do nothing', [r.id, a.key]);
      await q(`insert into user_apps (user_id, app, role) values ($1,$2,'user') on conflict (user_id, app) do nothing`, [r.id, a.key]);
    }
    if (!userId && rows.length) console.log(`Accesso automatico a «${a.name}» dato a ${rows.length} persone`);
  }
  // autoFigura: chi ha quella figura professionale (es. Medico odontoiatra, ASO) riceve l'app, una volta sola.
  // autoLivello: con quel livello; se il livello chiede la sede, si usano le sedi già scelte in un'altra app della persona.
  for (const a of APPS.filter(x => x.autoFigura)) {
    const p = [a.key, [].concat(a.autoFigura)]; if (userId) p.push(userId);
    const { rows } = await q(`select u.id from users u where u.status = 'active' and not u.owner and u.figura = any($2) ${userId ? 'and u.id = $3' : ''}
      and not exists (select 1 from app_auto z where z.user_id = u.id and z.app = $1)`, p);
    const L = a.autoLivello && a.livelli?.find(l => l.key === a.autoLivello);
    for (const r of rows) {
      await q('insert into app_auto (user_id, app) values ($1,$2) on conflict do nothing', [r.id, a.key]);
      const enti = L?.ente === 'sedi' ? await sediNote(r.id) : [];
      await q(`insert into user_apps (user_id, app, role, livello, ente, ente_nome, enti) values ($1,$2,$3,$4,$5,$6,$7) on conflict (user_id, app) do nothing`,
        [r.id, a.key, L?.role || 'user', L ? L.key : null, enti[0]?.id || null, enti[0]?.nome || null, enti.length ? JSON.stringify(enti) : null]);
    }
    if (!userId && rows.length) console.log(`Accesso automatico a «${a.name}» dato a ${rows.length} persone (${a.autoFigura})`);
  }
  await allineaSeguaci();
}
// Sedi: le app che si assegnano per sede (Gestione ASO, Comunicazioni cliniche) condividono la scelta.
const APPS_SEDI = () => APPS.filter(a => a.livelli?.some(l => l.ente === 'sedi'));
const idsDi = e => (Array.isArray(e) ? e : []).map(x => x.id).sort().join('|');
// le sedi già scelte per la persona in una qualunque di quelle app (le più usate)
async function sediNote(userId, tranne = null) {
  const anag = await sediAnagrafica(userId);
  if (anag.length) return anag;
  // (i permessi più vecchi hanno solo "ente", una sede: vale anche quella)
  const { rows } = await q(`select case when enti is not null and jsonb_array_length(enti) > 0 then enti else jsonb_build_array(jsonb_build_object('id', ente, 'nome', ente_nome)) end as enti
      from user_apps where user_id = $1 and app = any($2) and app <> coalesce($3, '') and role <> 'admin'
      and ((enti is not null and jsonb_array_length(enti) > 0) or ente is not null)`, [userId, APPS_SEDI().map(a => a.key), tranne]);
  const conta = new Map();
  for (const r of rows) { const k = idsDi(r.enti); conta.set(k, { n: (conta.get(k)?.n || 0) + 1, enti: r.enti }); }
  return [...conta.values()].sort((a, b) => b.n - a.n)[0]?.enti || [];
}
// sedi della persona nell'anagrafica (accesso unico) come [{ id, nome }]
async function sediAnagrafica(userId) {
  const { rows } = await q('select sedi from users where id = $1', [userId]);
  const ids = Array.isArray(rows[0]?.sedi) ? rows[0].sedi : [];
  if (!ids.length) return [];
  const ss = await listSedi();
  return ids.map(id => ss.find(x => x.id === id)).filter(Boolean).map(x => ({ id: x.id, nome: x.nome }));
}
// cambia le sedi della persona (una volta sola) e le porta nelle app "per sede": in quelle che avevano le stesse sedi di prima
// (allineate) o nessuna. Quelle volutamente diverse (eccezioni scelte nell'app) restano come sono.
async function impostaSedi(userId, ids, { propaga = true } = {}) {
  const ss = await listSedi();
  const enti = [...new Set((Array.isArray(ids) ? ids : []).map(String))].map(id => ss.find(x => x.id === id)).filter(Boolean).map(x => ({ id: x.id, nome: x.nome }));
  const prima = await sediAnagrafica(userId);
  await q('update users set sedi = $2 where id = $1', [userId, JSON.stringify(enti.map(e => e.id))]);
  if (!propaga || !enti.length) return enti; // anche se uguali: le app per sede rimaste senza sede le ricevono
  const { rows } = await q(`select app, role, livello, enti from user_apps where user_id = $1 and app = any($2) and role <> 'admin'`, [userId, APPS_SEDI().map(a => a.key)]);
  for (const r of rows) {
    const vuoto = !Array.isArray(r.enti) || !r.enti.length;
    if (!vuoto && idsDi(r.enti) !== idsDi(prima)) continue;
    const A = APPS.find(a => a.key === r.app), L = A.livelli.find(l => l.ente === 'sedi');
    const lv = r.livello && A.livelli.find(l => l.key === r.livello);
    if (lv && lv.ente !== 'sedi') continue;
    await q(`update user_apps set livello = $3, ente = $4, ente_nome = $5, enti = $6 where user_id = $1 and app = $2`,
      [userId, r.app, lv ? lv.key : L.key, enti[0].id, enti[0].nome, JSON.stringify(enti)]);
  }
  return enti;
}
// dopo aver scelto le sedi in un'app: le stesse sedi vanno nelle altre app "per sede" della persona
// che non ne avevano ancora, o che avevano le stesse di prima (erano allineate). Quelle volutamente diverse restano.
async function allineaSedi(userId, app, prima, enti) {
  if (!enti?.length) return;
  const { rows } = await q(`select app, role, livello, enti from user_apps where user_id = $1 and app = any($2) and app <> $3 and role <> 'admin'`,
    [userId, APPS_SEDI().map(a => a.key), app]);
  for (const r of rows) {
    const vuoto = !Array.isArray(r.enti) || !r.enti.length;
    if (!vuoto && idsDi(r.enti) !== idsDi(prima)) continue;
    const L = APPS.find(a => a.key === r.app).livelli.find(l => l.ente === 'sedi');
    const lv = r.livello && APPS.find(a => a.key === r.app).livelli.find(l => l.key === r.livello);
    if (lv && lv.ente !== 'sedi') continue; // livello senza sede (es. amministratore)
    await q(`update user_apps set livello = $3, ente = $4, ente_nome = $5, enti = $6 where user_id = $1 and app = $2`,
      [userId, r.app, lv ? lv.key : L.key, enti[0].id, enti[0].nome, JSON.stringify(enti)]);
  }
}

// App che "seguono" un'altra (Eventi aziendali segue Comunicazioni ed eventi): stesso permesso e stesso ruolo, copiati qui.
const capo = app => APPS.find(a => a.key === app)?.segue || app;
async function allineaSeguaci() {
  for (const a of APPS.filter(x => x.segue)) {
    await q(`insert into user_apps (user_id, app, role, sospesa) select user_id, $1, role, sospesa from user_apps where app = $2
      on conflict (user_id, app) do update set role = excluded.role, sospesa = excluded.sospesa`, [a.key, a.segue]);
    await q(`delete from user_apps c where c.app = $1 and not exists (select 1 from user_apps x where x.user_id = c.user_id and x.app = $2)`, [a.key, a.segue]);
  }
}
// Una volta, all'avvio: chi aveva l'app che ora segue un'altra non perde nulla (riceve quella principale, con il ruolo più alto dei due)
async function fondiSeguaci() {
  for (const a of APPS.filter(x => x.segue)) {
    await q(`insert into user_apps (user_id, app, role) select user_id, $2, role from user_apps where app = $1 and not sospesa
      on conflict (user_id, app) do update set role = case when user_apps.role = 'admin' or excluded.role = 'admin' then 'admin' else 'user' end
      where not exists (select 1 from app_auto z where z.user_id = user_apps.user_id and z.app = 'fusione:' || $1)`, [a.key, a.segue]);
    await q(`insert into app_auto (user_id, app) select user_id, 'fusione:' || $1 from user_apps where app = $1 on conflict do nothing`, [a.key]);
  }
  await allineaSeguaci();
}
async function appsOf(user) {
  if (user.owner) return Object.fromEntries(APP_KEYS.map(k => [k, 'admin']));
  const { rows } = await q('select app, role from user_apps where user_id = $1 and not sospesa', [user.id]);
  const out = Object.fromEntries(rows.filter(r => APP_KEYS.includes(r.app)).map(r => [r.app, r.role]));
  // riquadri "virtuali" (es. Gestione ASO): ci sono se la persona ha almeno una delle app che contengono
  for (const v of APPS.filter(a => a.virtuale)) {
    const figli = v.gruppo.filter(k => out[k]);
    if (figli.length) out[v.key] = figli.some(k => out[k] === 'admin') ? 'admin' : 'user';
  }
  return out;
}
// App spente (per tutti tranne gli amministratori dell'app): letto dal database al massimo ogni 15 secondi
let SPENTE = null;
async function appSpente() {
  if (!SPENTE || Date.now() - SPENTE.t > 15000) {
    const { rows } = await q('select app from app_stato where spenta');
    // le app unite a un'altra (Eventi dentro Comunicazioni) seguono l'interruttore di quella: un loro vecchio "spenta" non conta più
    // anche le sotto-app (Eventi dentro Comunicazioni) hanno il loro interruttore; spegnere l'app "capo" spegne anche loro
    SPENTE = { t: Date.now(), set: new Set(rows.map(r => r.app)) };
  }
  return SPENTE.set;
}
const appSpenteAggiorna = () => { SPENTE = null; };

function publicUser(u, apps) {
  return {
    id: u.id, firstName: u.first_name, lastName: u.last_name, birthDate: u.birth_date, email: u.email,
    status: u.status, owner: u.owner, createdAt: u.created_at, approvedAt: u.approved_at, lastLogin: u.last_login,
    hasPassword: !!u.password_hash, emailVerificata: u.email_verificata !== false || !!u.owner, figura: u.figura || '', cf: u.cf || '', alboProvincia: u.albo_provincia || '', alboNumero: u.albo_numero || '',
    telefono: u.telefono || '', residenza: u.residenza || null, ibanFine: u.iban_fine || '', haIban: !!u.iban_cifrato,
    contratto: u.contratto_tipo ? { tipo: u.contratto_tipo, ore: u.contratto_ore != null ? Number(u.contratto_ore) : null, ok: !!u.contratto_ok } : null,
    mancanti: require('./profilo').mancanti(u),
    sedi: Array.isArray(u.sedi) ? u.sedi : [],
    managerRef: u.manager_ref || '',
    ...(apps ? { apps } : {}),
  };
}

async function getUser(id) {
  const { rows } = await q('select * from users where id = $1', [id]);
  return rows[0] || null;
}
async function findByEmail(email) {
  const { rows } = await q('select * from users where email = $1', [cleanEmail(email)]);
  return rows[0] || null;
}

async function createUser({ firstName, lastName, birthDate, email, password, status = 'pending', createdBy = null, cf = null, alboProvincia = null, alboNumero = null, figura = null }) {
  const id = crypto.randomUUID();
  await q(`insert into users (id, first_name, last_name, birth_date, email, password_hash, status, created_by, approved_at, cf, albo_provincia, albo_numero, figura, email_verificata)
           values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
    [id, cleanName(firstName), cleanName(lastName), birthDate || null, cleanEmail(email),
     password ? await bcrypt.hash(password, 12) : null, status, createdBy, status === 'active' ? new Date() : null,
     cf || null, alboProvincia || null, alboNumero || null, figura || null, !!createdBy]);
  return getUser(id);
}

async function setPassword(userId, password) {
  await q('update users set password_hash = $2 where id = $1', [userId, await bcrypt.hash(String(password), 12)]);
}

// livello: per le app con "livelli" (Nuovalab, Ticket) → { livello, ente, enteNome }; il ruolo Utente/Amministratore ne deriva.
async function setAppRole(userId, app, role, livello = null) {
  if (!APP_KEYS.includes(app)) throw new Error('App sconosciuta');
  const perSede = APPS_SEDI().some(a => a.key === app);
  const prima = perSede ? (await q('select enti from user_apps where user_id = $1 and app = $2', [userId, app])).rows[0]?.enti || [] : [];
  if (role === 'user' || role === 'admin') {
    if (app === 'accessi' && role === 'user') role = 'admin';
    await q(`insert into user_apps (user_id, app, role, livello, ente, ente_nome, enti) values ($1,$2,$3,$4,$5,$6,$7)
             on conflict (user_id, app) do update set role = excluded.role, livello = excluded.livello, ente = excluded.ente, ente_nome = excluded.ente_nome, enti = excluded.enti, sospesa = false`,
      [userId, app, role, livello?.livello || null, livello?.ente || null, livello?.enteNome || null,
       livello?.enti?.length ? JSON.stringify(livello.enti) : null]);
  } else {
    await q('delete from user_apps where user_id = $1 and app = $2', [userId, app]);
  }
  if (perSede && role === 'user' && livello?.enti?.length) await allineaSedi(userId, app, prima, livello.enti);
  // prima sede scelta per la persona: diventa anche quella dell'anagrafica
  if (perSede && role === 'user' && livello?.enti?.length && !(await sediAnagrafica(userId)).length)
    await q('update users set sedi = $2 where id = $1', [userId, JSON.stringify(livello.enti.map(e => e.id))]);
  if (APPS.some(a => a.segue === app)) await allineaSeguaci();
}

async function deleteUser(userId) {
  await q('delete from users where id = $1 and not owner', [userId]);
  events.emit('deleted', userId);
}

async function logoutEverywhere(userId) {
  await q('delete from sessions where user_id = $1', [userId]);
}

/* ---------- sessioni ---------- */
async function createSession(userId, agent) {
  const token = randomToken();
  await q(`insert into sessions (token_hash, user_id, expires_at, agent) values ($1,$2, now() + interval '${SESSION_DAYS} days', $3)`,
    [sha(token), userId, String(agent || '').slice(0, 200)]);
  await q('update users set last_login = now() where id = $1', [userId]);
  return token;
}
async function endSession(token) {
  if (token) await q('delete from sessions where token_hash = $1', [sha(token)]);
}

// Controlla un gettone di accesso. Restituisce { user, apps, renewed } oppure null.
// renewed = true quando la scadenza è stata spostata in avanti (il cookie va riscritto).
async function check(token) {
  if (!token || typeof token !== 'string' || token.length > 100) return null;
  const { rows } = await q(`select u.*, s.last_seen, s.token_hash from sessions s join users u on u.id = s.user_id
    where s.token_hash = $1 and s.expires_at > now() and s.created_at > $2`, [sha(token), SESSIONI_DAL()]);
  const u = rows[0];
  if (!u || u.status !== 'active') return null;
  let renewed = false;
  if (Date.now() - new Date(u.last_seen).getTime() > 60 * 60 * 1000) {
    await q(`update sessions set last_seen = now(), expires_at = now() + interval '${SESSION_DAYS} days' where token_hash = $1`, [u.token_hash]);
    renewed = true;
  }
  return { user: u, apps: await appsOf(u), renewed };
}

// solo chi è (senza rinnovare la sessione né leggere i permessi): per il controllo dei dati obbligatori
async function utenteDaToken(token) {
  if (!token || typeof token !== 'string' || token.length > 100) return null;
  const { rows } = await q(`select u.* from sessions s join users u on u.id = s.user_id where s.token_hash = $1 and s.expires_at > now() and s.created_at > $2`, [sha(token), SESSIONI_DAL()]);
  return rows[0] || null;
}
// Per le app: chi è l'utente e che ruolo ha in quell'app. null se non può entrare.
async function verify(token, app) {
  const c = await check(token);
  if (!c) return null;
  const role = c.apps[app];
  if (!role) { console.log(`Accesso unico: ${c.user.id} senza permesso per «${app}»`); return { denied: true, user: publicUser(c.user) }; }
  // app spenta dal pannello: entrano solo il proprietario e gli amministratori dell'app
  if (role !== 'admin' && !c.user.owner && ((await appSpente()).has(app) || (await appSpente()).has(capo(app)))) {
    console.log(`Accesso unico: ${c.user.id} fermato su «${app}» (app spenta dal pannello)`);
    return { denied: true, spenta: true, user: publicUser(c.user) };
  }
  // pannello: è amministratore di Gestione accessi (o proprietario): può fare cose riservate anche nelle app
  return { user: { ...publicUser(c.user), pannello: !!(c.user.owner || c.apps.accessi === 'admin') }, role };
}

// Tutti gli utenti attivi che possono entrare in un'app, con il loro ruolo (per preparare i profili nelle app).
async function usersWithApp(app) {
  const { rows } = await q(`select u.*, case when u.owner then 'admin' else ua.role end as app_role
    from users u left join user_apps ua on ua.user_id = u.id and ua.app = $1
    where u.status = 'active' and (u.owner or (ua.role is not null and not ua.sospesa)) order by u.last_name, u.first_name`, [app]);
  return rows.map(r => ({ ...publicUser(r), role: r.app_role }));
}

/* ---------- biglietti monouso per le app su Supabase (Nuovalab, Ticket) ---------- */
// Il biglietto vale 2 minuti e una sola volta; lo riscatta la funzione "sso" dell'app.
async function createTicket(u, app, purpose, role, extra = {}) {
  const token = randomToken();
  await q(`insert into sso_tickets (token_hash, user_id, email, app, purpose, data, expires_at)
           values ($1,$2,$3,$4,$5,$6, now() + interval '2 minutes')`,
    [sha(token), u.id || null, u.email, app, purpose,
     JSON.stringify({ firstName: u.first_name ?? u.firstName ?? '', lastName: u.last_name ?? u.lastName ?? '',
       birthDate: u.birth_date ?? u.birthDate ?? null, role: role || null, ...extra })]);
  return token;
}
async function redeemTicket(token, app) {
  if (!token || typeof token !== 'string' || token.length > 100) return null;
  const { rows } = await q(`update sso_tickets set used_at = now()
    where token_hash = $1 and app = $2 and used_at is null and expires_at > now() returning *`, [sha(token), app]);
  const t = rows[0];
  if (!t) return null;
  if (t.purpose === 'login' || t.purpose === 'sync') { // ancora attivo e abilitato a quell'app?
    const u = await getUser(t.user_id);
    if (!u || u.status !== 'active') return null;
    const role = (await appsOf(u))[app];
    if (!role) return null;
    const lv = u.owner ? null : (await livelliOf(u.id))[app] || null;
    return { purpose: t.purpose, ssoId: u.id, email: u.email, firstName: u.first_name, lastName: u.last_name, birthDate: u.birth_date, role,
      livello: lv?.livello || null, ente: lv?.ente || null, enti: (lv?.enti || []).map(x => x.id),
      cf: u.cf || null, alboProvincia: u.albo_provincia || null, alboNumero: u.albo_numero || null, figura: u.figura || null,
      oldEmail: t.data?.oldEmail && t.data.oldEmail !== u.email ? t.data.oldEmail : null,
      // medici: le sedi dell'anagrafica (Gestione accessi). In Nuovalab comandano loro per gli studi To Smile
      // (solo dopo la conferma in Gestione accessi → Sedi «Nuovalab: medici»)
      sediAnagrafica: u.figura === 'Medico' && Array.isArray(u.sedi) && u.sedi.length
        && (await q(`select 1 from migrazioni where k = 'medici-sedi-da-anagrafica'`).catch(() => ({ rows: [] }))).rows.length ? u.sedi.map(String) : null };
  }
  if (t.purpose === 'sedi') return { purpose: 'sedi', email: t.email, sedi: t.data?.sedi || [] };
  if (t.purpose === 'kpi') return { purpose: 'kpi', email: t.email, anno: Number(t.data?.anno) || null }; // KPI di studio: solo numeri
  return { purpose: t.purpose, ssoId: t.user_id || null, email: t.email };
}
const nomiRiuniti = r => Array.from({ length: r.riuniti || 0 }, (_, i) => String((r.riuniti_nomi || [])[i] || '').trim() || `Riunito ${i + 1}`);
const shapeSede = r => ({ id: r.id, nome: r.nome, sigla: r.sigla, indirizzo: r.indirizzo, societa: r.societa, email: r.email, riuniti: r.riuniti, attiva: r.attiva,
  riunitiNomi: nomiRiuniti(r), aspiratori: (r.aspiratori || []).map((n, i) => String(n || '').trim() || `Aspiratore ${i + 1}`) });
async function listSedi() {
  const { rows } = await q('select * from sedi order by attiva desc, sort, nome');
  return rows.map(shapeSede);
}
// Conferma dell'email dopo la registrazione (link valido 7 giorni)
async function confirmEmail(token) {
  const { rows } = await q(`update password_links set used_at = now() where token_hash = $1 and purpose = 'verify' and used_at is null and expires_at > now()
    returning user_id`, [sha(token)]);
  if (!rows[0]) return null;
  await q('update users set email_verificata = true where id = $1', [rows[0].user_id]);
  return getUser(rows[0].user_id);
}

/* ---------- link per impostare o reimpostare la password ---------- */
async function createPasswordLink(userId, purpose = 'reset', hours = 2) {
  const token = randomToken();
  // un nuovo link annulla i precedenti dello stesso tipo (la conferma email resta separata dai link per la password)
  await q(`update password_links set used_at = now() where user_id = $1 and used_at is null and (purpose = 'verify') = ($2 = 'verify')`, [userId, purpose]);
  await q(`insert into password_links (token_hash, user_id, purpose, expires_at) values ($1,$2,$3, now() + ($4 || ' hours')::interval)`,
    [sha(token), userId, purpose, String(hours)]);
  return token;
}
async function usePasswordLink(token, password) {
  const { rows } = await q(`select * from password_links where token_hash = $1 and purpose <> 'verify' and used_at is null and expires_at > now()`, [sha(token)]);
  const l = rows[0];
  if (!l) return null;
  await q('update password_links set used_at = now() where token_hash = $1', [l.token_hash]);
  await setPassword(l.user_id, password);
  await logoutEverywhere(l.user_id);
  return getUser(l.user_id);
}
async function peekPasswordLink(token) {
  const { rows } = await q(`select u.first_name, u.email, l.purpose from password_links l join users u on u.id = l.user_id
    where l.token_hash = $1 and l.purpose <> 'verify' and l.used_at is null and l.expires_at > now()`, [sha(token)]);
  return rows[0] || null;
}

// contatti utili visibili per un elenco di sedi (tutti se sedi = null)
async function contattiUtili(sedi) {
  const { rows } = await q(`select id, riferimento, ruolo, email, telefono, sedi from contatti_utili where attivo
    and ($1::jsonb is null or sedi ?| (select array_agg(x) from jsonb_array_elements_text($1::jsonb) x)) order by sort, riferimento`, [sedi ? JSON.stringify(sedi) : null]);
  return rows;
}

// convenzioni visibili per sedi e tipo di contratto (tutte se sedi = null)
async function convenzioni(sedi, tipo) {
  const { rows } = await q(`select id, titolo, descrizione, link, sedi, per, qr from convenzioni where attivo
    and ($1::jsonb is null or (sedi ?| (select array_agg(x) from jsonb_array_elements_text($1::jsonb) x) and per ? coalesce($2::text, '')))
    order by sort, titolo`, [sedi ? JSON.stringify(sedi) : null, tipo || null]);
  return rows;
}

// funzioni che le altre app registrano qui (es. la Scheda personale: documentiPersonali(userId) → [{ nome, buf }])
const hooks = {};

module.exports = {
  SESSIONI_DAL,
  hooks, contattiUtili, convenzioni,
  accessiAutomatici, allineaSeguaci, fondiSeguaci, capo, appSpente, appSpenteAggiorna,
  utenteDaToken, pool, q, SCHEMA, APPS, APP_KEYS, events, migrate, ensureOwner,
  cleanEmail, validEmail, cleanName, cleanDate, cleanFigura, FIGURE, cleanCf, validCf, cleanProv, cleanAlbo, appsOf, publicUser, getUser, findByEmail, createUser, setPassword,
  setAppRole, livelliOf, sediNote, sediAnagrafica, impostaSedi, APPS_SEDI, deleteUser, usersWithApp, logoutEverywhere, createSession, endSession, check, verify,
  createPasswordLink, usePasswordLink, peekPasswordLink, confirmEmail, listSedi, SESSION_DAYS, sha, createTicket, redeemTicket,
};
