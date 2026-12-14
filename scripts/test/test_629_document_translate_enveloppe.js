#!/usr/bin/env node
/**
 * Document Translate Worker : les deux lectures d'extraction visaient le mauvais niveau,
 * et un échec d'extraction n'était lu par personne — n8n-workflows#629.
 *
 *     node scripts/test/test_629_document_translate_enveloppe.js
 *
 * Le défaut d'origine
 * -------------------
 * `Parse OCR Result` lisait `data.text || data.content || data.ocr_text` au PREMIER
 * niveau de la réponse de `MCP - Image OCR`, qui n'y met rien : son texte est dans
 * `data.text` (enveloppe `{ success, data, meta }`). Les trois champs essayés valaient
 * donc `undefined`, et `extractedText` la chaîne vide pour TOUTE image.
 *
 * Deux défauts de la MÊME nature, trouvés en vérifiant l'autre appel du workflow — la
 * relecture du seul chemin OCR les aurait laissés en place :
 *   · `Parse PDF Result` lisait `data.text` et `data.page_count` au premier niveau, alors
 *     que `MCP - PDF Extractor` rend lui aussi `{ success, data: { text, page_count } }` :
 *     le texte ET le nombre de pages valaient `undefined` pour TOUT PDF ;
 *   · sur un échec HTTP, ce même nœud repliait sur `prevData.document.content`, c'est-à-dire
 *     le BASE64 du PDF — les pages partaient à Claude sous forme de base64, facturées.
 *
 * Et le vrai sujet : `extractionError` était écrit par les deux nœuds et relu par AUCUN.
 * L'extraction vide continuait vers `Split Document`, la boucle Claude traduisait du vide
 * page par page, et le job finissait `completed` sur un document vide.
 *
 * Ce que ce test protège
 * ----------------------
 *  1. la FORME RÉELLE des deux réponses, obtenue en exécutant les nœuds des workflows
 *     appelés sur de VRAIES réponses Mistral (scripts/test/fixtures/ocr_363/), jamais une
 *     forme recopiée à la main ;
 *  2. le texte est retrouvé, et le champ qui a répondu est NOMMÉ (`extractionSource`) ;
 *  3. une extraction à zéro caractère est refusée et nommée, sur les DEUX chemins ;
 *  4. la porte `Extraction réussie ?` route vraiment — l'expression du nœud IF est
 *     évaluée, pas supposée ;
 *  5. l'échec traverse jusqu'au rappel signé et au PATCH `failed`, avec le bon code ;
 *  6. les discriminants : on réinjecte chaque ancienne lecture et on vérifie que le
 *     contrôle correspondant TOMBE ;
 *  7. ce que la correction ne doit PAS avoir changé (chemins `text`/`pages`, totalPages).
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const RACINE = path.resolve(__dirname, '..', '..');
const FIX = path.join(__dirname, 'fixtures', 'ocr_363');
function charger(fichier) {
  const brut = fs.readFileSync(path.join(RACINE, 'workflows', fichier), 'utf8');
  return { fichier, brut, w: JSON.parse(brut) };
}
const DTW = charger('Document_Translate_Worker.json');
const IMG = charger('MCP_-_Image_OCR.json');
const PDX = charger('MCP_-_PDF_Extractor.json');
const nd = (wf, nom) => wf.w.nodes.find(x => x.name === nom) || { parameters: {} };

const echecs = [];
let total = 0;
function controle(libelle, obtenu, attendu) {
  total++;
  const ok = JSON.stringify(obtenu) === JSON.stringify(attendu);
  const vu = JSON.stringify(obtenu);
  console.log(`  ${ok ? '✅' : '❌'} ${libelle.padEnd(78)} ${vu && vu.length > 40 ? vu.slice(0, 40) + '…' : vu}`
    + (ok ? '' : `  (attendu ${JSON.stringify(attendu)})`));
  if (!ok) echecs.push(libelle);
}
/**
 * ⚠️ `JSON.stringify([undefined])` rend `[null]` : un contrôle d'ABSENCE écrit avec
 * `controle` passerait aussi sur `null`. Ici on compare par identité, champ par champ.
 */
function controleAbsents(libelle, valeurs) {
  total++;
  const ok = valeurs.every(v => v === undefined);
  console.log(`  ${ok ? '✅' : '❌'} ${libelle.padEnd(78)} ${valeurs.map(v => String(v)).join(', ')}`);
  if (!ok) echecs.push(libelle);
}

async function section(titre, fn) {
  console.log(`\n${titre}`);
  try { await fn(); } catch (e) { total++; echecs.push(titre); console.log(`  ❌ la section a levé : ${e.stack}`); }
}

/**
 * Un Code node dans un bac à sable proche de n8n. ⚠️ `$('X')` LÈVE par défaut pour un
 * nœud absent de `prev` : c'est le comportement mesuré (n8n-workflows#476 / #623), et un
 * bac à sable plus généreux que la réalité ne teste rien. `source` permet de réinjecter
 * une ANCIENNE version du code sans jamais toucher au fichier.
 */
async function execCode(wf, nom, item, prev = {}, source = null) {
  const src = source !== null ? source : nd(wf, nom).parameters.jsCode;
  if (typeof src !== 'string') return { erreur: `nœud ${nom} absent` };
  const items = [item];
  const acces = n => {
    if (!(n in prev)) throw new Error(`$('${n}') : noeud non execute dans ce run`);
    return { first: () => ({ json: prev[n] }), all: () => [{ json: prev[n] }], item: { json: prev[n] } };
  };
  try {
    const fn = vm.runInNewContext(`(async function(){${src}\n})`, {
      $input: { first: () => items[0], all: () => items },
      $: acces,
      $env: { TORAH_API_URL: 'http://torah.api.test', N8N_WEBHOOK_SECRET: 'secret-de-test-629' },
      $getWorkflowStaticData: () => ({}),
      Buffer, JSON, Date, Math, String, Number, Object, Array, RegExp, Error,
    }, { timeout: 5000 });
    const r = await fn.call({ helpers: { httpRequest: async () => { throw new Error('reseau inattendu'); } } });
    const sortie = Array.isArray(r) ? r[0] : r;
    return (sortie && typeof sortie === 'object' && sortie.json !== undefined) ? sortie.json : sortie;
  } catch (e) {
    return { erreur: `${nom} a leve ${e.message}`, message: e.message };
  }
}

/** Résout un paramètre comme n8n : expression seulement s'il commence par « = ». */
function resoudre(valeur, json, prev = {}) {
  if (typeof valeur !== 'string' || !valeur.startsWith('=')) return valeur;
  const evaluer = expr => vm.runInNewContext(`(${expr})`, {
    $json: json,
    $: n => ({ first: () => ({ json: prev[n] }) }),
    $env: { TORAH_API_URL: 'http://torah.api.test' },
    JSON, Date, Number, String, Object, Array, Math,
  });
  const seul = valeur.match(/^=\{\{([\s\S]*)\}\}$/);
  if (seul && !seul[1].includes('}}')) return evaluer(seul[1]);
  return valeur.slice(1).replace(/\{\{([\s\S]*?)\}\}/g, (_, expr) => {
    const v = evaluer(expr);
    return typeof v === 'string' ? v : String(JSON.stringify(v));
  });
}

// ═══════════════════════════════════════════════════════════════════════════
// Les DEUX réponses, produites en exécutant les nœuds des workflows appelés.
// ═══════════════════════════════════════════════════════════════════════════
const fixture = nom => JSON.parse(fs.readFileSync(path.join(FIX, nom), 'utf8'));

/** `MCP - Image OCR` sur une vraie réponse Mistral — l'enveloppe telle qu'elle sort. */
async function reponseImageOcr(nomFixture, { vide = false, statut = 200 } = {}) {
  const body = {
    image_url: 'https://f003.backblazeb2.test/file/azy/page.png',
    mistral_api_key: 'mk-test-629-CLE-FACTICE',
    user_id: 'document-translate-worker', guild_id: 'api', user_request: 'traduction document',
  };
  const v = await execCode(IMG, 'Validate Input', { json: { body, headers: {}, query: {} } });
  const f = fixture(nomFixture);
  const reponse = JSON.parse(JSON.stringify(f.reponse));
  if (vide) reponse.pages = (reponse.pages || []).map(p => ({ ...p, markdown: '' }));
  const http = statut >= 400
    ? { statusCode: statut, headers: {}, body: { message: 'Invalid API Key' } }
    : { statusCode: 200, headers: { 'content-type': 'application/json' }, body: reponse };
  const sortie = await execCode(IMG, 'Format Response', { json: http }, { 'Validate Input': v });
  const rep = nd(IMG, sortie.success ? 'Respond' : 'Respond').parameters;
  return { brut: sortie, json: JSON.parse(resoudre(rep.responseBody, sortie)) };
}

/** `MCP - PDF Extractor` : `Format Output` est un Set node en expression. */
function reponsePdfExtractor({ texte = 'Page une.\nPage deux.', pages = 7 } = {}) {
  const set = nd(PDX, 'Format Output').parameters;
  const amont = { body: { execution_mode: 'online', pdf_url: 'https://exemple.test/doc.pdf' } };
  const json = { text: texte, numpages: pages, info: { Title: 'Doc' }, metadata: null };
  return resoudre(set.jsonOutput, json, { Webhook: amont });
}

// L'item que `Prepare Response` transmet aux deux nœuds d'extraction.
const PREV = {
  jobId: 'doc_629', jobType: 'pdf_translation', projectId: 'proj-629',
  documentType: 'image', totalPages: 1,
  document: { type: 'image', url: 'https://f003.backblazeb2.test/file/azy/page.png', content: 'JVBERi0xLjQKJUJBU0U2NA==' },
  sourceLanguage: 'he', targetLanguage: 'fr', mode: 'premium',
  apiKey: 'sk-ant-test-629', projectId: 'proj-629',
  callbackUrl: 'https://chat.api.test/rappel', hasCallback: true,
};
const http200 = corps => ({ json: { statusCode: 200, headers: {}, body: corps } });

(async () => {
  console.log('\n════════ #629 — Document Translate Worker : lire au bon niveau, nommer le vide ════════');

  // ───────────────────────────────────────────────────────────────────────
  await section('1. La forme RÉELLE des deux réponses appelées (mesurée, pas recopiée)', async () => {
    const img = await reponseImageOcr('mistral_shoftim_p1_entetes_tableau_markdown.json');
    controle('image-ocr : texte présent sous data.text', typeof img.json.data.text === 'string' && img.json.data.text.length > 0, true);
    controle('image-ocr : AUCUN text au premier niveau', img.json.text, undefined);
    controleAbsents('image-ocr : ni content ni ocr_text au premier niveau', [img.json.content, img.json.ocr_text]);
    controle('image-ocr : clés de premier niveau', Object.keys(img.json).sort(), ['data', 'meta', 'success']);

    const pdf = reponsePdfExtractor();
    controle('pdf-extractor : texte sous data.text', pdf.data.text, 'Page une.\nPage deux.');
    controle('pdf-extractor : AUCUN text au premier niveau', pdf.text, undefined);
    controle('pdf-extractor : page_count sous data', pdf.data.page_count, 7);
    controleAbsents('pdf-extractor : rien à la racine', [pdf.page_count, pdf.pages]);
  });

  // ───────────────────────────────────────────────────────────────────────
  await section('2. Chemin image : le texte est retrouvé, et la source est nommée', async () => {
    const img = await reponseImageOcr('mistral_shoftim_p1_entetes_tableau_markdown.json');
    const r = await execCode(DTW, 'Parse OCR Result', http200(img.json), { 'Prepare Response': PREV });
    controle('texte non vide', r.document.content.length > 0, true);
    controle('texte identique à data.text', r.document.content, img.json.data.text);
    controle('champ lu nommé', r.extractionSource, 'data.text');
    controle('aucune erreur d\'extraction', [r.extractionError, r.extractionErrorCode, r.extractionFailed], [null, null, false]);
    controle('extractedFrom inchangé', r.document.extractedFrom, 'ocr');
    controle('totalPages inchangé sur ce chemin', r.totalPages, 1);
  });

  // ───────────────────────────────────────────────────────────────────────
  await section('3. Chemin PDF : texte ET nombre de pages retrouvés', async () => {
    const pdf = reponsePdfExtractor({ texte: 'Bereshit bara.\nElohim et.', pages: 35 });
    const r = await execCode(DTW, 'Parse PDF Result', http200(pdf), { 'Prepare Response': { ...PREV, documentType: 'pdf' } });
    controle('texte retrouvé', r.document.content, 'Bereshit bara.\nElohim et.');
    controle('champ lu nommé', r.extractionSource, 'data.text');
    controle('page_count honoré (35, pas 1)', r.totalPages, 35);
    controle('aucune erreur', [r.extractionError, r.extractionFailed], [null, false]);
    controle('extractedFrom inchangé', r.document.extractedFrom, 'pdf');
  });

  // ───────────────────────────────────────────────────────────────────────
  await section('4. Une extraction VIDE est refusée et nommée — sur les deux chemins', async () => {
    const img = await reponseImageOcr('mistral_shoftim_p1_entetes_tableau_markdown.json', { vide: true });
    controle('l\'OCR a bien rendu un 200 à texte vide', [img.json.success, img.json.data.text], [true, '']);
    const ro = await execCode(DTW, 'Parse OCR Result', http200(img.json), { 'Prepare Response': PREV });
    controle('image : extraction déclarée en échec', ro.extractionFailed, true);
    controle('image : code nommé', ro.extractionErrorCode, 'OCR_EMPTY_TEXT');
    controle('image : message explicite', /aucun champ connu/.test(ro.extractionError || ''), true);
    controle('image : aucune source retenue', ro.extractionSource, null);

    const pdf = reponsePdfExtractor({ texte: '', pages: 12 });
    const rp = await execCode(DTW, 'Parse PDF Result', http200(pdf), { 'Prepare Response': { ...PREV, documentType: 'pdf' } });
    controle('pdf : extraction déclarée en échec', rp.extractionFailed, true);
    controle('pdf : code nommé', rp.extractionErrorCode, 'PDF_EMPTY_TEXT');
    controle('pdf : le message oriente vers l\'OCR', /scanne/.test(rp.extractionError || ''), true);
    controle('pdf : page_count honoré malgré l\'échec', rp.totalPages, 12);

    // Un texte uniquement fait d'espaces ne vaut pas mieux qu'un texte vide.
    const blanc = reponsePdfExtractor({ texte: '   \n\t  \n', pages: 3 });
    const rb = await execCode(DTW, 'Parse PDF Result', http200(blanc), { 'Prepare Response': { ...PREV, documentType: 'pdf' } });
    controle('pdf : texte tout blanc refusé aussi', [rb.extractionFailed, rb.extractionErrorCode], [true, 'PDF_EMPTY_TEXT']);
  });

  // ───────────────────────────────────────────────────────────────────────
  await section('5. Échec HTTP : nommé, et plus jamais de base64 traduit', async () => {
    const img = await reponseImageOcr('mistral_shoftim_p1_entetes_tableau_markdown.json', { statut: 401 });
    controle('image-ocr rend bien une enveloppe d\'erreur', img.json.success, false);
    const ro = await execCode(DTW, 'Parse OCR Result', { json: { statusCode: 401, headers: {}, body: img.json } }, { 'Prepare Response': PREV });
    controle('image : échec HTTP nommé', [ro.extractionFailed, ro.extractionErrorCode], [true, 'OCR_HTTP_ERROR']);
    controle('image : contenu vide, pas le base64', ro.document.content, '');

    const rp = await execCode(DTW, 'Parse PDF Result',
      { json: { statusCode: 500, headers: {}, body: { error: { message: 'Gotenberg indisponible' } } } },
      { 'Prepare Response': { ...PREV, documentType: 'pdf' } });
    controle('pdf : échec HTTP nommé', [rp.extractionFailed, rp.extractionErrorCode], [true, 'PDF_HTTP_ERROR']);
    controle('pdf : message du service relayé', rp.extractionError, 'Gotenberg indisponible');
    controle('🔴 pdf : le BASE64 ne part plus en traduction', rp.document.content, '');
    controle('pdf : le base64 était bien dans l\'item amont', PREV.document.content.startsWith('JVBERi0'), true);
  });

  // ───────────────────────────────────────────────────────────────────────
  await section('6. La porte `Extraction réussie ?` route vraiment (expression évaluée)', async () => {
    const porte = nd(DTW, 'Extraction réussie ?').parameters.conditions;
    controle('le nœud existe et compare un booléen', porte.conditions[0].operator.type, 'boolean');
    const gauche = porte.conditions[0].leftValue;
    const droite = porte.conditions[0].rightValue;
    const evalue = json => resoudre(gauche, json) === droite;

    controle('extraction réussie → sortie vraie', evalue({ extractionFailed: false }), true);
    controle('extraction en échec → sortie fausse', evalue({ extractionFailed: true }), false);
    // `Passthrough (text/pages)` ne pose pas le champ : il ne doit surtout pas être traité
    // comme un échec, sinon tout document déjà textuel serait refusé.
    controle('champ absent (chemin text/pages) → sortie vraie', evalue({}), true);

    const sorties = DTW.w.connections['Extraction réussie ?'].main.map(o => o.map(d => d.node));
    controle('câblage : vrai → suite normale, faux → échec', sorties, [['Update After Extraction'], ['Échec extraction']]);
    controle('`Merge` n\'alimente plus directement la suite', DTW.w.connections['Merge'].main[0].map(d => d.node), ['Extraction réussie ?']);
  });

  // ───────────────────────────────────────────────────────────────────────
  await section('7. L\'échec traverse jusqu\'au rappel signé et au PATCH failed', async () => {
    const img = await reponseImageOcr('mistral_shoftim_p1_entetes_tableau_markdown.json', { vide: true });
    const ro = await execCode(DTW, 'Parse OCR Result', http200(img.json), { 'Prepare Response': PREV });
    const ec = await execCode(DTW, 'Échec extraction', { json: ro });
    controle('identité du job conservée', [ec.jobId, ec.projectId], ['doc_629', 'proj-629']);
    controle('code d\'erreur transporté', ec.errorCode, 'OCR_EMPTY_TEXT');
    controle('rappel reconnu', [ec.hasCallback, ec.callbackUrl], [true, 'https://chat.api.test/rappel']);

    const patch = nd(DTW, 'Marquer échec extraction').parameters;
    controle('PATCH sur le job de CETTE exécution', resoudre(patch.url, ec), 'http://torah.api.test/api/v2/jobs/doc_629');
    const corps = JSON.parse(resoudre(patch.jsonBody, ec));
    controle('statut demandé : failed', corps.status, 'failed');
    controle('code reporté tel quel', corps.error.code, 'OCR_EMPTY_TEXT');

    const pe = await execCode(DTW, 'Prepare Error Callback', { json: ec });
    const rappel = JSON.parse(pe.corps_json);
    controle('rappel : succès faux, statut failed', [rappel.success, rappel.status], [false, 'failed']);
    controle('rappel : le code est celui de l\'extraction', rappel.error.code, 'OCR_EMPTY_TEXT');
    controle('rappel : signature possible', pe.rappel_signable, true);
    controle('rappel : le corps signé est CELUI qui part', pe.corps_json, JSON.stringify(pe.callbackBody));

    const sign = nd(DTW, 'Sign Error Callback').parameters;
    controle('la signature porte sur corps_json', sign.value, '={{ $json.corps_json }}');
    const envoi = nd(DTW, 'Send Error Callback').parameters;
    controle('le corps envoyé est le corps signé', envoi.jsonBody, '={{ $json.corps_json }}');

    // Un échec de traduction (l'autre entrée de ce nœud) garde son code historique.
    const pt = await execCode(DTW, 'Prepare Error Callback', { json: { jobId: 'doc_629', error: 'boom' } });
    controle('sans errorCode, le code historique est conservé', JSON.parse(pt.corps_json).error.code, 'TRANSLATION_ERROR');
  });

  // ───────────────────────────────────────────────────────────────────────
  await section('8. Discriminants : les anciennes lectures font TOMBER les contrôles', async () => {
    const img = await reponseImageOcr('mistral_shoftim_p1_entetes_tableau_markdown.json');
    const ANCIEN_OCR = `
const input = $input.first().json;
const prevData = $('Prepare Response').first().json;
const data = input.body || input;
const statusCode = input.statusCode || 200;
let extractedText = '';
let extractionError = null;
if (statusCode >= 400 || data.error) {
  extractionError = data.error?.message || \`OCR failed: HTTP \${statusCode}\`;
} else {
  extractedText = data.text || data.content || data.ocr_text || '';
}
return [{ json: { ...prevData, document: { ...prevData.document, type: 'text', content: extractedText, extractedFrom: 'ocr' }, totalPages: 1, extractionError } }];`;
    const vieux = await execCode(DTW, 'Parse OCR Result', http200(img.json), { 'Prepare Response': PREV }, ANCIEN_OCR);
    controle('ancien OCR : texte VIDE sur une vraie réponse', vieux.document.content, '');
    controle('ancien OCR : extractionError restait null', vieux.extractionError, null);
    controleAbsents('ancien OCR : aucun champ d\'échec du tout', [vieux.extractionFailed, vieux.extractionErrorCode]);

    const pdf = reponsePdfExtractor({ texte: 'du texte', pages: 35 });
    const ANCIEN_PDF = `
const input = $input.first().json;
const prevData = $('Prepare Response').first().json;
const data = input.body || input;
const statusCode = input.statusCode || 200;
let extractedText = '';
let pages = [];
let totalPages = prevData.totalPages;
if (statusCode >= 400 || data.error) {
  extractedText = prevData.document.content || '';
} else {
  extractedText = data.text || data.content || '';
  pages = data.pages || [];
  totalPages = data.page_count || pages.length || 1;
}
return [{ json: { ...prevData, document: { ...prevData.document, type: 'text', content: extractedText, pages }, totalPages } }];`;
    const vieuxPdf = await execCode(DTW, 'Parse PDF Result', http200(pdf), { 'Prepare Response': { ...PREV, documentType: 'pdf' } }, ANCIEN_PDF);
    controle('ancien PDF : texte VIDE', vieuxPdf.document.content, '');
    controle('ancien PDF : 35 pages devenaient 1', vieuxPdf.totalPages, 1);

    const vieuxErr = await execCode(DTW, 'Parse PDF Result',
      { json: { statusCode: 500, headers: {}, body: { error: { message: 'boom' } } } },
      { 'Prepare Response': { ...PREV, documentType: 'pdf' } }, ANCIEN_PDF);
    controle('🔴 ancien PDF : le base64 partait en traduction', vieuxErr.document.content, PREV.document.content);

    // Le code en service ne doit PLUS contenir les anciennes lectures.
    const srcOcr = nd(DTW, 'Parse OCR Result').parameters.jsCode;
    const srcPdf = nd(DTW, 'Parse PDF Result').parameters.jsCode;
    controle('plus de lecture nue `data.text ||` dans l\'OCR', /=\s*data\.text\s*\|\|/.test(srcOcr), false);
    controle('plus de repli sur document.content dans le PDF', /prevData\.document\.content\s*\|\|/.test(srcPdf), false);
  });

  // ───────────────────────────────────────────────────────────────────────
  await section('9. Ce que la correction ne doit PAS avoir changé', async () => {
    const pass = await execCode(DTW, 'Passthrough (text/pages)', { json: {} }, { 'Prepare Response': PREV });
    controle('chemin text/pages : item transmis tel quel', pass.jobId, 'doc_629');
    controle('chemin text/pages : aucun champ d\'échec ajouté', pass.extractionFailed, undefined);

    // Compatibilité descendante : si un appelant remonte un jour le texte à la racine,
    // il doit continuer à être lu — on a AJOUTÉ un niveau, pas remplacé l'autre.
    const racine = await execCode(DTW, 'Parse OCR Result', http200({ success: true, text: 'texte à la racine' }), { 'Prepare Response': PREV });
    controle('lecture de secours au premier niveau conservée', [racine.document.content, racine.extractionSource], ['texte à la racine', 'text']);

    const sansCompte = reponsePdfExtractor({ texte: 'une page', pages: null });
    const rs = await execCode(DTW, 'Parse PDF Result', http200(sansCompte), { 'Prepare Response': { ...PREV, documentType: 'pdf', totalPages: 4 } });
    controle('page_count absent : repli sur totalPages amont', rs.totalPages, 4);
    controle('page_count absent : extraction quand même réussie', rs.extractionFailed, false);

    const noeuds = DTW.w.nodes.map(n => n.name);
    controle('les trois nœuds attendus sont présents', ['Extraction réussie ?', 'Échec extraction', 'Marquer échec extraction'].every(n => noeuds.includes(n)), true);
    controle('`Error Handler` reste sans entrée (code mort connu, hors #629)',
      Object.values(DTW.w.connections).some(d => (d.main || []).some(o => o.some(t => t.node === 'Error Handler'))), false);
  });

  console.log(`\n════════ ${total - echecs.length}/${total} contrôles passés ════════`);
  if (echecs.length) {
    console.log('\nÉchecs :');
    echecs.forEach(e => console.log('  · ' + e));
    process.exit(1);
  }
})();
