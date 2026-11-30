/*************************************************************
 * COBROS POR CONFIRMING BBVA — Buzón de cobros (Apps Script)
 * Lee los PDF que llegan al Gmail cobros.typ2014@gmail.com,
 * distingue LIQUIDACIÓN (marca facturas cobradas) de FACTURA
 * de coste (la ignora), y escribe en Supabase igual que el
 * botón de arrastrar de la app. Candado por Nº de cesión.
 *
 * v2 (05/08/2026) — CASADO TOLERANTE, el mismo de la app v466.
 *   1) número EXACTO; 2) número SIN ceros por delante;
 *   3) rescate por IMPORTE (una sola factura con ese importe).
 *
 * v3 (30/11/2026) — LA IA LEE MAL UNA CIFRA DEL IMPORTE.
 * Casos reales: 60,00 leído 69 · 452,24 → 453,24 · 1.379,40 →
 * 1.379,46 · 1.756,92 → 1.756,32 · 99.669,08 → 99.569,08. Esas
 * facturas se quedaban "importe no cuadra" y salían VENCIDAS.
 * Ahora, si el Nº de factura casa EXACTO y solo falla el importe,
 * se comprueba con el IMPORTE NOMINAL de la liquidación: si
 * cambiando lo leído por el total de la factura la suma cuadra
 * con el nominal (±0,05 €), la IA leyó mal y se marca cobrada.
 * Si no cuadra, se queda sin tocar como antes. Además la IA es
 * ahora Haiku 5.5 (lee mejor las cifras).
 *
 * Las 2 llaves NO van escritas aquí: se guardan en un cajón
 * privado (Propiedades del proyecto): SERVICE_KEY y ANTHROPIC_KEY.
 *************************************************************/

const SUPABASE_URL = 'https://ukirnpsmbeeyrgfxaxgq.supabase.co';

// Mapa CIF del proveedor -> nombre de empresa tal cual está en facturas_emitidas
const CIF_EMP = {
  'B90172735': 'TYP2014',
  'B90286337': 'HISPALIS',
  'B67316752': 'TRANSMARGAZ',
  'B02657435': 'PORTES 2014 IMPORT'
};

function _prop(k) {
  const v = PropertiesService.getScriptProperties().getProperty(k);
  if (!v) throw new Error('Falta la propiedad ' + k + ' (guárdala en Configuración del proyecto).');
  return v;
}
function _supaHeaders() {
  const key = _prop('SERVICE_KEY');
  return { 'apikey': key, 'Authorization': 'Bearer ' + key, 'Content-Type': 'application/json' };
}

/** v2: pide una URL a Supabase y devuelve el JSON (o [] si algo raro). */
function _supaGet(url) {
  const r = UrlFetchApp.fetch(url, { headers: _supaHeaders(), muteHttpExceptions: true });
  try { return JSON.parse(r.getContentText() || '[]'); } catch (e) { return []; }
}

/** Función principal: la ejecuta el disparador cada pocos minutos. */
function procesarLiquidaciones() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) { Logger.log('Otra ejecución en marcha, salgo.'); return; }
  try {
    const label = _getLabel('BBVA-procesado');
    // Correos de confirming con adjunto, aún no procesados
    const query = 'subject:(Confirming OR Factorizaci) has:attachment -label:BBVA-procesado newer_than:60d';
    const threads = GmailApp.search(query, 0, 20);
    Logger.log('Hilos a revisar: ' + threads.length);

    for (const th of threads) {
      try {
        const msgs = th.getMessages();
        for (const m of msgs) {
          const pdfs = m.getAttachments().filter(a => /pdf$/i.test(a.getName()) || a.getContentType() === 'application/pdf');
          for (const pdf of pdfs) procesarUnPDF(pdf);
        }
      } catch (e) {
        Logger.log('Error en hilo: ' + e);
      }
      th.addLabel(label); // marcado para no repetir, sea liquidación o no
    }
  } finally {
    lock.releaseLock();
  }
}

/** Marca una factura como cobrada en Supabase. Devuelve true si fue bien. */
function _marcar(f, cesion, fCobro, extra) {
  let nota = 'Confirming BBVA · Liquidación ' + cesion + ' · cobrado ' + (fCobro ? fCobro.split('-').reverse().join('/') : '?');
  if (extra) nota += ' · ' + extra;
  const obsPrev = (f.observaciones || '').trim();
  const obsNueva = obsPrev.indexOf(nota) >= 0 ? obsPrev : (obsPrev ? obsPrev + ' · ' + nota : nota);
  const patch = UrlFetchApp.fetch(SUPABASE_URL + '/rest/v1/facturas_emitidas?id=eq.' + encodeURIComponent(f.id), {
    method: 'patch', headers: Object.assign({ 'Prefer': 'return=minimal' }, _supaHeaders()),
    payload: JSON.stringify({ estado: 'cobrada', fecha_cobro: fCobro, forma_cobro: 'Confirming BBVA', observaciones: obsNueva }),
    muteHttpExceptions: true
  });
  return patch.getResponseCode() < 300;
}

/** Lee un PDF, decide si es liquidación y actúa. Devuelve true si marcó algo. */
function procesarUnPDF(pdf) {
  const b64 = Utilities.base64Encode(pdf.getBytes());
  const j = leerConIA(b64);
  if (!j || j.tipo !== 'liquidacion') {
    Logger.log('PDF "' + pdf.getName() + '": no es liquidación (' + (j ? j.tipo : 'sin leer') + '), lo ignoro.');
    return false;
  }
  const cesion = String(j.cesion || '').trim();
  if (!cesion || !Array.isArray(j.facturas) || !j.facturas.length) {
    Logger.log('Liquidación sin cesión o sin facturas, la ignoro.');
    return false;
  }

  // Candado anti-duplicados por Nº de cesión
  const ya = _supaGet(SUPABASE_URL + '/rest/v1/liquidaciones_confirming?cesion=eq.' + encodeURIComponent(cesion) + '&select=id');
  if (ya.length) { Logger.log('Cesión ' + cesion + ' ya procesada, no toco nada.'); return false; }

  Logger.log('IA leyo -> CIF: ' + j.cif_proveedor + ' | nominal: ' + j.importe_nominal + ' | facturas: ' + JSON.stringify(j.facturas));
  const empresa = CIF_EMP[String(j.cif_proveedor || '').toUpperCase().trim()] || null;
  const fCobro = j.fecha_liquidacion || null;
  const marcadas = [], yaCobradas = [], noCasan = [];
  const dudosas = [];   // v3: nº EXACTO pero el importe leído no cuadra
  const SELECT = '&select=id,numero,empresa,total,estado,observaciones';
  let sumaLeida = 0, sumaCorregida = 0;

  for (const row of j.facturas) {
    const num = (row.numero == null ? '' : String(row.numero)).trim();
    const imp = Number(row.importe);
    if (isFinite(imp)) sumaLeida += imp;
    if (!num) { noCasan.push('(fila sin número)'); if (isFinite(imp)) sumaCorregida += imp; continue; }

    // ===== CASADO TOLERANTE (idéntico a la app v466) =====
    const numSC = num.replace(/^0+/, '');
    let porImporte = false, exacto = false;
    let hits = [];

    let url1 = SUPABASE_URL + '/rest/v1/facturas_emitidas?numero=eq.' + encodeURIComponent(num) + SELECT;
    if (empresa) url1 += '&empresa=eq.' + encodeURIComponent(empresa);
    hits = _supaGet(url1);
    if (hits.length === 1) exacto = true;

    if (!hits.length && numSC && numSC !== num) {
      let url2 = SUPABASE_URL + '/rest/v1/facturas_emitidas?numero=like.' + encodeURIComponent('*' + numSC) + SELECT;
      if (empresa) url2 += '&empresa=eq.' + encodeURIComponent(empresa);
      hits = _supaGet(url2).filter(function (x) { return String(x.numero || '').replace(/^0+/, '') === numSC; });
      if (hits.length === 1) exacto = true;
    }

    if (!hits.length && empresa && isFinite(imp) && imp > 0) {
      const lo = (imp - 0.02).toFixed(2), hi = (imp + 0.02).toFixed(2);
      const cand = _supaGet(SUPABASE_URL + '/rest/v1/facturas_emitidas?empresa=eq.' + encodeURIComponent(empresa)
        + '&total=gte.' + lo + '&total=lte.' + hi + SELECT);
      if (cand.length === 1) { hits = cand; porImporte = true; Logger.log(num + ' no está por número; casada por IMPORTE con la ' + cand[0].numero); }
      else if (cand.length > 1) { noCasan.push(num + ' (no está por número y hay ' + cand.length + ' con ese importe — revísala a mano)'); sumaCorregida += imp; continue; }
    }
    // ===== fin casado tolerante =====

    Logger.log('Supabase respondio para ' + num + ': ' + JSON.stringify(hits));
    if (!hits.length) { noCasan.push(num + ' (no está)'); if (isFinite(imp)) sumaCorregida += imp; continue; }
    if (hits.length > 1) { noCasan.push(num + ' (ambigua)'); if (isFinite(imp)) sumaCorregida += imp; continue; }
    const f = hits[0];
    if (isFinite(imp) && f.total != null && Math.abs(Number(f.total) - imp) > 0.02) {
      if (exacto) { dudosas.push({ num: num, imp: imp, f: f }); sumaCorregida += Number(f.total); }   // v3: se decide al final
      else { noCasan.push(num + ' (importe no cuadra)'); sumaCorregida += imp; }
      continue;
    }
    sumaCorregida += isFinite(imp) ? imp : Number(f.total);
    if (f.estado === 'cobrada') { yaCobradas.push(String(f.numero)); continue; }

    if (!_marcar(f, cesion, fCobro, porImporte ? 'casada por IMPORTE (la liquidación ponía nº ' + num + ')' : '')) { noCasan.push(num + ' (error al marcar)'); continue; }
    marcadas.push(String(f.numero) + (String(f.numero) !== num ? ' (en el papel: ' + num + ')' : ''));
  }

  // v3: las de nº exacto con importe distinto. Si con el total de la factura la suma
  // cuadra con el IMPORTE NOMINAL de la liquidación, la IA leyó mal la cifra → cobrada.
  if (dudosas.length) {
    const nominal = Number(j.importe_nominal);
    const cuadra = isFinite(nominal) && nominal > 0 && Math.abs(sumaCorregida - nominal) <= 0.05;
    Logger.log('v3 dudosas: ' + dudosas.length + ' · nominal ' + nominal + ' · suma leída ' + sumaLeida.toFixed(2) + ' · suma corregida ' + sumaCorregida.toFixed(2) + ' · cuadra=' + cuadra);
    for (const d of dudosas) {
      if (!cuadra) { noCasan.push(d.num + ' (importe no cuadra: leído ' + d.imp.toFixed(2) + ' · factura ' + Number(d.f.total).toFixed(2) + ')'); continue; }
      if (d.f.estado === 'cobrada') { yaCobradas.push(String(d.f.numero)); continue; }
      if (!_marcar(d.f, cesion, fCobro, 'importe leído ' + d.imp.toFixed(2) + ' corregido a ' + Number(d.f.total).toFixed(2) + ' (cuadra con el nominal)')) { noCasan.push(d.num + ' (error al marcar)'); continue; }
      marcadas.push(String(d.f.numero) + ' (importe corregido)');
    }
  }

  // Registrar la liquidación (candado + histórico)
  UrlFetchApp.fetch(SUPABASE_URL + '/rest/v1/liquidaciones_confirming', {
    method: 'post', headers: Object.assign({ 'Prefer': 'return=minimal' }, _supaHeaders()),
    payload: JSON.stringify({
      cesion: cesion, banco: 'BBVA', empresa: empresa, cif_proveedor: j.cif_proveedor || null,
      deudor: j.deudor || null, fecha_liquidacion: fCobro,
      importe_nominal: j.importe_nominal != null ? j.importe_nominal : null,
      liquido: j.liquido != null ? j.liquido : null,
      deducido: j.deducido != null ? j.deducido : null,
      facturas: { marcadas: marcadas, yaCobradas: yaCobradas, noCasan: noCasan, filas: j.facturas }
    }),
    muteHttpExceptions: true
  });

  // Aviso por correo del resultado
  avisar(cesion, empresa, fCobro, marcadas, yaCobradas, noCasan);
  Logger.log('Cesión ' + cesion + ': marcadas ' + marcadas.length + ', no casan ' + noCasan.length);
  return marcadas.length > 0;
}

/** Llama a la IA (Claude) para leer el PDF y devolver JSON. */
function leerConIA(b64) {
  const prompt =
    'Eres un OCR de documentos de CONFIRMING de BBVA. Devuelve UN SOLO objeto JSON, sin markdown.\n' +
    'Primero decide el "tipo":\n' +
    '- "liquidacion": si el documento se titula "LIQUIDACIÓN POR FACTORIZACIÓN DE CRÉDITOS" y trae la tabla "Detalle de los créditos" con columnas Nº FACTURA e IMPORTE.\n' +
    '- "factura": si es una FACTURA de BBVA (título "CONFIRMING-BBVA, FACTURA") con conceptos como Intereses/Comisiones (NO tiene tabla de créditos con nº de factura).\n' +
    '- "otro": cualquier otra cosa.\n' +
    'Si es "liquidacion", añade además: cif_proveedor (N.I.F. PROVEEDOR, B+8, mayúsculas), deudor, cesion (Nº DE CESIÓN, solo dígitos), ' +
    'fecha_liquidacion (FECHA LIQUIDACIÓN en AAAA-MM-DD; 13-07-2026 -> "2026-07-13"), importe_nominal, liquido (LÍQUIDO A SU FAVOR), deducido (IMPORTE A DEDUCIR), ' +
    'y facturas: array con {numero (columna Nº FACTURA, tal cual), importe (columna IMPORTE, punto decimal; 13.638,93 -> 13638.93)}. ' +
    'Las filas pueden seguir en la página 2: inclúyelas todas. ' +
    'MUCHO CUIDADO con las cifras: copia el Nº DE CESIÓN, cada Nº FACTURA y cada IMPORTE DÍGITO A DÍGITO, sin quitar ni añadir ninguno ' +
    '(anti-ejemplos reales: la cesión 10775411 se leyó como 1077541; la factura 00040067 como 00440067; el importe 60,00 como 69; 452,24 como 453,24 — eso NO puede pasar). ' +
    'La suma de los IMPORTES de la tabla debe dar el IMPORTE NOMINAL: compruébalo antes de responder y, si no da, vuelve a leer las cifras. ' +
    'NUNCA uses la columna REFERENCIA como número. NUNCA uses FECHA PAGO. Importes españoles: punto de miles, coma decimal. ' +
    'Si es "factura" u "otro", solo devuelve {"tipo":"..."}.';
  const resp = UrlFetchApp.fetch('https://api.anthropic.com/v1/messages', {
    method: 'post',
    headers: { 'x-api-key': _prop('ANTHROPIC_KEY'), 'anthropic-version': '2023-06-01', 'Content-Type': 'application/json' },
    payload: JSON.stringify({
      model: 'claude-haiku-5-5', max_tokens: 3000,
      messages: [{ role: 'user', content: [
        { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: b64 } },
        { type: 'text', text: prompt }
      ] }]
    }),
    muteHttpExceptions: true
  });
  if (resp.getResponseCode() >= 300) { Logger.log('IA error: ' + resp.getContentText()); return null; }
  const d = JSON.parse(resp.getContentText());
  let txt = (d.content || []).map(function (x) { return x.text || ''; }).join('').trim();
  txt = txt.replace(/```json/g, '').replace(/```/g, '').trim();
  try { return JSON.parse(txt); } catch (e) { Logger.log('No pude parsear IA: ' + txt); return null; }
}

/** Envía un correo-resumen al buzón de avisos. */
function avisar(cesion, empresa, fCobro, marcadas, yaCobradas, noCasan) {
  let to = PropertiesService.getScriptProperties().getProperty('NOTIF_EMAIL');
  if (!to) { try { to = Session.getActiveUser().getEmail(); } catch (e) { to = ''; } }
  if (!to) return;
  const cuerpo =
    'Liquidación ' + cesion + (empresa ? ' · ' + empresa : '') + ' · cobro ' + (fCobro || '?') + '\n\n' +
    'MARCADAS COBRADAS (' + marcadas.length + '): ' + (marcadas.join(', ') || 'ninguna') + '\n' +
    (yaCobradas.length ? 'Ya estaban cobradas (' + yaCobradas.length + '): ' + yaCobradas.join(', ') + '\n' : '') +
    (noCasan.length ? '\n⚠ NO tocadas, míralas tú (' + noCasan.length + '): ' + noCasan.join(', ') + '\n' : '');
  GmailApp.sendEmail(to, 'Confirming BBVA: ' + marcadas.length + ' cobrada(s) · cesión ' + cesion, cuerpo);
}

function _getLabel(nombre) {
  return GmailApp.getUserLabelByName(nombre) || GmailApp.createLabel(nombre);
}

/** Ejecútala UNA vez a mano para dar permisos y probar. */
function prueba() { procesarLiquidaciones(); }
