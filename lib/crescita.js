// Piano di crescita: punto d'incontro tra Gestione accessi e Scheda personale (stesso processo).
// - la Scheda personale (turni/sp.js) registra qui le sue funzioni: struttura dei piani, assegnazioni, passaggi di ruolo
// - Gestione accessi (accessi/server.js) le usa per assegnare il ruolo dal pannello e registra ruoloCambiato,
//   così quando un passaggio di ruolo viene approvato la figura della persona si aggiorna da sola.
const hub = { sp: null, accessi: null };

// figura dell'accesso unico → ruolo di partenza consigliato nel piano di crescita
const RUOLO_DA_FIGURA = { ASO: 'ASO', REC: 'REC', RAP: 'RAP', RUL: 'RUL', Manager: 'Manager', OperationExtra: 'Operativo di area' };
// ruolo del piano → etichetta dell'accesso unico: il ruolo comanda l'etichetta (dopo l'approvazione della registrazione).
// Vale il nome dell'etichetta (es. «AREA MANAGER», «MIDDLE MANAGER EXTRA STUDIO») o il suo codice, anche con un'aggiunta
// dopo uno spazio (es. «REC Senior» → REC). Si sceglie l'etichetta dal nome più lungo che corrisponde.
const FIGURE = require('../accessi/figure');
const normR = s => String(s || '').toUpperCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^A-Z0-9]+/g, ' ').trim();
const ALIAS = { 'OPERATIVO DI AREA': 'OperationExtra' };
function figuraDaRuolo(ruolo) {
  const r = normR(ruolo); if (!r) return null;
  for (const [a, id] of Object.entries(ALIAS)) if (r === a || r.startsWith(a + ' ')) return id;
  let best = null, lung = 0;
  for (const f of FIGURE.filter(x => !x.ritirata)) for (const n of [normR(f.nome), normR(f.id)]) {
    if ((r === n || r.startsWith(n + ' ')) && n.length > lung) { best = f.id; lung = n.length; }
  }
  return best;
}
// suggerimento per chi non ha ancora un ruolo: { piano, livello } dal primo piano che ha quel ruolo
function suggerito(figura, piani) {
  const ruolo = RUOLO_DA_FIGURA[figura]; if (!ruolo) return null;
  for (const p of piani || []) { const l = p.livelli.find(x => x.ruolo === ruolo); if (l) return { piano: p.id, livello: l.n }; }
  return null;
}

module.exports = { hub, figuraDaRuolo, suggerito, RUOLO_DA_FIGURA };
