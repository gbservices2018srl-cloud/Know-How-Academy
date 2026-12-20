// Protezione davanti a tutte le app (si chiama in index.js prima di ogni app).
// 1) Niente programmi automatici: agenti AI (ChatGPT agente/Operator, Claude, Perplexity…), browser pilotati (headless, Selenium,
//    Playwright, Puppeteer) e script (curl, python…) vengono bloccati. Restano aperti solo i collegamenti tra i nostri servizi
//    (/api/_…, con chiave), i webhook (Meta) e i calendari .ics.
// 2) Limite di velocità sulle app con dati dei pazienti: chi apre troppe pagine di dati in poco tempo viene fermato per 15 minuti.
// 3) Registro: chi (utente), quando, da dove e quale sezione delle app con dati dei pazienti. Niente parametri (?…): mai nomi nel registro.
// Ogni blocco arriva come notifica al titolare.
const crypto = require('crypto');
const store = require('../accessi/lib/store');

const COOKIE = (process.env.ACCESSI_COOKIE || 'ag_sso').replace(/[^a-z0-9_]/gi, '') || 'ag_sso';
const AGENTI = /chatgpt|gptbot|oai-searchbot|openai|operator|claude|anthropic|perplexity|headless|phantomjs|puppeteer|playwright|selenium|webdriver|lighthouse|python|aiohttp|httpx|curl\/|wget|libwww|okhttp|java\/|scrapy|bytespider|ccbot|diffbot|cohere|youbot|mistral|google-extended|amazonbot|meta-externalagent|duckassist|petalbot|semrush|ahrefs|mj12bot|dotbot|dataforseo|crawler|spider|scraper|postman|insomnia|httpie/i;
// strade che i nostri servizi o servizi esterni fidati chiamano da programma (con chiave o firma propria)
// (Go-http-client = controlli di Render sull'indirizzo .onrender.com: non si bloccano)
const ESENTI = p => p === '/healthz' || p === '/robots.txt' || /\/api\/_/.test(p) || /\/api\/meta\/webhook/.test(p) || /\/feed\/[^/]+\.ics$/.test(p);
// sezioni con dati dei pazienti o dei dipendenti: limite di velocità e registro
const SENSIBILE = (host, p) => /^\/(crm|cassa|compensi|aso|clinica)\/api\//.test(p) || (/^documenti\./.test(host) && p.startsWith('/api/'))
  || (/^turni\./.test(host) && p.startsWith('/api/')) || /^\/api\/(admin|users|utenti|profilo|hr)\b/.test(p);
const LIM_MIN = Number(process.env.PROTEZIONE_LIMITE_MINUTO) || 150;   // richieste di dati al minuto per persona
const LIM_ORA = Number(process.env.PROTEZIONE_LIMITE_ORA) || 1500;     // richieste di dati all'ora per persona
const FERMO_MS = 15 * 60 * 1000;

const ipDi = req => String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '').split(',')[0].trim().slice(0, 60);
const tokenDi = req => { const m = String(req.headers.cookie || '').match(new RegExp('(?:^|;\\s*)' + COOKIE + '=([^;]+)')); return m ? decodeURIComponent(m[1]) : ''; };
const sha = s => crypto.createHash('sha256').update(String(s)).digest('hex');

// chi è (dal cookie): cache di 5 minuti per non leggere il database a ogni richiesta
const chi = new Map();
async function utente(req) {
  const t = tokenDi(req); if (!t || t.length > 100) return null;
  const h = sha(t), c = chi.get(h);
  if (c && Date.now() - c.t < 300000) return c.u;
  let u = null;
  try { const { rows } = await store.q(`select u.id, u.first_name, u.last_name, u.owner from sessions s join users u on u.id = s.user_id where s.token_hash = $1 and s.expires_at > now() and s.created_at > $2`, [h, store.SESSIONI_DAL()]); u = rows[0] || null; } catch {}
  chi.set(h, { u, t: Date.now() }); if (chi.size > 5000) chi.clear();
  return u;
}

// registro: si scrive a blocchi ogni 15 secondi, una riga per persona/sezione/minuto (con il numero di richieste)
let pronta = null;
const prepara = () => pronta || (pronta = store.q(`create table if not exists sicurezza_registro (
    id bigserial primary key, minuto timestamptz not null, user_id text, utente text not null default '', ip text not null default '', agente text not null default '',
    metodo text not null default '', sezione text not null default '', richieste int not null default 1, esito text not null default 'ok');
  create index if not exists sicurezza_registro_quando_idx on sicurezza_registro(minuto desc);
  create index if not exists sicurezza_registro_utente_idx on sicurezza_registro(user_id, minuto desc);`).catch(e => { pronta = null; throw e; }));
const coda = new Map();
const sezioneDi = (host, p) => (host + p.replace(/\/[0-9a-f-]{8,}|\/\d+/gi, '/:id')).slice(0, 160);
function registra(req, u, esito) {
  const host = String(req.headers.host || '').split(':')[0].toLowerCase(), p = String(req.url || '').split('?')[0];
  const minuto = new Date(Math.floor(Date.now() / 60000) * 60000).toISOString();
  const k = [minuto, u?.id || '', ipDi(req), req.method, sezioneDi(host, p), esito].join('|');
  const r = coda.get(k); if (r) r.n++; else coda.set(k, { minuto, uid: u?.id || null, nome: u ? `${u.first_name || ''} ${u.last_name || ''}`.trim() : '', ip: ipDi(req),
    ag: String(req.headers['user-agent'] || '').slice(0, 200), metodo: req.method, sez: sezioneDi(host, p), esito, n: 1 });
}
setInterval(async () => {
  if (!coda.size) return;
  const righe = [...coda.values()]; coda.clear();
  try { await prepara();
    for (let i = 0; i < righe.length; i += 200) { const pz = righe.slice(i, i + 200), v = [];
      const sql = pz.map((r, j) => { v.push(r.minuto, r.uid, r.nome, r.ip, r.ag, r.metodo, r.sez, r.n, r.esito); const b = j * 9; return `($${b + 1},$${b + 2},$${b + 3},$${b + 4},$${b + 5},$${b + 6},$${b + 7},$${b + 8},$${b + 9})`; }).join(',');
      await store.q(`insert into sicurezza_registro (minuto, user_id, utente, ip, agente, metodo, sezione, richieste, esito) values ${sql}`, v); }
  } catch (e) { console.warn('Protezione, registro:', e.message); }
}, 15000).unref();

// avviso al titolare (al massimo uno ogni 20 minuti per lo stesso motivo e la stessa persona/indirizzo)
const avvisati = new Map();
async function avvisa(chiave, testo) {
  if (Date.now() - (avvisati.get(chiave) || 0) < 20 * 60000) return; avvisati.set(chiave, Date.now());
  console.warn('Protezione: ' + testo);
  try { const { rows } = await store.q(`select id from users where owner and status = 'active'`);
    if (rows.length) await require('../accessi/lib/notifiche').notifica(rows.map(r => r.id), 'accessi', { title: 'Sicurezza: accesso bloccato', body: testo.slice(0, 180), url: '/' });
  } catch (e) { console.warn('Protezione, avviso:', e.message); }
}

const pagina = (titolo, testo) => `<!doctype html><html lang="it"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>${titolo}</title>
<body style="margin:0;font-family:system-ui,sans-serif;background:#FBFBF8;color:#2B3033;display:grid;place-items:center;min-height:100vh;padding:24px;text-align:center"><div style="max-width:440px"><div style="font-weight:800;font-size:20px;color:#2A7C7D">To Smile</div><h1 style="font-size:21px">${titolo}</h1><p style="color:#6B7276">${testo}</p></div></body></html>`;
function rifiuta(req, res, stato, titolo, testo) {
  const json = String(req.url).includes('/api/') || /json/.test(String(req.headers.accept || ''));
  res.writeHead(stato, { 'Content-Type': json ? 'application/json; charset=utf-8' : 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow' });
  res.end(json ? JSON.stringify({ error: `${titolo}. ${testo}` }) : pagina(titolo, testo));
}

// contatori per il limite di velocità
const conti = new Map(), fermi = new Map();
setInterval(() => { const ora = Date.now(); for (const [k, v] of conti) if (ora - v.ora > 3600000) conti.delete(k); for (const [k, t] of fermi) if (t < ora) fermi.delete(k); }, 60000).unref();

// true = richiesta già gestita (bloccata o robots.txt)
async function controlla(req, res) {
  const p = String(req.url || '').split('?')[0], host = String(req.headers.host || '').split(':')[0].toLowerCase();
  // intestazioni di sicurezza su tutte le risposte
  res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive, noai, noimageai');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Permissions-Policy', 'interest-cohort=()');
  if (p === '/robots.txt') { res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('User-agent: *\nDisallow: /\n'); return true; }
  // collegamenti tra i nostri servizi (accesso unico, backup…): hanno la chiave segreta nell'intestazione Authorization
  if (ESENTI(p) || /^\/api\/sso\//.test(p) || /^Bearer\s+\S{16,}/i.test(String(req.headers.authorization || ''))) return false;
  const ua = String(req.headers['user-agent'] || '');
  // agenti AI che firmano le richieste (ChatGPT agente) o programmi automatici
  const firmato = req.headers['signature-agent'] || req.headers['signature-input'] || /chatgpt|openai/i.test(String(req.headers['signature-agent'] || ''));
  if ((!ua && SENSIBILE(host, p)) || firmato || AGENTI.test(ua)) {
    const u = await utente(req);
    registra(req, u, 'bloccato: programma automatico');
    avvisa('ag|' + (u?.id || ipDi(req)), `bloccato un programma automatico${u ? ` usato con l'account di ${u.first_name || ''} ${u.last_name || ''}` : ''} (${(ua || 'senza nome').slice(0, 60)}) su ${host}${p.slice(0, 60)}`);
    rifiuta(req, res, 403, 'Accesso automatico non consentito', 'Le app To Smile si usano solo di persona, dal browser o dall\'app. Programmi automatici e assistenti AI non possono entrare.');
    return true;
  }
  if (!SENSIBILE(host, p)) return false;
  const u = await utente(req), k = u?.id || ipDi(req);
  if ((fermi.get(k) || 0) > Date.now()) { registra(req, u, 'bloccato: troppe richieste'); rifiuta(req, res, 429, 'Troppe richieste', 'Hai aperto troppi dati in poco tempo. Riprova tra 15 minuti o chiedi all\'amministrazione.'); return true; }
  const ora = Date.now(); let c = conti.get(k);
  if (!c || ora - c.ora > 3600000) { c = { ora, n: 0, min: ora, nm: 0 }; conti.set(k, c); }
  if (ora - c.min > 60000) { c.min = ora; c.nm = 0; }
  c.n++; c.nm++;
  if (c.nm > LIM_MIN || c.n > LIM_ORA) {
    fermi.set(k, ora + FERMO_MS);
    registra(req, u, 'bloccato: troppe richieste');
    avvisa('vel|' + k, `fermato per 15 minuti ${u ? `${u.first_name || ''} ${u.last_name || ''}` : 'un indirizzo sconosciuto'}: troppi dati aperti in poco tempo (${c.nm} in un minuto, ${c.n} in un'ora) su ${host}${p.slice(0, 50)}`);
    rifiuta(req, res, 429, 'Troppe richieste', 'Hai aperto troppi dati in poco tempo. Riprova tra 15 minuti o chiedi all\'amministrazione.');
    return true;
  }
  registra(req, u, 'ok');
  return false;
}

module.exports = { controlla };
