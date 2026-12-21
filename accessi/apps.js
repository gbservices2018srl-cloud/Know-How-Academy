// Le app del gruppo che si aprono con l'accesso unico.
// key: nome usato nei permessi; url: indirizzo dell'app; color: colore del riquadro.
// "accessi" è il pannello per gestire gli utenti (solo il ruolo amministratore ha senso).
// sso: indirizzo della funzione "sso" su Supabase, per le app che usano Supabase per l'accesso (Nuovalab, Ticket):
// il riquadro passa da /sso/<app>, che crea un biglietto monouso e lo consegna a quella funzione.
// livelli: i ruoli interni dell'app; il pannello accessi li assegna (con laboratorio/studio/medico/azienda)
// multi: la persona può lavorare in più studi (il primo è quello principale; nell'app sceglie lo studio in alto)
// e la funzione "sso" crea o aggiorna il profilo nell'app, così la persona non deve avere un'altra password.
module.exports = require('../lib/suite').filtraApps([
  // Gestione amministrativa (prima "Pannello di controllo"): Gestione finanziaria, App di bilancio e Raffronto prezzi
  { key: 'controllo', name: 'Gestione amministrativa', url: 'https://appgestione.it/c/controllo', color: 'teal', virtuale: true,
    gruppo: ['finanza', 'bilancio', 'prezzi', 'compensi'],
    desc: 'Gestione finanziaria, bilancio, raffronto dei prezzi tra listini e fatture dei fornitori e compensi dei medici.' },
  { key: 'finanza', name: 'Gestione finanziaria', url: 'https://finanza.appgestione.it', color: 'teal', dentro: 'controllo',
    desc: 'Andamento economico e dati finanziari del gruppo.' },
  { key: 'bilancio', name: 'Controllo di gestione · Bilancio', url: 'https://finanza.appgestione.it/bilancio', color: 'purple', dentro: 'controllo',
    desc: 'Dal bilancio a 4 sezioni: budget, consuntivo, scostamenti, costi fissi e variabili, break even, EBITDA e utile.' },
  // Gestione Receptionist: Gestione Cassa UL e Produzione di UL (stessa app, su appgestione.it/cassa/)
  { key: 'rec', name: 'Gestione Receptionist', url: 'https://appgestione.it/c/rec', color: 'teal', virtuale: true,
    gruppo: ['cassa', 'produzione'],
    desc: 'Cassa delle sedi (uscite e chiusure), produzione mensile, Pending e Rifacimenti delle sedi (da AlfaDocs).' },
  // Gestione Cassa: l'operatore (le sue sedi) registra le uscite (importo, note, contanti/POS/assegno; data automatica)
  // e ogni sera la chiusura (quanto c'è in cassa in contanti, POS e assegni); l'amministratore vede il pannello di ogni sede e complessivo
  { key: 'cassa', name: 'Gestione Cassa', url: 'https://appgestione.it/cassa/', color: 'teal', dentro: 'rec',
    enti: 'sedi',
    livelli: [
      { key: 'admin', label: 'Amministratore (pannello di tutte le sedi, solo da guardare)', role: 'admin' },
      { key: 'operatore', label: 'Operatore', ente: 'sedi', enteLabel: 'Quale sede', multi: true },
    ],
    desc: 'Uscite di cassa (importo, note, contanti/POS/assegno) e chiusura di cassa ogni sera; l\'amministratore vede ogni sede e il complessivo.' },
  // Produzione di UL: la produzione del mese di ogni sede, presa dal Consuntivo della Gestione finanziaria (che arriva da AlfaDocs)
  { key: 'produzione', name: 'Produzione di UL', url: 'https://appgestione.it/cassa/?v=produzione', color: 'purple', dentro: 'rec',
    enti: 'sedi',
    livelli: [
      { key: 'admin', label: 'Amministratore (vede tutte le sedi)', role: 'admin' },
      { key: 'operatore', label: 'Operatore (vede la sua sede)', ente: 'sedi', enteLabel: 'Quale sede', multi: true },
    ],
    desc: 'Produzione del mese di ogni sede, Pending, Rifacimenti e Prestazioni analitiche, presi da soli da AlfaDocs.' },
  // Pannello di controllo: cruscotto con i numeri principali delle altre app (per mese o anno, per sede o azienda);
  // ogni riquadro apre la sezione da cui arriva, solo se la persona è abilitata a quella sezione
  { key: 'kpi', name: 'Pannello di controllo', url: 'https://appgestione.it/cassa/kpi', color: 'teal',
    enti: 'sedi',
    livelli: [
      { key: 'admin', label: 'Amministratore (tutte le sedi e tutta l\'azienda)', role: 'admin' },
      { key: 'operatore', label: 'Operatore (vede le sue sedi)', ente: 'sedi', enteLabel: 'Quale sede', multi: true },
    ],
    desc: 'Fatturato, produzione, pending, ticket medio, concretizzazione, margine, ticket, rifacimenti e costi, per mese o anno e per sede.' },
  // Compenso medici: l'amministrazione scrive i compensi del mese (medici × sedi); il medico li approva o li rifiuta;
  // pagati, vanno da soli nel Consuntivo della Gestione finanziaria. I medici la trovano da soli (solo i loro compensi).
  { key: 'compensi', name: 'Compenso medici', url: 'https://appgestione.it/compensi/', color: 'purple', dentro: 'controllo',
    autoFigura: ['Medico', 'Igienista'], autoLivello: 'medico',   // medici e igienisti la trovano già (solo i loro compensi), dentro Comunicazioni ed eventi
    livelli: [
      { key: 'admin', label: 'Amministrazione (scrive, segna da pagare e pagato)', role: 'admin' },
      { key: 'medico', label: 'Medico (vede e approva i suoi compensi)' },
    ],
    desc: 'Compensi dei medici mese per mese e sede per sede: il medico li approva, l\'amministrazione li paga e vanno nel Consuntivo.' },
  // Raffronto prezzi: listini dei fornitori salvati; la fattura si confronta con il listino (della fattura non si salva niente)
  { key: 'prezzi', name: 'Raffronto prezzi', url: 'https://appgestione.it/amm/prezzi', color: 'yellow', dentro: 'controllo',
    desc: 'Carica i listini dei fornitori (PDF, foto o Excel) e confronta le fatture: voci corrette, più care, più economiche o non a listino.' },
  // HR: riquadro unico per le risorse umane: Turni (planning, ferie, buste paga) e I-Profile OSM
  { key: 'hr', name: 'HR', url: 'https://appgestione.it/c/hr', color: 'purple', virtuale: true,
    gruppo: ['turni', 'iprofile'],
    desc: 'Risorse umane: turni, ferie e buste paga; lettura dei profili I-Profile.' },
  { key: 'iprofile', name: 'I-Profile OSM', url: 'https://appgestione.it/hr/iprofile', color: 'purple', dentro: 'hr',
    desc: 'Carica il grafico I-Profile (foto o PDF) o scrivi i valori: il report mostra sindromi, scala dell\'ISP e come si comporta la persona tratto per tratto. Non si salva nulla.' },
  // Consegna I-Profile: sezione riservata dentro il Lettore I-Profile (traccia per consegnare il grafico alla persona).
  // Nessuno la riceve in automatico: la dà solo l'amministratore, persona per persona.
  { key: 'iprofile_consegna', name: 'I-Profile OSM · Consegna (riservata)', url: 'https://appgestione.it/hr/iprofile', color: 'purple', dentro: 'iprofile',
    desc: 'Sezione riservata di I-Profile OSM: traccia per consegnare il grafico alla persona (indagine, lati positivi, aree di miglioramento, azioni-rimedio).' },
  { key: 'laboratorio', name: 'Nuovalab', url: 'https://laboratorio.appgestione.it', color: 'purple',
    sso: 'https://ncfsugpmqimukynuvzba.supabase.co/functions/v1/sso',
    autoFigura: 'Medico', // il medico appena attivato la trova già (come Utente: il medico di Nuovalab lo scegli poi tu)
    livelli: [
      { key: 'ADMIN', label: 'Amministratore', role: 'admin' },
      { key: 'LABORATORIO', label: 'Laboratorio', ente: 'laboratori', enteLabel: 'Quale laboratorio' },
      { key: 'STUDIO', label: 'Studio', ente: 'studi', enteLabel: 'Quale studio', multi: true },
      { key: 'MEDICO', label: 'Medico', ente: 'medici', enteLabel: 'Quale medico', nuovo: 'studi', multi: true },
    ],
    desc: "L'app del laboratorio." },
  { key: 'ticket', name: 'Ticket assistenza', url: 'https://ticket.appgestione.it', color: 'yellow',
    sso: 'https://pswocuqnwltwjembncnq.supabase.co/functions/v1/sso',
    livelli: [
      { key: 'super_admin', label: 'Amministratore', role: 'admin' },
      { key: 'admin_azienda', label: 'Responsabile azienda', ente: 'aziende', enteLabel: 'Quale azienda' },
      { key: 'utente_studio', label: 'Utente studio', ente: 'studi', enteLabel: 'Quale studio', multi: true },
    ],
    desc: "Richieste di supporto tra gli studi e l'amministrazione." },
  { key: 'protocolli', name: 'Protocolli', url: 'https://protocolli.appgestione.it', color: 'teal',
    desc: 'Il flusso di lavoro dello studio con protocolli, procedure e assistente.' },
  // Comunicazioni: riquadro unico con Comunicazioni aziendali, Calendario eventi e (per i medici) Comunicazioni cliniche con ASO.
  // È "virtuale": compare a chi ha almeno una delle tre.
  { key: 'area_comunicazioni', name: 'Comunicazioni ed eventi', url: 'https://appgestione.it/c/area_comunicazioni', color: 'purple', virtuale: true,
    gruppo: ['comunicazioni', 'clinica', 'calendario'],
    // «Micro app»: per chi non le amministra stanno qui dentro, senza un riquadro proprio (I miei compensi per medici e igienisti)
    micro: [{ key: 'compensi', name: 'I miei compensi', desc: 'I tuoi compensi del mese: li controlli e li accetti.' }],
    desc: 'Comunicazioni aziendali, calendario eventi e, per i medici, le comunicazioni cliniche con le ASO.' },
  { key: 'calendario', name: 'Calendario eventi', url: 'https://calendario.appgestione.it', color: 'yellow',
    dentro: 'area_comunicazioni', // si apre dal riquadro Comunicazioni (e dal pulsante "Eventi" di Comunicazioni aziendali)
    // permesso proprio (dicembre 2026): Utente = vede gli eventi e si iscrive; Amministratore = vede tutto (iscritti, presenze) e crea eventi.
    // Si dà da solo come Utente a chi viene attivato da ora; le persone già attive restano come sono.
    auto: 'tutti',
    desc: 'Formazione, riunioni ed eventi aziendali, con iscrizione.' },
  // Gestione ASO: riquadro unico che raccoglie Magazzino, Compliance sterilizzazione e Registro impianti.
  // È "virtuale": non si assegna, compare a chi ha almeno una delle tre app (che non hanno più un riquadro proprio).
  { key: 'aso', name: 'Gestione ASO', url: 'https://appgestione.it/aso/', color: 'teal', virtuale: true,
    gruppo: ['magazzino', 'sterilizzazione', 'registro_udi', 'manutenzione', 'misure'],
    desc: 'Magazzino, sterilizzazione, registro impianti (UDI) e manutenzione delle attrezzature.' },
  // autoFigura 'ASO' + autoLivello: l'ASO appena attivata trova già Gestione ASO come Operatore (con le sue sedi, se già note)
  { key: 'sterilizzazione', name: 'Compliance sterilizzazione', url: 'https://appgestione.it/aso/?v=steri', color: 'teal', dentro: 'aso',
    enti: 'sedi', autoFigura: 'ASO', autoLivello: 'operatore', // le sedi del gruppo (scheda Sedi del pannello)
    livelli: [
      { key: 'admin', label: 'Amministratore (tutte le sedi)', role: 'admin' },
      { key: 'operatore', label: 'Operatore (ASO)', ente: 'sedi', enteLabel: 'Quale sede', multi: true },
    ],
    desc: 'Sterilizzatrici, test Bowie-Dick, Helix e spore, cicli con vapor line.' },
  { key: 'registro_udi', name: 'Registro impianti (UDI)', url: 'https://appgestione.it/aso/?v=udi', color: 'teal', dentro: 'aso',
    enti: 'sedi', autoFigura: 'ASO', autoLivello: 'operatore',
    livelli: [
      { key: 'admin', label: 'Amministratore (tutte le sedi)', role: 'admin' },
      { key: 'operatore', label: 'Operatore', ente: 'sedi', enteLabel: 'Quale sede', multi: true },
    ],
    desc: 'Registro degli impianti e dei materiali impiantabili con lotto, scadenza e codice UDI.' },
  { key: 'manutenzione', name: 'Manutenzione attrezzature', url: 'https://appgestione.it/aso/?v=man', color: 'teal', dentro: 'aso',
    enti: 'sedi', autoFigura: 'ASO', autoLivello: 'operatore',
    livelli: [
      { key: 'admin', label: 'Amministratore (tutte le sedi, crea i riuniti e corregge il registro)', role: 'admin' },
      { key: 'operatore', label: 'Operatore', ente: 'sedi', enteLabel: 'Quale sede', multi: true },
    ],
    desc: 'Riuniti e aspiratori per sede: pulizia filtri, tubi e cordoni con registro.' },
  { key: 'misure', name: 'Misure implantari', url: 'https://appgestione.it/aso/?v=misure', color: 'teal', dentro: 'aso',
    enti: 'sedi', autoFigura: 'ASO', autoLivello: 'operatore',
    livelli: [
      { key: 'admin', label: 'Amministratore (tutte le sedi)', role: 'admin' },
      { key: 'operatore', label: 'Operatore (ASO)', ente: 'sedi', enteLabel: 'Quale sede', multi: true },
    ],
    desc: 'Richieste di misure implantari al medico della sede: standard o emergenza, con documentazione su DTX.' },
  // Comunicazioni cliniche: l'app dei medici con le richieste delle ASO. Si attiva da sola a ogni profilo "Medico odontoiatra";
  // le sedi del medico arrivano dai Turni (sedi con ore), oppure si scelgono qui con il livello Medico.
  { key: 'clinica', name: 'Comunicazioni cliniche con ASO', url: 'https://appgestione.it/clinica/', color: 'teal', dentro: 'area_comunicazioni',
    autoFigura: 'Medico', autoLivello: 'medico',
    enti: 'sedi',
    livelli: [
      { key: 'admin', label: 'Amministratore (vede tutte le richieste)', role: 'admin' },
      { key: 'medico', label: 'Medico', ente: 'sedi', enteLabel: 'Sedi in cui lavora', multi: true },
    ],
    desc: 'Le richieste cliniche delle ASO: misure implantari da prendere in carico e pianificare su DTX.' },
  { key: 'magazzino', name: 'Magazzino centrale', url: 'https://magazzino.appgestione.it', color: 'yellow', dentro: 'aso', autoFigura: 'ASO',
    desc: 'Disponibilità degli articoli, prenotazioni e riordino ai fornitori.' },
  { key: 'turni', name: 'Scheda personale', url: 'https://turni.appgestione.it', color: 'teal', dentro: 'hr',
    // La figura è quella della persona (Gestione accessi): con Dipendente o "Amministratore, anche in turno"
    // compare da sola nel Personale dei Turni
    livelli: [
      { key: 'dipendente', label: 'Dipendente' },
      { key: 'admin', label: 'Amministratore, anche in turno', role: 'admin' },
      { key: 'admin_no', label: 'Amministratore, non in turno', role: 'admin' },
    ],
    desc: 'Timbratura, turni, ferie e permessi, buste paga e documenti, info utili.' },
  { key: 'comunicazioni', name: 'Comunicazioni aziendali', url: 'https://comunicazioni.appgestione.it', color: 'purple', dentro: 'area_comunicazioni',
    // ogni persona attiva riceve da sola l'accesso come Utente, una volta sola (anche chi viene approvato dopo):
    // dal pannello si può poi togliere o cambiare in Amministratore (chi scrive le comunicazioni)
    auto: 'tutti',
    desc: 'Comunicazioni con conferma di lettura da parte del personale.' },
  { key: 'documenti', name: 'Documenti di studio', url: 'https://documenti.appgestione.it', color: 'teal',
    auto: ['turni', 'calendario'],
    desc: 'Procedure, moduli e regolamenti dello studio, sempre aggiornati.' },
  // CRM Commerciale: preventivi dei pazienti per sede (dati solo su Render, in Europa). Riquadro unico con le sue micro app.
  // Amministratore = tutte le sedi; Operatore = le sedi scelte. Liste: solo chi ha il ruolo Amministratore.
  { key: 'crm', name: 'CRM Commerciale', url: 'https://appgestione.it/crm/', color: 'yellow', virtuale: true,
    gruppo: ['crm_preventivi', 'crm_richiami', 'crm_dashboard', 'crm_chiedi', 'crm_lead', 'crm_liste'],
    desc: 'Inserimento preventivi, richiami commerciali, dashboard dei KPI di vendita e domande libere sui dati.' },
  { key: 'crm_preventivi', name: 'Inserimento Preventivi', url: 'https://appgestione.it/crm/?v=preventivi', color: 'yellow', dentro: 'crm',
    enti: 'sedi',
    livelli: [
      { key: 'admin', label: 'Amministratore (tutte le sedi)', role: 'admin' },
      { key: 'operatore', label: 'Operatore', ente: 'sedi', enteLabel: 'Quale sede', multi: true },
    ],
    desc: 'Registra ogni preventivo presentato: paziente, opportunità, marketing, piano di cura, esito e pagato.' },
  { key: 'crm_richiami', name: 'Richiami commerciali', url: 'https://appgestione.it/crm/?v=richiami', color: 'yellow', dentro: 'crm',
    enti: 'sedi',
    livelli: [
      { key: 'admin', label: 'Amministratore (tutte le sedi)', role: 'admin' },
      { key: 'operatore', label: 'Commerciale', ente: 'sedi', enteLabel: 'Quale sede', multi: true },
    ],
    desc: 'I pazienti con preventivo della sede, con ricerca e filtri: note ed esito (A, S, R) si aggiornano qui.' },
  { key: 'crm_dashboard', name: 'Dashboard dati', url: 'https://appgestione.it/crm/?v=dashboard', color: 'yellow', dentro: 'crm',
    enti: 'sedi',
    livelli: [
      { key: 'admin', label: 'Amministratore (tutte le sedi)', role: 'admin' },
      { key: 'operatore', label: 'Operatore', ente: 'sedi', enteLabel: 'Quale sede', multi: true },
    ],
    desc: 'KPI di vendita per studio, venditore, medico, canale e tipologia, con incidenza dei tassi di finanziamento.' },
  { key: 'crm_chiedi', name: 'Chiedi al CRM', url: 'https://appgestione.it/crm/?v=chiedi', color: 'yellow', dentro: 'crm',
    enti: 'sedi',
    livelli: [
      { key: 'admin', label: 'Amministratore (tutte le sedi)', role: 'admin' },
      { key: 'operatore', label: 'Operatore', ente: 'sedi', enteLabel: 'Quale sede', multi: true },
    ],
    desc: "Domande libere sui numeri del CRM: all'AI arrivano solo numeri, mai nomi o dati dei pazienti." },
  { key: 'crm_lead', name: 'Gestione lead', url: 'https://appgestione.it/crm/?v=lead', color: 'yellow', dentro: 'crm',
    livelli: [
      { key: 'admin', label: 'Amministratore', role: 'admin' },
      { key: 'operatore', label: 'Operatore' },
    ],
    desc: 'I lead in arrivo: esito della chiamata, appuntamento e setter. Vede i lead di tutte le sedi.' },
  { key: 'crm_liste', name: 'Liste (amministratore)', url: 'https://appgestione.it/crm/?v=liste', color: 'yellow', dentro: 'crm', adminOnly: true,
    desc: 'Elenchi delle scelte del CRM (tipi di opportunità, marketing, tipi PDC) e importazione dal vecchio foglio Google.' },
  // Classifiche e medaglie: ognuno vede già la classifica del suo ruolo (RAP/RUL, Medico, REC, ASO) senza permesso.
  // Questo permesso serve solo per far vedere TUTTE le classifiche e i medaglieri (come l'amministrazione) a chi non è admin. Nessun riquadro: si apre dal bottone in alto.
  { key: 'classifiche', name: 'Classifiche e medaglie (vede tutto)', url: '/classifiche/', color: 'yellow', adminOnly: true, senzaRiquadro: true,
    desc: 'Vede tutte le classifiche e tutti i medaglieri, come l\'amministrazione.' },
  { key: 'accessi', name: 'Gestione accessi', url: '/admin', color: 'grey', adminOnly: true,
    desc: 'Approva le registrazioni e decide chi entra in quali app.' },
]);
