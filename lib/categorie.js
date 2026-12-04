// Categoria di una voce di AlfaDocs (Pending dell'app REC), dal Listino & margini della Gestione finanziaria.
// 1) stesso nome di una voce del listino (senza maiuscole, accenti, punteggiatura) → la sua categoria
// 2) nome quasi uguale (quasi tutte le parole uguali) → la sua categoria
//    (voce del listino ancora senza categoria → «Senza categoria»: la sceglie l'amministratore in Listino & margini)
// 3) voce che nel listino attuale non c'è: parole chiave chiare (impianto, allineatori, igiene…)
// 4) altrimenti «VOCI VECCHIE NON ASSOCIABILI AL LISTINO ATTUALE»
const SENZA = 'Senza categoria', VECCHIE = 'VOCI VECCHIE NON ASSOCIABILI AL LISTINO ATTUALE';
const norm = s => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
const VUOTE = new Set(['di', 'da', 'su', 'per', 'con', 'del', 'della', 'dei', 'delle', 'in', 'e', 'a', 'al', 'il', 'la', 'le', 'lo', 'gli', 'un', 'una']);
const parole = s => new Set(norm(s).split(' ').filter(w => w.length > 1 && !VUOTE.has(w)));
const simili = (a, b) => { if (!a.size || !b.size) return 0; let c = 0; for (const w of a) if (b.has(w)) c++; return c / (a.size + b.size - c); };
const CHIAVI = [
  [/impiant|implant|all ?on ?[46]|toronto|overdenture/, /coron|ponte|protes|toronto|overdenture|abutment|moncone/, 'Protesi implantare'],
  [/impiant|implant|all ?on|rialzo|seno mascellare|innest|rigenerazion/, null, 'Implantologia'],
  [/ortodon|allineator|apparecchi|invisalign|contenzion/, null, 'Ortodonzia'],
  [/igiene|ablazion|detartras|sbiancament|levigatur|scaling|fluoro|sigillatur/, null, 'Igiene'],
  [/coron|ponte|protes|intarsi|faccett|scheletrat|dentiera|ribasament/, null, 'Protesi generale'],
  [/otturaz|endodon|devitaliz|estraz|ricostruz|carie|visita|radiograf|ortopantomo|apicectom|apicetom/, null, 'Generalistica'],
];

function classificatore(listino) {
  const voci = (listino || []).filter(x => x && x.label).map(x => ({ n: norm(x.label), p: parole(x.label), cat: String(x.categoria || '') }));
  const esatte = new Map(voci.map(v => [v.n, v.cat]));
  const memo = new Map();
  return voce => {
    const n = norm(voce);
    if (memo.has(n)) return memo.get(n);
    let cat;
    if (esatte.has(n)) cat = esatte.get(n) || SENZA;
    else {
      const p = parole(voce);
      let best = null, s = 0;
      for (const v of voci) { const x = simili(p, v.p); if (x > s) { s = x; best = v; } }
      if (best && s >= 0.75) cat = best.cat || SENZA;
      else {
        const k = CHIAVI.find(([a, b]) => a.test(n) && (!b || b.test(n)));
        cat = k ? k[2] : VECCHIE;
      }
    }
    memo.set(n, cat);
    return cat;
  };
}
module.exports = { classificatore, SENZA, VECCHIE, norm };
