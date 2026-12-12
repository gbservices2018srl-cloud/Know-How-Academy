// Prestazioni analitiche (app REC): prestazioni ESEGUITE in AlfaDocs, contate per voce di listino, sede e mese (dal 2026),
// con il valore prodotto (prezzo scontato, come la produzione). Solo voci e numeri: nessun dato dei pazienti.
// Si aggiornano con l'aggiornamento AlfaDocs della notte (e con «Aggiorna adesso»); i mesi del 2026 già chiusi si recuperano una volta sola.
const { Pool } = require('pg');
const url = process.env.DATABASE_URL || '';
const pool = new Pool({ connectionString: url, ssl: process.env.PGSSL === 'true' || /\.render\.com/.test(url) ? { rejectUnauthorized: false } : false, max: 2 });
const q = (t, p) => pool.query(t, p);
const SLUG = 'tosmile';
let pronto = null;
const migrate = () => pronto || (pronto = q(`create schema if not exists suite;
  create table if not exists suite.prestazioni_voci (slug text not null, sede text not null, mese text not null, voce text not null, poli boolean not null default false,
    n int not null default 0, euro numeric not null default 0, aggiornato timestamptz not null default now(), primary key (slug, sede, mese, voce, poli));
  create table if not exists suite.prestazioni_mesi (slug text not null, sede text not null, mese text not null, fatto timestamptz not null default now(), primary key (slug, sede, mese))`));

// salva le voci di una sede in un mese ('YYYY-MM'): le voci che non ci sono più vanno a zero (non si cancella niente)
async function salva(sede, mese, voci) {
  await migrate();
  const vis = [];
  for (const v of voci || []) {
    await q(`insert into suite.prestazioni_voci (slug, sede, mese, voce, poli, n, euro) values ($1,$2,$3,$4,$5,$6,$7)
      on conflict (slug, sede, mese, voce, poli) do update set n = excluded.n, euro = excluded.euro, aggiornato = now()`, [SLUG, sede, mese, v.voce, !!v.poli, v.n, v.euro]);
    vis.push(`${v.poli ? 1 : 0}|${v.voce}`);
  }
  await q(`update suite.prestazioni_voci set n = 0, euro = 0, aggiornato = now() where slug = $1 and sede = $2 and mese = $3 and (n <> 0 or euro <> 0)
    and not ((case when poli then '1' else '0' end) || '|' || voce = any($4))`, [SLUG, sede, mese, vis]);
  await q(`insert into suite.prestazioni_mesi (slug, sede, mese) values ($1,$2,$3) on conflict (slug, sede, mese) do update set fatto = now()`, [SLUG, sede, mese]);
}
async function fatti() { await migrate(); return new Set((await q('select sede, mese from suite.prestazioni_mesi where slug = $1', [SLUG])).rows.map(r => `${r.sede}|${r.mese}`)); }
// righe per l'app: dal 2026, solo il dentale (la polispecialistica ha le sue prestazioni)
async function righe(anno) {
  await migrate();
  return (await q(`select sede, mese, voce, n, euro::float8 as euro from suite.prestazioni_voci where slug = $1 and not poli and n > 0 and mese like $2`, [SLUG, `${anno}-%`])).rows;
}

// Gruppi di prestazioni (dal nome della voce di listino, in quest'ordine: vale il primo che corrisponde).
// I rifacimenti non contano qui (hanno la loro sezione).
const GRUPPI = [
  { id: 'allon4', nome: 'Protesi All-on-4', re: /all[\s-]*on|all[\s-]*four|full[\s-]*arch|toronto/i },
  { id: 'corone_imp', nome: 'Corone su impianti', re: /(corona|capsul)[^]*(impiant|impint)|(impiant|impint)[^]*(corona|capsul)/i },
  // senza le provvisorie e gli intarsi (scelta del 12/12)
  { id: 'corone', nome: 'Corone su denti', re: /corona|capsul/i, no: /allungament|provvisori|intarsi|onlay|inlay/i },
  { id: 'impianti', nome: 'Impianti', re: /impiant|vite\s+intraosse/i, no: /rimoz|estraz|moncon|abutment|scopert|protesi|ponte|barra|guarigion|carico|controllo|manutenz/i },
  { id: 'igiene', nome: 'Igiene', re: /igien|ablazion|detart?rasi|detrartras|levigat|scaling/i, no: /lezione/i },
  // prima di Otturazioni: «Devitalizzazione … con ricostruzione» è una devitalizzazione. Perni e sbiancamenti no.
  { id: 'endo', nome: 'Devitalizzazioni e ritrattamenti', re: /devitali|endodon|ritratt|canal/i, no: /sbiancam|pern[oi]\b/i },
  { id: 'otturazioni', nome: 'Otturazioni', re: /otturaz|ricostruz|restaur/i, no: /sbiancam/i },
  { id: 'orto', nome: 'Ortodonzia', re: /ortodon|allineator|apparecch/i, no: /studio\s+del\s+caso/i },
  { id: 'estrazioni', nome: 'Estrazioni', re: /estraz|avulsion/i, no: /impiant/i },
  // protesi mobili: totali, scheletrati e parziali da 3-6 elementi in su (non le parziali piccole fino a 2-3 elementi,
  // non quelle su impianti, non ribasature, riparazioni e accessori)
  { id: 'mobili', nome: 'Protesi mobili', re: /scheletrat|protesi[^]*(total|parzial|mobil)|(total|parzial|mobil)[^]*protesi/i,
    no: /impiant|ribas|ripar|aggiunt|riadatt|riattacc|gancio\s+estetic|(fino\s+a\s*|\b1\s*[-–\/a]\s*)[23]\b/i },
];
// ordine in cui si mostrano (come chiesto): impianti, corone su denti, corone su impianti, All-on-4, igiene, otturazioni, endo, ortodonzia
const ORDINE = ['impianti', 'corone', 'corone_imp', 'allon4', 'igiene', 'otturazioni', 'endo', 'orto', 'estrazioni', 'mobili'].map(id => GRUPPI.find(g => g.id === id));
function gruppo(voce) {
  if (/rifac/i.test(voce)) return null;
  for (const g of GRUPPI) if (g.re.test(voce) && !(g.no && g.no.test(voce))) return g.id;
  return null;
}
// a fine recupero: nel registro i nomi delle voci di listino per gruppo (solo voci e numeri), per controllare i gruppi
async function riepilogo(anno) {
  const T = new Map();
  for (const r of await righe(anno)) { const g = gruppo(r.voce) || 'altre'; const m = T.get(g) || new Map(); m.set(r.voce, (m.get(r.voce) || 0) + r.n); T.set(g, m); }
  for (const [g, m] of T) console.log(`Prestazioni analitiche ${anno} · ${g}: ${[...m].sort((a, b) => b[1] - a[1]).slice(0, 80).map(([v, n]) => `${v}×${n}`).join(' | ')}`);
}
module.exports = { migrate, salva, fatti, righe, ORDINE, gruppo, riepilogo };
