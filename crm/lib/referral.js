// Classifiche ambassador (pazienti che mandano nuovi pazienti: canale REFERRAL) e partner (canale CONVENZIONI).
// Lavoro a ritroso: le righe del vecchio foglio non avevano ambassador/partner, quindi si ricavano
//   - partner: dal nome del canale («CONVENZIONE CARABINIERI» → CARABINIERI), dal campo partner (righe dell'app), dalle note;
//   - ambassador: dal campo ambassador (righe dell'app), dalle note («mandato da…», «amica di…», «referral …»).
// I nomi scritti in modo diverso (ordine, accenti, errori di battitura, titoli) si uniscono in una sola voce. Le righe non si modificano.
// Gli ambassador sono pazienti: i loro nomi non vanno nei KPI di Chiedi al CRM, nell'AI o nei log.

const norm = s => String(s ?? '').replace(/\./g, '').normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase().replace(/[^A-Z]+/g, ' ').replace(/\s+/g, ' ').trim();
const VUOTE = new Set(['SIG', 'SIGRA', 'SIGNORA', 'SIGNOR', 'SIGNORE', 'DOTT', 'DOTTSSA', 'DOTTOR', 'DOTTORESSA', 'DR', 'PAZ', 'PAZIENTE', 'IL', 'LA', 'LO', 'DEL', 'DELLA', 'SUO', 'SUA', 'NOSTRO', 'NOSTRA', 'PZ']);
const VUOTE_P = new Set(['CONVENZIONE', 'CONVENZIONI', 'CONVENZ', 'CONV', 'PARTNER', 'CON', 'IL', 'LA', 'LE', 'I', 'GLI', 'DI', 'DEL', 'DELLA', 'DEI', 'DELLE']);
const pulisci = (s, vuote) => norm(s).split(' ').filter(w => w.length >= 2 && !vuote.has(w)).join(' ');

function lev(a, b, max) {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i]; let best = i;
    for (let j = 1; j <= b.length; j++) { cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)); best = Math.min(best, cur[j]); }
    if (best > max) return max + 1;
    prev = cur;
  }
  return prev[b.length];
}
const soglia = n => n <= 5 ? 0 : n <= 9 ? 1 : n <= 16 ? 2 : 3;
// due parole sono la stessa scritta male? Non se cambia solo la vocale finale (Mario/Maria, Paolo/Paola: persone diverse)
const VOC = /[AEIOU]$/;
const scempie = w => w.replace(/([A-Z])\1+/g, '$1');   // doppie scritte male: Rosi/Rossi, Antonela/Antonella
function parolaSimile(x, y) {
  if (x === y) return true;
  if (x.length === y.length && x.slice(0, -1) === y.slice(0, -1) && VOC.test(x) && VOC.test(y)) return false;
  const a = scempie(x), b = scempie(y);
  if (a === b) return true;
  // parole corte (Luca/Lucia, Anna/Nina): niente altri errori ammessi
  if (a.length <= 5 || b.length <= 5) return false;
  if (a.length === b.length && a.slice(0, -1) === b.slice(0, -1) && VOC.test(a) && VOC.test(b)) return false;
  const t = soglia(Math.max(a.length, b.length));
  return lev(a, b, t) <= t;
}
const accoppia = (p, q) => p.length === q.length && p.every((w, i) => parolaSimile(w, q[i]));
// stessi nomi? parole uguali in qualsiasi ordine, oppure parole con poche lettere di differenza (Rossi Maria / Rosi Maria / Maria Rossi),
// oppure le stesse lettere divise diversamente (Basket San Sperate / Basket Sansperate)
function simili(a, b) {
  if (a.chiave === b.chiave) return true;
  if (accoppia(a.parole, b.parole) || accoppia([...a.parole].sort(), [...b.parole].sort()) || accoppia(a.parole, [...b.parole].reverse())) return true;
  if (a.parole.length !== b.parole.length && a.parole.length >= 2 && b.parole.length >= 2) {
    const x = a.parole.join(''), y = b.parole.join(''), t = soglia(Math.max(x.length, y.length));
    return lev(x, y, t) <= t;
  }
  return false;
}
// nomi → gruppi { nome (variante più usata), varianti [{ nome, n }] }. contatori: Map nome → quante righe.
// Un nome di una sola parola (es. solo il cognome) si unisce al gruppo che lo contiene solo se quel gruppo è uno solo.
function raggruppa(contatori, vuote = VUOTE) {
  const voci = [...contatori].map(([nome, n]) => { const p = pulisci(nome, vuote).split(' ').filter(Boolean); return { nome, n, parole: p, chiave: [...p].sort().join(' ') }; }).filter(v => v.chiave);
  const padre = voci.map((_, i) => i), su = i => padre[i] === i ? i : (padre[i] = su(padre[i]));
  for (let i = 0; i < voci.length; i++) for (let j = i + 1; j < voci.length; j++)
    if (su(i) !== su(j) && voci[i].parole.length > 1 === voci[j].parole.length > 1 && simili(voci[i], voci[j])) padre[su(j)] = su(i);
  // nome incompleto (solo il cognome, «Basket Sperate»): dentro il gruppo dei nomi più lunghi che lo contengono, se è uno solo
  for (let i = 0; i < voci.length; i++) {
    const p = voci[i].parole;
    const g = new Set(voci.map((v, j) => v.parole.length > p.length && p.every(w => v.parole.some(x => parolaSimile(x, w))) ? su(j) : null).filter(x => x !== null));
    g.delete(su(i));
    if (g.size === 1) padre[su(i)] = [...g][0];
  }
  const gruppi = new Map();
  voci.forEach((v, i) => { const r = su(i); if (!gruppi.has(r)) gruppi.set(r, []); gruppi.get(r).push(v); });
  const perNome = new Map(), out = [];
  for (const vs of gruppi.values()) {
    // nome mostrato: la scrittura più usata; a pari merito, per le persone la più completa, per i partner la più breve
    const piuParole = vuote === VUOTE ? 1 : -1;
    vs.sort((a, b) => b.n - a.n || piuParole * (b.parole.length - a.parole.length) || piuParole * (b.nome.length - a.nome.length));
    const g = { id: out.length + 1, nome: pulisci(vs[0].nome, vuote), varianti: vs.map(v => ({ nome: String(v.nome).toUpperCase().trim(), n: v.n })) };
    out.push(g); for (const v of vs) perNome.set(v.nome, g);
  }
  return { gruppi: out, di: nome => perNome.get(nome) || null };
}

// nome dopo una frase-chiave nelle note: fino a 3 parole, si ferma a punteggiatura, numeri o parole che non sono un nome
const STOP = /^(CHE|PER|E|ED|O|MA|IN|A|AL|ALLA|SU|HA|HO|HANNO|È|E'|E’|PAZ|PAZIENTE|CLIENTE|GIÀ|GIA|NOSTRO|NOSTRA|DA|CON|NON|SI|VUOLE|VUOL|DEVE|PREV|PREVENTIVO|VISITA|IMPIANTO|IMPIANTI|ACCETTATO|SOSPESO|RIFIUTATO|RICHIAMARE|PAGA|PAGATO|PAGAMENTO|MESI|RATE|TEL|CELL|OK|PRIMA|DOPO|OGGI|DOMANI|STUDIO|SEDE)$/;
function nomeDopo(testo, i) {
  const parti = String(testo).slice(i).split(/[,.;:()\n\r!?/\\\-–]|\s{2,}/)[0].trim().split(/\s+/);
  const out = [];
  for (let w of parti) {
    w = w.replace(/^['"«“]+|['"»”]+$/g, '');
    if (!w || /\d/.test(w)) break;
    const W = norm(w);
    if (!W) break;
    if (!out.length && /^(SIG|SIGRA|SIGNORA|SIGNOR|DOTT|DOTTSSA|DR|LA|IL|LO|SUA|SUO|NOSTRA|NOSTRO|PAZIENTE|PAZ|PZ)$/.test(W)) continue;
    if (STOP.test(W)) break;
    out.push(w); if (out.length === 3) break;
  }
  const n = out.join(' ');
  return norm(n).replace(/\s/g, '').length >= 3 ? n.toUpperCase() : '';
}
const FRASI_AMB = [
  /\b(?:MANDAT[OAIE]|INVIAT[OAIE]|CONSIGLIAT[OAIE]|PRESENTAT[OAIE]|PORTAT[OAIE]|ACCOMPAGNAT[OAIE]|SEGNALAT[OAIE]|INDIRIZZAT[OAIE])\s+(?:QUI\s+)?(?:DA|DAL|DALLA|DALLO)\s*:?\s+/,
  /\b(?:REFERRAL|AMBASSADOR|AMBASCIATOR[EI])\s*(?:DI|DA|:|-|=)?\s*/,
  /\b(?:AMIC[OAIE]|PARENTE|COLLEG[AH][IE]?|CONOSCENT[EI]|VICIN[OA]\s+DI\s+CASA|VICIN[OA]|FIGLI[OA]|MOGLIE|MARITO|MAMMA|MADRE|PAPÀ|PAPA|PADRE|SORELLA|FRATELLO|NIPOTE|CUGIN[OA]|ZI[OA]|NONN[OA]|SUOCER[OA]|COGNAT[OA]|FIDANZAT[OA]|COMPAGN[OA])\s+(?:DEL|DELLA|DELLO|DI)\s+(?:PAZ(?:IENTE)?\.?\s+)?/,
  /\b(?:TRAMITE|GRAZIE\s+A|SU\s+CONSIGLIO\s+DI|CONSIGLIO\s+DI)\s+/,
];
const FRASI_PART = [/\bCONV(?:ENZ(?:IONE|IONI|IONATO|IONATA)?\.?|\.|(?=\s))\s*(?:CON\s+|:|-|=)?\s*/, /\bPARTNER\s*(?:CON\s+|:|-|=)?\s*/];
function daNote(note, frasi) {
  // abbreviazioni col punto (sig.ra, dott., dr.) via, prima di cercare: il punto chiuderebbe il nome
  const t = String(note || '').toUpperCase().replace(/\b(?:SIG\.RA|SIG\.NA|SIGG?\.|DOTT\.SSA|DOTT\.|DR\.SSA|DR\.|PROF\.SSA|PROF\.)\s*/g, '');
  for (const re of frasi) { const m = re.exec(t); if (m) { const n = nomeDopo(t, m.index + m[0].length); if (n) return n; } }
  return '';
}
const ambassadorDaNote = n => daNote(n, FRASI_AMB);
const partnerDaNote = n => daNote(n, FRASI_PART);

// riga → { ambassador: { nome, fonte } | null, partner: { nome, fonte } | null }
function attribuisci(r) {
  const mk = String(r.marketing || '').toUpperCase().trim();
  let amb = null, par = null;
  if (String(r.ambassador || '').trim()) amb = { nome: String(r.ambassador).trim().toUpperCase(), fonte: 'campo' };
  // REFERRAL: sempre in classifica (senza nome → «ambassador non indicato»); PASSAPAROLA: solo se le note dicono chi l'ha mandato
  else if (/^REFERRAL$|^REFERRAL\s*PAZ/.test(mk)) { const n = ambassadorDaNote(r.note); amb = { nome: n, fonte: n ? 'note' : 'mancante' }; }
  else if (/PASSAPAROLA/.test(mk)) { const n = ambassadorDaNote(r.note); if (n) amb = { nome: n, fonte: 'note' }; }
  if (/^CONVENZION/.test(mk)) {
    const dalCanale = pulisci(mk, VUOTE_P);
    if (String(r.canale_info || '').trim()) par = { nome: String(r.canale_info).trim().toUpperCase(), fonte: 'campo' };
    else if (dalCanale) par = { nome: dalCanale, fonte: 'canale' };
    else { const n = partnerDaNote(r.note); par = { nome: n, fonte: n ? 'note' : 'mancante' }; }
  }
  return { ambassador: amb, partner: par };
}

module.exports = { norm, pulisci, raggruppa, attribuisci, ambassadorDaNote, partnerDaNote, simili, VUOTE, VUOTE_P };
