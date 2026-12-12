// Calendario eventi — server (gira insieme ai Protocolli: vedi index.js nella cartella principale)
// Avvio: npm start. Impostazioni (variabili d'ambiente su Render): vedi README.md e .env.example
const path = require('path');
const express = require('express');
const session = require('express-session');
const PgStore = require('connect-pg-simple')(session);
const bcrypt = require('bcryptjs');
const db = require('./lib/db');
const push = require('./lib/push');
const gcal = require('./lib/gcal');

const PORT = process.env.PORT || 3000;
const PROD = process.env.NODE_ENV === 'production';
const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');

app.use((req, res, next) => {
  res.set({ 'X-Frame-Options': 'DENY', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin' });
  next();
});
app.use(express.json({ limit: '200kb' }));
app.use(session({
  store: new PgStore({ pool: db.pool, schemaName: db.SCHEMA, createTableIfMissing: true }),
  name: 'cal.sid',
  secret: process.env.CAL_SESSION_SECRET || process.env.SESSION_SECRET || 'cambia-questa-chiave',
  resave: false,
  saveUninitialized: false,
  rolling: true,
  cookie: { httpOnly: true, sameSite: 'lax', secure: PROD, maxAge: 30 * 24 * 60 * 60 * 1000 },
}));

const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const bad = (res, code, msg) => res.status(code).json({ error: msg });
const str = (v, max = 200) => String(v ?? '').trim().slice(0, max);
const ids = v => (Array.isArray(v) ? v : []).map(x => String(x).slice(0, 64));

/* ---------- autenticazione ---------- */
// Accesso unico (appgestione.it): attivo con SSO_ATTIVO=true. Il ruolo arriva dal pannello accessi.
const sso = require('../accessi/collega')({ app: 'calendario', toLocal: localProfile });
async function localProfile(c, role, touch = true) {
  const r = role === 'admin' ? 'admin' : 'staff';
  const name = `${c.firstName} ${c.lastName}`.trim() || c.email;
  const cols = 'id, username, name, role, from_env, last_login, active';
  let { rows } = await db.q(`select ${cols} from users where sso_id = $1`, [c.id]);
  if (!rows[0]) ({ rows } = await db.q(`update users set sso_id = $1 where username = $2 and sso_id is null returning ${cols}`, [c.id, c.email]));
  if (!rows[0]) ({ rows } = await db.q(`insert into users (id, username, name, role, password_hash, sso_id) values ($1,$2,$3,$4,'!sso',$5)
    on conflict (username) do update set sso_id = excluded.sso_id returning ${cols}`, [db.newId(), c.email, name, r, c.id]));
  const u = rows[0];
  if (u.name !== name || u.role !== r || !u.active) await db.q('update users set name = $2, role = $3, active = true where id = $1', [u.id, name, r]);
  if (u.username !== c.email) await db.q('update users set username = $2 where id = $1', [u.id, c.email]).catch(() => {});
  if (touch && (!u.last_login || Date.now() - new Date(u.last_login) > 3600e3)) await db.q('update users set last_login = now() where id = $1', [u.id]);
  await figuraInCategoria(u.id, c.figura);
  return { id: u.id, username: c.email, name, role: r, from_env: u.from_env };
}
// La persona sta nella categoria della sua figura (e in nessun'altra categoria-figura); le altre categorie restano manuali
async function figuraInCategoria(userId, figura) {
  if (!figura) return;
  await db.q(`delete from user_categories where user_id = $1 and category_id in (select id from categories where figura is not null and figura <> $2)`, [userId, figura]);
  await db.q(`insert into user_categories (user_id, category_id) select $1, id from categories where figura = $2 on conflict do nothing`, [userId, figura]);
}
sso.onProvision(({ user, role }) => localProfile(user, role, false).then(() => null));
// Sedi del gruppo (pannello accessi) → luoghi del Calendario, con nome e indirizzo. Gli altri luoghi restano liberi.
const normSede = s => String(s || '').toLowerCase().replace(/to\s*smile|studio|sede|ambulatorio/g, '').replace(/[^a-z0-9]/g, '');
sso.onSedi(async sedi => {
  const { rows } = await db.q('select id, name, address, centrale from locations');
  for (const x of sedi) {
    let l = rows.find(r => r.centrale === x.id) || rows.find(r => !r.centrale && normSede(r.name) === normSede(x.nome));
    if (!l && !x.attiva) continue;
    if (!l) {
      const { rows: m } = await db.q('select coalesce(max(sort), -1) + 1 as s from locations');
      await db.q('insert into locations (id, name, address, sort, centrale) values ($1,$2,$3,$4,$5)', [db.newId(), x.nome, x.indirizzo || '', m[0].s, x.id]);
    } else if (l.name !== x.nome || (x.indirizzo && l.address !== x.indirizzo) || l.centrale !== x.id) {
      await db.q('update locations set name = $2, address = case when $3 = \'\' then address else $3 end, centrale = $4 where id = $1', [l.id, x.nome, x.indirizzo || '', x.id]);
    }
  }
  return null;
});
sso.onDeleted(id => db.q('delete from users where sso_id = $1 and not from_env', [id]));

async function loadUser(req, res, next) {
  if (sso.enabled()) {
    const r = await sso.identify(req);
    if (r?.user) req.user = r.user; else if (r?.denied) req.ssoDenied = true;
    return next();
  }
  if (!req.session.uid) return next();
  const { rows } = await db.q('select id, username, name, role, from_env from users where id = $1 and active', [req.session.uid]);
  if (rows[0]) req.user = rows[0]; else req.session.destroy(() => {});
  next();
}
app.use(wrap(loadUser));
const needUser = (req, res, next) => req.user ? next() : bad(res, 401, 'Accesso richiesto');
const needAdmin = (req, res, next) => req.user?.role === 'admin' ? next() : bad(res, 403, 'Solo amministratori');

// limite ai tentativi di accesso: 10 ogni 15 minuti per indirizzo e nome utente
const attempts = new Map();
function tooMany(key) {
  const now = Date.now(), a = (attempts.get(key) || []).filter(t => now - t < 15 * 60 * 1000);
  attempts.set(key, a); return a.length >= 10;
}

app.post('/api/login', wrap(async (req, res) => {
  if (sso.enabled()) return bad(res, 400, 'Entra da appgestione.it con la tua email e password.');
  const username = str(req.body.username, 80).toLowerCase(), password = String(req.body.password || '');
  const key = req.ip + '|' + username;
  if (tooMany(key)) return bad(res, 429, 'Troppi tentativi. Riprova tra 15 minuti.');
  const { rows } = await db.q('select * from users where username = $1', [username]);
  const u = rows[0];
  if (!u || !(await bcrypt.compare(password, u.password_hash))) {
    attempts.get(key).push(Date.now());
    return bad(res, 401, 'Nome utente o password non corretti.');
  }
  if (!u.active) return bad(res, 403, 'Questo accesso è stato disattivato. Rivolgiti all\'amministrazione.');
  attempts.delete(key);
  await db.q('update users set last_login = now() where id = $1', [u.id]);
  req.session.regenerate(err => {
    if (err) return bad(res, 500, 'Errore di sessione');
    req.session.uid = u.id;
    res.json({ ok: true, role: u.role });
  });
}));
app.post('/api/logout', wrap(async (req, res) => {
  if (sso.enabled()) await sso.logout(req, res);
  req.session.destroy(() => { res.clearCookie('cal.sid'); res.json({ ok: true }); });
}));
app.post('/api/me/password', needUser, wrap(async (req, res) => {
  if (sso.enabled()) return bad(res, 400, 'La password si cambia da appgestione.it.');
  const { current, next: nw } = req.body;
  if (!nw || String(nw).length < 8) return bad(res, 400, 'La nuova password deve avere almeno 8 caratteri.');
  if (req.user.from_env) return bad(res, 400, 'La password dell\'amministratore principale si cambia dalle impostazioni di Render (ADMIN_PASSWORD).');
  const { rows } = await db.q('select password_hash from users where id = $1', [req.user.id]);
  if (!(await bcrypt.compare(String(current || ''), rows[0].password_hash))) return bad(res, 400, 'La password attuale non è corretta.');
  await db.q('update users set password_hash = $2 where id = $1', [req.user.id, await bcrypt.hash(String(nw), 12)]);
  res.json({ ok: true });
}));

/* ---------- dati di base ---------- */
async function lists() {
  const [c, t, l] = await Promise.all([
    db.q('select id, name, figura from categories order by sort, name'),
    db.q('select id, name, color from event_types order by sort, name'),
    db.q('select id, name, address, centrale from locations order by sort, name'),
  ]);
  // categorie di figure non più usate (es. Extrambulatoriale): restano per gli eventi già fatti ma non si propongono più
  const ritirate = new Set(require('../accessi/figure').filter(f => f.ritirata).map(f => f.id));
  return { categories: c.rows.map(r => ({ ...r, ritirata: !!r.figura && ritirate.has(r.figura) })), types: t.rows, locations: l.rows };
}
async function myCategories(userId) {
  const { rows } = await db.q('select category_id from user_categories where user_id = $1', [userId]);
  return rows.map(r => r.category_id);
}

app.get('/api/state', needUser, wrap(async (req, res) => {
  const { rows: [g] } = await db.q('select gcal_chiesto, gcal_token, gcal_collegato from users where id = $1', [req.user.id]);
  const out = { me: { id: req.user.id, username: req.user.username, name: req.user.name, role: req.user.role, fromEnv: req.user.from_env,
      gcal: { chiesto: !!g?.gcal_chiesto, attivo: !!g?.gcal_token, letto: g?.gcal_collegato || null } },
    ...(await lists()), sso: sso.enabled() ? sso.links() : null };
  out.me.categories = await myCategories(req.user.id);
  if (req.user.role === 'admin') {
    let only = null;
    if (sso.enabled()) { // prepara i profili di chi è abilitato al Calendario nel pannello accessi
      only = new Set();
      for (const c of await sso.usersWithApp()) only.add((await localProfile(c, c.role, false)).id);
    }
    let { rows: users } = await db.q(`select u.id, u.username, u.name, u.role, u.active, u.from_env,
      to_char(u.last_login at time zone 'Europe/Rome', 'YYYY-MM-DD HH24:MI') as last_login,
      coalesce(array_agg(uc.category_id) filter (where uc.category_id is not null), '{}') as categories
      from users u left join user_categories uc on uc.user_id = u.id group by u.id order by u.role, u.name`);
    if (only) users = users.filter(u => only.has(u.id));
    out.users = users.map(u => ({ id: u.id, username: u.username, name: u.name, role: u.role, active: u.active,
      fromEnv: u.from_env, lastLogin: u.last_login, categories: u.categories }));
  }
  res.json(out);
}));

const ACC = require('../accessi/lib/store').SCHEMA; // schema dell'accesso unico (centro notifiche)
/* ---------- eventi ---------- */
const isDate = s => /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(Date.parse(s + 'T00:00:00Z'));
const isTime = s => /^([01]\d|2[0-3]):[0-5]\d$/.test(s);
const EVENT_COLS = `e.id, e.title, e.type_id, e.location_id, e.location_note, e.start_date, e.end_date, e.all_day,
  to_char(e.start_time, 'HH24:MI') as start_time, to_char(e.end_time, 'HH24:MI') as end_time,
  e.description, e.link, e.all_staff, e.rsvp,
  coalesce((select array_agg(category_id) from event_categories ec where ec.event_id = e.id), '{}') as categories,
  coalesce((select array_agg(user_id) from event_users eu where eu.event_id = e.id), '{}') as people`;
const shape = e => ({ id: e.id, title: e.title, typeId: e.type_id, locationId: e.location_id, locationNote: e.location_note,
  start: e.start_date, end: e.end_date || e.start_date, allDay: e.all_day, startTime: e.start_time, endTime: e.end_time,
  description: e.description, link: e.link, allStaff: e.all_staff, categories: e.categories, people: e.people || [], rsvp: e.rsvp,
  ...(e.my_rsvp !== undefined ? { myRsvp: e.my_rsvp } : {}), ...(e.my_prima ? { myPrima: e.my_prima } : {}), ...(e.att ? { att: e.att } : {}) });

// Chi è chiamato a rispondere a un evento: lo staff attivo che può vederlo (gli amministratori no).
const AUDIENCE = (ev, usr) => `${usr}.active and ${usr}.role = 'staff' and (${ev}.all_staff or exists (select 1 from event_categories ec
  join user_categories uc on uc.category_id = ec.category_id where ec.event_id = ${ev}.id and uc.user_id = ${usr}.id)
  or exists (select 1 from event_users eu where eu.event_id = ${ev}.id and eu.user_id = ${usr}.id))`;

// Il controllo di chi vede cosa avviene qui sul server: un collaboratore non riceve mai gli eventi non suoi.
function visibilityClause(user, params) {
  if (user.role === 'admin') return 'true';
  params.push(user.id);
  return `(e.all_staff or exists (select 1 from event_categories ec join user_categories uc on uc.category_id = ec.category_id
    where ec.event_id = e.id and uc.user_id = $${params.length})
    or exists (select 1 from event_users eu where eu.event_id = e.id and eu.user_id = $${params.length}))`;
}

app.get('/api/events', needUser, wrap(async (req, res) => {
  const from = str(req.query.from, 10), to = str(req.query.to, 10);
  if (!isDate(from) || !isDate(to)) return bad(res, 400, 'Periodo non valido.');
  const params = [from, to];
  const vis = visibilityClause(req.user, params);
  let extra = '';
  if (req.user.role === 'admin') extra = `, case when e.rsvp then (select json_build_object('total', count(*), 'yes', count(*) filter (where r.status = 'yes' and not r.da_riconfermare),
      'no', count(*) filter (where r.status = 'no' and not r.da_riconfermare)) from users u left join rsvp r on r.event_id = e.id and r.user_id = u.id
      where ${AUDIENCE('e', 'u')}) end as att`;
  else { params.push(req.user.id); extra = `, (select case when da_riconfermare then null else status end from rsvp where event_id = e.id and user_id = $${params.length}) as my_rsvp,
    (select case when da_riconfermare then status end from rsvp where event_id = e.id and user_id = $${params.length}) as my_prima`; }
  const { rows } = await db.q(`select ${EVENT_COLS}${extra} from events e
    where e.start_date <= $2 and coalesce(e.end_date, e.start_date) >= $1 and ${vis}
    order by e.start_date, e.all_day desc, e.start_time nulls first, e.title limit 2000`, params);
  // numero di settimana scelto dall'amministrazione (1, 2, 3, 4, 4bis), indicato dal lunedì
  const { rows: wk } = await db.q(`select week_start, label from week_labels where week_start between ($1::date - 6) and $2`, [from, to]);
  res.json({ events: rows.map(shape), weeks: Object.fromEntries(wk.map(w => [w.week_start, w.label])) });
}));

function eventFields(b) {
  const f = {
    title: str(b.title, 160), typeId: str(b.typeId, 64) || null, locationId: str(b.locationId, 64) || null,
    locationNote: str(b.locationNote, 200), start: str(b.start, 10), end: str(b.end, 10), allDay: !!b.allDay,
    startTime: str(b.startTime, 5), endTime: str(b.endTime, 5), description: str(b.description, 5000),
    link: str(b.link, 500), allStaff: !!b.allStaff, categories: ids(b.categories), people: ids(b.people), rsvp: b.rsvp !== false,
  };
  if (!f.title) return 'Manca il titolo.';
  if (!isDate(f.start)) return 'Manca la data.';
  if (!f.end || !isDate(f.end) || f.end < f.start) f.end = f.start;
  if (f.allDay) { f.startTime = null; f.endTime = null; }
  else {
    if (!isTime(f.startTime)) return 'Manca l\'ora di inizio (oppure segna "Tutto il giorno").';
    if (f.endTime && !isTime(f.endTime)) return 'Ora di fine non valida.';
    if (!f.endTime) f.endTime = null;
    if (f.endTime && f.end === f.start && f.endTime <= f.startTime) return 'L\'ora di fine è prima dell\'inizio.';
  }
  if (f.link && !/^https?:\/\//i.test(f.link)) f.link = 'https://' + f.link;
  if (!f.allStaff && !f.categories.length && !f.people.length) return 'Scegli chi può vedere l\'evento: tutto lo staff, almeno una categoria o almeno una persona.';
  if (f.allStaff) { f.categories = []; f.people = []; }
  return f;
}
async function saveCategories(eventId, cats, people = []) {
  await db.q('delete from event_categories where event_id = $1', [eventId]);
  if (cats.length) await db.q(`insert into event_categories (event_id, category_id)
    select $1, id from categories where id = any($2) on conflict do nothing`, [eventId, cats]);
  await db.q('delete from event_users where event_id = $1', [eventId]);
  if (people.length) await db.q(`insert into event_users (event_id, user_id)
    select $1, id from users where id = any($2) on conflict do nothing`, [eventId, people]);
}

async function avvisaNuovi(eventId, vecchi) {
  try {
    const { rows } = await db.q(`select u.id from events e join users u on ${AUDIENCE('e', 'u')} where e.id = $1 and not (u.id = any($2))
      and coalesce(e.end_date, e.start_date) >= (now() at time zone 'Europe/Rome')::date`, [eventId, vecchi]);
    if (!rows.length) return;
    const { rows: evs } = await db.q(`select ${EVENT_COLS} from events e where e.id = $1`, [eventId]);
    const ev = evs[0];
    const r = await push.sendToUsers(rows.map(x => x.id), { title: `Nuovo evento: ${ev.title}`, body: `${quando(ev)}.${ev.rsvp ? ' Conferma se ci sarai.' : ''}`,
      url: `/?event=${ev.id}`, tag: 'evento-' + ev.id });
    console.log(`Calendario: avviso ai nuovi invitati di «${ev.title}»: ${rows.length} persone, raggiunte ${r.size}`);
  } catch (e) { console.warn('Calendario, avviso nuovi invitati:', e.message); }
}
// Avviso automatico sul telefono/computer a chi può vedere l'evento: quando viene creato e quando cambiano data, ora o luogo.
// (Gli eventi già passati non si avvisano.) Gira dopo la risposta, così il salvataggio resta veloce.
const quando = ev => {
  const w = new Intl.DateTimeFormat('it-IT', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' }).format(new Date(ev.start_date + 'T12:00:00Z'))
    + (ev.all_day ? '' : ` alle ${ev.start_time}`);
  return w.charAt(0).toUpperCase() + w.slice(1);
};
async function avvisaPubblico(eventId, tipo) {
  try {
    const { rows: evs } = await db.q(`select ${EVENT_COLS}, l.name as luogo from events e left join locations l on l.id = e.location_id
      where e.id = $1 and coalesce(e.end_date, e.start_date) >= (now() at time zone 'Europe/Rome')::date`, [eventId]);
    const ev = evs[0]; if (!ev) return;
    const { rows: people } = await db.q(`select u.id from events e join users u on ${AUDIENCE('e', 'u')} where e.id = $1`, [eventId]);
    if (!people.length) return;
    const luogo = [ev.luogo, ev.location_note].filter(Boolean).join(' · ');
    const r = await push.sendToUsers(people.map(p => p.id), {
      title: `${tipo === 'nuovo' ? 'Nuovo evento' : 'Evento modificato'}: ${ev.title}`,
      body: `${quando(ev)}${luogo ? ' · ' + luogo : ''}.${ev.rsvp ? ' Conferma se ci sarai.' : ''}`,
      url: `/?event=${ev.id}`, tag: 'evento-' + ev.id,
    });
    console.log(`Calendario: avviso "${tipo}" per «${ev.title}» a ${people.length} persone, raggiunte ${r.size}`);
  } catch (e) { console.warn('Calendario, avviso evento:', e.message); }
}
// Evento spostato di giorno o di orario: chi aveva già risposto (ci sarò / non ci sarò) deve confermare di nuovo.
// La risposta vecchia resta salvata (la vede l'amministratore) ma non conta più finché la persona non risponde ancora.
async function avvisaSpostato(eventId) {
  try {
    const { rows: evs } = await db.q(`select ${EVENT_COLS}, l.name as luogo from events e left join locations l on l.id = e.location_id
      where e.id = $1 and coalesce(e.end_date, e.start_date) >= (now() at time zone 'Europe/Rome')::date`, [eventId]);
    const ev = evs[0]; if (!ev) return;
    let risposto = [];
    if (ev.rsvp) risposto = (await db.q(`update rsvp set da_riconfermare = true where event_id = $1 returning user_id, status`, [eventId])).rows;
    const { rows: people } = await db.q(`select u.id from events e join users u on ${AUDIENCE('e', 'u')} where e.id = $1`, [eventId]);
    const ids = new Set(people.map(p => p.id));
    const luogo = [ev.luogo, ev.location_note].filter(Boolean).join(' · ');
    const dove = `${quando(ev)}${ev.all_day || !ev.end_time ? '' : '–' + ev.end_time}${luogo ? ' · ' + luogo : ''}`;
    const base = { url: `/?event=${ev.id}`, tag: 'evento-' + ev.id };
    let n = 0;
    for (const st of ['yes', 'no']) {
      const chi = risposto.filter(r => r.status === st && ids.has(r.user_id)).map(r => r.user_id);
      if (!chi.length) continue;
      const r = await push.sendToUsers(chi, { ...base, title: `Evento spostato: ${ev.title}`,
        body: `Ora è ${dove}. Avevi risposto «${st === 'yes' ? 'ci sarò' : 'non ci sarò'}»: conferma di nuovo se ci sarai.` });
      n += r.size;
    }
    const altri = people.map(p => p.id).filter(id => !risposto.some(r => r.user_id === id));
    if (altri.length) await push.sendToUsers(altri, { ...base, title: `Evento spostato: ${ev.title}`, body: `Ora è ${dove}.${ev.rsvp ? ' Conferma se ci sarai.' : ''}` });
    console.log(`Calendario: «${ev.title}» spostato. Risposte da riconfermare: ${risposto.length} (avvisate ${n}); altri avvisati: ${altri.length}`);
  } catch (e) { console.warn('Calendario, avviso evento spostato:', e.message); }
}
app.post('/api/events', needAdmin, wrap(async (req, res) => {
  const f = eventFields(req.body);
  if (typeof f === 'string') return bad(res, 400, f);
  const id = db.newId();
  await db.q(`insert into events (id, title, type_id, location_id, location_note, start_date, end_date, all_day, start_time, end_time,
    description, link, all_staff, updated_by, rsvp, created_by_id) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
    [id, f.title, f.typeId, f.locationId, f.locationNote, f.start, f.end, f.allDay, f.startTime, f.endTime, f.description, f.link, f.allStaff, req.user.name, f.rsvp, req.user.id]);
  await saveCategories(id, f.categories, f.people);
  res.json({ id });
  avvisaPubblico(id, 'nuovo');
}));
app.put('/api/events/:id', needAdmin, wrap(async (req, res) => {
  const f = eventFields(req.body);
  if (typeof f === 'string') return bad(res, 400, f);
  const { rows: prima } = await db.q(`select ${EVENT_COLS} from events e where e.id = $1`, [req.params.id]);
  const r = await db.q(`update events set title=$2, type_id=$3, location_id=$4, location_note=$5, start_date=$6, end_date=$7, all_day=$8,
    start_time=$9, end_time=$10, description=$11, link=$12, all_staff=$13, updated_by=$14, rsvp=$15, updated_at=now() where id=$1`,
    [req.params.id, f.title, f.typeId, f.locationId, f.locationNote, f.start, f.end, f.allDay, f.startTime, f.endTime, f.description, f.link, f.allStaff, req.user.name, f.rsvp]);
  if (!r.rowCount) return bad(res, 404, 'Evento non trovato.');
  const vecchiPubblico = prima[0] ? (await db.q(`select u.id from events e join users u on ${AUDIENCE('e', 'u')} where e.id = $1`, [req.params.id])).rows.map(r => r.id) : [];
  await saveCategories(req.params.id, f.categories, f.people);
  res.json({ ok: true });
  // cambiano data, ora o luogo → avviso a tutti; si aggiungono persone o categorie → avviso solo ai nuovi
  const p = prima[0];
  const spostato = p && (p.start_date !== f.start || (p.end_date || p.start_date) !== f.end || p.all_day !== f.allDay
    || (p.start_time || null) !== (f.startTime || null) || (p.end_time || null) !== (f.endTime || null));
  if (spostato) avvisaSpostato(req.params.id);
  else if (p && ((p.location_id || null) !== (f.locationId || null) || (p.location_note || '') !== (f.locationNote || ''))) avvisaPubblico(req.params.id, 'modificato');
  else if (p) avvisaNuovi(req.params.id, vecchiPubblico);
}));
app.delete('/api/events/:id', needAdmin, wrap(async (req, res) => {
  await db.q('delete from events where id = $1', [req.params.id]);
  res.json({ ok: true });
}));

// File .ics per aggiungere l'evento al proprio calendario (telefono, Outlook, Google).
app.get('/api/events/:id/ics', needUser, wrap(async (req, res) => {
  const params = [req.params.id];
  const vis = visibilityClause(req.user, params);
  const { rows } = await db.q(`select ${EVENT_COLS}, t.name as type_name, l.name as loc_name, l.address as loc_address
    from events e left join event_types t on t.id = e.type_id left join locations l on l.id = e.location_id
    where e.id = $1 and ${vis}`, params);
  const e = rows[0];
  if (!e) return bad(res, 404, 'Evento non trovato.');
  const esc = s => String(s || '').replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/([,;])/g, '\\$1');
  const d = s => s.replace(/-/g, '');
  const next = s => { const x = new Date(s + 'T12:00:00Z'); x.setUTCDate(x.getUTCDate() + 1); return x.toISOString().slice(0, 10); };
  const end = e.end_date || e.start_date;
  let when;
  if (e.all_day) when = [`DTSTART;VALUE=DATE:${d(e.start_date)}`, `DTEND;VALUE=DATE:${d(next(end))}`];
  else {
    const t = s => s.replace(':', '') + '00';
    const et = e.end_time || (() => { const [h, m] = e.start_time.split(':').map(Number); const x = Math.min(h * 60 + m + 60, 23 * 60 + 59); return `${String(Math.floor(x / 60)).padStart(2, '0')}:${String(x % 60).padStart(2, '0')}`; })();
    when = [`DTSTART;TZID=Europe/Rome:${d(e.start_date)}T${t(e.start_time)}`, `DTEND;TZID=Europe/Rome:${d(end)}T${t(et)}`];
  }
  const loc = [e.loc_name, e.loc_address, e.location_note].filter(Boolean).join(' · ');
  const desc = [e.type_name, e.description, e.link].filter(Boolean).join('\n\n');
  const now = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+/, '');
  const ics = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//To Smile//Calendario eventi//IT', 'CALSCALE:GREGORIAN', 'BEGIN:VEVENT',
    `UID:${e.id}@calendario.appgestione.it`, `DTSTAMP:${now}`, ...when, `SUMMARY:${esc(e.title)}`,
    loc && `LOCATION:${esc(loc)}`, desc && `DESCRIPTION:${esc(desc)}`, e.link && `URL:${e.link}`, 'END:VEVENT', 'END:VCALENDAR']
    .filter(Boolean).join('\r\n');
  const fname = e.title.normalize('NFD').replace(/[^\w\s-]/g, '').trim().replace(/\s+/g, '-').slice(0, 60) || 'evento';
  res.set({ 'Content-Type': 'text/calendar; charset=utf-8', 'Content-Disposition': `attachment; filename="${fname}.ics"` });
  res.send(ics);
}));

/* ---------- presenze ---------- */
const todayRome = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Rome' }).format(new Date());
// chi ha detto «ci sarò» non può più cambiare da 7 giorni prima dell'evento: la presenza la toglie l'amministrazione
const BLOCCO_GIORNI = 7;
const MSG_BLOCCO = 'NON PUOI ESSERE ASSENTE, CONTATTA L\'AMMINISTRAZIONE PER TOGLIERE LA PRESENZA. GRAZIE !';
const bloccata = startDate => { const d = new Date(String(startDate).slice(0, 10) + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() - BLOCCO_GIORNI); return todayRome() >= d.toISOString().slice(0, 10); };
app.post('/api/events/:id/rsvp', needUser, wrap(async (req, res) => {
  const status = req.body.status;
  if (!['yes', 'no', null].includes(status ?? null)) return bad(res, 400, 'Risposta non valida.');
  const params = [req.params.id];
  const vis = visibilityClause(req.user, params);
  const { rows } = await db.q(`select e.rsvp, to_char(e.start_date, 'YYYY-MM-DD') as start_day, coalesce(e.end_date, e.start_date) as last_day,
      (select status from rsvp where event_id = e.id and user_id = $${params.length + 1} and not da_riconfermare) as mio
    from events e where e.id = $1 and ${vis}`, [...params, req.user.id]);
  const e = rows[0];
  if (!e) return bad(res, 404, 'Evento non trovato.');
  if (!e.rsvp) return bad(res, 400, 'Per questo evento non serve la conferma.');
  if (e.last_day < todayRome()) return bad(res, 400, 'L\'evento è già passato.');
  if (e.mio === 'yes' && status !== 'yes' && bloccata(e.start_day)) return res.status(409).json({ error: MSG_BLOCCO, bloccata: true });
  if (status) await db.q(`insert into rsvp (event_id, user_id, status) values ($1,$2,$3)
    on conflict (event_id, user_id) do update set status = excluded.status, da_riconfermare = false, updated_at = now()`, [req.params.id, req.user.id, status]);
  else await db.q('delete from rsvp where event_id = $1 and user_id = $2', [req.params.id, req.user.id]);
  res.json({ ok: true });
}));
// Google Calendar (solo in uscita, senza email): l'indirizzo privato del calendario della persona da aggiungere "Da URL"
app.post('/api/me/gcal', needUser, wrap(async (req, res) => {
  if (req.body.no) { await db.q('update users set gcal_chiesto = true where id = $1', [req.user.id]); return res.json({ ok: true }); }
  const t = await gcal.token(req.user.id, !!req.body.nuovo);
  const base = (process.env.CALENDARIO_URL || `https://${req.get('host')}`).replace(/\/$/, '');
  res.json({ ok: true, url: `${base}/feed/${t}.ics` });
}));
// il calendario privato (lo legge Google, senza accesso): niente sessione, basta la chiave nell'indirizzo
app.get('/feed/:t.ics', wrap(async (req, res) => {
  const f = await gcal.feed(req.params.t);
  if (!f) { console.log('Calendario → Google: indirizzo non valido letto da', String(req.get('user-agent') || '').slice(0, 60)); return res.status(404).type('text/plain').send('Calendario non trovato'); }
  const ics = f.ics;
  console.log(`Calendario → Google: letto il calendario di ${f.nome} (${f.n} eventi) da ${/google/i.test(req.get('user-agent') || '') ? 'Google' : String(req.get('user-agent') || '?').slice(0, 40)}`);
  res.set({ 'Content-Type': 'text/calendar; charset=utf-8', 'Cache-Control': 'no-cache, private', 'X-Robots-Tag': 'noindex' });
  res.send(ics);
}));
// Elenco nominativo: chi ha confermato, chi no, chi non ha ancora risposto.
app.get('/api/events/:id/attendance', needAdmin, wrap(async (req, res) => {
  const { rows } = await db.q(`select u.id, u.name, u.username, case when r.da_riconfermare then null else r.status end as status,
      case when r.da_riconfermare then r.status end as prima,
      to_char(r.updated_at at time zone 'Europe/Rome', 'YYYY-MM-DD HH24:MI') as answered_at,
      coalesce((select array_agg(category_id) from user_categories where user_id = u.id), '{}') as categories,
      (exists (select 1 from push_subs s where s.user_id = u.id)
        or exists (select 1 from ${ACC}.notif_subs ns where ns.user_id = u.sso_id
          and coalesce((select attiva from ${ACC}.notif_prefs np where np.user_id = u.sso_id and np.app = 'calendario'), true))) as has_push
    from events e join users u on ${AUDIENCE('e', 'u')} left join rsvp r on r.event_id = e.id and r.user_id = u.id
    where e.id = $1 order by u.name`, [req.params.id]);
  const { rows: rem } = await db.q(`select to_char(sent_at at time zone 'Europe/Rome', 'YYYY-MM-DD HH24:MI') as sent_at, recipients, sent_by
    from reminders where event_id = $1 order by sent_at desc limit 5`, [req.params.id]);
  res.json({ people: rows.map(r => ({ id: r.id, name: r.name, username: r.username, status: r.status || null, prima: r.prima || null, answeredAt: r.prima ? null : r.answered_at,
    categories: r.categories, hasPush: r.has_push })), reminders: rem.map(r => ({ sentAt: r.sent_at, recipients: r.recipients, by: r.sent_by })) });
}));
// l'amministrazione toglie la presenza a una persona (la segna assente: la sua risposta non si cancella)
app.post('/api/events/:id/attendance/:userId/assente', needAdmin, wrap(async (req, res) => {
  const { rowCount } = await db.q(`update rsvp set status = 'no', da_riconfermare = false, updated_at = now() where event_id = $1 and user_id = $2 and status = 'yes'`, [req.params.id, req.params.userId]);
  if (!rowCount) return bad(res, 404, 'Questa persona non risulta presente.');
  console.log(`Calendario: presenza tolta dall'amministrazione (evento ${req.params.id}) da ${req.user.name}`);
  // avviso alla persona
  try {
    const { rows: evs } = await db.q(`select ${EVENT_COLS} from events e where e.id = $1`, [req.params.id]);
    const ev = evs[0];
    if (ev) await push.sendToUsers([req.params.userId], { title: 'Presenza tolta', body: `Sei stato passato ad assente per l'evento «${ev.title}» (${quando(ev)}).`,
      url: `/?event=${ev.id}`, tag: 'assente-' + ev.id });
  } catch (e) { console.warn('Calendario, avviso assente:', e.message); }
  res.json({ ok: true });
}));
// Promemoria: notifica sul telefono/computer di chi non ha ancora risposto (o delle persone scelte).
app.post('/api/events/:id/remind', needAdmin, wrap(async (req, res) => {
  const { rows: evs } = await db.q(`select ${EVENT_COLS} from events e where e.id = $1`, [req.params.id]);
  const ev = evs[0];
  if (!ev) return bad(res, 404, 'Evento non trovato.');
  const only = ids(req.body.userIds);
  const { rows: people } = await db.q(`select u.id, u.name from events e join users u on ${AUDIENCE('e', 'u')}
    left join rsvp r on r.event_id = e.id and r.user_id = u.id
    where e.id = $1 and ${only.length ? 'u.id = any($2)' : '(r.status is null or r.da_riconfermare)'}`, only.length ? [ev.id, only] : [ev.id]);
  if (!people.length) return res.json({ sent: 0, reached: [], unreachable: [] });
  const dt = new Date(ev.start_date + 'T12:00:00Z');
  const when = new Intl.DateTimeFormat('it-IT', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' }).format(dt)
    + (ev.all_day ? '' : ` alle ${ev.start_time}`);
  const result = await push.sendToUsers(people.map(p => p.id), {
    title: `Promemoria: ${ev.title}`,
    body: `${when.charAt(0).toUpperCase() + when.slice(1)}. ${ev.rsvp ? 'Conferma se ci sarai.' : ''}`.trim(),
    url: `/?event=${ev.id}`, tag: 'evento-' + ev.id,
  });
  const reached = people.filter(p => result.has(p.id)), unreachable = people.filter(p => !result.has(p.id));
  await db.q('insert into reminders (id, event_id, recipients, sent_by) values ($1,$2,$3,$4)', [db.newId(), ev.id, reached.length, req.user.name]);
  res.json({ sent: reached.length, reached: reached.map(p => p.name), unreachable: unreachable.map(p => p.name) });
}));

/* ---------- notifiche sul dispositivo ---------- */
app.get('/api/push/key', needUser, wrap(async (req, res) => res.json({ key: await push.publicKey() })));
app.post('/api/push/subscribe', needUser, wrap(async (req, res) => {
  const s = req.body.subscription || {};
  const endpoint = str(s.endpoint, 1000), p256dh = str(s.keys?.p256dh, 200), auth = str(s.keys?.auth, 100);
  if (!/^https:\/\//.test(endpoint) || !p256dh || !auth) return bad(res, 400, 'Iscrizione non valida.');
  await db.q(`insert into push_subs (endpoint, user_id, p256dh, auth, device) values ($1,$2,$3,$4,$5)
    on conflict (endpoint) do update set user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth, device = excluded.device`,
    [endpoint, req.user.id, p256dh, auth, str(req.get('user-agent'), 300)]);
  res.json({ ok: true });
}));
app.post('/api/push/unsubscribe', needUser, wrap(async (req, res) => {
  await db.q('delete from push_subs where endpoint = $1 and user_id = $2', [str(req.body.endpoint, 1000), req.user.id]);
  res.json({ ok: true });
}));
app.post('/api/push/test', needUser, wrap(async (req, res) => {
  const ok = await push.sendToUsers([req.user.id], { title: 'Notifiche attive', body: 'Da ora ricevi qui i promemoria degli eventi To Smile.', url: '/' });
  res.json({ ok: ok.has(req.user.id) });
}));

/* ---------- numero della settimana (admin) ---------- */
const WEEK_LABELS = ['1', '2', '3', '4', '4bis'];
app.put('/api/weeks', needAdmin, wrap(async (req, res) => {
  const list = (Array.isArray(req.body.weeks) ? req.body.weeks : []).slice(0, 120);
  for (const w of list) {
    const start = str(w.start, 10), label = str(w.label, 10);
    if (!isDate(start) || new Date(start + 'T12:00:00Z').getUTCDay() !== 1) return bad(res, 400, 'Settimana non valida.');
    if (label && !WEEK_LABELS.includes(label)) return bad(res, 400, 'Valore non valido.');
  }
  for (const w of list) {
    const start = str(w.start, 10), label = str(w.label, 10);
    if (label) await db.q(`insert into week_labels (week_start, label) values ($1,$2) on conflict (week_start) do update set label = excluded.label`, [start, label]);
    else await db.q('delete from week_labels where week_start = $1', [start]);
  }
  res.json({ ok: true });
}));

/* ---------- persone (admin) ---------- */
async function setUserCategories(userId, cats) {
  // le categorie per figura le decide l'accesso unico: qui si cambiano solo le altre
  if (sso.enabled()) {
    await db.q('delete from user_categories where user_id = $1 and category_id in (select id from categories where figura is null)', [userId]);
    if (cats.length) await db.q(`insert into user_categories (user_id, category_id)
      select $1, id from categories where id = any($2) and figura is null on conflict do nothing`, [userId, cats]);
    return;
  }
  await db.q('delete from user_categories where user_id = $1', [userId]);
  if (cats.length) await db.q(`insert into user_categories (user_id, category_id)
    select $1, id from categories where id = any($2) on conflict do nothing`, [userId, cats]);
}
app.post('/api/users', needAdmin, wrap(async (req, res) => {
  if (sso.enabled()) return bad(res, 400, 'Gli accessi si creano da appgestione.it/admin.');
  const username = str(req.body.username, 60).toLowerCase(), name = str(req.body.name, 120), password = String(req.body.password || '');
  const role = req.body.role === 'admin' ? 'admin' : 'staff';
  if (!/^[a-z0-9._-]{3,}$/.test(username)) return bad(res, 400, 'Nome utente: almeno 3 caratteri tra lettere minuscole, numeri, punto, trattino.');
  if (!name) return bad(res, 400, 'Manca il nome.');
  if (password.length < 8) return bad(res, 400, 'La password deve avere almeno 8 caratteri.');
  const dup = await db.q('select 1 from users where username = $1', [username]);
  if (dup.rows.length) return bad(res, 400, 'Questo nome utente esiste già.');
  const id = db.newId();
  await db.q('insert into users (id, username, name, role, password_hash) values ($1,$2,$3,$4,$5)',
    [id, username, name, role, await bcrypt.hash(password, 12)]);
  await setUserCategories(id, ids(req.body.categories));
  res.json({ id });
}));
app.put('/api/users/:id', needAdmin, wrap(async (req, res) => {
  const { rows } = await db.q('select * from users where id = $1', [req.params.id]);
  const u = rows[0];
  if (!u) return bad(res, 404, 'Persona non trovata.');
  if (sso.enabled()) { // con l'accesso unico qui si scelgono solo le categorie
    if (req.body.categories !== undefined) await setUserCategories(u.id, ids(req.body.categories));
    return res.json({ ok: true });
  }
  const name = str(req.body.name, 120) || u.name;
  let username = u.username, role = u.role, active = u.active;
  if (!u.from_env) {
    if (req.body.username !== undefined) {
      username = str(req.body.username, 60).toLowerCase();
      if (!/^[a-z0-9._-]{3,}$/.test(username)) return bad(res, 400, 'Nome utente: almeno 3 caratteri tra lettere minuscole, numeri, punto, trattino.');
      const dup = await db.q('select 1 from users where username = $1 and id <> $2', [username, u.id]);
      if (dup.rows.length) return bad(res, 400, 'Questo nome utente esiste già.');
    }
    if (req.body.role !== undefined) role = req.body.role === 'admin' ? 'admin' : 'staff';
    if (req.body.active !== undefined) active = !!req.body.active;
    if (u.id === req.user.id && (role !== 'admin' || !active)) return bad(res, 400, 'Non puoi togliere a te stesso l\'accesso da amministratore.');
  }
  await db.q('update users set name=$2, username=$3, role=$4, active=$5 where id=$1', [u.id, name, username, role, active]);
  if (req.body.password) {
    if (u.from_env) return bad(res, 400, 'La password dell\'amministratore principale si cambia da Render.');
    if (String(req.body.password).length < 8) return bad(res, 400, 'La password deve avere almeno 8 caratteri.');
    await db.q('update users set password_hash = $2 where id = $1', [u.id, await bcrypt.hash(String(req.body.password), 12)]);
    await db.q(`delete from session where sess->>'uid' = $1`, [u.id]).catch(() => {});
  }
  if (!active) await db.q(`delete from session where sess->>'uid' = $1`, [u.id]).catch(() => {});
  if (req.body.categories !== undefined) await setUserCategories(u.id, ids(req.body.categories));
  res.json({ ok: true });
}));
app.delete('/api/users/:id', needAdmin, wrap(async (req, res) => {
  if (sso.enabled()) return bad(res, 400, 'Gli accessi si eliminano da appgestione.it/admin.');
  const { rows } = await db.q('select from_env from users where id = $1', [req.params.id]);
  if (!rows[0]) return res.json({ ok: true });
  if (rows[0].from_env) return bad(res, 400, 'L\'amministratore principale non si può eliminare.');
  if (req.params.id === req.user.id) return bad(res, 400, 'Non puoi eliminare te stesso.');
  await db.q(`delete from session where sess->>'uid' = $1`, [req.params.id]).catch(() => {});
  await db.q('delete from users where id = $1', [req.params.id]);
  res.json({ ok: true });
}));

/* ---------- categorie, tipi, sedi (admin) ---------- */
const COLORS = ['teal', 'blue', 'orange', 'purple', 'red', 'green', 'pink', 'slate'];
const listApi = (table, fields) => {
  const pick = b => {
    const o = { name: str(b.name, 80) };
    if (fields.includes('color')) o.color = COLORS.includes(b.color) ? b.color : 'teal';
    if (fields.includes('address')) o.address = str(b.address, 200);
    return o;
  };
  app.post(`/api/${table}`, needAdmin, wrap(async (req, res) => {
    const o = pick(req.body);
    if (!o.name) return bad(res, 400, 'Manca il nome.');
    const id = db.newId();
    const { rows } = await db.q(`select coalesce(max(sort), -1) + 1 as s from ${table}`);
    const cols = ['id', 'sort', ...Object.keys(o)], vals = [id, rows[0].s, ...Object.values(o)];
    await db.q(`insert into ${table} (${cols.join(',')}) values (${cols.map((_, i) => '$' + (i + 1)).join(',')})`, vals);
    res.json({ id });
  }));
  app.put(`/api/${table}/:id`, needAdmin, wrap(async (req, res) => {
    if (table === 'locations') {
      const { rows } = await db.q('select centrale from locations where id = $1', [req.params.id]);
      if (rows[0]?.centrale) return bad(res, 400, 'Questa è una sede del gruppo: nome e indirizzo si cambiano da Gestione accessi.');
    }
    const o = pick(req.body);
    if (!o.name) return bad(res, 400, 'Manca il nome.');
    const keys = Object.keys(o);
    await db.q(`update ${table} set ${keys.map((k, i) => `${k} = $${i + 2}`).join(', ')} where id = $1`, [req.params.id, ...Object.values(o)]);
    res.json({ ok: true });
  }));
  app.delete(`/api/${table}/:id`, needAdmin, wrap(async (req, res) => {
    if (table === 'locations') {
      const { rows } = await db.q('select centrale from locations where id = $1', [req.params.id]);
      if (rows[0]?.centrale) return bad(res, 400, 'Questa è una sede del gruppo: si gestisce da Gestione accessi.');
    }
    if (table === 'categories') {
      const { rows } = await db.q('select figura from categories where id = $1', [req.params.id]);
      if (rows[0]?.figura) return bad(res, 400, 'Questa categoria è legata a una figura professionale: non si può eliminare (puoi rinominarla).');
    }
    await db.q(`delete from ${table} where id = $1`, [req.params.id]);
    res.json({ ok: true });
  }));
  app.post(`/api/${table}/order`, needAdmin, wrap(async (req, res) => {
    for (const [i, id] of ids(req.body.ids).entries()) await db.q(`update ${table} set sort = $2 where id = $1`, [id, i]);
    res.json({ ok: true });
  }));
};
listApi('categories', []);
listApi('event_types', ['color']);
listApi('locations', ['address']);

// Quanti eventi e persone usano una voce, per avvisare prima di eliminarla.
app.get('/api/usage', needAdmin, wrap(async (req, res) => {
  const [c1, c2, t, l] = await Promise.all([
    db.q('select category_id as id, count(*)::int as n from event_categories group by 1'),
    db.q('select category_id as id, count(*)::int as n from user_categories group by 1'),
    db.q('select type_id as id, count(*)::int as n from events where type_id is not null group by 1'),
    db.q('select location_id as id, count(*)::int as n from events where location_id is not null group by 1'),
  ]);
  const m = r => Object.fromEntries(r.rows.map(x => [x.id, x.n]));
  res.json({ catEvents: m(c1), catUsers: m(c2), types: m(t), locations: m(l) });
}));

/* ---------- pagine ---------- */
const page = file => (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (file !== 'login.html' && !req.user) {
    if (sso.enabled()) return req.ssoDenied ? sso.toDenied(res) : sso.toLogin(req, res);
    return res.redirect('/login');
  }
  if (file === 'login.html' && req.user) return res.redirect('/');
  res.sendFile(path.join(__dirname, 'public', file));
};
app.get('/login', (req, res, next) => sso.enabled() ? sso.toLogin(req, res, '/') : next(), page('login.html'));
app.get('/admin', (req, res) => res.redirect('/'));
app.get('/', page('app.html'));
app.get('/healthz', (req, res) => res.send('ok'));
app.get('/manifest.webmanifest', (req, res) => res.sendFile(path.join(__dirname, 'public', 'manifest.webmanifest')));
app.get('/logo.png', (req, res) => res.sendFile(path.join(__dirname, 'public', 'logo.png'), { maxAge: '7d' }));
app.get('/sw.js', (req, res) => { res.set({ 'Cache-Control': 'no-cache', 'Service-Worker-Allowed': '/' }); res.sendFile(path.join(__dirname, 'public', 'sw.js')); });
for (const f of ['icon-192.png', 'icon-512.png', 'apple-touch-icon.png']) app.get('/' + f, (req, res) => res.sendFile(path.join(__dirname, 'public', f), { maxAge: '7d' }));
app.get('/icon.svg', (req, res) => res.sendFile(path.join(__dirname, 'public', 'icon.svg')));

app.use((err, req, res, next) => {
  console.error(err);
  bad(res, 500, 'Errore del server. Riprova.');
});

async function start() {
  await db.migrate();
  await gcal.migrate();
  await db.ensureEnvAdmin();
  await db.seedIfEmpty();
  await db.tipiAggiunti();
  await db.categorieFigura();
  await push.init().catch(e => console.warn('Notifiche non attive:', e.message));
  if (sso.enabled()) { await allineaProfili(); setInterval(allineaProfili, 10 * 60e3).unref(); }
  await db.q(`create table if not exists auto_promemoria (event_id text not null references events(id) on delete cascade, user_id text not null, quale text not null,
    inviato timestamptz not null default now(), primary key (event_id, user_id, quale))`);
  setTimeout(promemoriaAutomatici, 60e3).unref(); setInterval(promemoriaAutomatici, 10 * 60e3).unref();
}
// Promemoria automatici a chi ha risposto «ci sarò», per qualsiasi evento: 7 giorni prima e 48 ore prima (una volta sola ciascuno).
// Chi ha confermato dopo quel momento non riceve quel promemoria (l'ha appena detto); chi deve riconfermare (evento spostato) non lo riceve.
async function promemoriaAutomatici() {
  try {
    const { rows } = await db.q(`with ev as (select e.id, e.title, e.start_date, e.start_time, e.all_day,
        ((e.start_date + coalesce(e.start_time, time '09:00'))::timestamp at time zone 'Europe/Rome') as inizio from events e where e.rsvp and e.start_date >= current_date - 1)
      select ev.id, ev.title, to_char(ev.start_date, 'YYYY-MM-DD') as start_date, to_char(ev.start_time, 'HH24:MI') as start_time, ev.all_day, q.quale, r.user_id
      from ev join rsvp r on r.event_id = ev.id and r.status = 'yes' and not r.da_riconfermare
      cross join (values ('7g', interval '7 days', interval '48 hours'), ('48h', interval '48 hours', interval '0 hours')) as q(quale, da, a)
      where now() >= ev.inizio - q.da and now() < ev.inizio - q.a and r.updated_at < ev.inizio - q.da
        and not exists (select 1 from auto_promemoria p where p.event_id = ev.id and p.user_id = r.user_id and p.quale = q.quale)`);
    const gruppi = {};
    for (const r of rows) (gruppi[r.id + '|' + r.quale] = gruppi[r.id + '|' + r.quale] || { ...r, utenti: [] }).utenti.push(r.user_id);
    for (const g of Object.values(gruppi)) {
      const dt = new Date(g.start_date + 'T12:00:00Z');
      const when = new Intl.DateTimeFormat('it-IT', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' }).format(dt) + (g.all_day || !g.start_time ? '' : ` alle ${g.start_time}`);
      const res = await push.sendToUsers(g.utenti, { title: `${g.quale === '7g' ? 'Tra una settimana' : 'Tra due giorni'}: ${g.title}`,
        body: `${when.charAt(0).toUpperCase() + when.slice(1)}. Hai confermato la tua presenza: ti aspettiamo!`, url: `/?event=${g.id}`, tag: `evento-${g.id}-${g.quale}` }).catch(() => new Set());
      for (const u of g.utenti) await db.q('insert into auto_promemoria (event_id, user_id, quale) values ($1,$2,$3) on conflict do nothing', [g.id, u, g.quale]);
      console.log(`Calendario: promemoria automatico ${g.quale === '7g' ? '7 giorni' : '48 ore'} prima di «${g.title}» a ${res.size || 0} su ${g.utenti.length} presenti`);
    }
  } catch (e) { console.warn('Calendario, promemoria automatici:', e.message); }
}
// Chi ha l'accesso (anche dato in automatico, senza aver mai aperto il Calendario) deve esserci tra le persone dell'app:
// solo così vede gli eventi della sua figura e riceve gli avvisi. Chi ha perso l'accesso viene disattivato.
async function allineaProfili() {
  try {
    const store = require('../accessi/lib/store');
    const lista = await sso.usersWithApp();
    for (const u of lista) if (!u.owner) await localProfile(store.publicUser(u), u.app_role, false);
    const ok = lista.map(u => u.id);
    const r = await db.q(`update users set active = false where sso_id is not null and active and not from_env and not (sso_id = any($1))`, [ok]);
    console.log(`Calendario: profili allineati con l'accesso unico (${lista.length} persone${r.rowCount ? `, ${r.rowCount} senza più accesso disattivate` : ''})`);
  } catch (e) { console.warn('Calendario, allineamento profili:', e.message); }
}
module.exports = { app, start };

if (require.main === module) {
  start().then(() => app.listen(PORT, () => console.log(`Calendario eventi attivo sulla porta ${PORT}`)))
    .catch(e => { console.error('Avvio non riuscito:', e); process.exit(1); });
}
