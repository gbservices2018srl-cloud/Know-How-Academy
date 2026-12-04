// Etichette (figure professionali) del gruppo: una sola lista per tutte le app (accesso unico, Turni, Calendario, Protocolli, Documenti…).
// L'«id» è il codice salvato sulle persone e nei dati delle app: non si cambia mai (così nessun dato si perde).
// «nome» è l'etichetta che si vede ovunque; «gruppo» è la stessa etichetta (per le liste «a chi»).
// Solo per il MEDICO si chiede l'iscrizione all'albo. Le etichette «ritirata» restano valide per chi le ha già, ma non si scelgono più:
// chi le ha compare in Gestione accessi nella sezione «Etichette da sistemare» finché l'amministratore non la cambia.
const F = (id, nome, extra) => ({ id, nome, gruppo: nome, ...extra });
module.exports = [
  F('ASO', 'ASO'),
  F('REC', 'REC'),
  F('RAP', 'RAP'),
  F('RUL', 'RUL'),
  F('Manager', 'MANAGER'),
  F('AreaManager', 'AREA MANAGER'),
  F('MiddleManager', 'MIDDLE MANAGER EXTRA STUDIO'),
  F('OperationExtra', 'OPERATION EXTRASTUDIO'),
  F('Medico', 'MEDICO'),
  F('Igienista', 'IGIENISTA'),
  F('Extrambulatoriale', 'Extrambulatoriale', { ritirata: true }),
];
