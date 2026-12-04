// AlfaDocs (gestionale dello studio): una chiave API per ogni sede (intestazione X-Api-Key).
// Le chiavi si inseriscono in «Collegamenti» (cifrate nel database) oppure su Render come ALFADOCS_KEY_<SEDE>.
// Calcola, per un periodo: fatturato netto (fatture, senza IVA e bollo), produzione (prestazioni eseguite, al prezzo scontato)
// ed eseguito per medico. Solo numeri aggregati: nessun dato dei pazienti viene salvato, registrato o mandato all'AI.
const BASE = () => (process.env.ALFADOCS_URL || 'https://app.alfadocs.com').replace(/\/$/, '');

// [{ sede, chiave }]: prima le variabili di Render, poi quelle inserite dall'app (che hanno la precedenza)
function chiavi() {
  const L = Object.keys(process.env).filter(k => /^ALFADOCS_KEY_[A-Z0-9_]+$/.test(k) && process.env[k]).sort()
    .map(k => ({ sede: k.slice('ALFADOCS_KEY_'.length).replace(/_/g, ' '), chiave: process.env[k] }));
  let app = {}; try { app = JSON.parse(process.env.ALFADOCS_CHIAVI_APP || '{}') || {}; } catch { app = {}; }
  for (const [sede, chiave] of Object.entries(app)) {
    const i = L.findIndex(x => x.sede.toUpperCase() === sede.toUpperCase());
    if (i >= 0) L[i] = { sede, chiave }; else L.push({ sede, chiave });
  }
  return L;
}
const configurato = () => chiavi().length > 0;

// al massimo ~8 richieste al secondo (AlfaDocs ne permette 10)
let ultima = 0;
const attesa = async () => { const d = ultima + 125 - Date.now(); ultima = Math.max(Date.now(), ultima + 125); if (d > 0) await new Promise(ok => setTimeout(ok, d)); };
async function chiedi(percorso, chiave, prove = 3) {
  for (let i = 0; ; i++) {
    await attesa();
    let r;
    try { r = await fetch(BASE() + percorso, { headers: { 'X-Api-Key': chiave, Accept: 'application/json' }, signal: AbortSignal.timeout(30000) }); }
    catch { if (i < prove) { await new Promise(ok => setTimeout(ok, 2000 * (i + 1))); continue; } throw new Error('AlfaDocs non raggiungibile'); }
    if (r.status === 429 && i < prove) { await new Promise(ok => setTimeout(ok, 3000 * (i + 1))); continue; }
    const t = await r.text(); let j = null; try { j = JSON.parse(t); } catch { /* non JSON */ }
    if (!r.ok) {
      const spiega = j?.message || j?.error_description || j?.error?.message || (typeof j?.error === 'string' ? j.error : '') || j?.detail || '';
      throw new Error(`AlfaDocs ${r.status}${r.status === 403 ? ' (accesso negato)' : r.status === 401 ? ' (chiave non valida)' : ''}${spiega ? ': ' + String(spiega).slice(0, 150) : ''}`);
    }
    return j;
  }
}
const lista = j => Array.isArray(j) ? j : Array.isArray(j?.data) ? j.data : Array.isArray(j?.items) ? j.items : Array.isArray(j?.data?.items) ? j.data.items : [];
const num = v => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const vero = v => v === true || v === 'true' || v === 1 || v === '1';
const g10 = s => String(s || '').slice(0, 10);

async function base(chiave) {
  const me = await chiedi('/api/v1/me', chiave), d = me?.data || me || {};
  const pid = d.practiceId || d.practice?.id, aid = d.archiveId || d.archive?.id;
  if (!pid || !aid) throw new Error('AlfaDocs non indica studio e archivio di questa chiave');
  return `/api/v1/practices/${encodeURIComponent(pid)}/archives/${encodeURIComponent(aid)}`;
}

// prova veloce di una sede: la chiave funziona?
async function provaBreve(sede) {
  const c = chiavi().find(x => x.sede === sede); if (!c) return { ok: false, errore: 'Nessuna chiave per questa sede.' };
  try { await base(c.chiave); return { ok: true }; } catch (e) { return { ok: false, errore: e.message }; }
}

// piani di cura che possono avere prestazioni eseguite nel periodo: dai pazienti degli appuntamenti e dalle fatture.
// Restituisce Map(id piano → id paziente, se noto)
async function pianiDelPeriodo(B, chiave, da, a, avanza) {
  const pazienti = new Set(), piani = new Map();
  const m15 = da.slice(0, 8) + '15', m16 = da.slice(0, 8) + '16';
  avanza('appuntamenti');
  for (const [x, y] of [[da, m15 < a ? m15 : a], [m16, a]]) {
    if (x > y) continue;
    for (const ap of lista(await chiedi(`${B}/appointments?dateStart=${x}&dateEnd=${y}`, chiave))) {
      if (ap.state === 'cancelled' || ap.state === 'absent') continue;
      if (ap.patientId) pazienti.add(ap.patientId);
      if (ap.carePlanId && !piani.has(ap.carePlanId)) piani.set(ap.carePlanId, ap.patientId || null);
    }
  }
  for (const b of lista(await chiedi(`${B}/bills?dateStart=${da}&dateEnd=${a}`, chiave))) if (b.carePlanId && !piani.has(b.carePlanId)) piani.set(b.carePlanId, b.patientId || null);
  let n = 0;
  for (const p of pazienti) {
    if (++n % 25 === 0) avanza(`pazienti ${n} su ${pazienti.size}`);
    try { for (const c of lista(await chiedi(`${B}/patients/${encodeURIComponent(p)}/care-plans`, chiave))) {
      // una volta per avvio: i campi di un piano di cura e i valori di stato (per il Pending: piani accettati; nessun dato del paziente)
      if (!DIAG_P) { DIAG_P = true; console.log(`AlfaDocs piano di cura · campi: ${Object.keys(c).join(', ')} · stato: ${['status', 'state', 'accepted', 'approved', 'isAccepted', 'acceptedAt', 'acceptanceDate'].filter(k => k in c).map(k => `${k}=${typeof c[k] === 'string' ? c[k].slice(0, 20) : JSON.stringify(c[k])}`).join(' ')}`); }
      if (c.id && !vero(c.deleted)) piani.set(c.id, p);
    } }
    catch { /* paziente non leggibile: si va avanti */ }
  }
  return { piani, pazienti: pazienti.size };
}
// tutte le pagine di un elenco (AlfaDocs può dividerlo in pagine): si va avanti finché arrivano elementi nuovi
async function tutte(percorso, chiave) {
  const out = [], visti = new Set();
  for (let pagina = 1; pagina <= 100; pagina++) {
    const it = lista(await chiedi(percorso + (pagina > 1 ? `&page=${pagina}` : ''), chiave));
    const nuovi = it.filter(x => { const k = String(x.id ?? JSON.stringify(x)); if (visti.has(k)) return false; visti.add(k); return true; });
    out.push(...nuovi);
    if (!nuovi.length || it.length < 10) break;
  }
  return out;
}
// Fatturato netto (come «Fatturato netto» delle Fatture di AlfaDocs): fatture del periodo, senza IVA e marca da bollo;
// le note di credito si sottraggono. Nel log solo i NOMI dei campi (mai valori o dati dei pazienti), per controllo.
const primo = (o, kk) => { for (const k of kk) if (o[k] != null && o[k] !== '') return num(o[k]); return null; };
// polispecialistica nella stessa chiave dello studio dentale (es. Cabras e Capoterra): fatture con numero «POLIMED…/n»
// serie delle fatture della polispecialistica per sede (dove non è scritta vale «POLIMED…»):
// Cabras: POLIMEDICA/n = polispecialistica, CABRAS/n = dentale · Capoterra: CAPOTERRA/n = polispecialistica (Polimed Capoterra), DENTALE/n = dentale
const SERIE_POLI = { CAPOTERRA: /^\s*CAPOTERRA\s*\//i };
const poliDi = sede => SERIE_POLI[String(sede || '').toUpperCase()] || /POLIMED/i;
const ePoli = (b, re) => re.test(String(b.numberIncludingPrefix || b.number || ''));
// → { dentale, poli, opPoli: Set(medici che fanno fatture della polispecialistica) }
async function fatturatoNetto(B, chiave, da, a, sede = '') {
  const re = poliDi(sede);
  const F = (await tutte(`${B}/bills?dateStart=${da}&dateEnd=${a}`, chiave))
    .filter(b => !vero(b.deleted) && !/cancel|annull|draft|bozza/i.test(String(b.state || b.status || '')) && (!b.date || (g10(b.date) >= da && g10(b.date) <= a)));
  if (F[0]) {
    // serie dei numeri (senza le cifre) e società: per capire come separare la polispecialistica (nessun dato di pazienti)
    const conta = k => Object.entries(F.reduce((m, b) => { const x = k(b); m[x] = (m[x] || 0) + 1; return m; }, {})).map(([x, n]) => `${x}×${n}`).join(', ');
    console.log(`AlfaDocs fatture: ${F.length} nel periodo · serie: ${conta(b => String(b.numberIncludingPrefix ?? b.number ?? '').replace(/\d+/g, '#') || '—')} · società: ${conta(b => String(b.companyId ?? '—'))} · tipi: ${[...new Set(F.map(b => String(b.type || b.documentType || '')))].join('/')}`);
  }
  const tot = { dentale: 0, poli: 0, opPoli: new Set() }, opDent = new Set(), opP = new Set();
  for (const b of F) {
    let n = primo(b, ['netTotal', 'totalNet', 'netAmount', 'net', 'totalNetAmount', 'taxableAmount', 'taxable']);
    if (n == null) {
      const lordo = primo(b, ['total', 'totalAmount', 'grossTotal', 'grossAmount', 'amount']) || 0;
      n = lordo - (primo(b, ['stampDuty', 'stampDutyAmount', 'stamp', 'revenueStamp', 'bollo']) || 0) - (primo(b, ['vat', 'vatAmount', 'totalVat', 'tax', 'taxAmount']) || 0);
    }
    const v = /credit|nota/i.test(String(b.type || b.documentType || '')) ? -Math.abs(n) : n;
    if (ePoli(b, re)) { tot.poli += v; if (b.operatorId != null) opP.add(String(b.operatorId)); } else { tot.dentale += v; if (b.operatorId != null) opDent.add(String(b.operatorId)); }
  }
  // medico della polispecialistica = fa fatture «POLIMED…» e nessuna fattura del dentale (così un dentista non finisce mai nella polispecialistica)
  for (const o of opP) if (!opDent.has(o)) tot.opPoli.add(o);
  const nP = F.filter(b => ePoli(b, re)).length;
  if (nP) console.log(`AlfaDocs polispecialistica: ${nP} fatture · con medico ${F.filter(b => ePoli(b, re) && b.operatorId != null).length} · medici solo polispecialistica ${tot.opPoli.size} · medici anche nel dentale ${[...opP].filter(o => opDent.has(o)).length}`);
  tot.opDent = opDent;
  return tot;
}
// prestazioni eseguite di un piano nel periodo (valore = prezzo scontato, come la produzione)
let DIAG_E = false, DIAG_P = false;
async function eseguiteDelPiano(B, chiave, id, da, a) {
  let L = [];
  try { L = lista(await chiedi(`${B}/care-plans/${encodeURIComponent(id)}/entries/default?extended=true`, chiave)); } catch { return []; }
  // una volta per avvio: i nomi dei campi di una prestazione (per separare le voci della polispecialistica; nessun dato del paziente)
  if (L[0] && !DIAG_E) { DIAG_E = true; console.log(`AlfaDocs prestazione · campi: ${Object.keys(L[0]).join(', ')}`); }
  const out = [];
  for (const e of L) {
    if (vero(e.deleted) || !(vero(e.isExecuted) || vero(e.done))) continue;
    const quando = g10(e.executionDate || e.dateDone);
    if (!quando || quando < da || quando > a) continue;
    out.push({ e, quando, valore: Math.max(0, num(e.price) - num(e.calculatedAbsoluteDiscount)) });
  }
  return out;
}

// periodo [da, a] (date YYYY-MM-DD, al massimo un mese): fatturato netto, produzione, eseguito per medico.
// Dentale e polispecialistica separati: fatture «POLIMED…» → polispecialistica; produzione → polispecialistica se la prestazione è di un
// medico della polispecialistica (chi fa fatture «POLIMED…», più quelli già visti nei mesi prima: opNoti).
async function calcola(chiave, da, a, avanza = () => {}, opNoti = [], sede = '') {
  const B = await base(chiave);
  avanza('fatture');
  const f = await fatturatoNetto(B, chiave, da, a, sede);
  const opPoli = new Set([...opNoti.map(String).filter(o => !f.opDent.has(o)), ...f.opPoli]);
  const { piani, pazienti } = await pianiDelPeriodo(B, chiave, da, a, avanza);
  let produzione = 0, prestazioni = 0, prodPoli = 0, prestPoli = 0;
  const perMedico = {};
  let k = 0;
  for (const id of piani.keys()) {
    if (++k % 25 === 0) avanza(`piani di cura ${k} su ${piani.size}`);
    for (const { e, valore } of await eseguiteDelPiano(B, chiave, id, da, a)) {
      const op = e.operatorId != null ? String(e.operatorId) : 'senza medico';
      if (opPoli.has(op)) { prodPoli += valore; prestPoli++; } else { produzione += valore; prestazioni++; }
      perMedico[op] = (perMedico[op] || 0) + valore;
    }
  }
  const r2 = v => Math.round(v * 100) / 100;
  let nomi = {};
  if (opPoli.size) { try { for (const o of lista(await chiedi(`${B}/operators`, chiave))) if (o.id != null) nomi[String(o.id)] = String(o.name || '').trim(); } catch { nomi = {}; } }
  return { fatturato: r2(f.dentale), produzione: r2(produzione), prestazioni, pazienti, piani: piani.size,
    perMedico: Object.fromEntries(Object.entries(perMedico).map(([k, v]) => [k, r2(v)])),
    poli: { fatturato: r2(f.poli), produzione: r2(prodPoli), prestazioni: prestPoli, operatori: [...opPoli].map(id => ({ id, nome: nomi[id] || '' })) } };
}

// Compenso medici: ogni prestazione eseguita nel periodo, con il medico che l'ha eseguita e il cognome del paziente.
// Dati sanitari: restano solo nel database di Compenso medici (visibili all'amministrazione e a quel medico), mai nei log.
async function eseguite(chiave, da, a, avanza = () => {}) {
  const B = await base(chiave);
  avanza('medici');
  const operatori = {};
  for (const o of lista(await chiedi(`${B}/operators`, chiave))) if (o.id != null) operatori[String(o.id)] = String(o.name || '').trim();
  const { piani } = await pianiDelPeriodo(B, chiave, da, a, avanza);
  const righe = [], pazientiDi = new Set();
  let k = 0;
  for (const [id, paz] of piani) {
    if (++k % 25 === 0) avanza(`piani di cura ${k} su ${piani.size}`);
    for (const { e, quando, valore } of await eseguiteDelPiano(B, chiave, id, da, a)) {
      const el = Array.isArray(e.elements) ? e.elements : Array.isArray(e.teeth) ? e.teeth : e.element != null ? [e.element] : e.tooth != null ? [e.tooth] : [];
      righe.push({ id: String(e.id ?? e.entryId ?? ''), data: quando, operatore: e.operatorId != null ? String(e.operatorId) : '', paziente: paz ? String(paz) : '', pazienteId: paz ? String(paz) : '',
        prestazione: String(e.label || e.name || e.treatmentName || '').replace(/\s+/g, ' ').trim(), elemento: el.map(String).join(', ').slice(0, 60),
        prezzo: Math.round(valore * 100) / 100 });
      if (paz) pazientiDi.add(String(paz));
    }
  }
  // cognome del paziente (solo per chi ha prestazioni eseguite)
  const cognomi = {}; let n = 0;
  for (const p of pazientiDi) {
    if (++n % 25 === 0) avanza(`pazienti ${n} su ${pazientiDi.size}`);
    try { const j = await chiedi(`${B}/patients/${encodeURIComponent(p)}`, chiave), d = j?.data || j || {}; cognomi[p] = String(d.lastName || '').trim(); } catch { cognomi[p] = ''; }
  }
  for (const r of righe) r.paziente = cognomi[r.paziente] || '';
  return { righe, operatori };
}
// DIAGNOSI DI UNA VOLTA (Pending): com'è fatta una prestazione «care» e una fattura, solo NOMI dei campi e voci del listino
// (nessun dato dei pazienti: niente nomi, date, importi dei pazienti)
async function diagnosiPending(sede) {
  const chiave = (chiavi().find(c => c.sede === sede) || {}).chiave; if (!chiave) return;
  const B = await base(chiave), oggi = new Date().toISOString().slice(0, 10), da = new Date(Date.now() - 29 * 864e5).toISOString().slice(0, 10);
  const F = await tutte(`${B}/bills?dateStart=${da}&dateEnd=${oggi}`, chiave);
  if (F[0]) console.log(`AlfaDocs diagnosi fattura · campi: ${Object.keys(F[0]).join(', ')}`);
  const piani = [...new Set(F.map(b => b.carePlanId).filter(Boolean))].slice(0, 15);
  // polispecialistica: branca dei piani delle fatture POLIMED… e nomi delle vociP (listino, non dati dei pazienti)
  const re = poliDi(sede), pp = [...new Set(F.filter(b => ePoli(b, re)).map(b => b.carePlanId).filter(Boolean))].slice(0, 12);
  const brP = {}, vociP = {}, senzaPiano = F.filter(b => ePoli(b, re) && !b.carePlanId).length;
  const listini = { poli: {}, dent: {} };
  for (const id of [...pp, ...piani.filter(x => !pp.includes(x)).slice(0, 12)]) {
    const qual = pp.includes(id) ? 'poli' : 'dent';
    try { const j = await chiedi(`${B}/care-plans/${encodeURIComponent(id)}`, chiave), d = j?.data && !Array.isArray(j.data) ? j.data : j; brP[d.branch] = (brP[d.branch] || 0) + 1; listini[qual][d.priceListId] = (listini[qual][d.priceListId] || 0) + 1; } catch { /* */ }
    if (qual === 'dent') continue;
    try { for (const e of lista(await chiedi(`${B}/care-plans/${encodeURIComponent(id)}/entries/default?extended=true`, chiave))) { const n = String(e.care?.name || e.label || '').slice(0, 40); vociP[n] = (vociP[n] || 0) + 1; } } catch { /* */ }
  }
  console.log(`AlfaDocs diagnosi listini dei piani ${sede}: polispecialistica ${JSON.stringify(listini.poli)} · dentale ${JSON.stringify(listini.dent)}`);
  console.log(`AlfaDocs diagnosi polispecialistica ${sede}: fatture senza piano ${senzaPiano} · branche dei piani ${JSON.stringify(brP)} · vociP: ${Object.entries(vociP).slice(0, 15).map(([n, k]) => n + '×' + k).join(' | ')}`);
  let tot = 0, fatturateNonEseguite = 0, parziali = 0, careK = null; const voci = {};
  for (const id of piani) {
    let L = []; try { L = lista(await chiedi(`${B}/care-plans/${encodeURIComponent(id)}/entries/default?extended=true`, chiave)); } catch { continue; }
    for (const e of L) {
      tot++; if (vero(e.isBilled) && !vero(e.isExecuted)) fatturateNonEseguite++; if (vero(e.partiallyOrFullyBilled) && !vero(e.isBilled)) parziali++;
      if (e.care && typeof e.care === 'object') { careK = careK || Object.keys(e.care);
        for (const k of Object.keys(e.care)) if (/categ|type|tipo|spec|group|grupp|branch|disciplin|list/i.test(k)) { const v = typeof e.care[k] === 'object' ? JSON.stringify(e.care[k]).slice(0, 60) : String(e.care[k]).slice(0, 40); (voci[k] = voci[k] || new Set()).add(v); } }
    }
  }
  console.log(`AlfaDocs diagnosi ${sede}: ${piani.length} piani, ${tot} prestazioni, fatturate e non eseguite ${fatturateNonEseguite}, fatturate in parte ${parziali} · care: ${careK ? careK.join(', ') : typeof (piani.length && 'nessuna')} · ${Object.entries(voci).map(([k, v]) => `${k}: ${[...v].slice(0, 12).join(' | ')}`).join(' · ')}`);
}
module.exports = { diagnosiPending, chiavi: () => chiavi().map(c => c.sede), chiaveDi: sede => (chiavi().find(c => c.sede === sede) || {}).chiave, configurato, provaBreve, calcola, eseguite };
