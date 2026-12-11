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
// → { dentale, poli, pianiPoli / pianiDent: piani di cura delle fatture della polispecialistica e del dentale }
async function fatturatoNetto(B, chiave, da, a, sede = '') {
  const re = poliDi(sede);
  const F = (await tutte(`${B}/bills?dateStart=${da}&dateEnd=${a}`, chiave))
    .filter(b => !vero(b.deleted) && !/cancel|annull|draft|bozza/i.test(String(b.state || b.status || '')) && (!b.date || (g10(b.date) >= da && g10(b.date) <= a)));
  if (F[0]) {
    // serie dei numeri (senza le cifre) e società: per capire come separare la polispecialistica (nessun dato di pazienti)
    const conta = k => Object.entries(F.reduce((m, b) => { const x = k(b); m[x] = (m[x] || 0) + 1; return m; }, {})).map(([x, n]) => `${x}×${n}`).join(', ');
    console.log(`AlfaDocs fatture: ${F.length} nel periodo · serie: ${conta(b => String(b.numberIncludingPrefix ?? b.number ?? '').replace(/\d+/g, '#') || '—')} · società: ${conta(b => String(b.companyId ?? '—'))} · tipi: ${[...new Set(F.map(b => String(b.type || b.documentType || '')))].join('/')}`);
  }
  const tot = { dentale: 0, poli: 0, pianiPoli: new Set(), pianiDent: new Set() };
  for (const b of F) {
    let n = primo(b, ['netTotal', 'totalNet', 'netAmount', 'net', 'totalNetAmount', 'taxableAmount', 'taxable']);
    if (n == null) {
      const lordo = primo(b, ['total', 'totalAmount', 'grossTotal', 'grossAmount', 'amount']) || 0;
      n = lordo - (primo(b, ['stampDuty', 'stampDutyAmount', 'stamp', 'revenueStamp', 'bollo']) || 0) - (primo(b, ['vat', 'vatAmount', 'totalVat', 'tax', 'taxAmount']) || 0);
    }
    const v = /credit|nota/i.test(String(b.type || b.documentType || '')) ? -Math.abs(n) : n;
    if (ePoli(b, re)) { tot.poli += v; if (b.carePlanId) tot.pianiPoli.add(String(b.carePlanId)); } else { tot.dentale += v; if (b.carePlanId) tot.pianiDent.add(String(b.carePlanId)); }
  }
  return tot;
}
// prestazioni eseguite di un piano nel periodo (valore = prezzo scontato, come la produzione)

async function eseguiteDelPiano(B, chiave, id, da, a) {
  let L = [];
  try { L = lista(await chiedi(`${B}/care-plans/${encodeURIComponent(id)}/entries/default?extended=true`, chiave)); } catch { return []; }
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
// un piano di cura letto da solo: listino (priceListId), paziente, eseguito, fatturato, incassato…
async function piano(B, chiave, id) {
  const j = await chiedi(`${B}/care-plans/${encodeURIComponent(id)}`, chiave);
  return j?.data && !Array.isArray(j.data) ? j.data : j || {};
}
// Polispecialistica nella stessa chiave dello studio dentale (Cabras, Capoterra): i suoi piani di cura usano un LISTINO di AlfaDocs suo.
// Il listino si impara dai piani delle fatture della polispecialistica (escluso un listino che compare anche nei piani delle fatture del dentale);
// quelli già visti nei mesi prima arrivano in listiniNoti. La produzione dei piani con quel listino va alla polispecialistica.
async function calcola(chiave, da, a, avanza = () => {}, listiniNoti = [], sede = '') {
  const B = await base(chiave);
  avanza('fatture');
  const f = await fatturatoNetto(B, chiave, da, a, sede);
  const listini = new Set(listiniNoti.map(String));
  if (f.pianiPoli.size) {
    avanza('listini della polispecialistica');
    const dent = new Set();
    for (const id of [...f.pianiDent].slice(0, 40)) { try { const d = await piano(B, chiave, id); if (d.priceListId != null) dent.add(String(d.priceListId)); } catch { /* */ } }
    for (const id of f.pianiPoli) { try { const d = await piano(B, chiave, id); if (d.priceListId != null && !dent.has(String(d.priceListId))) listini.add(String(d.priceListId)); } catch { /* */ } }
    console.log(`AlfaDocs polispecialistica ${sede}: ${f.pianiPoli.size} piani nelle sue fatture · listini AlfaDocs ${[...listini].join(', ') || 'nessuno'}`);
  }
  const { piani, pazienti } = await pianiDelPeriodo(B, chiave, da, a, avanza);
  let produzione = 0, prestazioni = 0, prodPoli = 0, prestPoli = 0;
  const perMedico = {}, rifacimenti = [], voci = {};
  let k = 0;
  for (const id of piani.keys()) {
    if (++k % 25 === 0) avanza(`piani di cura ${k} su ${piani.size}`);
    const es = await eseguiteDelPiano(B, chiave, id, da, a);
    if (!es.length) continue;
    let poli = false;
    if (listini.size) { try { poli = listini.has(String((await piano(B, chiave, id)).priceListId)); } catch { /* */ } }
    for (const { e, valore, quando } of es) {
      // rifacimenti (app REC): prestazioni eseguite con una voce di listino «rifacimento…»
      const voce = String(e.care?.name || e.label || '').replace(/\s+/g, ' ').trim();
      if (/rifac/i.test(voce)) rifacimenti.push({ id: String(e.id ?? ''), data: quando, voce, operatore: e.operatorId != null ? String(e.operatorId) : '', paziente: piani.get(id) != null ? String(piani.get(id)) : '' });
      if (poli) { prodPoli += valore; prestPoli++; } else { produzione += valore; prestazioni++; }
      // Prestazioni analitiche (app REC): quante volte e quanti euro per voce di listino (solo voci e numeri)
      const kv = `${poli ? 1 : 0}|${voce.slice(0, 200)}`; const v = voci[kv] || (voci[kv] = { voce: voce.slice(0, 200), poli, n: 0, euro: 0 }); v.n++; v.euro += valore;
      const op = e.operatorId != null ? String(e.operatorId) : 'senza medico';
      perMedico[op] = (perMedico[op] || 0) + valore;
    }
  }
  const r2 = v => Math.round(v * 100) / 100;
  // nomi dei medici dei rifacimenti
  const medici = {};
  if (rifacimenti.length) { try { for (const o of lista(await chiedi(`${B}/operators`, chiave))) if (o.id != null) medici[String(o.id)] = String(o.name || '').trim(); } catch { /* */ } }
  return { voci: Object.values(voci).map(v => ({ ...v, euro: r2(v.euro) })), rifacimenti: rifacimenti.map(r => ({ ...r, medico: medici[r.operatore] || '' })), fatturato: r2(f.dentale), produzione: r2(produzione), prestazioni, pazienti, piani: piani.size, pianiIds: [...piani.entries()],
    perMedico: Object.fromEntries(Object.entries(perMedico).map(([k, v]) => [k, r2(v)])),
    poli: { fatturato: r2(f.poli), produzione: r2(prodPoli), prestazioni: prestPoli, listini: [...listini] } };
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
/* ---------- Pending (app REC) ----------
   Per ogni piano di cura: incassato (paidAmount) − eseguito (grossDoneAmount). Positivo = pending, negativo = da incassare.
   I dati dei pazienti (nome) restano solo nel database dell'app: mai nei log. */
const mesiFra = (da, a) => { const out = []; let d = new Date(da.slice(0, 7) + '-01T12:00:00Z'); const fine = a.slice(0, 7);
  while (d.toISOString().slice(0, 7) <= fine) { const y = d.getUTCFullYear(), m = d.getUTCMonth(); out.push([new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 10), new Date(Date.UTC(y, m + 1, 0)).toISOString().slice(0, 10)]); d = new Date(Date.UTC(y, m + 1, 1, 12)); }
  return out.map(([x, y]) => [x < da ? da : x, y > a ? a : y]); };
// piani di cura delle fatture del periodo (un mese alla volta: AlfaDocs accetta al massimo 31 giorni)
async function pianiDalleFatture(chiave, da, a, avanza = () => {}) {
  const B = await base(chiave), out = new Set();
  for (const [x, y] of mesiFra(da, a)) {
    avanza(`fatture ${x.slice(0, 7)}`);
    for (const b of await tutte(`${B}/bills?dateStart=${x}&dateEnd=${y}`, chiave)) if (b.carePlanId && !vero(b.deleted)) out.add(String(b.carePlanId));
  }
  return out;
}
// un piano: stato, paziente, listino, incassato, eseguito
async function situazionePiano(chiave, id, B) {
  const d = await piano(B || await base(chiave), chiave, id);
  return { stato: String(d.state || ''), paziente: d.patientId != null ? String(d.patientId) : '', listino: d.priceListId != null ? String(d.priceListId) : '',
    incassato: num(d.paidAmount), eseguito: d.grossDoneAmount != null ? num(d.grossDoneAmount) : num(d.doneAmount), accettato: g10(d.dateAccepted) };
}
// prestazioni ancora da fare di un piano (per dividere il pending per categoria): voce del listino AlfaDocs e valore
async function daFareDelPiano(chiave, id, B) {
  let L = []; try { L = lista(await chiedi(`${B || await base(chiave)}/care-plans/${encodeURIComponent(id)}/entries/default?extended=true`, chiave)); } catch { return []; }
  return L.filter(e => !vero(e.deleted) && !vero(e.isExecuted)).map(e => ({ voce: String(e.care?.name || e.label || '').replace(/\s+/g, ' ').trim(), valore: Math.max(0, num(e.price) - num(e.calculatedAbsoluteDiscount)) }));
}
async function nomePaziente(chiave, id, B) {
  try { const j = await chiedi(`${B || await base(chiave)}/patients/${encodeURIComponent(id)}`, chiave), d = j?.data || j || {};
    return `${String(d.lastName || '').trim()} ${String(d.firstName || '').trim()}`.trim(); } catch { return ''; }
}
// DIAGNOSI una tantum (Ore buca): cosa dà AlfaDocs per le agende. Solo numeri, orari e id: nessun dato dei pazienti.
async function provaAgende() {
  const c = chiavi()[0]; if (!c) return;
  const B = await base(c.chiave), L = m => console.log(`AlfaDocs agende ${c.sede}: ${m}`);
  try { const ch = lista(await chiedi(`${B}/chairs`, c.chiave)); L(`poltrone ${ch.length} (attive ${ch.filter(x => !vero(x.deleted)).length})`); } catch (e) { L('poltrone: ' + e.message); }
  try { const op = lista(await chiedi(`${B}/operators`, c.chiave)); L(`operatori ${op.length}; campi: ${Object.keys(op[0] || {}).join(',')}`); } catch (e) { L('operatori: ' + e.message); }
  for (const [da, a] of [['2026-11-02', '2026-11-08'], ['2026-12-14', '2026-12-20']]) {
    for (const dur of [15, 30]) {
      try {
        const fs = lista(await chiedi(`${B}/free-slots/${da}?endDate=${a}&duration=${dur}`, c.chiave));
        const perG = {}; for (const f of fs) { const k = `${f.date}|${f.chairId}|${f.operatorId}`; perG[k] = (perG[k] || 0) + 1; }
        const es = fs.slice(0, 6).map(f => `${f.date} ${f.time} p${f.chairId} o${f.operatorId}`).join(' ; ');
        L(`liberi ${da}→${a} durata ${dur}: ${fs.length} (giorno|poltrona|operatore distinti ${Object.keys(perG).length}; poltrone ${new Set(fs.map(f => f.chairId)).size}, operatori ${new Set(fs.map(f => f.operatorId)).size}); campi ${Object.keys(fs[0] || {}).join(',')}; es. ${es}`);
      } catch (e) { L(`liberi ${da} durata ${dur}: ${e.message}`); }
    }
    try {
      const ap = lista(await chiedi(`${B}/appointments?dateStart=${da}&dateEnd=${a}`, c.chiave)), st = {};
      for (const x of ap) { const k = `${x.state}|${x.allDay ? 'tuttoilgiorno' : ''}|${x.patientId ? 'paz' : 'nopaz'}`; st[k] = st[k] || [0, 0]; st[k][0]++; st[k][1] += num(x.duration); }
      L(`appuntamenti ${da}→${a}: ${ap.length}; per stato (n, minuti): ${Object.entries(st).map(([k, v]) => `${k}=${v[0]}/${v[1]}`).join(' ')}; campi ${Object.keys(ap[0] || {}).join(',')}; es. ${ap.slice(0, 3).map(x => `${x.date} dur${x.duration} p${x.chairId} o${x.operatorId}`).join(' ; ')}`);
    } catch (e) { L('appuntamenti: ' + e.message); }
  }
}
setTimeout(() => provaAgende().catch(e => console.warn('AlfaDocs agende:', e.message)), 90000).unref();
module.exports = { base, pianiDalleFatture, situazionePiano, daFareDelPiano, nomePaziente, chiavi: () => chiavi().map(c => c.sede), chiaveDi: sede => (chiavi().find(c => c.sede === sede) || {}).chiave, configurato, provaBreve, calcola, eseguite };
