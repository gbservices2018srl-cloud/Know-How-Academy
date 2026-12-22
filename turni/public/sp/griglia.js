// Scheda personale → Turni di lavoro → Settimana tipo (dicembre 2026): griglia per sede come il foglio Excel.
// Righe: Mattina (medici e igienisti, ASO), Pomeriggio (medici e igienisti, ASO), poi REC, RAP, RUL e Altro.
// Colonne: giorni × riuniti (quelli della sede in Gestione accessi). «1-3» = settimane 1 e 3 del Calendario eventi, 5 = «4 bis».
// Avvisi: sovrapposizioni (non si possono salvare), monte ore (ore settimanali del contratto), senza turno.
// Dal giorno indicato in poi i turni dei giorni li scrive l'app dalla griglia: timbrature, presenze e ore li usano già.
(function () {
  const STD = ['09:30', '18:30'];
  const GN = ['', 'Lunedì', 'Martedì', 'Mercoledì', 'Giovedì', 'Venerdì', 'Sabato'];
  const COL = ['#e53935', '#3b8fd6', '#c9a227', '#e36db6', '#e9a93a', '#3fb7b0', '#a463e0', '#6d8f3a', '#d9673a', '#5b6bd6'];
  const PASSI = [['MED', 'Medici e igienisti'], ['ASO', 'ASO'], ['REC', 'REC'], ['RAP', 'RAP'], ['RUL', 'RUL'], ['ALTRO', 'Altro']];
  const gruppo = tipo => ['Medico', 'Igienista'].includes(tipo) ? 'MED' : ['ASO', 'REC', 'RAP', 'RUL'].includes(tipo) ? tipo : 'ALTRO';
  const clinico = gr => gr === 'MED' || gr === 'ASO';
  const pad = n => String(n).padStart(2, '0');
  const hm = s => { const [h, m] = String(s).split(':').map(Number); return h * 60 + (m || 0); };
  const iso = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  // numero della settimana: quello del Calendario eventi (SETT, dal lunedì); se lì manca, la volta del giorno nel mese
  const occ = d => SETT[iso(lunedi(d))] || Math.ceil(d.getDate() / 7);
  const wLab = w => w === 5 ? '4 bis' : String(w);
  const wsTxt = ws => ws.map(w => w === 5 ? '4bis' : w).join('-');
  const fmtH = h => (Math.round(h * 2) / 2).toLocaleString('it-IT') + ' h';
  const E = s => (typeof esc === 'function' ? esc(s) : String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])));
  let SEDI = [], STAFF = [], TUTTI = [], FASCE = null, DAL = '', SETT = {};
  const etichetta = f => (typeof eti === 'function' ? eti(f) : f) || '';
  let G = null, RAW = null, pianoSel = 'base', presoIl = 0, carico = null, lun = lunedi(new Date()), sedeSel = 'tutte', filtroAvv = '', passo = 0, mostraOk = false, box = null;
  function lunedi(d) { const x = new Date(d.getFullYear(), d.getMonth(), d.getDate()); x.setDate(x.getDate() - ((x.getDay() + 6) % 7)); return x; }
  // giorni in cui una sede è aperta (dalle impostazioni di sede; senza indicazioni: lunedì–venerdì)
  const giorniSede = S => giorni().filter(g => S && Array.isArray(S.aperto) && S.aperto.length ? !!S.aperto[g - 1] : g <= 5);
  const giorni = () => [1, 2, 3, 4, 5, 6].filter(g => g <= 5 || SEDI.some(s => (s.aperto || [])[g - 1]));
  const dataDi = g => { const d = new Date(lun); d.setDate(d.getDate() + g - 1); return d; };
  const persona = id => TUTTI.find(e => e.id === id);
  // riga di un turno: nella riga «Altro» può stare chiunque (anche tutor aziendali o persone di altre figure)
  const rigaDi = t => t.riga || gruppo(persona(t.chi)?.figura);
  // persone non presenti in app (scritte a mano): chi = «ext:Nome»; non hanno timbrature, presenze né monte ore
  const esterno = id => String(id || '').startsWith('ext:');
  const nome = id => { if (esterno(id)) return id.slice(4); const e = persona(id); if (!e) return '—'; const omonimi = TUTTI.filter(x => (x.cognome || '').toLowerCase() === (e.cognome || '').toLowerCase()).length > 1; return (e.cognome || e.nome || '') + (omonimi && e.nome ? ' ' + e.nome : ''); };
  const nomeIntero = id => { if (esterno(id)) return id.slice(4); const e = persona(id); return e ? `${e.cognome || ''} ${e.nome || ''}`.trim() : '—'; };
  const monte = id => { const e = persona(id); return e && e.ore > 0 ? +e.ore : null; };
  const fasce = () => FASCE;
  const durata = t => Math.max(0, hm(t.a) - hm(t.da) - (hm(t.a) - hm(t.da) > 360 ? 60 : 0)) / 60; // giornata intera: un'ora di pausa
  const attivo = t => !(t.ws || []).length || t.ws.includes(occ(dataDi(t.g)));
  // turni validi in una data qualsiasi (settimana del Calendario eventi + sostituzioni di quel giorno)
  const turniDel = d => { const g = (d.getDay() + 6) % 7 + 1, w = occ(d), k = iso(d);
    return g > 6 ? [] : G.turni.filter(t => t.g === g && (!(t.ws || []).length || t.ws.includes(w))).map(t => { const s = G.sost[k + '|' + t.id]; return s ? { ...t, chi: s, sostDi: t.chi } : t; }); };
  function effettivi() {
    return G.turni.filter(attivo).map(t => { const s = G.sost[iso(dataDi(t.g)) + '|' + t.id]; return s ? { ...t, chi: s, sostDi: t.chi } : t; });
  }
  const oreSett = L => { const o = {}; L.forEach(t => { o[t.chi] = (o[t.chi] || 0) + durata(t); }); return o; };
  // monte ore: media delle settimane 1, 2, 3 e 4 della settimana tipo, così le settimane in cui fa di più compensano quelle in cui fa di meno
  // (un turno «1-3» conta metà; la 4 bis non entra nella media)
  const quota = ws => !(ws || []).length ? 1 : ws.filter(w => w <= 4).length / 4;
  const oreMedie = () => { const o = {}; G.turni.forEach(t => { o[t.chi] = (o[t.chi] || 0) + durata(t) * quota(t.ws); }); return o; };
  function avvisi(L) {
    const A = [], per = {};
    L.forEach(t => (per[t.chi] = per[t.chi] || []).push(t));
    for (const [chi, T] of Object.entries(per)) for (let i = 0; i < T.length; i++) for (let j = i + 1; j < T.length; j++) {
      const x = T[i], y = T[j];
      if (x.g === y.g && hm(x.da) < hm(y.a) && hm(y.da) < hm(x.a)) A.push({ k: 'r', chi, ids: [x.id, y.id], txt: `${nomeIntero(chi)}: ${GN[x.g]} ${sedeNome(x.sede)} ${x.da}–${x.a} e ${sedeNome(y.sede)} ${y.da}–${y.a}` });
    }
    const ore = oreMedie();
    for (const e of STAFF) {
      const m = monte(e.id), h = ore[e.id] || 0;
      if (!h) A.push({ k: 'y', chi: e.id, ids: [], txt: `${nomeIntero(e.id)} (${etichetta(e.figura)}): nessun turno nella settimana tipo` });
      else if (m && Math.abs(h - m) >= 0.5) A.push({ k: 'o', chi: e.id, ids: L.filter(t => t.chi === e.id).map(t => t.id), txt: `${nomeIntero(e.id)}: in media ${fmtH(h)} a settimana su ${m} h (${h < m ? 'mancano ' + fmtH(m - h) : 'in più ' + fmtH(h - m)})` });
    }
    return A;
  }
  const sedeNome = id => (SEDI.find(s => s.id === id) || {}).nome || '?';
  function conflitto(chi, g, da, a, ws, senzaId) {
    const st = (x, y) => !x.length || !y.length || x.some(w => y.includes(w));
    const t = G.turni.find(x => x.chi === chi && x.id !== senzaId && x.g === g && hm(x.da) < hm(a) && hm(da) < hm(x.a) && st(x.ws || [], ws));
    return t ? `${nomeIntero(chi)} è già in turno ${GN[g].toLowerCase()} a ${sedeNome(t.sede)}${t.fascia === 'X' ? '' : ' (riunito ' + (t.r + 1) + ')'} dalle ${t.da} alle ${t.a}${(t.ws || []).length ? ', settimane ' + wsTxt(t.ws) : ''}.` : '';
  }

  // ---------- stile ----------
  function stile() {
    if (document.getElementById('grigliaCss')) return;
    const st = document.createElement('style'); st.id = 'grigliaCss';
    st.textContent = `
.gr-barra{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin:0 0 8px}
.gr-piani{display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin:0 0 8px}.gr-piani .tit{font-size:12.5px;color:var(--muted);margin-right:2px}
.gr-piani button{border:1px solid var(--line);background:var(--card,#fff);color:var(--fg);border-radius:999px;padding:6px 12px;font-size:13px;font-weight:600;cursor:pointer}
.gr-piani button[aria-pressed=true]{background:#0f766e;border-color:#0f766e;color:#fff}.gr-piani button.bozza{border-style:dashed}.gr-piani button.nuovo{color:#0f766e;border-style:dashed}
.gr-piano-sel{display:flex;flex-wrap:wrap;gap:8px;align-items:center;padding:8px 12px;border-radius:12px;background:#ecfdf5;margin:0 0 10px;font-size:13.5px}
.gr-piano-sel.bozza{background:#fffbeb}.gr-piano-sel input{padding:5px 8px;border:1px solid var(--line);border-radius:8px;font:inherit}
.gr-piano-sel button{border:0;border-radius:8px;padding:6px 12px;font-weight:600;background:#0f766e;color:#fff;cursor:pointer;font-size:13px}.gr-piano-sel button.sec{background:#e5e7eb;color:#111}.gr-piano-sel button.ko{background:#fee2e2;color:#b42318}
.gr-piano-sel .nota{color:var(--muted);font-size:12.5px;flex-basis:100%}
.gr-scarica{border:1px solid var(--line);background:var(--card,#fff);color:var(--fg);border-radius:999px;padding:6px 12px;font-weight:600;font-size:13px;cursor:pointer}
.gr-mese-no{display:flex;flex-wrap:wrap;gap:6px;align-items:center;padding:0 12px 6px}.gr-mese-no .tit{font-size:12.5px;color:var(--muted);margin-right:4px}
.gr-mese-no .ch{background:#fdecec;color:#b42318;border-radius:999px;padding:4px 10px;font-size:13px;font-weight:600}.gr-mese-no .ok{color:#067647;font-size:13.5px}
.gr-mese details{padding:0 12px 4px}.gr-mese summary{cursor:pointer;font-size:13.5px;font-weight:600;padding:6px 0}
.gr-sett{display:flex;align-items:center;background:var(--surface);border:1px solid var(--line);border-radius:10px}
.gr-sett button{border:0;background:none;min-width:40px;min-height:40px;cursor:pointer;font-size:18px;color:var(--fg)}
.gr-sett b{padding:0 6px;font-size:14px;white-space:nowrap}
.gr-chips{display:flex;gap:6px;overflow-x:auto;padding:2px 0 8px}
.gr-chips button{flex:none;border:1px solid var(--line);background:var(--surface);border-radius:999px;padding:6px 12px;min-height:36px;cursor:pointer;font-weight:600;font-size:13.5px;color:var(--fg)}
.gr-chips button[aria-pressed=true]{background:var(--fg);color:var(--surface);border-color:var(--fg)}
.gr-box{background:var(--surface);border:1px solid var(--line);border-radius:14px;margin:0 0 12px;overflow:hidden}
.gr-box h3{margin:0;padding:11px 12px 6px;font-size:16px}
.gr-box h3 small{font-weight:400;color:var(--muted);font-size:13px}
.gr-passi{display:flex;gap:6px;padding:0 12px 10px;overflow-x:auto}
.gr-passi button{flex:none;display:flex;gap:6px;align-items:center;border:1px solid var(--line);background:none;border-radius:999px;padding:4px 12px 4px 5px;min-height:36px;cursor:pointer;font-size:13.5px;color:var(--fg)}
.gr-passi i{font-style:normal;display:grid;place-items:center;width:24px;height:24px;border-radius:50%;background:var(--line);font-size:12px;font-weight:700}
.gr-passi .fatto i{background:var(--ok);color:#fff}
.gr-passi button[aria-pressed=true]{border:2px solid var(--fg)}
.gr-passi em{font-style:normal;color:var(--bad);font-size:12px;font-weight:700}
.gr-p{display:grid;grid-template-columns:minmax(0,1fr) auto auto;gap:10px;align-items:center;padding:6px 12px;border-top:1px solid var(--line);font-size:14px}
.gr-p small{color:var(--muted)}
.gr-p .st{font-size:12.5px;font-weight:700}.gr-p .y{color:var(--warn)}.gr-p .o{color:var(--warn)}.gr-p .ok{color:var(--ok)}
.gr-p button,.gr-fine button{border:0;background:var(--teal);color:#fff;border-radius:9px;min-height:34px;padding:0 12px;font-weight:700;cursor:pointer}
.gr-p button.sec,.gr-fine button.sec{background:none;color:var(--fg);border:1px solid var(--line)}
.gr-fine{display:flex;justify-content:space-between;gap:10px;align-items:center;padding:9px 12px;border-top:1px solid var(--line);font-size:14px;flex-wrap:wrap}
.gr-avv{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px;margin:0 0 10px}
.gr-avv button{border:0;border-radius:12px;padding:8px 12px;text-align:left;cursor:pointer;min-height:52px}
.gr-avv b{display:block;font-size:20px;line-height:1.1}.gr-avv span{font-size:12.5px}
.gr-avv .r{background:var(--bad-soft);color:var(--bad)}.gr-avv .o{background:var(--warn-soft);color:var(--warn)}.gr-avv .y{background:var(--sunken);color:var(--fg)}
.gr-avv button[aria-pressed=true]{outline:2px solid currentColor;outline-offset:-2px}
.gr-lista div{padding:7px 12px;border-top:1px solid var(--line);font-size:13.5px}
.gr-sede{background:var(--surface);border:1px solid var(--line);border-radius:14px;margin:0 0 12px;overflow:hidden}
.gr-sede h3{margin:0;padding:9px 12px;font-size:16px;color:#fff}
.gr-sede h3 small{font-weight:400;opacity:.9;font-size:13px}
.gr-scroll{overflow-x:auto}
table.gr{border-collapse:collapse;width:100%;font-size:12.5px}
.gr th,.gr td{border:1px solid var(--line);padding:0;text-align:center;height:30px}
.gr thead th{font-weight:700;background:var(--sunken);padding:3px 4px;white-space:nowrap}
.gr .fx{position:sticky;left:0;z-index:1;background:var(--surface);text-align:left;padding:0 8px;font-weight:700;white-space:nowrap;min-width:86px}
.gr .fx small{display:block;font-weight:400;color:var(--muted);font-size:11px}
.gr .gs{border-left:2px solid var(--fg)}
.gr .rr td{border-top:2px solid var(--line)}
.gr-c{display:block;width:100%;min-height:30px;border:0;background:none;cursor:pointer;padding:3px 4px;line-height:1.15;min-width:76px;color:var(--fg);font:inherit}
.gr-c:hover{background:var(--sunken)}
.gr-c .n{font-weight:700}.gr-c.aso .n{font-weight:500}
.gr-c small{display:block;color:var(--muted);font-size:10.5px}
.gr-c.off{opacity:.35}.gr-c.r{background:var(--bad-soft)}.gr-c.o{background:var(--warn-soft)}.gr-c.sost{background:var(--info-soft)}
.gr-c.vuota::after{content:"+";color:var(--line);font-size:15px}
.gr-ex{display:flex;flex-wrap:wrap}.gr-ex .gr-c{flex:1 1 90px;width:auto}.gr-ex .gr-c.vuota{flex:0 0 34px;min-width:34px}
.gr-tab{width:100%;border-collapse:collapse;font-size:13.5px}
.gr-tab th,.gr-tab td{padding:6px 10px;border-top:1px solid var(--line);text-align:left}
.gr-tab th{color:var(--muted);font-weight:600;font-size:12.5px}
.gr-dlg{border:0;border-radius:18px;padding:0;width:min(500px,calc(100vw - 20px));background:var(--surface);color:var(--fg)}
.gr-dlg::backdrop{background:rgba(0,0,0,.45)}
.gr-f{padding:16px;display:grid;gap:11px}
.gr-f h3{margin:0;font-size:19px}
.gr-f .dove{color:var(--muted);font-size:13.5px;margin:-6px 0 0}
.gr-f label{display:grid;gap:4px;font-size:13px;color:var(--muted)}
.gr-f input,.gr-f select{font-size:16px;min-height:42px;border:1px solid var(--line);border-radius:10px;padding:6px 10px;background:var(--bg);color:var(--fg)}
.gr-due{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:10px}
.gr-ws{display:flex;gap:6px;flex-wrap:wrap}
.gr-c.vuota.piccola{min-height:22px;opacity:.7}
.gr-i{display:inline-flex;align-items:center;justify-content:center;width:15px;height:15px;border-radius:50%;background:#64748b;color:#fff;font:italic 700 10px Georgia,serif;vertical-align:1px}
.gr-sug{display:flex;flex-direction:column;border:1px solid var(--line);border-radius:10px;max-height:240px;overflow:auto;margin-top:-4px}
.gr-sug button{text-align:left;padding:9px 12px;border:0;border-bottom:1px solid var(--line);background:none;cursor:pointer;font-size:14px;color:var(--fg)}
.gr-sug button:last-child{border-bottom:0}.gr-sug small{color:var(--muted)}.gr-sug p{margin:8px 12px}
.gr-multi{max-height:220px;overflow:auto;border:1px solid var(--line);border-radius:10px;padding:4px 8px}
.gr-multi label{display:flex;align-items:center;gap:8px;padding:6px 0;font-size:14px;border-bottom:1px solid var(--line)}
.gr-multi label:last-child{border-bottom:0}.gr-multi label[hidden]{display:none}.gr-multi small{color:var(--muted)}
.gr-ws button{min-width:46px;min-height:38px;border:1px solid var(--line);border-radius:10px;background:none;cursor:pointer;font-weight:700;color:var(--fg)}
.gr-ws button[aria-pressed=true]{background:var(--fg);color:var(--surface)}
.gr-fs{display:flex;gap:6px;flex-wrap:wrap}
.gr-fs button{border:1px solid var(--line);border-radius:999px;background:none;min-height:34px;padding:0 12px;cursor:pointer;font-size:13.5px;color:var(--fg)}
.gr-ban{margin:0;background:var(--bad);color:#fff;border-radius:10px;padding:10px 12px;font-weight:700;font-size:14px}
.gr-nota{font-size:12.5px;color:var(--muted);margin:0}
.gr-sos{border-top:1px solid var(--line);padding-top:10px}
.gr-sos h4{margin:0 0 6px;font-size:15px}
.gr-sos button{display:flex;justify-content:space-between;gap:8px;width:100%;border:1px solid var(--line);border-radius:10px;background:none;padding:8px 10px;margin:0 0 6px;cursor:pointer;text-align:left;min-height:44px;color:var(--fg)}
.gr-btns{display:flex;gap:8px;justify-content:flex-end;flex-wrap:wrap}
.gr-btns button{min-height:44px;border-radius:10px;padding:0 16px;border:1px solid var(--line);background:none;cursor:pointer;font-weight:700;color:var(--fg)}
.gr-btns .ok{background:var(--fg);color:var(--surface);border-color:var(--fg)}
.gr-btns .ko{color:var(--bad);margin-right:auto}
.gr-mia .gg{display:grid;grid-template-columns:88px minmax(0,1fr);border-top:1px solid var(--line);padding:8px 12px;gap:8px;font-size:14px}
.gr-mia .gg small{color:var(--muted)}
@media(max-width:560px){.gr-avv b{font-size:17px}.gr-avv span{font-size:11.5px}}`;
    document.head.appendChild(st);
  }

  // planning: «base» = quello di partenza; RAW.piani = copie con «adottato dal». G.turni = il planning che si sta guardando
  function applica(r) {
    RAW = r; if (pianoSel !== 'base' && !(r.piani || []).some(p => p.id === pianoSel)) pianoSel = 'base';
    G = { turni: pianoSel === 'base' ? r.turni : r.piani.find(p => p.id === pianoSel).turni, sost: r.sost };
    return G;
  }
  const pianoPerData = k => (RAW.piani || []).filter(p => p.adottato && p.dal && p.dal <= k).sort((a, b) => b.dal.localeCompare(a.dal))[0]?.id || 'base';
  const fmtD = k => new Date(k + 'T12:00:00').toLocaleDateString('it-IT', { day: 'numeric', month: 'short', year: 'numeric' });
  const qPiano = () => pianoSel === 'base' ? '' : '?piano=' + encodeURIComponent(pianoSel);
  function barraPiani() {
    const P = RAW.piani || [], oggiK = iso(new Date()), vig = pianoPerData(oggiK);
    const eti = p => p.adottato ? (p.dal <= oggiK ? 'In vigore dal ' : 'Dal ') + fmtD(p.dal) : 'Bozza' + (p.nome ? ' · ' + p.nome : '');
    let h = `<div class="gr-piani"><span class="tit">Planning</span><button type="button" data-piano="base" aria-pressed="${pianoSel === 'base'}">${vig === 'base' ? 'In vigore' : 'Precedente'} · dal ${E(fmtD(DAL))}</button>`
      + P.slice().sort((a, b) => (a.dal || '9999').localeCompare(b.dal || '9999')).map(p => `<button type="button" data-piano="${E(p.id)}" aria-pressed="${pianoSel === p.id}" class="${p.adottato ? '' : 'bozza'}">${E(eti(p))}</button>`).join('')
      + `<button type="button" class="nuovo" data-gr="nuovopiano">+ Nuovo planning (copia di questo)</button></div>`;
    const S = P.find(p => p.id === pianoSel);
    if (S) {
      const inVig = S.adottato && S.dal <= oggiK, dom = (() => { const x = new Date(); x.setDate(x.getDate() + 1); return iso(x); })();
      h += `<div class="gr-piano-sel ${S.adottato ? '' : 'bozza'}">${inVig ? `<span>In vigore dal <b>${E(fmtD(S.dal))}</b>. Le modifiche valgono da domani.</span>`
        : `<span>${S.adottato ? 'Adottato dal' : 'Bozza: non è ancora usato. Adottalo dal'}</span><input type="date" data-x="pdal" min="${dom}" value="${E(S.dal || '')}">
          <button type="button" data-gr="adotta">${S.adottato ? 'Cambia data' : 'Adotta'}</button>${S.adottato ? '<button type="button" class="sec" data-gr="bozza">Torna bozza</button>' : ''}<button type="button" class="ko" data-gr="delpiano">Elimina</button>`}
        <span class="nota">Fino al giorno prima restano i turni del planning precedente.</span></div>`;
    }
    return h;
  }
  async function carica() {
    // fuori = senza Scheda personale: nella guida e negli avvisi «senza turno» compaiono solo i medici
    const d = await api('GET', '/api/sp/admin/griglia');
    SEDI = d.sedi; TUTTI = d.persone; STAFF = TUTTI.filter(p => p.figura && (!p.fuori || ['Medico', 'Igienista'].includes(p.figura))); FASCE = d.fasce; DAL = d.dal; SETT = d.settimane || {}; applica(d); presoIl = Date.now();
    return G;
  }

  // ---------- amministratore ----------
  async function admin(el) {
    stile(); box = el;
    el.innerHTML = '<p class="muted">Carico i turni…</p>'; try { await carica(); } catch (e) { el.innerHTML = `<div class="card">${E(e.message)}</div>`; return; }
    if (!document.body.contains(el)) return;
    disegna();
  }
  function disegna() {
    if (!box || !document.body.contains(box)) return;
    // con una sola sede scelta: avvisi (sovrapposizioni, monte ore, senza turno) solo delle persone di quella sede
    // (sede nell'anagrafica, per i medici dagli studi Nuovalab, oppure almeno un turno lì nella settimana tipo)
    const diSede = id => sedeSel === 'tutte' || (persona(id)?.sedi || []).includes(sedeSel) || G.turni.some(t => t.chi === id && t.sede === sedeSel);
    const L = effettivi(), A = avvisi(L).filter(a => a.k === 'r' ? a.ids.some(i => L.find(t => t.id === i)?.sede === sedeSel) || sedeSel === 'tutte' : diSede(a.chi)), cls = {};
    A.forEach(a => a.ids.forEach(id => { if (!cls[id] || a.k === 'r') cls[id] = a.k; }));
    const GG = giorni(), d1 = dataDi(GG[0]), dU = dataDi(GG[GG.length - 1]);
    let h = `<div class="gr-barra"><div class="gr-sett"><button type="button" data-gr="prev" aria-label="Settimana prima">‹</button><b>${d1.getDate()} ${d1.toLocaleDateString('it-IT', { month: 'short' })} – ${dU.getDate()} ${dU.toLocaleDateString('it-IT', { month: 'short' })}</b><button type="button" data-gr="next" aria-label="Settimana dopo">›</button></div>
      <button type="button" class="gr-scarica" data-gr="pdf" title="Pagina orizzontale da stampare o salvare in PDF">⤓ Scarica ${sedeSel === 'tutte' ? 'tutte le sedi' : E(sedeNome(sedeSel))}</button>
      <b class="gr-num">${SETT[iso(lun)] ? 'Settimana ' + wLab(SETT[iso(lun)]) : '<span style="color:#b45309">Settimana senza numero nel Calendario eventi</span>'}</b>
      <span style="color:var(--muted);font-size:13px">«1-3» = settimane 1 e 3 del Calendario eventi. Dal ${E(new Date(DAL + 'T12:00:00').toLocaleDateString('it-IT', { day: 'numeric', month: 'long' }))} i turni dei giorni (timbrature, presenze, ore) li scrive l'app da qui.</span></div>`;
    h += barraPiani();
    if (!SEDI.length) return box.innerHTML = h + '<div class="card">Non ci sono sedi: aggiungile in Gestione accessi (con il numero di riuniti).</div>';
    h += guida(L);
    const n = k => A.filter(a => a.k === k).length;
    h += `<div class="gr-avv">${[['r', 'sovrapposizioni'], ['o', 'monte ore'], ['y', 'senza turno']].map(([k, t]) => `<button type="button" class="${k}" data-avv="${k}" aria-pressed="${filtroAvv === k}"><b>${n(k)}</b><span>${t}</span></button>`).join('')}</div>`;
    if (filtroAvv) { const F = A.filter(a => a.k === filtroAvv); h += `<div class="gr-box gr-lista">${F.length ? F.map(a => `<div>${E(a.txt)}</div>`).join('') : '<div>Nessun avviso.</div>'}</div>`; }
    h += `<div class="gr-chips">${[['tutte', 'Tutte'], ...SEDI.map(s => [s.id, s.nome])].map(([id, t]) => `<button type="button" data-sede="${E(id)}" aria-pressed="${sedeSel === id}">${E(t)}</button>`).join('')}</div>`;
    SEDI.forEach((S, i) => { if (sedeSel === 'tutte' || sedeSel === S.id) h += tabSede(S, i, L, cls, GG); });
    h += daSistemare(L, A) + mediciMese(diSede);
    box.innerHTML = h;
  }
  function cella(t, cls, slot, piccola) {
    if (!t) return `<button type="button" class="gr-c vuota${piccola ? ' piccola' : ''}" data-slot="${E(slot)}" aria-label="Aggiungi turno"${piccola ? ' title="Aggiungi un\'altra persona"' : ''}></button>`;
    const e = persona(t.chi), gr = rigaDi(t);
    return `<button type="button" class="gr-c ${gr === 'ASO' ? 'aso' : ''} ${cls[t.id] || ''} ${t.sostDi ? 'sost' : ''} ${t.off ? 'off' : ''}" data-id="${E(t.id)}" title="${E(nomeIntero(t.chi))} ${t.da}–${t.a}">
      <span class="n">${E(nome(t.chi))}</span>${esterno(t.chi) ? ' <i class="gr-i" title="Non presente in app">i</i>' : ''}${(t.ws || []).length ? ` <small style="display:inline">${wsTxt(t.ws)}</small>` : ''}${gr === 'ALTRO' && t.fascia === 'X' && e?.figura ? `<small>${E(etichetta(e.figura))}</small>` : ''}
      <small>${t.da}–${t.a}</small>${t.sostDi ? `<small>al posto di ${E(nome(t.sostDi))}</small>` : ''}</button>`;
  }
  function tabSede(S, si, L, cls, GG) {
    const R = Math.max(1, S.riuniti || 1), F = fasce(), eff = new Map(L.map(t => [t.id, t]));
    const vedi = t => attivo(t) ? eff.get(t.id) : { ...t, off: true };
    const clin = (g, r, fascia, gr) => G.turni.filter(t => t.sede === S.id && t.g === g && t.r === r && t.fascia !== 'X' && rigaDi(t) === gr
      && (t.fascia === fascia || (fascia === 'P' && t.fascia === 'M' && hm(t.a) > hm(F.P[0])))).map(vedi);
    let h = `<section class="gr-sede"><h3 style="background:${COL[si % COL.length]}">${E(S.nome)} <small>${R} ${R === 1 ? 'riunito' : 'riuniti'}</small></h3><div class="gr-scroll"><table class="gr"><thead><tr><th class="fx"></th>`
      + GG.map(g => `<th class="gs" colspan="${R}">${GN[g]} ${dataDi(g).getDate()}</th>`).join('') + '</tr><tr><th class="fx"></th>'
      + GG.map(() => Array.from({ length: R }, (_, r) => `<th class="${r === 0 ? 'gs' : ''}">${E((S.riunitiNomi || [])[r] || 'Riunito ' + (r + 1))}</th>`).join('')).join('') + '</tr></thead><tbody>';
    for (const [fascia, gr, lab] of [['M', 'MED', 'Mattina'], ['M', 'ASO', 'ASO'], ['P', 'MED', 'Pomeriggio'], ['P', 'ASO', 'ASO']]) {
      h += `<tr class="${gr === 'MED' && fascia === 'P' ? 'rr' : ''}"><td class="fx">${lab}<small>${gr === 'MED' ? F[fascia].join('–') : ''}</small></td>`;
      for (const g of GG) for (let r = 0; r < R; r++) { const T = clin(g, r, fascia, gr); h += `<td class="${r === 0 ? 'gs' : ''}">${T.map(t => cella(t, cls)).join('')}${cella(null, cls, [S.id, g, r, fascia, gr].join('|'), T.length > 0)}</td>`; }
      h += '</tr>';
    }
    for (const [gr, lab] of [['REC', 'REC'], ['RAP', 'RAP'], ['RUL', 'RUL'], ['ALTRO', 'Altro']]) {
      h += `<tr class="${gr === 'REC' ? 'rr' : ''}"><td class="fx">${lab}</td>`;
      for (const g of GG) {
        const T = G.turni.filter(t => t.sede === S.id && t.g === g && t.fascia === 'X' && rigaDi(t) === gr).map(vedi);
        h += `<td class="gs" colspan="${R}"><div class="gr-ex">${T.map(t => cella(t, cls)).join('')}${cella(null, cls, [S.id, g, 0, 'X', gr].join('|'))}</div></td>`;
      }
      h += '</tr>';
    }
    return h + '</tbody></table></div></section>';
  }
  // ---------- riepilogo: medici nel mese (quello della settimana mostrata) ----------
  function mediciMese(diSede) {
    const d0 = dataDi(giorni()[0]), y = d0.getFullYear(), m = d0.getMonth(), n = new Date(y, m + 1, 0).getDate();
    const mese = d0.toLocaleDateString('it-IT', { month: 'long', year: 'numeric' });
    const M = TUTTI.filter(e => e.figura === 'Medico' && diSede(e.id)), giorniDi = new Map(M.map(e => [e.id, { gg: new Set(), sedi: new Set() }]));
    for (let i = 1; i <= n; i++) {
      for (const t of turniDel(new Date(y, m, i))) { const x = giorniDi.get(t.chi); if (x && (sedeSel === 'tutte' || t.sede === sedeSel)) { x.gg.add(i); x.sedi.add(t.sede); } }
    }
    const ord = (a, b) => nomeIntero(a.id).localeCompare(nomeIntero(b.id), 'it');
    const no = M.filter(e => !giorniDi.get(e.id).gg.size).sort(ord), si = M.filter(e => giorniDi.get(e.id).gg.size).sort((a, b) => giorniDi.get(b.id).gg.size - giorniDi.get(a.id).gg.size || ord(a, b));
    return `<div class="gr-box gr-mese"><h3>Medici a ${E(mese)}${sedeSel === 'tutte' ? '' : ' · ' + E(sedeNome(sedeSel))} <small>${si.length} in turno · ${no.length} mai in turno</small></h3>
      <div class="gr-mese-no"><span class="tit">Mai in turno nel mese</span>${no.length ? no.map(e => `<span class="ch">${E(nomeIntero(e.id))}</span>`).join('') : '<span class="ok">Nessuno: tutti i medici hanno almeno un turno ✓</span>'}</div>
      ${si.length ? `<details><summary>In turno nel mese (${si.length})</summary><div class="gr-scroll"><table class="gr-tab"><thead><tr><th>Medico</th><th>Giorni</th><th>Sedi</th></tr></thead><tbody>${si.map(e => { const x = giorniDi.get(e.id);
        return `<tr><td>${E(nomeIntero(e.id))}</td><td><b>${x.gg.size}</b> <small style="color:var(--muted)">${[...x.gg].sort((a, b) => a - b).join(', ')}</small></td><td>${[...x.sedi].map(sedeNome).map(E).join(', ')}</td></tr>`; }).join('')}</tbody></table></div></details>` : ''}
      <p class="gr-nota" style="padding:4px 12px 10px">Dalla settimana tipo, con i numeri di settimana del Calendario eventi e le sostituzioni.</p></div>`;
  }

  // ---------- scarica: una pagina orizzontale per sede (si stampa o si salva in PDF) ----------
  function scarica(w) {
    const GG = giorni(), d1 = dataDi(GG[0]), dU = dataDi(GG[GG.length - 1]), F = fasce();
    const per = { day: 'numeric', month: 'long', year: 'numeric' };
    const sett = SETT[iso(lun)] ? 'Settimana ' + wLab(SETT[iso(lun)]) : '';
    const L = effettivi(), cel = T => T.map(t => `<div class="p${t.sostDi ? ' s' : ''}"><b>${E(nome(t.chi))}${esterno(t.chi) ? ' ⓘ' : ''}</b><span>${t.da}–${t.a}${t.sostDi ? ' · al posto di ' + E(nome(t.sostDi)) : ''}</span></div>`).join('');
    const pagina = (S, si) => {
      const R = Math.max(1, S.riuniti || 1);
      const clin = (g, r, fascia, gr) => L.filter(t => t.sede === S.id && t.g === g && t.r === r && t.fascia !== 'X' && rigaDi(t) === gr && (t.fascia === fascia || (fascia === 'P' && t.fascia === 'M' && hm(t.a) > hm(F.P[0]))));
      const ex = (g, gr) => L.filter(t => t.sede === S.id && t.g === g && t.fascia === 'X' && rigaDi(t) === gr);
      let h = `<section><header><span class="bar" style="background:${COL[si % COL.length]}"></span><h1>${E(S.nome)}</h1><span class="sub">${[sett, d1.toLocaleDateString('it-IT', { day: 'numeric', month: 'long' }) + ' – ' + dU.toLocaleDateString('it-IT', per)].filter(Boolean).map(E).join(' · ')}</span></header>
        <table><colgroup><col class="c0">${GG.map(() => Array.from({ length: R }, () => '<col>').join('')).join('')}</colgroup><thead><tr><th></th>${GG.map(g => `<th class="gs" colspan="${R}">${GN[g]} ${dataDi(g).getDate()}</th>`).join('')}</tr>
        ${R > 1 ? `<tr class="rn"><th></th>${GG.map(() => Array.from({ length: R }, (_, r) => `<th class="${r ? '' : 'gs'}">${E((S.riunitiNomi || [])[r] || 'Riunito ' + (r + 1))}</th>`).join('')).join('')}</tr>` : ''}</thead><tbody>`;
      for (const [fascia, gr, lab] of [['M', 'MED', 'Mattina'], ['M', 'ASO', 'ASO'], ['P', 'MED', 'Pomeriggio'], ['P', 'ASO', 'ASO']])
        h += `<tr class="${gr === 'ASO' ? 'aso' : 'med'}${gr === 'MED' && fascia === 'P' ? ' rr' : ''}"><th>${lab}${gr === 'MED' ? `<small>${F[fascia].join('–')}</small>` : ''}</th>${GG.map(g => Array.from({ length: R }, (_, r) => `<td class="${r ? '' : 'gs'}">${cel(clin(g, r, fascia, gr))}</td>`).join('')).join('')}</tr>`;
      for (const [gr, lab] of [['REC', 'REC'], ['RAP', 'RAP'], ['RUL', 'RUL'], ['ALTRO', 'Altro']]) {
        if (!GG.some(g => ex(g, gr).length)) continue; // riga vuota: non si stampa
        h += `<tr class="ex${gr === 'REC' ? ' rr' : ''}"><th>${lab}</th>${GG.map(g => `<td class="gs" colspan="${R}"><div class="exl">${cel(ex(g, gr))}</div></td>`).join('')}</tr>`;
      }
      return h + `</tbody></table><footer>To Smile · Turni di lavoro · stampato il ${E(new Date().toLocaleDateString('it-IT', per))}</footer></section>`;
    };
    const sedi = SEDI.map((S, i) => [S, i]).filter(([S]) => sedeSel === 'tutte' || S.id === sedeSel);
    const titolo = `Turni ${sedeSel === 'tutte' ? 'tutte le sedi' : sedeNome(sedeSel)} ${iso(d1)}`;
    w.document.open();
    w.document.write(`<!doctype html><html lang="it"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${E(titolo)}</title><style>
@page{size:A4 landscape;margin:9mm}
*{box-sizing:border-box}body{margin:0;font:11px/1.3 -apple-system,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;color:#1f2937;-webkit-print-color-adjust:exact;print-color-adjust:exact}
section{page-break-after:always;break-after:page;padding:2px}section:last-child{page-break-after:auto;break-after:auto}
header{display:flex;align-items:center;gap:10px;margin:0 0 8px}header .bar{width:6px;height:26px;border-radius:3px}
h1{font-size:20px;margin:0;letter-spacing:-.2px}.sub{color:#6b7280;font-size:12.5px}
table{width:100%;border-collapse:collapse;table-layout:fixed}col.c0{width:80px}
th,td{border:1px solid #e5e7eb;padding:5px 5px;vertical-align:top}
thead th{background:#f3f4f6;font-size:12px;font-weight:700;text-align:center}thead tr.rn th{font-weight:600;font-size:10px;color:#4b5563;background:#f9fafb}
tbody th{background:#f9fafb;text-align:left;font-size:11.5px;font-weight:700}tbody th small{display:block;font-weight:400;color:#6b7280;font-size:9.5px}
.gs{border-left:2px solid #6b7280}tr.rr>*{border-top:2px solid #9ca3af}tr.aso td{background:#fffaf0}
.p{margin:0 0 3px}.p:last-child{margin:0}.p b{display:block;font-size:12px;overflow-wrap:anywhere}.p span{color:#6b7280;font-size:10px}.p.s b{color:#b45309}
.exl{display:flex;flex-wrap:wrap;gap:2px 10px}
footer{margin-top:6px;color:#9ca3af;font-size:8.5px;text-align:right}
.barra{position:sticky;top:0;background:#fff;padding:10px;border-bottom:1px solid #e5e7eb;display:flex;gap:10px;align-items:center;font-size:13px;z-index:1}
.barra button{font:inherit;padding:7px 14px;border-radius:8px;border:0;background:#0f766e;color:#fff;font-weight:600;cursor:pointer}
main{padding:10px}@media print{.barra{display:none}main{padding:0}}
</style></head><body><div class="barra"><button onclick="print()">Stampa / Salva PDF</button><span>Nella finestra di stampa scegli «Salva come PDF».</span></div><main>${sedi.map(([S, i]) => pagina(S, i)).join('')}</main></body></html>`);
    w.document.close();
    setTimeout(() => { try { w.focus(); w.print(); } catch (e) {} }, 400);
  }

  function statoPers(id, ore) { const h = ore[id] || 0, m = monte(id); if (!h) return ['y', 'da inserire']; if (m && h < m - 0.4) return ['o', `${fmtH(h)} su ${m} h`]; return ['ok', fmtH(h) + (m ? ` su ${m} h` : '')]; }
  function guida(L) {
    const ore = oreMedie(), conta = k => STAFF.filter(e => gruppo(e.figura) === k && statoPers(e.id, ore)[0] !== 'ok').length;
    const [k, l] = PASSI[passo];
    const P = STAFF.filter(e => gruppo(e.figura) === k).map(e => ({ e, st: statoPers(e.id, ore) })).sort((a, b) => (a.st[0] === 'ok') - (b.st[0] === 'ok') || nomeIntero(a.e.id).localeCompare(nomeIntero(b.e.id), 'it'));
    const da = P.filter(x => x.st[0] !== 'ok'), vis = mostraOk ? P : da;
    return `<div class="gr-box"><h3>Inserimento guidato <small>prima i medici, poi ASO, REC, RAP, RUL e le altre figure</small></h3>
      <div class="gr-passi">${PASSI.map(([kk, ll], i) => { const c = conta(kk); return `<button type="button" data-passo="${i}" aria-pressed="${i === passo}" class="${c ? '' : 'fatto'}"><i>${c ? i + 1 : '✓'}</i><b>${ll}</b>${c ? `<em>${c} da fare</em>` : ''}</button>`; }).join('')}</div>
      ${vis.map(x => `<div class="gr-p"><span>${E(nomeIntero(x.e.id))} <small>· ${E(etichetta(x.e.figura))}</small></span><span class="st ${x.st[0]}">${x.st[1]}</span><button type="button" class="${x.st[0] === 'ok' ? 'sec' : ''}" data-ins="${E(x.e.id)}">${x.st[0] === 'ok' ? 'Aggiungi' : 'Inserisci'}</button></div>`).join('')}
      <div class="gr-fine"><span>${da.length ? `${l}: mancano ancora <b>${da.length}</b>` : `${l}: tutti inseriti ✓`}</span>
      <span style="display:flex;gap:8px;flex-wrap:wrap">${P.length - da.length ? `<button type="button" class="sec" data-gr="ok">${mostraOk ? 'Nascondi' : 'Mostra'} i già inseriti (${P.length - da.length})</button>` : ''}${passo < PASSI.length - 1 ? `<button type="button" data-gr="avanti">Avanti: ${PASSI[passo + 1][1]} →</button>` : ''}</span></div></div>`;
  }
  function daSistemare(L, A) {
    const ore = oreMedie(), chi = [...new Set(A.map(a => a.chi))];
    if (!chi.length) return '<div class="gr-box"><h3>Da sistemare questa settimana</h3><p style="padding:0 12px 10px;margin:0">Tutti a posto ✓</p></div>';
    return `<div class="gr-box"><h3>Da sistemare questa settimana</h3><div class="gr-scroll"><table class="gr-tab"><thead><tr><th>Persona</th><th>Figura</th><th>Ore (media)</th><th>Monte ore</th><th>Cosa</th></tr></thead><tbody>`
      + chi.sort((a, b) => nomeIntero(a).localeCompare(nomeIntero(b), 'it')).map(id => { const a = A.find(x => x.chi === id && x.k === 'r') || A.find(x => x.chi === id), m = monte(id);
        return `<tr><td>${E(nomeIntero(id))}</td><td>${E(etichetta(persona(id)?.figura))}</td><td>${fmtH(ore[id] || 0)}</td><td>${m ? m + ' h' : '—'}</td><td style="color:var(--${a.k === 'r' ? 'bad' : 'warn'});font-weight:700">${a.k === 'r' ? 'Sovrapposizione' : a.k === 'y' ? 'Senza turno' : (ore[id] || 0) < m ? 'Sotto monte ore' : 'Sopra monte ore'}</td></tr>`; }).join('')
      + '</tbody></table></div><p class="gr-nota" style="padding:6px 12px 10px">Monte ore = ore settimanali del contratto (Persone e contratti), confrontate con la media delle settimane 1–4: le settimane in cui si fa di più compensano quelle in cui si fa di meno. Le giornate oltre 6 ore contano un\'ora di pausa.</p></div>';
  }

  // ---------- finestre ----------
  function dialog(html) {
    let d = document.getElementById('grDlg');
    if (!d) { d = document.createElement('dialog'); d.id = 'grDlg'; d.className = 'gr-dlg'; document.body.appendChild(d); }
    d.innerHTML = `<form class="gr-f" method="dialog">${html}</form>`;
    if (!d.open) d.showModal();
    return d;
  }
  const banner = (d, t) => { const b = d.querySelector('.gr-ban'); b.textContent = t ? (t.startsWith('Non puoi') ? t : 'Non puoi salvare: ' + t) : ''; b.hidden = !t; };
  function wsHtml(sel) { return `<div><span style="font-size:13px;color:var(--muted)">Settimane del Calendario eventi (nessuna = tutte)</span><div class="gr-ws">${[1, 2, 3, 4, 5].map(w => `<button type="button" data-w="${w}" aria-pressed="${sel.includes(w)}">${wLab(w)}</button>`).join('')}</div></div>`; }
  function oraHtml(da, a) { const F = fasce(); return `<div class="gr-fs">${[['Standard', STD], ['Mattina', F.M], ['Pomeriggio', F.P]].map(([l, v]) => `<button type="button" data-f="${v.join('|')}">${l} ${v[0]}–${v[1]}</button>`).join('')}</div>
    <div class="gr-due"><label>Dalle<input name="da" type="time" step="900" value="${da}"></label><label>Alle<input name="a" type="time" step="900" value="${a}"></label></div>`; }
  function legaComuni(d, ws) {
    d.querySelectorAll('[data-w]').forEach(b => b.onclick = () => { const w = +b.dataset.w; const i = ws.indexOf(w); i >= 0 ? ws.splice(i, 1) : ws.push(w); ws.sort(); b.setAttribute('aria-pressed', ws.includes(w)); });
    d.querySelectorAll('[data-f]').forEach(b => b.onclick = () => { const [x, y] = b.dataset.f.split('|'); d.querySelector('[name=da]').value = x; d.querySelector('[name=a]').value = y; });
    d.querySelector('[data-x=ann]').onclick = () => d.close();
  }
  async function salva(corpo) { applica(await api('POST', '/api/sp/admin/griglia/turno', { ...corpo, piano: pianoSel })); disegna(); }
  function apriTurno(t, slot) {
    const [sid, g0, r0, fascia0, gr0] = t ? [t.sede, t.g, t.r, t.fascia, rigaDi(t)] : slot.split('|');
    const g = +g0, r = +r0, fascia = fascia0, gr = gr0;
    // nuovo turno in un posto già occupato solo in alcune settimane: di partenza le settimane libere
    const occ0 = !t && fascia !== 'X' ? G.turni.filter(x => x.sede === sid && x.g === g && x.r === r && x.fascia !== 'X' && rigaDi(x) === gr && (x.fascia === fascia || (fascia === 'P' && x.fascia === 'M' && hm(x.a) > hm(fasce().P[0])))) : [];
    const ws = t ? [...(t.ws || [])] : occ0.length ? [1, 2, 3, 4, 5].filter(w => !occ0.some(x => !(x.ws || []).length || x.ws.includes(w))) : [];
    const S = SEDI.find(s => s.id === sid), P = (gr === 'ALTRO' ? TUTTI : STAFF.filter(e => gruppo(e.figura) === gr)).sort((a, b) => nomeIntero(a.id).localeCompare(nomeIntero(b.id), 'it'));
    const data = dataDi(g), eff = t && effettivi().find(x => x.id === t.id);
    // REC, RAP, RUL e Altro girano poco: un nuovo turno vale per tutti i giorni della settimana (si possono togliere);
    // cambiando o togliendo un turno, di partenza vale anche per gli stessi turni degli altri giorni
    const X = fascia === 'X', uguali = t ? G.turni.filter(x => x.fascia === 'X' && rigaDi(x) === rigaDi(t) && x.sede === t.sede && x.chi === t.chi && x.da === t.da && x.a === t.a && wsTxt(x.ws || []) === wsTxt(t.ws || [])) : [];
    const multi = !t && gr === 'ALTRO';
    const gg = X ? (t ? uguali.map(x => x.g) : giorniSede(S).length ? giorniSede(S) : [g]).sort() : [g];
    let sos = '';
    if (t && eff && iso(data) > iso(new Date()) && pianoPerData(iso(data)) === pianoSel) {
      const L = effettivi(), ore = oreSett(L), libero = id => !L.some(x => x.chi === id && x.g === g && hm(x.da) < hm(t.a) && hm(t.da) < hm(x.a));
      const C = P.filter(e => e.id !== eff.chi && libero(e.id)).map(e => ({ e, res: monte(e.id) ? monte(e.id) - (ore[e.id] || 0) : null })).sort((a, b) => (b.res ?? -999) - (a.res ?? -999)).slice(0, 6);
      sos = `<div class="gr-sos"><h4>Sostituisci solo ${GN[g].toLowerCase()} ${data.getDate()}</h4>${eff.sostDi ? `<p class="gr-nota">Oggi c'è ${E(nomeIntero(eff.chi))} al posto di ${E(nomeIntero(t.chi))}. <a href="#" data-x="nosost">Togli la sostituzione</a></p>` : ''}`
        + (C.length ? C.map(c => `<button type="button" data-sos="${E(c.e.id)}"><span>${E(nomeIntero(c.e.id))}</span><small>${c.res != null ? (c.res > 0 ? 'ha ancora ' + fmtH(c.res) : 'già al monte ore') : 'libero'}</small></button>`).join('') : '<p class="gr-nota">Nessuno libero in quell\'orario.</p>')
        + '<p class="gr-nota">La settimana tipo non cambia: vale solo per quel giorno.</p></div>';
    }
    const d = dialog(`<h3>${t ? 'Turno di ' + E(nomeIntero(t.chi)) : 'Nuovo turno'}</h3>
      ${t && esterno(t.chi) ? '<p class="gr-nota"><i class="gr-i">i</i> Non presente in app: non ha timbrature, presenze né monte ore.</p>' : ''}
      <p class="dove">${GN[g]} · ${E(S?.nome || '')}${fascia === 'X' ? '' : ' · riunito ' + (r + 1)} · ${E(PASSI.find(p => p[0] === gr)[1])}</p>
      ${multi ? `<div><span style="font-size:13px;color:var(--muted)">Persone (anche più di una)</span><input type="search" data-x="cerca" placeholder="Cerca…" style="width:100%;margin:4px 0">
        <div class="gr-multi">${P.map(e => `<label><input type="checkbox" value="${E(e.id)}"> ${E(nomeIntero(e.id))} <small>${E(etichetta(e.figura))}</small></label>`).join('')}</div></div>`
      : `<label>Persona<input type="search" data-x="pers" autocomplete="off" placeholder="Scrivi il nome…" value="${t ? E(nomeIntero(t.chi)) : ''}"><input type="hidden" name="chi" value="${t ? E(t.chi) : ''}"></label><div class="gr-sug" hidden></div>`}
      ${X ? `<div><span style="font-size:13px;color:var(--muted)">Giorni</span><div class="gr-ws">${[...new Set([...giorniSede(S), ...gg])].sort().map(x => `<button type="button" data-g="${x}" aria-pressed="${gg.includes(x)}">${GN[x].slice(0, 3)}</button>`).join('')}</div></div>` : ''}
      ${oraHtml(t ? t.da : STD[0], t ? t.a : STD[1])}${wsHtml(ws)}<p class="gr-ban" role="alert" hidden></p>${sos}
      <div class="gr-btns">${t ? '<button type="button" class="ko" data-x="del">Togli</button>' : ''}<button type="button" data-x="ann">Annulla</button><button class="ok" type="submit">Salva</button></div>`);
    legaComuni(d, ws);
    const f = d.querySelector('form');
    d.querySelectorAll('[data-g]').forEach(b => b.onclick = () => { const x = +b.dataset.g, i = gg.indexOf(x); i >= 0 ? gg.splice(i, 1) : gg.push(x); gg.sort(); b.setAttribute('aria-pressed', gg.includes(x)); });
    // persona: si scrive il nome e compaiono i nomi che corrispondono
    const pers = d.querySelector('[data-x=pers]'), sug = d.querySelector('.gr-sug');
    if (pers) {
      const trova = q => P.filter(e => `${nomeIntero(e.id)} ${e.nome || ''}`.toLowerCase().includes(q));
      const mostra = () => {
        const q = pers.value.trim().toLowerCase(); f.chi.value = '';
        const L = q ? trova(q) : P; const esatto = L.find(e => nomeIntero(e.id).toLowerCase() === q) || (q && L.length === 1 ? L[0] : null); if (esatto) f.chi.value = esatto.id;
        const testo = pers.value.trim().replace(/\s+/g, ' ').slice(0, 60);
        if (esterno(f.chi.value)) f.chi.value = '';
        sug.innerHTML = L.slice(0, 8).map(e => `<button type="button" data-p="${E(e.id)}">${E(nomeIntero(e.id))}${e.figura ? ` <small>${E(etichetta(e.figura))}</small>` : ''}</button>`).join('')
          + (testo.length >= 2 && !esatto ? `<button type="button" data-p="${E('ext:' + testo)}">Aggiungi «${E(testo)}» <small><i class="gr-i">i</i> non presente in app</small></button>` : '');
        sug.hidden = false;
      };
      pers.oninput = mostra; pers.onfocus = () => { if (!f.chi.value) mostra(); };
      sug.onclick = ev => { const b = ev.target.closest('[data-p]'); if (!b) return; f.chi.value = b.dataset.p; pers.value = nomeIntero(b.dataset.p); sug.hidden = true; };
      if (t && esterno(t.chi)) pers.value = nomeIntero(t.chi);
    }
    const cerca = d.querySelector('[data-x=cerca]');
    if (cerca) {
      const box = d.querySelector('.gr-multi');
      cerca.oninput = () => {
        const q = cerca.value.trim().toLowerCase(); box.querySelectorAll('label:not(.ext)').forEach(l => { l.hidden = !!q && !l.textContent.toLowerCase().includes(q); });
        box.querySelector('label.nuovo')?.remove();
        const testo = cerca.value.trim().replace(/\s+/g, ' ').slice(0, 60);
        if (testo.length >= 2 && ![...box.querySelectorAll('label:not([hidden])')].some(l => l.textContent.trim().toLowerCase().startsWith(testo.toLowerCase() + ' ') || l.textContent.trim().toLowerCase() === testo.toLowerCase()))
          box.insertAdjacentHTML('afterbegin', `<label class="nuovo"><button type="button" class="sec" data-x="ext">Aggiungi «${E(testo)}»</button> <small><i class="gr-i">i</i> non presente in app</small></label>`);
        const bt = box.querySelector('[data-x=ext]');
        if (bt) bt.onclick = () => { box.querySelector('label.nuovo').remove(); box.insertAdjacentHTML('afterbegin', `<label class="ext"><input type="checkbox" value="${E('ext:' + testo)}" checked> ${E(testo)} <small><i class="gr-i">i</i> non presente in app</small></label>`); cerca.value = ''; cerca.oninput(); };
      };
    }
    f.onsubmit = async ev => {
      ev.preventDefault();
      const chi = multi ? '' : f.chi.value, da = f.da.value, a = f.a.value;
      const tanti = multi ? [...d.querySelectorAll('.gr-multi input:checked')].map(i => i.value) : [chi];
      if (!tanti[0]) return banner(d, multi ? 'scegli almeno una persona.' : 'scegli la persona.');
      if (!gg.length) return banner(d, 'scegli almeno un giorno.');
      if (!da || !a || hm(a) <= hm(da)) return banner(d, 'controlla l\'orario.');
      if (!X) {
        const c = conflitto(chi, g, da, a, ws, t && t.id); if (c) return banner(d, c);
        try { await salva({ id: t && t.id, sede: sid, g, r, fascia: hm(da) < hm(fasce().P[0]) ? 'M' : 'P', chi, riga: esterno(chi) ? gr : undefined, da, a, ws }); d.close(); toast('Turno salvato'); }
        catch (e) { banner(d, e.message); }
        return;
      }
      // REC, RAP, RUL e Altro: lo stesso turno in tutti i giorni scelti
      const vecchi = new Map(uguali.map(x => [x.g, x.id])), rigaX = p => gr === 'ALTRO' || esterno(p) ? gr : undefined;
      for (const p of tanti) for (const x of gg) { const c = conflitto(p, x, da, a, ws, vecchi.get(x)); if (c) return banner(d, c); }
      try {
        for (const p of tanti) for (const x of gg) await salva({ id: vecchi.get(x), sede: sid, g: x, r: 0, fascia: 'X', riga: rigaX(p), chi: p, da, a, ws });
        for (const [x, id] of vecchi) if (!gg.includes(x)) { applica(await api('DELETE', '/api/sp/admin/griglia/turno/' + encodeURIComponent(id) + qPiano())); disegna(); }
        d.close(); toast((tanti.length > 1 ? `${tanti.length} persone, ` : '') + (gg.length > 1 ? `turno salvato per ${gg.length} giorni` : 'turno salvato'));
      } catch (e) { banner(d, e.message); }
    };
    const del = d.querySelector('[data-x=del]');
    // «Togli» chiede conferma: al primo tocco diventa «Conferma: togli il turno»
    if (del) del.onclick = async () => {
      if (!del.dataset.ok) { del.dataset.ok = '1'; del.textContent = 'Conferma: togli il turno'; return; }
      try {
        const via = X ? uguali.filter(x => gg.includes(x.g)).map(x => x.id) : [t.id];
        for (const id of via) applica(await api('DELETE', '/api/sp/admin/griglia/turno/' + encodeURIComponent(id) + qPiano()));
        disegna(); d.close(); toast(via.length > 1 ? `Turno tolto da ${via.length} giorni` : 'Turno tolto');
      } catch (e) { banner(d, e.message); }
    };
    d.querySelectorAll('[data-sos]').forEach(b => b.onclick = async () => { try { applica(await api('POST', '/api/sp/admin/griglia/sost', { turno: t.id, data: iso(data), chi: b.dataset.sos })); disegna(); d.close(); toast(`${nomeIntero(b.dataset.sos)} sostituisce ${nomeIntero(t.chi)} ${GN[g].toLowerCase()}`); } catch (e) { banner(d, e.message); } });
    const ns = d.querySelector('[data-x=nosost]');
    if (ns) ns.onclick = async ev => { ev.preventDefault(); try { applica(await api('POST', '/api/sp/admin/griglia/sost', { turno: t.id, data: iso(data), chi: '' })); disegna(); d.close(); toast('Sostituzione tolta'); } catch (e) { banner(d, e.message); } };
  }
  function apriInserisci(id) {
    const e = persona(id), gr = gruppo(e.figura), cl = clinico(gr), ws = [], GG = giorni();
    const sedePref = (SEDI.find(s => (e.sedi || []).includes(s.id)) || SEDI[0]).id;
    const gg = cl ? [] : giorniSede(SEDI.find(s => s.id === sedePref)); // REC, RAP, RUL e Altro: di partenza tutta la settimana
    const d = dialog(`<h3>Inserisci ${E(nomeIntero(id))}</h3><p class="dove">${E(etichetta(e.figura))}${monte(id) ? ` · monte ore ${monte(id)} h` : ''}</p>
      <div><span style="font-size:13px;color:var(--muted)">Giorni</span><div class="gr-ws">${GG.map(g => `<button type="button" data-g="${g}" aria-pressed="${gg.includes(g)}">${GN[g].slice(0, 3)}</button>`).join('')}</div></div>
      <div class="gr-due"><label>Sede<select name="sede">${SEDI.map(s => `<option value="${E(s.id)}"${s.id === sedePref ? ' selected' : ''}>${E(s.nome)}</option>`).join('')}</select></label>
      ${cl ? '<label>Riunito<select name="r"></select></label>' : '<span></span>'}</div>
      ${oraHtml(STD[0], STD[1])}${wsHtml(ws)}<p class="gr-nota" data-x="info"></p><p class="gr-ban" role="alert" hidden></p>
      <div class="gr-btns"><button type="button" data-x="ann">Annulla</button><button class="ok" type="submit">Inserisci</button></div>`);
    legaComuni(d, ws);
    const f = d.querySelector('form');
    const riun = () => { if (!cl) return; const S = SEDI.find(s => s.id === f.sede.value); f.r.innerHTML = Array.from({ length: Math.max(1, S?.riuniti || 1) }, (_, r) => `<option value="${r}">Riunito ${r + 1}</option>`).join(''); };
    const info = () => { const da = f.da.value, a = f.a.value; if (!da || !a || hm(a) <= hm(da)) return; const h = gg.length * durata({ da, a }), m = monte(id), gia = oreMedie()[id] || 0;
      d.querySelector('[data-x=info]').textContent = gg.length ? `${gg.length} giorni · ${fmtH(h)}` + (m ? ` → in media ${fmtH(gia + h * quota(ws))} a settimana su ${m} h` : '') : 'Scegli i giorni.'; };
    riun(); info();
    f.sede.onchange = () => { riun(); if (cl) return; gg.splice(0, gg.length, ...giorniSede(SEDI.find(s => s.id === f.sede.value))); d.querySelectorAll('[data-g]').forEach(b => b.setAttribute('aria-pressed', gg.includes(+b.dataset.g))); info(); }; f.da.oninput = info; f.a.oninput = info;
    d.querySelectorAll('[data-w],[data-f]').forEach(b => b.addEventListener('click', () => setTimeout(info)));
    d.querySelectorAll('[data-g]').forEach(b => b.onclick = () => { const g = +b.dataset.g, i = gg.indexOf(g); i >= 0 ? gg.splice(i, 1) : gg.push(g); gg.sort(); b.setAttribute('aria-pressed', gg.includes(g)); info(); });
    f.onsubmit = async ev => {
      ev.preventDefault();
      const da = f.da.value, a = f.a.value;
      if (!gg.length) return banner(d, 'scegli almeno un giorno.');
      if (!da || !a || hm(a) <= hm(da)) return banner(d, 'controlla l\'orario.');
      for (const g of gg) { const c = conflitto(id, g, da, a, ws); if (c) return banner(d, c); }
      try { for (const g of gg) await salva({ sede: f.sede.value, g, r: cl ? +f.r.value : 0, fascia: cl ? (hm(da) < hm(fasce().P[0]) ? 'M' : 'P') : 'X', chi: id, da, a, ws }); d.close(); toast(`${nomeIntero(id)}: inseriti ${gg.length} giorni`); }
      catch (e) { banner(d, e.message); }
    };
  }

  async function azionePiano(f) { try { await f(); disegna(); } catch (e) { toast(e.message); } }
  document.addEventListener('click', e => {
    if (!box || !box.contains(e.target)) return;
    const b = e.target.closest('button'); if (!b) return;
    if (b.dataset.gr === 'prev') { lun.setDate(lun.getDate() - 7); disegna(); }
    else if (b.dataset.gr === 'next') { lun.setDate(lun.getDate() + 7); disegna(); }
    else if (b.dataset.gr === 'avanti') { passo++; mostraOk = false; disegna(); }
    else if (b.dataset.gr === 'pdf') { const w = window.open('', '_blank'); if (!w) return toast('Il browser ha bloccato la nuova finestra: consenti i popup e riprova.'); scarica(w); }
    else if (b.dataset.piano) { pianoSel = b.dataset.piano; applica(RAW); const P = (RAW.piani || []).find(p => p.id === pianoSel); if (P && P.dal) lun = lunedi(new Date(P.dal + 'T12:00:00')); disegna(); }
    else if (b.dataset.gr === 'nuovopiano') azionePiano(async () => { const r = await api('POST', '/api/sp/admin/griglia/piano', { da: pianoSel }); pianoSel = r.nuovo; applica(r); toast('Nuovo planning creato: è una copia, modificalo e poi adottalo da una data'); });
    else if (b.dataset.gr === 'adotta') { const v = box.querySelector('[data-x=pdal]').value; if (!v) return toast('Scegli da quando adottarlo.'); azionePiano(async () => { applica(await api('PUT', '/api/sp/admin/griglia/piano/' + encodeURIComponent(pianoSel), { dal: v, adottato: true })); lun = lunedi(new Date(v + 'T12:00:00')); toast('Planning adottato dal ' + fmtD(v)); }); }
    else if (b.dataset.gr === 'bozza') azionePiano(async () => { applica(await api('PUT', '/api/sp/admin/griglia/piano/' + encodeURIComponent(pianoSel), { adottato: false })); toast('Tornato bozza'); });
    else if (b.dataset.gr === 'delpiano') { if (b.dataset.ok !== '1') { b.dataset.ok = '1'; b.textContent = 'Confermi? Si elimina questo planning'; return; } azionePiano(async () => { applica(await api('DELETE', '/api/sp/admin/griglia/piano/' + encodeURIComponent(pianoSel))); pianoSel = 'base'; applica(RAW); toast('Planning eliminato'); }); }
    else if (b.dataset.gr === 'ok') { mostraOk = !mostraOk; disegna(); }
    else if (b.dataset.passo) { passo = +b.dataset.passo; mostraOk = false; disegna(); }
    else if (b.dataset.avv) { filtroAvv = filtroAvv === b.dataset.avv ? '' : b.dataset.avv; disegna(); }
    else if (b.dataset.sede) { sedeSel = b.dataset.sede; disegna(); }
    else if (b.dataset.ins) apriInserisci(b.dataset.ins);
    else if (b.dataset.id) { const t = G.turni.find(x => x.id === b.dataset.id); if (t) apriTurno(t); }
    else if (b.dataset.slot) apriTurno(null, b.dataset.slot);
  });

  window.GrigliaTurni = { admin };
})();
