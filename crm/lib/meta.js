// Lead da Meta (Facebook / Instagram, moduli delle inserzioni) → Gestione lead.
// Meta avvisa il CRM (webhook «leadgen») con l'id del lead; il CRM legge il lead con la chiave della pagina e lo inserisce
// in Gestione lead come gli altri: canale META, sede dal modulo o dal nome della campagna, setter della sede.
// Chiavi solo nelle variabili d'ambiente di Render: META_APP_SECRET (firma), META_VERIFY_TOKEN (verifica del webhook),
// META_PAGE_TOKENS = {"<id pagina>":"<chiave pagina>", ...} oppure META_PAGE_TOKEN (una sola pagina).
// I dati del lead (nome, telefono, email, risposte) restano nel database: mai nei log, nei KPI o nell'AI.
const crypto = require('crypto');

const GRAPH = process.env.META_GRAPH_URL || 'https://graph.facebook.com/v21.0'; // META_GRAPH_URL solo per le prove in locale
const CAMPI_LEAD = 'created_time,field_data,ad_name,adset_name,campaign_name,form_id,is_organic';

function chiavi() {
  let m = {};
  try { m = JSON.parse(process.env.META_PAGE_TOKENS || '{}') || {}; } catch { m = {}; }
  return m;
}
const chiavePagina = pageId => chiavi()[String(pageId || '')] || process.env.META_PAGE_TOKEN || '';
const configurato = () => !!(process.env.META_APP_SECRET && process.env.META_VERIFY_TOKEN && (process.env.META_PAGE_TOKEN || Object.keys(chiavi()).length));
const pagine = () => Object.keys(chiavi());

// firma di Meta sul corpo della richiesta (X-Hub-Signature-256: sha256=<hmac>)
function firmaOk(raw, header) {
  const sec = process.env.META_APP_SECRET;
  if (!sec || !raw || !header || !String(header).startsWith('sha256=')) return false;
  const atteso = crypto.createHmac('sha256', sec).update(raw).digest('hex');
  const a = Buffer.from(atteso), b = Buffer.from(String(header).slice(7));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

async function graph(path, token) {
  const r = await fetch(`${GRAPH}/${path}${path.includes('?') ? '&' : '?'}access_token=${encodeURIComponent(token)}`, { signal: AbortSignal.timeout(15000) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.error) throw new Error(`Meta: ${j.error?.message || 'risposta ' + r.status}`);
  return j;
}
// tutte le pagine di un elenco di Meta (segue «paging.next»)
async function tutti(path, token, max = 50) {
  const out = []; let j = await graph(path, token);
  for (let i = 0; i < max; i++) {
    out.push(...(j.data || []));
    const next = j.paging?.next; if (!next || !(j.data || []).length) break;
    const r = await fetch(next, { signal: AbortSignal.timeout(15000) }); j = await r.json().catch(() => ({}));
    if (!r.ok || j.error) throw new Error(`Meta: ${j.error?.message || 'risposta ' + r.status}`);
  }
  return out;
}
// la pagina deve essere «iscritta» all'app per mandare i lead (webhook leadgen): si fa da qui
async function iscrivi(pageId, token) {
  const r = await fetch(`${GRAPH}/${encodeURIComponent(pageId)}/subscribed_apps?subscribed_fields=leadgen&access_token=${encodeURIComponent(token)}`, { method: 'POST', signal: AbortSignal.timeout(15000) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.error) throw new Error(`Meta: ${j.error?.message || 'risposta ' + r.status}`);
  return true;
}
// da un token di utente di sistema (o di utente) si ricava il token della pagina; se è già il token della pagina resta quello
async function tokenPagina(pageId, token) {
  try { const p = await graph(`${encodeURIComponent(pageId)}?fields=access_token,name`, token); return { token: p.access_token || token, nome: p.name || '' }; }
  catch (e) { throw e; }
}
const leggiLead = (leadId, token) => graph(`${encodeURIComponent(leadId)}?fields=${CAMPI_LEAD}`, token);
const nomeModulo = async (formId, token) => { try { return (await graph(`${encodeURIComponent(formId)}?fields=name`, token)).name || ''; } catch { return ''; } };

// risposte del modulo → campi del lead. I nomi dei campi dei moduli cambiano da modulo a modulo
// (full_name, nome_e_cognome, «Nome e cognome», come_ti_chiami?…): si confrontano senza spazi, accenti e punteggiatura.
const chiave = k => String(k || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
const RE_NOME = /^(first_name|nome|name|il_tuo_nome|tuo_nome)$/, RE_COGNOME = /^(last_name|cognome|surname|il_tuo_cognome|tuo_cognome)$/;
const RE_NOMINATIVO = /full_?name|nome_?e_?cognome|cognome_?e_?nome|nome_?cognome|nome_completo|nominativo|come_ti_chiami|^nome_/;
const RE_ALTRI = /phone|telefono|cellulare|numero|email|mail/;
function campi(fd) {
  const v = {};
  for (const f of fd || []) v[chiave(f.name)] = (f.values || []).join(', ');
  const trova = re => { const k = Object.keys(v).find(x => typeof re === 'function' ? re(x) : re.test(x)); return k ? v[k] : ''; };
  let nome = trova(RE_NOME), cognome = trova(RE_COGNOME);
  if (!nome && !cognome) {
    const full = trova(RE_NOMINATIVO).trim().split(/\s+/);
    nome = full.shift() || ''; cognome = full.join(' ');
  }
  // nessun campo riconosciuto: si prende quello che contiene «nome» o «name» (non telefono o email)
  if (!nome && !cognome) cognome = trova(k => /nome|name/.test(k) && !RE_ALTRI.test(k));
  const telefono = trova(/phone|telefono|cellulare/), email = trova(/e_?mail/);
  const sede = trova(/sede|studio|clinica|centro|citt/);
  const usati = new Set(Object.keys(v).filter(k => RE_NOME.test(k) || RE_COGNOME.test(k) || RE_NOMINATIVO.test(k) || /nome|name|phone|telefono|cellulare|e_?mail/.test(k)));
  const altre = Object.entries(v).filter(([k]) => !usati.has(k)).map(([k, x]) => `${k.replace(/_/g, ' ')}: ${x}`);
  // solo i nomi dei campi (mai i valori) se il nome non si trova: serve a capire com'è fatto il modulo
  if (!nome && !cognome) console.warn('CRM Meta: nome non trovato nel modulo · campi: ' + Object.keys(v).join(', '));
  return { nome, cognome, telefono, email, sede, altre };
}

// sede: prima la risposta del modulo, poi il nome di campagna / gruppo / inserzione / modulo (il nome di sede più lungo che compare)
const norm = s => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
function sedeDa(sedi, daModulo, testi) {
  const ord = [...sedi].sort((a, b) => norm(b.nome).length - norm(a.nome).length);
  const cerca = t => { const n = ' ' + norm(t) + ' '; return ord.find(s => norm(s.nome) && n.includes(' ' + norm(s.nome) + ' ')) || null; };
  if (daModulo) { const s = cerca(daModulo); if (s) return { sede: s, come: 'dal modulo' }; }
  for (const t of testi) { const s = cerca(t); if (s) return { sede: s, come: 'dalla campagna' }; }
  return { sede: null, come: '' };
}

module.exports = { configurato, pagine, chiavePagina, firmaOk, graph, tutti, iscrivi, tokenPagina, leggiLead, nomeModulo, campi, sedeDa };
