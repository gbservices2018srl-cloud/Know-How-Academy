// Estrae il testo dai file caricati: PDF (per ricerca e assistente) e Word (convertito nel formato dei documenti).
const pdfParse = require('pdf-parse/lib/pdf-parse.js');
const mammoth = require('mammoth');

async function pdfText(buffer) {
  const r = await pdfParse(buffer);
  return (r.text || '').replace(/\r/g, '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

// HTML semplice di Word → formato dei documenti (## titoli, - elenchi, 1. passaggi, **grassetto**)
function htmlToDocText(html) {
  const decode = s => s.replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").trim();
  const inline = s => decode(s.replace(/<(strong|b)>(.*?)<\/\1>/gi, '**$2**'));
  let out = [];
  const re = /<(h[1-6]|p|ul|ol|table)[^>]*>([\s\S]*?)<\/\1>/gi; let m;
  while ((m = re.exec(html))) {
    const tag = m[1].toLowerCase(), inner = m[2];
    if (tag[0] === 'h') out.push('## ' + inline(inner));
    else if (tag === 'p') { const t = inline(inner); if (t) out.push(t); }
    else if (tag === 'ul' || tag === 'ol') {
      const items = [...inner.matchAll(/<li[^>]*>([\s\S]*?)<\/li>/gi)].map((x, i) => (tag === 'ol' ? `${i + 1}. ` : '- ') + inline(x[1]));
      out.push(items.join('\n'));
    } else if (tag === 'table') {
      const rows = [...inner.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)].map(r => [...r[1].matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)].map(c => inline(c[1])).join(' · '));
      out.push(rows.map(r => '- ' + r).join('\n'));
    }
  }
  return out.join('\n\n').trim();
}

async function wordText(buffer) {
  const r = await mammoth.convertToHtml({ buffer });
  return htmlToDocText(r.value || '');
}


/* ---- documenti modificabili nell'app (linee aziendali, regolamento): HTML semplice ----
   Solo titoli (h3, h4), paragrafi, grassetto, corsivo, sottolineato, elenchi e a capo: niente stili, link, immagini o script. */
const TAG_OK = { h1: 'h3', h2: 'h3', h3: 'h3', h4: 'h4', h5: 'h4', h6: 'h4', p: 'p', div: 'p', b: 'b', strong: 'b', i: 'i', em: 'i', u: 'u', ul: 'ul', ol: 'ol', li: 'li', br: 'br' };
function pulisciHtml(html) {
  let s = String(html || '').replace(/<!--[\s\S]*?-->/g, '').replace(/<(script|style|head|title|template|iframe|object|svg|math)\b[\s\S]*?<\/\1\s*>/gi, '');
  s = s.replace(/<(\/?)([a-z][a-z0-9]*)\b[^>]*>/gi, (m, chiude, t) => { const k = TAG_OK[t.toLowerCase()]; return !k ? (/^(tr|td|th|table)$/i.test(t) ? ' ' : '') : k === 'br' ? '<br>' : `<${chiude}${k}>`; });
  s = s.replace(/<(?![\/]?(h3|h4|p|b|i|u|ul|ol|li|br)>)/g, '&lt;');
  s = s.replace(/<(p|h3|h4|b|i|u|li)>\s*(<br>\s*)*<\/\1>/g, '').replace(/(<br>\s*){3,}/g, '<br><br>');
  return s.trim().slice(0, 600000);
}
const esc = t => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
// testo semplice (anche dei PDF) → HTML: titoli (righe brevi in maiuscolo o «1. Titolo»), elenchi e paragrafi
function testoHtml(testo) {
  const out = []; let par = [], lista = null;
  const chiudiPar = () => { if (par.length) out.push(`<p>${esc(par.join(' '))}</p>`); par = []; };
  const chiudiLista = () => { if (lista) out.push(`<${lista.t}>${lista.v.map(x => `<li>${esc(x)}</li>`).join('')}</${lista.t}>`); lista = null; };
  for (const raw of String(testo || '').replace(/\r/g, '').split('\n')) {
    const r = raw.trim();
    if (!r) { chiudiPar(); chiudiLista(); continue; }
    const lettere = r.replace(/[^A-Za-zÀ-ÿ]/g, '');
    const titolo = r.length <= 80 && !/[.;,]$/.test(r) && ((lettere.length >= 3 && lettere === lettere.toUpperCase()) || /^\d+[.)]\s+\S.{0,60}$/.test(r) && !/[.:]$/.test(r) && r.split(' ').length <= 9);
    const pt = r.match(/^[•●▪◦\-–*]\s*(.+)$/), num = !titolo && r.match(/^\d+[.)]\s+(.+)$/);
    if (titolo && !pt) { chiudiPar(); chiudiLista(); out.push(`<h3>${esc(r)}</h3>`); continue; }
    if (pt || num) { chiudiPar(); const t = pt ? 'ul' : 'ol'; if (!lista || lista.t !== t) { chiudiLista(); lista = { t, v: [] }; } lista.v.push((pt || num)[1]); continue; }
    if (lista) { // riga che continua la voce dell'elenco
      if (!/[.!?:]$/.test(lista.v[lista.v.length - 1])) { lista.v[lista.v.length - 1] += ' ' + r; continue; }
      chiudiLista();
    }
    par.push(r);
    if (/[.!?:]$/.test(r)) chiudiPar();
  }
  chiudiPar(); chiudiLista();
  return out.join('\n');
}
// HTML → testo semplice (ricerca, assistente)
const htmlTesto = html => String(html || '').replace(/<br>/g, '\n').replace(/<\/(p|h3|h4|li)>/g, '\n').replace(/<li>/g, '- ').replace(/<[^>]+>/g, '')
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').replace(/&nbsp;/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
async function wordHtml(buffer) { return pulisciHtml((await mammoth.convertToHtml({ buffer })).value || ''); }

module.exports = { pdfText, wordText, wordHtml, testoHtml, pulisciHtml, htmlTesto };
