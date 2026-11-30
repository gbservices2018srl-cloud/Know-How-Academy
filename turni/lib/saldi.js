// Residui di ferie, ROL ed ex festività letti dal testo del cedolino con l'API di Claude.
// Ogni consulente impagina il cedolino a modo suo e le ferie possono essere in ore o in giorni:
// si legge il residuo con l'unità scritta nel cedolino e si mostra così, senza conversioni.
const UNITA = new Set(['ore', 'giorni']);
const crypto = require('crypto');
const consumo = require('../../lib/consumo');

/* Formati già conosciuti: il cedolino della stessa consulente ha sempre la stessa impaginazione.
   La prima volta lo legge l'AI; poi si impara in quale posizione stanno i residui e le buste con la stessa
   impaginazione si leggono da sole, gratis. L'AI torna a servire solo se l'impaginazione cambia. */
const MESI = /^(gennaio|febbraio|marzo|aprile|maggio|giugno|luglio|agosto|settembre|ottobre|novembre|dicembre|gen|feb|mar|apr|mag|giu|lug|ago|set|ott|nov|dic)\.?$/i;
const parole = t => String(t || '').split(' ').filter(Boolean);
const numero = w => { const m = String(w).match(/-?\d+(?:[.,]\d+)?/); if (!m) return null; const n = Number(m[0].replace(',', '.')); return Number.isFinite(n) ? n : null; };
const impronta = t => crypto.createHash('sha256').update(parole(t).map(w => /\d/.test(w) ? '#' : MESI.test(w) ? 'MESE' : w.toLowerCase()).join(' ')).digest('hex');
let dbT = null; const db = () => dbT || (dbT = require('./db'));
let pronto = null;
const prepara = () => pronto || (pronto = db().q('create table if not exists buste_formati (chiave text primary key, regola jsonb not null, creato timestamptz not null default now(), usi int not null default 0)').catch(e => { pronto = null; throw e; }));
async function formatoNoto(t) {
  await prepara();
  const { rows } = await db().q('select regola from buste_formati where chiave = $1', [impronta(t)]);
  if (!rows[0]) return null;
  const w = parole(t), out = { dubbi: [], letto: new Date().toISOString(), formato: 'noto' };
  for (const v of ['ferie', 'rol', 'exfest']) {
    const r = rows[0].regola[v];
    if (!r) { out[v] = { residuo: null, unita: null }; continue; }
    const n = numero(w[r.i]); if (n === null) return null; // qualcosa non torna: meglio far leggere all'AI
    out[v] = { residuo: Math.round(n * 100) / 100, unita: r.unita || null };
  }
  db().q('update buste_formati set usi = usi + 1 where chiave = $1', [impronta(t)]).catch(() => {});
  return out;
}
async function impara(t, s) {
  try {
    const w = parole(t), regola = {};
    for (const v of ['ferie', 'rol', 'exfest']) {
      if (s[v].residuo == null) { regola[v] = null; continue; }
      const pos = w.map((x, i) => [x, i]).filter(([x]) => numero(x) === s[v].residuo).map(([, i]) => i);
      if (pos.length !== 1) return; // posizione ambigua: non si impara, la prossima busta la rilegge l'AI
      regola[v] = { i: pos[0], unita: s[v].unita };
    }
    await prepara();
    await db().q('insert into buste_formati (chiave, regola) values ($1,$2) on conflict (chiave) do nothing', [impronta(t), JSON.stringify(regola)]);
  } catch (e) { console.warn('Turni, formato del cedolino non salvato:', e.message); }
}

const PROMPT = `Questo è il testo estratto da un cedolino paga italiano (busta paga) di un dipendente. Trova i RESIDUI a fine mese di:
- ferie
- ROL / permessi (riduzione orario di lavoro, "PAR", "permessi retribuiti")
- ex festività (festività soppresse)
Per ognuno cerca nella tabella ferie/permessi la colonna o riga del residuo (può chiamarsi "Residuo", "Saldo", "Res.", "Da godere"; di solito residuo = residuo anno precedente + maturato - goduto).
Indica l'unità come è scritta nel cedolino: "ore" (ore, h, hh) oppure "giorni" (giorni, gg, gg.). Se l'unità non è scritta da nessuna parte, metti null.
Numeri con il punto decimale (es. 12,50 → 12.5). Se un residuo non c'è nel cedolino metti null.
Rispondi SOLO con JSON:
{"mese":"AAAA-MM o null","ferie":{"residuo":n|null,"unita":"ore"|"giorni"|null},"rol":{"residuo":n|null,"unita":"ore"|"giorni"|null},"exfest":{"residuo":n|null,"unita":"ore"|"giorni"|null},"dubbi":["breve, in italiano"]}

ESTRATTO DEL CEDOLINO (solo la parte di ferie e permessi; i dati personali sono stati tolti):
"""`;

// Minimizzazione dei dati: dal cedolino si tengono solo i pezzi intorno a ferie / ROL / permessi / ex festività
// (la tabella dei residui) e si cancellano codice fiscale, IBAN, email, matricole e importi in euro.
// Così al servizio di lettura non arrivano nome, dati anagrafici né retribuzione del dipendente.
const FORTI = /^(ferie|rol|r\.o\.l\.?|par|permess\w*|festivit\w*|ex-?fest\w*|soppress\w*|residu\w*)$/i;
function ritaglia(testo, togli = []) {
  const parole = String(testo || '').replace(/\s+/g, ' ').trim().split(' ');
  const tieni = new Uint8Array(parole.length);
  parole.forEach((w, i) => {
    if (!FORTI.test(w.replace(/[^\wàèéìòù.-]/gi, ''))) return;
    for (let k = Math.max(0, i - 12); k < Math.min(parole.length, i + 36); k++) tieni[k] = 1;
  });
  const pezzi = []; let cur = [];
  parole.forEach((w, i) => { if (tieni[i]) cur.push(w); else if (cur.length) { pezzi.push(cur.join(' ')); cur = []; } });
  if (cur.length) pezzi.push(cur.join(' '));
  return pezzi.join(' … ')
    .replace(/\b[A-Z]{6}\d{2}[A-Z]\d{2}[A-Z]\d{3}[A-Z]\b/gi, '[CF]')                // codice fiscale
    .replace(/\bIT\d{2}[A-Z]\d{10}[0-9A-Z]{12}\b/gi, '[IBAN]')                      // IBAN
    .replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, '[email]')
    .replace(/€\s*-?[\d.]+(,\d+)?|-?[\d.]+(,\d+)?\s*€/g, '[importo]')              // importi in euro
    .replace(/\b\d{1,3}(\.\d{3})+(,\d+)?\b/g, '[importo]')                           // cifre con le migliaia: importi, non residui
    .replace(/\b\d{6,}\b/g, '[n]')                                                   // matricole, posizioni INPS…
    .replace(togli.length ? new RegExp(`\\b(${togli.map(x => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})\\b`, 'gi') : /$^/, '[…]');
}

/* Lettura diretta della tabella ferie / permessi (senza AI): colonne ANNO PREC. · MATURATO · GODUTO · RESIDUO · PROIEZIONE,
   righe FERIE · R.O.L. · EX FEST. con l'unità accanto (g = giorni, h = ore). Le celle vuote nel testo non ci sono,
   quindi il RESIDUO si riconosce dal conto (anno prec. + maturato − goduto) o, se non torna, è il penultimo (prima della proiezione).
   Nel testo del PDF lettere e cifre possono essere staccate ("FER IE", "10, 32"): si tollerano. */
const lab = w => w.split('').map(c => c === '.' ? '\\.?' : c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s*');
const RIGHE = { ferie: ['FERIE'], rol: ['R.O.L.', 'ROL', 'P.A.R.'], exfest: ['EX FEST', 'EX-FEST', 'FEST. SOPPR', 'FESTIVITA SOPPRESSE', 'EX FESTIVITA'] };
const NUM = /^-?\d{1,4}(?:,\d{1,3})?$/;
// residuo = anno prec. + maturato − goduto (le celle vuote mancano): il numero che torna col conto
function residuoDalConto(nums) {
  const ok = (a, b) => Math.abs(a - b) < 0.015;
  for (let k = nums.length - 1; k >= 1; k--) {
    const p = nums.slice(0, k);
    if ((p.length === 3 && ok(nums[k], p[0] + p[1] - p[2])) || (p.length === 2 && (ok(nums[k], p[0] + p[1]) || ok(nums[k], p[0] - p[1])))) return nums[k];
  }
  return null;
}
function leggiTabella(testo) {
  let t = String(testo || '').replace(/\s+/g, ' ');
  t = t.replace(/(\d)\s*,\s*(\d)/g, '$1,$2');                       // "10, 32" → "10,32"
  const hdr = new RegExp(lab('RESIDUO'), 'i').exec(t); if (!hdr) return null;
  const proiez = new RegExp(lab('PROIEZIONE'), 'i').test(t.slice(hdr.index, hdr.index + 200));
  const dopo = t.slice(hdr.index);
  const out = {};
  for (const [v, nomi] of Object.entries(RIGHE)) {
    out[v] = { residuo: null, unita: null };
    for (const n of nomi) {
      const m = new RegExp(`(?:^|[^A-Z])${lab(n)}\\.?\\s*(gg\\.?|g|hh|h|ore|giorni)?\\s+((?:-?\\d[\\d,]*\\s+){0,6}-?\\d[\\d,]*)`, 'i').exec(dopo);
      if (!m) continue;
      const nums = m[2].trim().split(' ').filter(x => NUM.test(x)).map(x => Number(x.replace(',', '.')));
      if (!nums.length) continue;
      let res = residuoDalConto(nums);
      if (res === null) res = nums.length >= 2 && proiez ? nums[nums.length - 2] : nums[nums.length - 1];
      const u = (m[1] || '').toLowerCase();
      out[v] = { residuo: Math.round(res * 100) / 100, unita: u.startsWith('g') ? 'giorni' : u.startsWith('h') || u === 'ore' ? 'ore' : null };
      break;
    }
  }
  if (out.ferie.residuo == null && out.rol.residuo == null && out.exfest.residuo == null) return null;
  return { ...out, dubbi: [], letto: new Date().toISOString(), formato: 'tabella' };
}

/* Lettura per posizione (dal PDF): si trova la colonna RESIDUO nell'intestazione e, per le righe FERIE / R.O.L. / EX FEST.,
   si prende il numero che sta sotto quella colonna. Funziona anche se le celle vuote mancano o il testo è in disordine. */
function righe(items) {
  const rr = [];
  for (const it of [...items].sort((a, b) => b.y - a.y || a.x - b.x)) {
    const r = rr.find(r => Math.abs(r.y - it.y) <= Math.max(2, it.h * 0.45));
    if (r) r.it.push(it); else rr.push({ y: it.y, it: [it] });
  }
  for (const r of rr) r.it.sort((a, b) => a.x - b.x);
  return rr;
}
// dove sta una parola (anche spezzata in più pezzi) dentro una riga: [x iniziale, x finale] o null
function trova(r, parola) {
  let txt = '', map = [];
  r.it.forEach((it, i) => { for (const c of it.s) if (!/\s/.test(c)) { txt += c.toUpperCase(); map.push(i); } });
  const k = txt.indexOf(parola.replace(/\s/g, '').toUpperCase()); if (k < 0) return null;
  const a = r.it[map[k]], b = r.it[map[k + parola.replace(/\s/g, '').length - 1]];
  return [a.x, b.x + b.w];
}
// pezzi vicini della stessa riga uniti in un'unica cella ("10," + "32" → "10,32")
function pezzi(r) {
  const out = [];
  for (const it of r.it) {
    const l = out[out.length - 1];
    if (l && it.x - l.x1 < Math.max(2.5, it.h * 0.35)) { l.s += it.s; l.x1 = it.x + it.w; } else out.push({ s: it.s, x0: it.x, x1: it.x + it.w });
  }
  return out;
}
const COLONNE = ['ANNO PREC', 'MATURATO', 'GODUTO', 'RESIDUO', 'PROIEZIONE'];
// diagnosi senza dati personali: cosa ha trovato la lettura per posizione (solo forme: 9 = cifra, A = lettera)
let DIAG = '';
const forma = t => String(t).replace(/\d/g, '9').replace(/[A-Za-zÀ-ÿ]/g, 'A').replace(/[^9A,.\-]/g, c => '·');
function leggiPosizioni(pagine) {
  DIAG = !pagine ? 'testo con le posizioni non disponibile' : `pagine ${pagine.length}, intestazione RESIDUO non trovata`;
  for (const items of pagine || []) {
    const rr = righe(items);
    const hi = rr.findIndex(r => trova(r, 'RESIDUO')); if (hi < 0) continue;
    const cols = COLONNE.map(c => ({ c, p: trova(rr[hi], c) })).filter(x => x.p).map(x => ({ c: x.c, x0: x.p[0], m: (x.p[0] + x.p[1]) / 2 })).sort((a, b) => a.x0 - b.x0);
    // colonna di un numero: quella la cui intestazione comincia per ultima prima del numero (intestazioni allineate a sinistra nelle celle)
    const colDi = m => cols.filter(c => c.x0 - 8 <= m).pop()?.c;
    const sinistra = cols[0].x0 - 4; // a sinistra della prima colonna: nomi delle righe (FERIE, R.O.L. …) e unità (g / h)
    const giu = rr.slice(hi + 1, hi + 40).map(r => {
      const sx = r.it.filter(it => it.x < sinistra).map(it => it.s).join('').replace(/\s/g, '').toUpperCase();
      // numeri: solo i pezzi con cifre (la virgola dei moduli paga spesso è stampata a parte, a volte come un'unica riga di virgole)
      // un pezzo può contenere più colonne separate da tanti spazi ("1 8 ,  0 0        1 0 , 6 6 …"): si divide,
      // e ogni parte prende la sua posizione in proporzione ai caratteri
      const cif = r.it.filter(it => it.x + it.w >= sinistra && /\d/.test(it.s)).flatMap(it => {
        const cw = it.s.length ? it.w / it.s.length : 0, parti = [], re = /\S+(?: {1,2}\S+)*/g; let m;
        while ((m = re.exec(it.s))) if (/\d/.test(m[0])) parti.push({ s: m[0], x: it.x + m.index * cw, w: m[0].length * cw, h: it.h });
        return parti;
      }).filter(it => it.x >= sinistra), num = [];
      for (const it of cif) { const l = num[num.length - 1];
        if (l && it.x - l.x1 < Math.max(3, it.h * 0.7)) { l.s += it.s; l.x1 = it.x + it.w; } else num.push({ s: it.s, x0: it.x, x1: it.x + it.w }); }
      return { y: r.y, sx, num };
    });
    const valore = t => { const c = t.replace(/\s/g, '');
      if (/^-?\d{1,4}[.,]\d{1,2}$/.test(c)) return Number(c.replace(',', '.'));
      const d = c.replace(/[^\d]/g, ''); if (!d || d.length > 6) return null;
      return (c.includes('-') ? -1 : 1) * Number(d) / 100; }; // cifre senza virgola: le ultime due sono i decimali
    // righe della tabella: ogni nome a sinistra apre una fascia fino al nome successivo (il nome sta in alto, i numeri più in basso)
    const nomi = giu.filter(g => (g.sx.match(/[A-Z]/g) || []).length >= 2);
    const out = {};
    for (const [v, nn] of Object.entries(RIGHE)) {
      out[v] = { residuo: null, unita: null };
      const k = nomi.findIndex(g => nn.some(n => g.sx.replace(/[^A-Z]/g, '').startsWith(n.replace(/[^A-Za-z]/g, '').toUpperCase()))); if (k < 0) continue;
      const alto = nomi[k].y + 4, basso = nomi[k + 1] ? nomi[k + 1].y + 1 : nomi[k].y - 30;
      const fascia = giu.filter(g => g.y <= alto && g.y > basso);
      const tutte = fascia.flatMap(g => g.num).sort((a, b) => a.x0 - b.x0);
      const cel = tutte.find(z => colDi((z.x0 + z.x1) / 2) === 'RESIDUO');
      // controllo col conto: se i numeri interi della riga tornano (anno prec. + maturato − goduto), vale quello
      const interi = tutte.map(z => z.s.replace(/\s/g, '')).filter(t => /^-?\d{1,4},\d{2}$/.test(t)).map(t => Number(t.replace(',', '.')));
      const n = residuoDalConto(interi) ?? (cel ? valore(cel.s) : null); if (n == null) continue;
      const u = (fascia.map(g => g.sx.replace(/[^A-Z]/g, '')).find(t => /^(G|GG|H|HH|ORE|GIORNI)$/.test(t)) || (nomi[k].sx.match(/(GG|G|HH|H)$/) || [])[1] || '').toLowerCase();
      out[v] = { residuo: Math.round(n * 100) / 100, unita: u.startsWith('g') ? 'giorni' : u ? 'ore' : null };
    }
    if (out.ferie.residuo != null || out.rol.residuo != null || out.exfest.residuo != null) return { ...out, dubbi: [], letto: new Date().toISOString(), formato: 'posizioni' };
    const res = cols.find(c => c.c === 'RESIDUO');
    DIAG = `colonne ${cols.map(c => c.c).join('/')}; righe ${nomi.map(g => forma(g.sx)).slice(0, 6).join(' ')}; vicino a RESIDUO: ${giu.flatMap(g => g.num).filter(z => res && Math.abs(z.x0 - res.x0) < 80).slice(0, 8).map(z => forma(z.s) + '@' + Math.round(z.x0 - res.x0)).join(' ') || 'niente'}`;
  }
  return null;
}

async function leggi(testoCompleto, togli = [], pagine = null) {
  const info = {}, r = await leggiDalTesto(testoCompleto, togli, pagine, info);
  if (r && r.vuoto && info.diag) r.diag = info.diag;
  return r;
}
async function leggiDalTesto(testoCompleto, togli, pagine, info) {
  const diretta = leggiPosizioni(pagine) || leggiTabella(testoCompleto);
  if (diretta) return diretta;
  info.diag = DIAG; console.warn('Buste paga, tabella non letta per posizione:', DIAG);
  const key = process.env.ANTHROPIC_API_KEY;
  const t = ritaglia(testoCompleto, togli);
  const vuoti = { ferie: { residuo: null, unita: null }, rol: { residuo: null, unita: null }, exfest: { residuo: null, unita: null } };
  if (String(testoCompleto || '').replace(/\s+/g, ' ').trim().length < 80) return { ...vuoti, vuoto: true, dubbi: ['Il cedolino non contiene testo leggibile (forse è una scansione): scrivi i residui a mano.'], letto: new Date().toISOString() };
  if (t.length < 15) return { ...vuoti, vuoto: true, dubbi: ['Nel cedolino non trovo la tabella di ferie e permessi: scrivi i residui a mano.'], letto: new Date().toISOString() };
  const noto = await formatoNoto(t).catch(() => null);
  if (noto) return noto.ferie.residuo == null && noto.rol.residuo == null && noto.exfest.residuo == null ? { ...noto, vuoto: true } : noto;
  if (!key) return null;
  if ((await consumo.stato('turni_buste')) === 'off') return { ...vuoti, vuoto: true, dubbi: ['Impaginazione nuova e lettura automatica spenta: scrivi i residui a mano.'], letto: new Date().toISOString() };
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({ model: process.env.TURNI_AI_MODEL || 'claude-sonnet-5-5', max_tokens: 600,
      messages: [{ role: 'user', content: PROMPT + t.slice(0, 14000) + '"""' }] }),
    signal: AbortSignal.timeout(60000),
  });
  const j = await r.json().catch(() => ({}));
  require('../../lib/consumo').registra('turni', 'Lettura buste paga', process.env.TURNI_AI_MODEL || 'claude-sonnet-5-5', j.usage);
  if (!r.ok) throw new Error(`API ${r.status}`);
  const txt = (j.content || []).filter(c => c.type === 'text').map(c => c.text).join('');
  const out = JSON.parse(txt.slice(txt.indexOf('{'), txt.lastIndexOf('}') + 1));
  const voce = v => {
    const n = v && v.residuo != null ? Number(String(v.residuo).replace(',', '.')) : null;
    return { residuo: Number.isFinite(n) ? Math.round(n * 100) / 100 : null, unita: UNITA.has(v?.unita) ? v.unita : null };
  };
  const s = { ferie: voce(out.ferie), rol: voce(out.rol), exfest: voce(out.exfest),
    dubbi: (Array.isArray(out.dubbi) ? out.dubbi : []).slice(0, 5).map(x => String(x).slice(0, 200)), letto: new Date().toISOString() };
  if (!s.dubbi.length) impara(t, s);
  return s.ferie.residuo == null && s.rol.residuo == null && s.exfest.residuo == null ? { ...s, vuoto: true } : s;
}

// Legge i residui di più buste, qualche alla volta, e li salva con salva(id, saldi). Gira dopo il caricamento, senza far aspettare.
async function leggiTutte(lista, salva) {
  const coda = [...lista];
  const lavora = async () => {
    for (let x = coda.shift(); x; x = coda.shift()) {
      try { const s = await leggi(x.testo, x.togli || [], x.pdf ? await require('./buste').celle(x.pdf).catch(() => null) : null); if (s) await salva(x.id, s); }
      catch (e) { // si segna, così l'amministrazione vede che va riletto o scritto a mano
        console.warn('Turni, residui dal cedolino:', e.message);
        await salva(x.id, { ferie: { residuo: null, unita: null }, rol: { residuo: null, unita: null }, exfest: { residuo: null, unita: null },
          vuoto: true, dubbi: ['Lettura non riuscita: usa «Rileggi dal cedolino» o scrivi i residui a mano.'], letto: new Date().toISOString() }).catch(() => {});
      }
    }
  };
  await Promise.all([lavora(), lavora(), lavora()]);
}

module.exports = { leggi, leggiTutte, ritaglia, leggiTabella, leggiPosizioni };
