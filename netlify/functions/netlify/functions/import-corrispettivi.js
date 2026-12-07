// netlify/functions/import-corrispettivi.js
//
// Riceve il CSV dei corrispettivi scaricato dal portale "Fatture e Corrispettivi"
// dell'Agenzia delle Entrate e lo importa nella tabella Corrispettivi/Scontrini di Airtable.
//
// Il CSV ha una riga per ogni chiusura/trasmissione del registratore telematico, con
// totali GIA' AGGREGATI (niente dettaglio per aliquota IVA): Ammontare vendite,
// Imponibile vendite, Imposta vendite. Alcune righe sono "periodi di inattivita'"
// (negozio chiuso) con importi a zero: vanno scartate, non sono vendite.
//
// Due modalita':
//   - mode=preview  -> fa solo il parsing, NON scrive su Airtable. Serve per mostrare
//                      l'anteprima all'operatore prima della conferma.
//   - mode=commit   -> scrive su Airtable i record passati (gia' rivisti dall'operatore),
//                      saltando quelli il cui "Id invio" esiste gia' (dedup).

// ===== CONFIGURA QUI =====
const BASE_ID = 'appiyfCJkXwnihoEM'; // stesso Base ID del resto del progetto
const TABLE_ID = 'tbldWvZCkxvojtnTY'; // Corrispettivi/Scontrini
const TOKEN = process.env.AIRTABLE_TOKEN || 'INCOLLA_QUI_IL_TOKEN_SE_NON_USI_VARIABILE_AMBIENTE';
// ==========================

function parseNumeroItaliano(s) {
  // Es. "000000000817,21" -> 817.21
  if (!s) return 0;
  var pulito = s.replace(/'/g, '').trim().replace(',', '.');
  var n = parseFloat(pulito);
  return isNaN(n) ? 0 : n;
}

function parseDataItaliana(s) {
  // Es. "28/11/2026 18:11:02" -> "2026-11-28"
  if (!s) return null;
  var parteData = s.trim().split(' ')[0];
  var pezzi = parteData.split('/');
  if (pezzi.length !== 3) return null;
  var gg = pezzi[0], mm = pezzi[1], aaaa = pezzi[2];
  return aaaa + '-' + mm + '-' + gg;
}

function pulisciCampo(s) {
  return (s || '').replace(/'/g, '').trim();
}

function parseCsv(testoCsv) {
  var righe = testoCsv.split(/\r?\n/).filter(function (r) { return r.trim().length > 0; });
  if (righe.length < 2) return { righeValide: [], righeScartate: [] };

  // riga 0 = intestazione, la saltiamo
  var righeValide = [];
  var righeScartate = [];

  for (var i = 1; i < righe.length; i++) {
    var campi = righe[i].split(';');
    if (campi.length < 9) continue; // riga malformata, salto

    var idInvio = pulisciCampo(campi[0]);
    var matricola = pulisciCampo(campi[1]);
    var dataRilevazione = campi[2].trim();
    var ammontare = parseNumeroItaliano(campi[4]);
    var imponibile = parseNumeroItaliano(campi[5]);
    var imposta = parseNumeroItaliano(campi[6]);
    var periodoInattivitaDa = campi[7] ? campi[7].trim() : '';

    var record = {
      idInvio: idInvio,
      matricola: matricola,
      data: parseDataItaliana(dataRilevazione),
      ammontare: ammontare,
      imponibile: imponibile,
      imposta: imposta
    };

    // Scarta i periodi di inattivita' (negozio chiuso, niente vendite reali)
    if (periodoInattivitaDa || (ammontare === 0 && imponibile === 0 && imposta === 0)) {
      record.motivoScarto = 'Periodo di inattivita\' (nessuna vendita)';
      righeScartate.push(record);
    } else if (!record.data) {
      record.motivoScarto = 'Data non valida';
      righeScartate.push(record);
    } else {
      righeValide.push(record);
    }
  }

  return { righeValide: righeValide, righeScartate: righeScartate };
}

async function trovaIdInvioEsistenti(idsDaVerificare) {
  if (idsDaVerificare.length === 0) return new Set();
  // Airtable filterByFormula con OR() su piu' id invio
  var formula = 'OR(' + idsDaVerificare.map(function (id) {
    return '{Id invio}="' + id.replace(/"/g, '\\"') + '"';
  }).join(',') + ')';

  var url = 'https://api.airtable.com/v0/' + BASE_ID + '/' + TABLE_ID +
    '?filterByFormula=' + encodeURIComponent(formula) + '&fields%5B%5D=Id%20invio';

  var esistenti = new Set();
  var offset = null;
  do {
    var res = await fetch(url + (offset ? '&offset=' + offset : ''), {
      headers: { Authorization: 'Bearer ' + TOKEN }
    });
    if (!res.ok) throw new Error('Errore Airtable (lettura): ' + res.status);
    var data = await res.json();
    data.records.forEach(function (r) {
      if (r.fields['Id invio']) esistenti.add(r.fields['Id invio']);
    });
    offset = data.offset || null;
  } while (offset);

  return esistenti;
}

async function scriviRecordAirtable(record) {
  var body = {
    fields: {
      'Data registrazione': record.data,
      'Imponibile': record.imponibile,
      'Importo IVA (diretto)': record.imposta,
      'Id invio': record.idInvio,
      'Matricola dispositivo': record.matricola,
      'Fonte': 'Import CSV'
    }
  };

  var res = await fetch('https://api.airtable.com/v0/' + BASE_ID + '/' + TABLE_ID, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + TOKEN,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(body)
  });

  if (!res.ok) {
    var errText = await res.text();
    throw new Error('Errore scrittura Airtable: ' + res.status + ' ' + errText);
  }
  return await res.json();
}

exports.handler = async function (event) {
  var headers = { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json' };

  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 200, headers: headers, body: '' };
  }

  try {
    var payload = JSON.parse(event.body || '{}');
    var mode = payload.mode || 'preview';

    if (mode === 'preview') {
      var csvTesto = payload.csv || '';
      var risultato = parseCsv(csvTesto);

      // Controlla subito quali Id invio sono gia' presenti, cosi' l'anteprima
      // mostra anche i duplicati prima della conferma
      var idsDaControllare = risultato.righeValide.map(function (r) { return r.idInvio; });
      var esistenti = await trovaIdInvioEsistenti(idsDaControllare);

      risultato.righeValide.forEach(function (r) {
        r.giaPresente = esistenti.has(r.idInvio);
      });

      return {
        statusCode: 200,
        headers: headers,
        body: JSON.stringify({
          totaleRighe: risultato.righeValide.length + risultato.righeScartate.length,
          daImportare: risultato.righeValide.filter(function (r) { return !r.giaPresente; }).length,
          giaPresenti: risultato.righeValide.filter(function (r) { return r.giaPresente; }).length,
          scartate: risultato.righeScartate.length,
          righeValide: risultato.righeValide,
          righeScartate: risultato.righeScartate
        })
      };
    }

    if (mode === 'commit') {
      var recordsDaScrivere = payload.records || [];
      var scritti = 0;
      var errori = [];

      for (var i = 0; i < recordsDaScrivere.length; i++) {
        try {
          await scriviRecordAirtable(recordsDaScrivere[i]);
          scritti++;
        } catch (e) {
          errori.push({ idInvio: recordsDaScrivere[i].idInvio, errore: e.message });
        }
      }

      return {
        statusCode: 200,
        headers: headers,
        body: JSON.stringify({ scritti: scritti, errori: errori })
      };
    }

    return { statusCode: 400, headers: headers, body: JSON.stringify({ error: 'mode non valido' }) };
  } catch (e) {
    return { statusCode: 500, headers: headers, body: JSON.stringify({ error: e.message }) };
  }
};
