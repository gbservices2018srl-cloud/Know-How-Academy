// Turni dal planning dei medici (Scheda personale → Turni di lavoro).
// 1) leggi(): legge il foglio Excel del planning: blocchi per sede (colonna A), righe MATTINA / SERA (colonna B),
//    5 giorni × 3 riuniti (colonne C–Q). Le righe ASO del file e le note a destra non si usano.
//    In una cella: «CUOZZO 2-4» = solo 2ª e 4ª settimana; «PEDDIS (9.30-18.30)» = orario del turno; «LOI 4 + GV 2» = due medici.
// 2) genera(): per un mese crea la bozza dei turni di medici, ASO, REC, RUL e RAP.
//    Settimane del mese: il numero scritto in Calendario eventi (4bis = 4). Mattina = 4 ore dall'apertura della sede,
//    sera = 4 ore dopo 1 ora di pausa. Ogni medico ha la sua ASO (al massimo 8 ore al giorno, mai oltre le ore della settimana;
//    se il medico fa meno di 8 ore la ASO arriva a 8 se ha ancora ore). REC, RUL e RAP coprono l'apertura della sede:
//    chi non ha 40 ore va solo nei giorni con un medico.
const { leggiFogli } = require('../../crm/lib/importa');

const pad = n => String(n).padStart(2, '0');
const addG = (g, n) => { const d = new Date(g + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const dow = g => new Date(g + 'T12:00:00Z').getUTCDay();
const min = hm => +hm.slice(0, 2) * 60 + +hm.slice(3, 5);
const hm = m => `${pad(Math.floor(m / 60))}:${pad(m % 60)}`;
const norm = s => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase().replace(/[^A-Z ]/g, ' ').replace(/\s+/g, ' ').trim();
const normSede = s => norm(s).replace(/\b(TO SMILE|STUDIO|SEDE)\b/g, '').replace(/ /g, '');
const GIORNI = ['LUN', 'MAR', 'MER', 'GIO', 'VEN'];
const FIGURE_STAFF = ['REC', 'RUL', 'RAP'];

// festivi nazionali (con Pasquetta)
function festivi(anno) {
  const a = anno % 19, b = Math.floor(anno / 100), c = anno % 100, d = Math.floor(b / 4), e = b % 4, f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30, i = Math.floor(c / 4), k = c % 4, l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
  const mese = Math.floor((h + l - 7 * m + 114) / 31), giorno = ((h + l - 7 * m + 114) % 31) + 1;
  const pasqua = `${anno}-${pad(mese)}-${pad(giorno)}`;
  return new Set(['01-01', '01-06', '04-25', '05-01', '06-02', '08-15', '11-01', '12-08', '12-25', '12-26'].map(x => `${anno}-${x}`).concat([addG(pasqua, 1)]));
}

// «CUOZZO 2-4», «PEDDIS (9.30-18.30)», «GV 1 (15-21)», «LOI 4 + GV 2»
function cella(testo) {
  const out = [];
  for (const parte of String(testo || '').split(/[+\n\/]/)) {
    let t = parte.trim(); if (!t) continue;
    let da = null, a = null;
    const o = t.match(/\(\s*(\d{1,2})(?:[.:,](\d{2}))?\s*[-–]\s*(\d{1,2})(?:[.:,](\d{2}))?\s*\)/);
    if (o) {
      const x = +o[1] * 60 + +(o[2] || 0), y = +o[3] * 60 + +(o[4] || 0);
      if (x < y && y <= 24 * 60) { da = hm(x); a = hm(y); }
      t = t.replace(o[0], ' ');
    }
    const nome = norm(t.replace(/\d/g, ' '));
    if (!nome) continue;
    const settimane = [...new Set((t.match(/\d/g) || []).map(Number).filter(n => n >= 1 && n <= 5))].sort();
    out.push({ testo: parte.trim(), nome, settimane, da, a });
  }
  return out;
}

// il file → { fogli, foglio, titolo, celle: [{ sede, sedeTesto, g (1-5), riunito, turno 'M'|'S', nome, settimane, da, a, testo }], avvisi }
async function leggi(buf, sedi, foglio) {
  const fogli = await leggiFogli(buf);
  const nomi = Object.keys(fogli);
  const sedeDi = t => { const n = normSede(t); if (n.length < 3) return null; return sedi.find(s => normSede(s.nome) === n) || sedi.find(s => normSede(s.nome).includes(n) || n.includes(normSede(s.nome))) || null; };
  const valido = n => (fogli[n] || []).some(r => /^(MATTINA|SERA)/.test(norm(r[1])) && norm(r[0]));
  const anno = n => Math.max(0, ...(n.match(/20\d\d/g) || []).map(Number));
  const scelto = foglio && fogli[foglio] ? foglio : nomi.filter(valido).sort((x, y) => anno(y) - anno(x))[0];
  if (!scelto) throw Object.assign(new Error('Nel file non trovo il planning: servono le sedi in colonna A e MATTINA / SERA in colonna B.'), { status: 400 });
  const righe = fogli[scelto], celle = [], avvisi = [];
  let sede = null, giorni = null, riuniti = null;
  for (const r of righe) {
    const b = norm(r[1]);
    // riga dei giorni: «Lunedì» … «venerdì», ognuno su tre colonne
    const gg = r.map(v => GIORNI.indexOf(norm(v).slice(0, 3)));
    if (!b && gg.filter(x => x >= 0).length >= 3) { giorni = []; let cur = -1; for (let c = 2; c < r.length; c++) { if (gg[c] >= 0) cur = gg[c]; giorni[c] = cur; } continue; }
    if (r.some(v => /RIUNITO\s*\d/i.test(String(v)))) { riuniti = r.map(v => { const m = String(v).match(/RIUNITO\s*(\d)/i); return m ? +m[1] : null; }); continue; }
    if (norm(r[0])) {
      const s = sedeDi(r[0]);
      if (s) sede = s; else { sede = null; if (/^(MATTINA|SERA)/.test(b)) avvisi.push(`Sede «${String(r[0]).trim()}» non trovata: le sue righe non si usano.`); }
    }
    const turno = /^MATTINA/.test(b) ? 'M' : /^SERA|^POMERIGGIO/.test(b) ? 'S' : null;
    if (!turno || !sede) continue;
    for (let c = 2; c <= 16; c++) {
      const g = giorni && giorni[c] >= 0 ? giorni[c] + 1 : Math.floor((c - 2) / 3) + 1;
      const riu = riuniti?.[c] || ((c - 2) % 3) + 1;
      for (const m of cella(r[c])) celle.push({ sede: sede.id, g, riunito: riu, turno, ...m });
    }
  }
  if (!celle.length) throw Object.assign(new Error('Nel foglio non trovo nessun medico.'), { status: 400 });
  return { fogli: nomi.filter(valido), foglio: scelto, titolo: String(righe[0]?.[0] || '').trim(), celle, avvisi };
}

// collegamento automatico: cognome (o «cognome nome») uguale a quello di un solo medico
function collega(nome, medici, alias) {
  if (alias[nome] !== undefined) return { user: alias[nome] || null, manuale: true };
  // 1) stesso cognome (o «cognome nome» / «nome cognome»); 2) se nessuno, una parola del nome completo
  const parole = m => norm(m.nome).split(' ');
  let ok = medici.filter(m => { const c = norm(m.cognome), n = norm(m.nome); return c === nome || n === nome || `${c} ${norm(m.nome).replace(c, '').trim()}` === nome; });
  if (!ok.length && nome.length >= 3) ok = medici.filter(m => parole(m).includes(nome) || norm(m.cognome).split(' ').includes(nome));
  return ok.length === 1 ? { user: ok[0].id } : { user: null, piu: ok.length > 1, candidati: ok.map(m => m.id) };
}

// segmenti del giorno → turni (uniti se si toccano o con una pausa breve in mezzo)
function unisci(seg) {
  const s = [...seg].sort((x, y) => min(x.da) - min(y.da)), out = [];
  for (const x of s) {
    const u = out[out.length - 1];
    if (u && min(x.da) <= min(u.a) + 90) { if (min(x.da) > min(u.a)) u.pausa += min(x.da) - min(u.a); if (min(x.a) > min(u.a)) u.a = x.a; }
    else out.push({ da: x.da, a: x.a, pausa: 0 });
  }
  // giornata lunga scritta tutta di seguito (es. 9.30-18.30): 1 ora di pausa pranzo
  for (const t of out) if (!t.pausa && min(t.a) - min(t.da) > 360) t.pausa = 60;
  return out;
}
const durata = t => min(t.a) - min(t.da) - (t.pausa || 0);
const sovrap = (x, y) => min(x.da) < min(y.a) && min(y.da) < min(x.a);

/* stato: { mese, celle, alias, medici:[{id,cognome,nome}], persone:[{id,nome,figura,sedi,ore,medico}], orari:[{id,nome,orari:[{aperto,da,a}×7 (0 = lunedì)]}],
            settimane: { 'AAAA-MM-GG (lunedì)': '1'|'2'|'3'|'4'|'4bis' }, assenze: [{user,dal,al}] }
   → { turni: [{user, giorno, sede, da, a, pausa, ruolo, riunito, con}], scoperti: [...], avvisi: [...], ore: [...] } */
function genera(st) {
  const turni = [], scoperti = [], avvisi = [];
  const giorni = []; for (let g = st.mese + '-01'; g.startsWith(st.mese); g = addG(g, 1)) giorni.push(g);
  const fest = festivi(+st.mese.slice(0, 4));
  const orariDi = new Map(st.orari.map(s => [s.id, s.orari]));
  const sedeNome = new Map(st.orari.map(s => [s.id, s.nome]));
  const apertura = (sede, g) => { const o = (orariDi.get(sede) || [])[(dow(g) + 6) % 7]; return o && o.aperto && o.da && o.a && !fest.has(g) ? o : null; };
  const assente = (u, g) => st.assenze.some(a => a.user === u && a.dal <= g && a.al >= g);
  const lunedi = g => addG(g, -((dow(g) + 6) % 7));
  const numSett = g => { const l = st.settimane[lunedi(g)]; return l ? (String(l).startsWith('4') ? 4 : +l) : null; };
  const pers = new Map(st.persone.map(p => [p.id, p]));
  const nomeDi = id => String(id).startsWith('nome:') ? id.slice(5) : pers.get(id)?.nome || st.medici.find(m => m.id === id)?.nome || '';

  // settimane senza numero in Calendario eventi
  const senzaNum = [...new Set(giorni.filter(g => dow(g) >= 1 && dow(g) <= 5 && !fest.has(g) && numSett(g) == null).map(lunedi))];
  if (senzaNum.length) avvisi.push(`In Calendario eventi manca il numero della settimana del ${senzaNum.map(l => l.slice(8) + '/' + l.slice(5, 7)).join(', ')}: lì vanno solo i medici senza numeri di settimana.`);

  /* 1) medici */
  const segMed = new Map(); // user|giorno|sede|riunito → segmenti
  for (const g of giorni) {
    const d = dow(g); if (d < 1 || d > 5) continue;
    const n = numSett(g);
    for (const c of st.celle.filter(c => c.g === d)) {
      if (c.settimane.length && (n == null || !c.settimane.includes(n))) continue;
      const o = apertura(c.sede, g); if (!o) continue;
      const l = collega(c.nome, st.medici, st.alias);
      // non ancora nella app: il turno si crea lo stesso col cognome del file e passa alla persona quando la colleghi
      const u = l.user || (l.manuale ? null : 'nome:' + c.nome); if (!u) continue;
      if (assente(u, g)) { scoperti.push({ giorno: g, sede: c.sede, ruolo: 'Medico', chi: u, motivo: `${nomeDi(u)} è assente` }); continue; }
      const a0 = min(o.da);
      const seg = c.da ? { da: c.da, a: c.a } : c.turno === 'M' ? { da: o.da, a: hm(Math.min(a0 + 240, min(o.a))) } : { da: hm(Math.min(a0 + 300, min(o.a) - 60)), a: hm(Math.min(a0 + 540, Math.max(min(o.a), a0 + 300))) };
      const k = [u, g, c.sede, c.riunito].join('|');
      if (!segMed.has(k)) segMed.set(k, []);
      if (!segMed.get(k).some(x => x.da === seg.da && x.a === seg.a)) segMed.get(k).push(seg);
    }
  }
  for (const [k, seg] of segMed) {
    const [u, g, sede, riu] = k.split('|');
    for (const t of unisci(seg)) {
      if (turni.some(x => x.user === u && x.giorno === g && sovrap(x, t))) { avvisi.push(`${nomeDi(u)} il ${g.slice(8)}/${g.slice(5, 7)} è in due posti alla stessa ora: controlla il planning.`); continue; }
      turni.push({ user: u, giorno: g, sede, ...t, ruolo: st.medici.find(m => m.id === u)?.igienista ? 'Igienista' : 'Medico', riunito: +riu });
    }
  }

  /* ore della settimana: contratto in proporzione ai giorni del mese (lun–ven, esclusi festivi) */
  const settDi = new Map();
  for (const g of giorni) if (dow(g) >= 1 && dow(g) <= 5 && !fest.has(g)) { const l = lunedi(g); if (!settDi.has(l)) settDi.set(l, []); settDi.get(l).push(g); }
  const oreSett = (p, l) => Math.round((p.ore ?? 40) * 60 * (settDi.get(l)?.length || 0) / 5);
  const usati = new Map(); // user|lunedì → minuti
  const usa = (u, g, m) => { const k = u + '|' + lunedi(g); usati.set(k, (usati.get(k) || 0) + m); };
  const resto = (p, g) => oreSett(p, lunedi(g)) - (usati.get(p.id + '|' + lunedi(g)) || 0);
  const delGiorno = (u, g) => turni.filter(t => t.user === u && t.giorno === g);
  const minGiorno = (u, g) => delGiorno(u, g).reduce((s, t) => s + durata(t), 0);
  const senzaOre = st.persone.filter(p => !p.medico && ['ASO', ...FIGURE_STAFF].includes(p.figura) && p.ore == null);
  if (senzaOre.length) avvisi.push(`Ore di contratto non scritte per ${senzaOre.map(p => p.nome).join(', ')}: contate 40 a settimana.`);

  /* 2) ASO: una per ogni turno di medico */
  const aso = st.persone.filter(p => p.figura === 'ASO');
  const ultima = new Map(); // medico|sede|riunito → ultima ASO (così resta la stessa)
  // prima i medici; poi gli igienisti, che hanno una ASO solo se ne resta una libera (se non c'è, non manca nulla)
  const ordina = (x, y) => x.giorno.localeCompare(y.giorno) || x.sede.localeCompare(y.sede) || min(x.da) - min(y.da);
  const med = [...turni.filter(t => t.ruolo === 'Medico').sort(ordina), ...turni.filter(t => t.ruolo === 'Igienista').sort(ordina)];
  for (const t of med) {
    const h = durata(t);
    const ok = aso.filter(p => p.sedi.includes(t.sede) && !assente(p.id, t.giorno) && resto(p, t.giorno) >= h && minGiorno(p.id, t.giorno) + h <= 480
      && delGiorno(p.id, t.giorno).every(x => x.sede === t.sede && !sovrap(x, t)));
    if (!ok.length && t.ruolo === 'Igienista') {
      // all'igienista va comunque una ASO libera, anche solo per le ore che le restano (dall'inizio del turno)
      const parz = aso.filter(p => p.sedi.includes(t.sede) && !assente(p.id, t.giorno) && delGiorno(p.id, t.giorno).every(x => x.sede === t.sede && !sovrap(x, t)))
        .map(p => ({ p, hh: Math.floor(Math.min(resto(p, t.giorno), 480 - minGiorno(p.id, t.giorno), h) / 30) * 30 })).filter(x => x.hh >= 120).sort((x, y) => y.hh - x.hh)[0];
      if (parz) {
        const d0 = min(t.da), pz = parz.hh > 240 ? 60 : 0;
        const nt = { user: parz.p.id, giorno: t.giorno, sede: t.sede, da: t.da, a: hm(Math.min(min(t.a), d0 + parz.hh + pz)), pausa: pz, ruolo: 'ASO', riunito: t.riunito, con: t.user };
        turni.push(nt);
        usa(parz.p.id, t.giorno, durata(nt));
      }
      continue;
    }
    if (!ok.length) { scoperti.push({ giorno: t.giorno, sede: t.sede, ruolo: 'ASO', chi: t.user, da: t.da, a: t.a, motivo: `nessuna ASO libera per ${nomeDi(t.user)}` }); continue; }
    const k = [t.user, t.sede, t.riunito].join('|');
    const punti = p => (ultima.get(k) === p.id ? 1000 : 0) + (delGiorno(p.id, t.giorno).length ? 300 : 0) - p.sedi.length * 50 + resto(p, t.giorno) / 60;
    const p = ok.sort((x, y) => punti(y) - punti(x))[0];
    ultima.set(k, p.id);
    turni.push({ user: p.id, giorno: t.giorno, sede: t.sede, da: t.da, a: t.a, pausa: t.pausa, ruolo: 'ASO', riunito: t.riunito, con: t.user });
    usa(p.id, t.giorno, h);
  }
  // la ASO con meno di 8 ore nel giorno arriva a 8 se ha ancora ore nella settimana (dentro l'orario della sede)
  for (const p of aso) for (const g of giorni) {
    const ts = delGiorno(p.id, g); if (!ts.length) continue;
    const o = apertura(ts[0].sede, g); if (!o) continue;
    let manca = Math.min(480 - minGiorno(p.id, g), resto(p, g)); if (manca < 60) continue;
    const da = Math.min(...ts.map(t => min(t.da))), a = Math.max(...ts.map(t => min(t.a)));
    if (da < min(o.da) || a > min(o.a)) continue; // orari speciali del medico: si lascia com'è
    const pausaOra = ts.length > 1 ? ts.slice(1).reduce((s, t, i) => s + Math.max(0, min(t.da) - min(ts[i].a)), 0) : ts[0].pausa || 0;
    const fatti = minGiorno(p.id, g);
    // si allunga verso la chiusura se parte all'apertura, altrimenti verso l'apertura
    const target = fatti + manca;
    let pausa = pausaOra; if (target + pausa > 360) pausa = Math.max(pausa, 60);
    let nda = da, na = a;
    if (da === min(o.da)) na = Math.min(min(o.a), da + target + pausa); else nda = Math.max(min(o.da), a - target - pausa);
    if (na - nda < a - da) continue;
    const nuovo = na - nda - pausa;
    if (nuovo <= fatti || nuovo > 480) continue;
    const primo = ts[0];
    for (const t of ts) turni.splice(turni.indexOf(t), 1);
    turni.push({ user: p.id, giorno: g, sede: primo.sede, da: hm(nda), a: hm(na), pausa, ruolo: 'ASO', riunito: primo.riunito, con: primo.con, conAltri: ts.slice(1).map(t => t.con).filter(x => x !== primo.con) });
    usa(p.id, g, nuovo - fatti);
  }

  /* 3) REC, RUL, RAP: uno per sede nei giorni di apertura (chi non ha 40 ore solo nei giorni con un medico) */
  const sediConMedico = (sede, g) => turni.some(t => ['Medico', 'Igienista'].includes(t.ruolo) && t.sede === sede && t.giorno === g);
  const giornata = (o, resti, metà) => {
    const da = min(o.da), a = min(o.a), span = a - da, pausa = span > 360 ? 60 : 0;
    const piena = Math.min(480, span - pausa);
    if (resti >= piena) return { da: hm(da), a: hm(da + piena + pausa), pausa };
    const h = Math.floor(Math.min(resti, 240) / 30) * 30;
    if (h < 60) return null;
    return metà === 'S' ? { da: hm(a - h), a: hm(a), pausa: 0 } : { da: hm(da), a: hm(da + h), pausa: 0 };
  };
  const metàMedico = (sede, g) => { const ts = turni.filter(t => ['Medico', 'Igienista'].includes(t.ruolo) && t.sede === sede && t.giorno === g); return ts.length && ts.every(t => min(t.da) >= 14 * 60) ? 'S' : 'M'; };
  for (const fig of FIGURE_STAFF) {
    const chi = st.persone.filter(p => p.figura === fig);
    for (const g of giorni) for (const s of st.orari) {
      const o = apertura(s.id, g); if (!o || dow(g) === 0 || dow(g) === 6) continue;
      if (turni.some(t => t.ruolo === fig && t.sede === s.id && t.giorno === g)) continue;
      const conMed = sediConMedico(s.id, g);
      const ok = chi.filter(p => p.sedi.includes(s.id) && !assente(p.id, g) && !delGiorno(p.id, g).length && resto(p, g) >= 60 && ((p.ore ?? 40) >= 40 || conMed));
      if (!ok.length) { if (conMed) scoperti.push({ giorno: g, sede: s.id, ruolo: fig, motivo: `nessun ${fig} libero` }); continue; }
      const p = ok.sort((x, y) => resto(y, g) / ((y.ore ?? 40) || 1) - resto(x, g) / ((x.ore ?? 40) || 1) || x.sedi.length - y.sedi.length)[0];
      const t = giornata(o, resto(p, g), metàMedico(s.id, g)); if (!t) continue;
      turni.push({ user: p.id, giorno: g, sede: s.id, ...t, ruolo: fig });
      usa(p.id, g, durata(t));
    }
  }

  /* 4) tutte le ore del contratto vanno in turno: prima nei giorni con un medico nella sede, poi negli altri giorni di apertura.
        Questi turni non sono con un medico (in sostituzione si pesca prima da qui). */
  const tutti = st.persone.filter(p => !p.medico && ['ASO', ...FIGURE_STAFF].includes(p.figura));
  for (const conMedico of [true, false]) for (const g of giorni) {
    if (dow(g) === 0 || dow(g) === 6) continue;
    for (const p of tutti) {
      if (delGiorno(p.id, g).length || assente(p.id, g) || resto(p, g) < 60) continue;
      const sedi = p.sedi.filter(x => apertura(x, g)), sede = conMedico ? sedi.find(x => sediConMedico(x, g)) : sedi[0];
      if (!sede) continue;
      const t = giornata(apertura(sede, g), resto(p, g), metàMedico(sede, g)); if (!t) continue;
      turni.push({ user: p.id, giorno: g, sede, ...t, ruolo: p.figura });
      usa(p.id, g, durata(t));
    }
  }

  // igienista ancora senza ASO: si affianca la ASO che a quell'ora è in turno nella stessa sede senza un medico
  for (const t of turni.filter(t => t.ruolo === 'Igienista')) {
    if (turni.some(x => x.ruolo === 'ASO' && x.giorno === t.giorno && (x.con === t.user || (x.conAltri || []).includes(t.user)))) continue;
    const x = turni.find(x => x.ruolo === 'ASO' && !x.con && x.sede === t.sede && x.giorno === t.giorno && sovrap(x, t));
    if (x) { x.con = t.user; x.riunito = t.riunito; }
  }

  /* 5) libere rispetto alle 40 ore (solo da vedere, non sono turni): chi ha meno di 40 ore, sempre a blocchi di 4 ore
        come lo studio: mattina = 4 ore dall'apertura, sera = 4 ore dopo 1 ora di pausa. Solo nei blocchi in cui non è in turno. */
  const libere = [];
  for (const p of tutti.filter(p => p.ore != null && p.ore < 40)) for (const [, gg] of settDi) {
    // prima i blocchi interi di 4 ore, poi quello che avanza (es. 2 ore) in un blocco più corto
    const tot = Math.round((40 - p.ore) * 60 * gg.length / 5);
    let blocchi = Math.floor(tot / 240), avanzo = Math.floor((tot % 240) / 30) * 30;
    for (const fase of [1, 2]) for (const vuoti of [true, false]) for (const g of gg) for (const metà of ['M', 'S']) {
      const lung = fase === 1 ? 240 : avanzo;
      if ((fase === 1 ? blocchi < 1 : avanzo < 30) || assente(p.id, g)) continue;
      const ts = delGiorno(p.id, g), sede = ts[0]?.sede || p.sedi.find(x => apertura(x, g)), o = sede && apertura(sede, g);
      if (!o || (vuoti ? ts.length : !ts.length)) continue;
      // il blocco corto può stare all'inizio o alla fine della mezza giornata (dove non è in turno)
      const a0 = min(o.da), b0 = metà === 'M' ? a0 : a0 + 300;
      const t = [b0, b0 + 240 - lung].map(x => ({ da: hm(x), a: hm(x + lung), pausa: 0 }))
        .find(t => min(t.a) <= min(o.a) && !ts.some(x => sovrap(x, t)) && !libere.some(x => x.user === p.id && x.giorno === g && sovrap(x, t)));
      if (!t) continue;
      libere.push({ user: p.id, giorno: g, sede, ...t });
      if (fase === 1) blocchi--; else avanzo = 0;
    }
  }

  // tolto dagli scoperti chi alla fine è in turno
  for (let i = scoperti.length - 1; i >= 0; i--) { const x = scoperti[i]; if (FIGURE_STAFF.includes(x.ruolo) && turni.some(t => t.ruolo === x.ruolo && t.sede === x.sede && t.giorno === x.giorno)) scoperti.splice(i, 1); }

  /* ore della settimana per persona */
  const ore = [];
  for (const p of st.persone.filter(p => !p.medico && ['ASO', ...FIGURE_STAFF].includes(p.figura))) for (const l of settDi.keys()) {
    const fatte = turni.filter(t => t.user === p.id && lunedi(t.giorno) === l).reduce((s, t) => s + durata(t), 0);
    ore.push({ user: p.id, nome: p.nome, figura: p.figura, settimana: l, fatte, contratto: oreSett(p, l), oreContratto: p.ore });
  }
  turni.sort((x, y) => x.giorno.localeCompare(y.giorno) || min(x.da) - min(y.da));
  return { turni, libere, scoperti, avvisi, ore, sedeNome: Object.fromEntries(sedeNome) };
}

const inAttesa = id => String(id || '').startsWith('nome:');
module.exports = { inAttesa, leggi, cella, collega, genera, festivi, norm, durata };
