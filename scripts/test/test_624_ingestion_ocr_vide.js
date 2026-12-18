#!/usr/bin/env node
/**
 * RAG - Ingest : l'extraction lisait le texte au mauvais niveau — n8n-workflows#624.
 *
 *     node scripts/test/test_624_ingestion_ocr_vide.js
 *
 * Le défaut d'origine
 * -------------------
 * `Extract Content`, chemin PDF scanné, lisait `ocr.text` au premier niveau de la réponse
 * de `MCP - PDF OCR`, qui n'y met RIEN : son texte est dans `data.text`. `extractedText`
 * valait donc la chaîne vide pour TOUT PDF scanné.
 *
 * Deux défauts de la MÊME nature, trouvés en vérifiant les quatre autres chemins — c'est
 * la seule partie du travail qui pouvait les trouver, et la relecture de l'OCR seul les
 * aurait laissés en place :
 *   · `MCP - Transcriber` rend `transcript` / `data.transcript`, pas `transcription` ;
 *     les DEUX lectures du chemin audio/vidéo valaient `undefined` ;
 *   · `MCP - Speaker Identifier` met `transcript_full` DANS `data` ; la lecture au premier
 *     niveau du chemin `meeting` valait `undefined`.
 *
 * Ce que ce test protège
 * ----------------------
 *  1. la FORME RÉELLE des cinq réponses, mesurée en exécutant les nœuds des workflows
 *     appelés — jamais une forme recopiée à la main ;
 *  2. un PDF scanné rend le texte réel, non vide, avec `char_count` cohérent, et
 *     `Chunk Text` produit des tranches ;
 *  3. une extraction à 0 caractère est REFUSÉE et NOMMÉE, sur l'OCR comme sur les autres
 *     chemins, avec un `error_code` que `Prepare Callback Error` relit vraiment ;
 *  4. les discriminants : on réinjecte chaque ancienne lecture dans le source extrait du
 *     JSON et on vérifie que le contrôle correspondant TOMBE. Un contrôle qui ne
 *     discrimine pas ne protège rien ;
 *  5. un contrôle par chemin, contre la forme réelle de la réponse concernée ;
 *  6. ce que la correction ne doit PAS avoir changé.
 *
 * Les réponses d'OCR sont de VRAIES réponses Mistral mesurées le 2026-09-17
 * (scripts/test/fixtures/ocr_363/), repassées dans les nœuds de `MCP - PDF OCR`.
 * Le test exécute le JavaScript extrait du JSON des workflows : c'est le code importé qui
 * est testé, pas une copie.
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
const RAG = charger('RAG_-_Ingest_(RFC-099).json');
const PDF = charger('MCP_-_PDF_OCR.json');
const OFF = charger('MCP_-_Office_Extractor.json');
const TRS = charger('MCP_-_Transcriber.json');
const SPK = charger('MCP_-_Speaker_Identifier.json');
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
async function section(titre, fn) {
  console.log(`\n${titre}`);
  try { await fn(); } catch (e) { total++; echecs.push(titre); console.log(`  ❌ la section a levé : ${e.stack}`); }
}

/**
 * Un Code node dans un bac à sable proche de n8n : ni require, ni process ; `this.helpers`
 * fourni ; `$('nom')` rend `prev[nom]` par `.first()`, `.all()` ET `.item` — les trois
 * formes servent dans les nœuds rejoués ici. `source` permet de réinjecter une ANCIENNE
 * version du code (les discriminants) sans jamais toucher au fichier.
 */
async function execCode(wf, nom, item, prev = {}, helpers = null, source = null) {
  const src = source !== null ? source : nd(wf, nom).parameters.jsCode;
  if (typeof src !== 'string') return { erreur: `nœud ${nom} absent` };
  const items = [item];
  try {
    const fn = vm.runInNewContext(`(async function(){${src}\n})`, {
      $input: { first: () => items[0], all: () => items },
      $: n => ({ first: () => ({ json: prev[n] }), all: () => [{ json: prev[n] }], item: { json: prev[n] } }),
      Buffer,
      JSON, Date, Math, String, Number, Object, Array, RegExp, Error,
    }, { timeout: 5000 });
    const h = helpers || { httpRequest: async () => { throw new Error('helpers.httpRequest appele sans etre attendu') } };
    const r = await fn.call({ helpers: h });
    const item = Array.isArray(r) ? r[0] : r;
    // n8n déballe l'item : les nœuds de ce dépôt rendent indifféremment
    // `{ … }`, `[{ … }]` ou `[{ json: { … } }]`, et le nœud suivant ne voit que
    // le contenu de `json`. Sans ce déballage, la moitié des réponses rejouées
    // ici arriveraient enveloppées — et le test exercerait une forme que la
    // production ne produit jamais.
    return (item && typeof item === 'object' && item.json !== undefined) ? item.json : item;
  } catch (e) {
    return { erreur: `${nom} a leve ${e.message}`, message: e.message };
  }
}

/** Résout un paramètre comme n8n : expression seulement s'il commence par « = ». */
function resoudre(valeur, json, prev = {}) {
  if (typeof valeur !== 'string' || !valeur.startsWith('=')) return valeur;
  const evaluer = expr => vm.runInNewContext(`(${expr})`, { $json: json, $: n => ({ first: () => ({ json: prev[n] }) }), JSON });
  const seul = valeur.match(/^=\{\{([\s\S]*)\}\}$/);
  if (seul && !seul[1].includes('}}')) return evaluer(seul[1]);
  return valeur.slice(1).replace(/\{\{([\s\S]*?)\}\}/g, (_, expr) => {
    const v = evaluer(expr);
    return typeof v === 'string' ? v : String(JSON.stringify(v));
  });
}

/**
 * ⚠️ n8n ne transmet d'une erreur levée dans un Code node que ce qui suit le DERNIER
 * « : », suffixé de « [line N] » (mesuré, n8n-workflows#493). On simule la troncature
 * AVANT de donner l'erreur à `Prepare Callback Error` : sans elle, le test prouverait que
 * le code est relu dans un message que la production ne reçoit jamais sous cette forme.
 */
const tronquerCommeN8n = (msg) => {
  const s = String(msg || '');
  const i = s.lastIndexOf(':');
  return (i === -1 ? s : s.slice(i + 1)).trim() + ' [line 42]';
};

// ═══════════════════════════════════════════════════════════════════════════
// Les CINQ réponses, produites en exécutant les nœuds des workflows appelés.
// ═══════════════════════════════════════════════════════════════════════════
const fixture = nom => JSON.parse(fs.readFileSync(path.join(FIX, nom), 'utf8'));

/** `MCP - PDF OCR`, chemin synchrone, sur une vraie réponse Mistral. */
async function reponseOcr(nomFixture) {
  const f = fixture(nomFixture);
  const body = {
    provider: 'mistral',
    file_url: 'https://f003.backblazeb2.test/file/azy-ocr/t1/scan.pdf?Authorization=SIGNATURE',
    mistral_api_key: 'mk-test-624-CLE-SECRETE-0123456789',
    user_id: 'rag-ingest', guild_id: 'rag', user_request: 'RAG ingestion extraction',
  };
  const v = await execCode(PDF, 'Validate Input', { json: { body, headers: {}, query: {} } });
  const http = { statusCode: f.mesure.statut_http, statusMessage: '', headers: { 'content-type': 'application/json' }, body: JSON.parse(JSON.stringify(f.reponse)) };
  const sortie = await execCode(PDF, 'Normalize Mistral (Sync)', { json: http }, { 'Validate Input': v });
  const rep = nd(PDF, 'Respond (Sync)').parameters;
  return { valide: v.valid, json: JSON.parse(resoudre(rep.responseBody, sortie)) };
}

/** `MCP - Office Extractor` : `Format Response` puis `Build Assets`, sur du XHTML Tika. */
async function reponseOffice(xhtml) {
  const fr = await execCode(OFF, 'Format Response', { json: { data: xhtml } });
  const ba = await execCode(OFF, 'Build Assets', { json: fr }, { 'Format Response': fr });
  const rep = nd(OFF, 'Respond').parameters;
  return JSON.parse(resoudre(rep.responseBody, ba));
}
const XHTML_TIKA = '<html><body><div class="page"><p>Rapport trimestriel — chiffres consolidés.</p>'
  + '<p>Le chiffre d\'affaires progresse de 12 %, porté par l\'Europe du Sud.</p></div></body></html>';

/** `MCP - Transcriber` : `Validate Input` puis `Format Response` sur une réponse Gemini. */
async function reponseTranscription(texte) {
  const body = {
    video_url: 'https://www.youtube.test/watch?v=abc', operation: 'transcribe', language: 'fr',
    api_key: 'AIza-test-624', user_id: 'rag-ingest', guild_id: 'rag',
  };
  const v = await execCode(TRS, 'Validate Input', { json: { body, headers: {}, query: {} } });
  const http = {
    statusCode: 200, headers: {},
    body: {
      candidates: [{ content: { parts: [{ text: texte }] }, finishReason: 'STOP' }],
      modelVersion: 'gemini-3.6-flash',
      usageMetadata: { promptTokenCount: 1676, candidatesTokenCount: 120, totalTokenCount: 1796 },
    },
  };
  const fr = await execCode(TRS, 'Format Response', { json: http }, { 'Validate Input': v });
  const rep = nd(TRS, 'Respond').parameters;
  return { valide: v.valide, erreurs: v.erreurs || null, json: JSON.parse(resoudre(rep.responseBody, fr)) };
}

/** `MCP - Speaker Identifier` : `Format Response` sur un transcript AssemblyAI. */
async function reponseDiarisation(utterances) {
  const transcript = { id: 'tr-624', audio_duration: 61, language_code: 'fr', utterances };
  const amont = { options: {}, startTime: Date.now() - 1200, user_id: 'rag-ingest', guild_id: 'rag', user_request: 'RAG ingestion extraction' };
  const fr = await execCode(SPK, 'Format Response', { json: transcript }, { 'Store Transcript ID': amont });
  const rep = nd(SPK, 'Respond Success').parameters;
  return JSON.parse(resoudre(rep.responseBody, fr));
}
const UTTERANCES = [
  { speaker: 'speaker_a', text: 'On ouvre la seance sur le budget 2027.', start: 0, end: 4200, confidence: 0.94 },
  { speaker: 'speaker_b', text: 'Je propose de commencer par les investissements.', start: 4300, end: 9100, confidence: 0.91 },
];

// ═══════════════════════════════════════════════════════════════════════════
// Rejeu de `Extract Content` : un faux réseau qui rend les réponses ci-dessus.
// ═══════════════════════════════════════════════════════════════════════════
const CONTEXTE = {
  source_id: 'src-624', tenant_id: 't1', scope_id: 'sc1',
  file_url: 'https://f003.backblazeb2.test/file/azy-ocr/t1/scan.pdf?Authorization=SIGNATURE',
  url: null, mistral_api_key: 'mk-test-624-CLE-SECRETE-0123456789',
  assemblyai_api_key: 'aai-test-624', callback_urls: { complete: 'https://chat.api.test/c', error: 'https://chat.api.test/e' },
  start_time: Date.now(),
};

/**
 * @param reponses  { 'pdf-ocr': …, 'office-extractor': …, … } ; une fonction reçoit le corps.
 * @param brut      ce que rend le GET du chemin texte brut.
 */
function fauxReseau(reponses, brut) {
  const appels = [];
  return {
    appels,
    helpers: {
      httpRequest: async opts => {
        appels.push({ method: opts.method, url: opts.url, body: opts.body });
        if (opts.method === 'GET') return brut;
        const chemin = String(opts.url).split('/webhook/')[1];
        if (!(chemin in reponses)) throw new Error('ECONNREFUSED ' + chemin);
        const r = reponses[chemin];
        const corps = typeof r === 'function' ? r(opts.body) : r;
        return { statusCode: 200, headers: {}, body: JSON.parse(JSON.stringify(corps)) };
      },
    },
  };
}

async function extraire(fileType, reponses, brut = '', ctx = CONTEXTE, source = null, corpsWebhook) {
  const res = fauxReseau(reponses, brut);
  const amont = { context: { ...ctx, file_type: fileType } };
  // ⚠️ #630 : la clé Google du chemin audio/vidéo est relue dans le CORPS du
  // webhook (`Validate Payload` ne la retourne pas, pour ne pas la recopier dans
  // les données d'exécution). Sans ce nœud dans le bac à sable, `Extract Content`
  // lève — et c'est bien ce qui doit arriver en production si personne n'envoie
  // la clé. Passer `corpsWebhook: {}` pour exercer ce refus.
  const corps = corpsWebhook === undefined ? { google_api_key: 'AIza-test-630' } : corpsWebhook;
  const sortie = await execCode(RAG, 'Extract Content', { json: amont },
    { 'Prepare Callback Start': amont, 'Verify HMAC': { body: corps } }, res.helpers, source);
  return { sortie, appels: res.appels };
}

/** Le code du nœud, avec UN remplacement — pour réinjecter une ancienne lecture. */
function sourceAvec(ancien, nouveau) {
  const src = nd(RAG, 'Extract Content').parameters.jsCode;
  if (src.indexOf(ancien) === -1) throw new Error('motif introuvable pour le discriminant — ' + ancien);
  return src.replace(ancien, nouveau);
}

// ═══════════════════════════════════════════════════════════════════════════
async function principal() {
  const ocrOk = await reponseOcr('mistral_shoftim_p2_entetes.json');
  const offOk = await reponseOffice(XHTML_TIKA);
  const trOk = await reponseTranscription('[00:00] On demarre la revue de projet.\n[00:12] Le lot deux est livre.');
  const spOk = await reponseDiarisation(UTTERANCES);

  await section('1. Forme RÉELLE des réponses appelées (nœuds des workflows appelés, exécutés)', () => {
    controle('pdf-ocr : validé, success, et AUCUN `text` au premier niveau',
      [ocrOk.valide, ocrOk.json.success, ocrOk.json.text === undefined], [true, true, true]);
    // ⚠️ RESSERRÉ après n8n-workflows#626 (fusionnée le 12/12). Ce contrôle fige le
    // CONTRAT entre `MCP - PDF OCR` et ses appelants : il doit donc changer quand
    // l'enveloppe change, et c'est précisément à ça qu'il sert. #626 a retiré de la
    // RÉPONSE le diagnostic interne `_trace` (pile axios, chemins d'installation) ainsi
    // que `file_url`, `user_id`, `guild_id` et `user_request`, que ni le MCP ni
    // `RAG - Ingest` ne lisent. Ce qui compte pour #624 est inchangé et reste vérifié
    // ci-dessous : le texte est dans `data.text` et nulle part ailleurs.
    controle('pdf-ocr : clés de premier niveau mesurées (enveloppe #626)',
      Object.keys(ocrOk.json).sort(),
      ['data', 'meta', 'success']);
    controle('pdf-ocr : le diagnostic interne ne sort plus (#626)',
      ['_trace', 'file_url', 'user_id', 'guild_id', 'user_request'].filter(k => k in ocrOk.json), []);
    controle('pdf-ocr : le texte est dans `data.text`, non vide',
      [typeof ocrOk.json.data.text, ocrOk.json.data.text.length > 100], ['string', true]);

    controle('office-extractor : `text` au PREMIER NIVEAU, non vide (chemin déjà juste)',
      [typeof offOk.text, offOk.text.length > 20, offOk.data === undefined], ['string', true, true]);

    controle('video-transcription : corps accepté par son Validate Input', trOk.valide, true);
    controle('video-transcription : le champ est `transcript`, PAS `transcription`',
      [typeof trOk.json.transcript, typeof trOk.json.data.transcript,
        trOk.json.transcription === undefined, trOk.json.data.transcription === undefined],
      ['string', 'string', true, true]);

    controle('speaker-identifier : `transcript_full` est DANS `data`, pas au premier niveau',
      [typeof spOk.data.transcript_full, spOk.transcript_full === undefined], ['string', true]);
  });

  await section('2. PDF : Tika seul, et le seuil REFUSE au lieu d\'aiguiller', async () => {
    // 🔴 La branche OCR Mistral a été RETIRÉE le 2026-12-18 (#630 branche B,
    // trace écrite de l'api sur l'issue) : un PDF que chat.api juge scanné ne
    // nous arrive jamais en `pdf`, il arrive en `md` avec l'adresse signée du
    // texte. Les contrôles « Tika puis OCR » de ce bloc portaient donc sur un
    // chemin qui n'existe plus. Le défaut de #624 était réel et mesuré — 645
    // caractères dans `ocr.data.text`, rien dans `ocr.text` — mais il n'y a
    // plus de lecture à protéger : il reste un SEUIL, et son nouveau rôle.
    const natif = 'Texte natif restitue par Tika, assez long pour depasser sans ambiguite le seuil des cent caracteres exiges par le garde-fou.';  // 124 caracteres, au-dessus du seuil
    const { sortie, appels } = await extraire('pdf', {
      'office-extractor': { success: true, text: natif, char_count: natif.length },
    });
    controle('un SEUL webhook est appelé, et c\'est Tika',
      appels.filter(a => a.method === 'POST').map(a => String(a.url).split('/webhook/')[1]),
      ['office-extractor']);
    controle('méthode = tika_pdf_native, extraction_success vrai',
      [sortie.extraction_method, sortie.extraction_success], ['tika_pdf_native', true]);
    controle('char_count = longueur du texte natif', sortie.char_count, natif.length);
    controle('char_count et file_size_bytes cohérents avec extracted_text',
      [sortie.char_count, sortie.file_size_bytes], [sortie.extracted_text.length, sortie.extracted_text.length]);

    const chunk = await execCode(RAG, 'Chunk Text', { json: sortie }, { 'Extract Content': sortie });
    controle('Chunk Text produit au moins une tranche, et pas zéro',
      [chunk.chunk_count > 0, chunk.chunk_count === chunk.chunks.length], [true, true]);
    controle('aucune tranche vide', chunk.chunks.filter(c => c.char_count === 0).length, 0);

    // ⚠️ LE POINT DE BASCULE : avant, 1 à 99 caractères partaient à l'OCR.
    // Sans refus, ils seraient désormais indexés comme un document COMPLET —
    // le défaut de #624 déplacé d'un cran, pas corrigé.
    const court = 'Trois mots seulement.';
    const sousSeuil = await extraire('pdf', {
      'office-extractor': { success: true, text: court, char_count: court.length },
    });
    controle('sous le seuil : le nœud LÈVE, il n\'indexe rien',
      [typeof sousSeuil.sortie.erreur, sousSeuil.sortie.extraction_success === undefined], ['string', true]);
    controle('sous le seuil : le code est EN TÊTE du message',
      /^n8n_extraction_failed /.test(sousSeuil.sortie.message), true);
    controle('sous le seuil : le message donne le COMPTE et le minimum',
      [new RegExp(String(court.length) + ' caracteres').test(sousSeuil.sortie.message),
       /minimum 100/.test(sousSeuil.sortie.message)], [true, true]);
    controle('sous le seuil : le message dit quoi faire (file_type md)',
      /file_type md/.test(sousSeuil.sortie.message), true);
    controle('sous le seuil : AUCUN deux-points (sinon n8n tronque)',
      sousSeuil.sortie.message.indexOf(':'), -1);
    controle('sous le seuil : AUCUN appel à pdf-ocr',
      sousSeuil.appels.filter(a => /pdf-ocr/.test(String(a.url))).length, 0);
    controle('⚠️ exactement 100 caractères PASSENT (la borne est inclusive)',
      (await extraire('pdf', { 'office-extractor': { success: true, text: 'x'.repeat(100) } }))
        .sortie.extraction_method, 'tika_pdf_native');
    controle('⚠️ 99 caractères sont REFUSÉS', typeof (await extraire('pdf',
      { 'office-extractor': { success: true, text: 'x'.repeat(99) } })).sortie.erreur, 'string');
  });

  await section('3. Une extraction à 0 caractère est REFUSÉE et NOMMÉE', async () => {
    // (a) Tika : réponse `success: true` dont le texte est vide.
    const a = await extraire('pdf', { 'office-extractor': { success: true, text: '' } });
    controle('Tika vide : le nœud LÈVE (sortie d\'erreur), il ne rend pas d\'item',
      [typeof a.sortie.erreur, a.sortie.extraction_success === undefined], ['string', true]);
    controle('Tika vide : le code `n8n_extraction_failed` est EN TÊTE du message',
      /^n8n_extraction_failed /.test(a.sortie.message), true);
    controle('Tika vide : le message nomme le compte lu (0) et le minimum',
      [/0 caracteres/.test(a.sortie.message), /minimum 100/.test(a.sortie.message)], [true, true]);
    // Le refus GÉNÉRIQUE de fin de nœud, qui nomme la méthode et les champs lus,
    // reste vérifié — sur un type qui l'emprunte encore, puisque le PDF est
    // désormais refusé plus tôt, dans sa branche.
    const txtVide = await extraire('txt', {}, '');
    controle('refus générique : nomme la méthode, les champs lus et les clés reçues',
      [/raw_text/.test(txtVide.sortie.message), /corps HTTP/.test(txtVide.sortie.message),
       /octets recus/.test(txtVide.sortie.message)], [true, true, true]);
    controle('Tika vide : AUCUN deux-points dans le message levé (sinon n8n le tronque)',
      a.sortie.message.indexOf(':'), -1);
    controle('OCR vide : ni l\'URL signée, ni l\'hôte interne, ni le port ne fuient',
      [/backblaze/.test(a.sortie.message), /localhost/.test(a.sortie.message), /5678/.test(a.sortie.message)],
      [false, false, false]);

    // (b) un AUTRE chemin : bureautique, texte vide au premier niveau.
    const b = await extraire('docx', { 'office-extractor': { success: true, text: '   \n ', char_count: 0 } });
    controle('docx vide : LÈVE aussi, avec le même code et la méthode tika nommée',
      [/^n8n_extraction_failed /.test(b.sortie.message), /tika/.test(b.sortie.message)], [true, true]);

    // (c) un TROISIÈME chemin : texte brut téléchargé vide.
    const c = await extraire('txt', {}, '');
    controle('txt vide : LÈVE, et le motif dit que 0 octet a été reçu',
      [/^n8n_extraction_failed /.test(c.sortie.message), /octets recus 0/.test(c.sortie.message)], [true, true]);

    // (d) le code survit à la troncature de n8n ET est relu par Prepare Callback Error.
    const tronque = tronquerCommeN8n(a.sortie.message);
    controle('le message survit à la troncature de n8n (rien à couper)',
      tronque, a.sortie.message + ' [line 42]');
    const amontVal = { callback_urls: CONTEXTE.callback_urls, source_id: CONTEXTE.source_id, tenant_id: 't1' };
    const rappel = await execCode(RAG, 'Prepare Callback Error',
      { json: { error: { message: tronque } } }, { 'Validate Payload': amontVal });
    controle('Prepare Callback Error en fait `error_code: n8n_extraction_failed`, stage process',
      [rappel.body.error_code, rappel.body.stage], ['n8n_extraction_failed', 'process']);
    controle('le « [line N] » de n8n est retiré du message envoyé à chat.api',
      /\[line \d+\]/.test(rappel.body.error_message), false);
  });

  await section('4. Les discriminants : chaque ancienne lecture réinjectée fait TOMBER son contrôle', async () => {
    // (1) 🔴 Le défaut de l'issue — `ocr.text` lu au premier niveau — n'a plus
    // de code à protéger : la branche OCR a été retirée le 2026-12-18 (#630 B).
    // Le discriminant qui compte désormais est celui du GARDE-FOU : sans son
    // refus, un PDF de quelques caractères est indexé comme document complet,
    // ce qui est le défaut de #624 déplacé d'un cran.
    const court = 'Trois mots seulement.';
    const sansGardeFou = sourceAvec(
      "  if (viaTika.length < NATIVE_MIN_CHARS) {",
      "  if (false) {");
    const g = await extraire('pdf', { 'office-extractor': { success: true, text: court } },
                             '', CONTEXTE, sansGardeFou);
    controle('SANS le garde-fou : 21 caractères indexés comme document COMPLET',
      [g.sortie.extraction_success, g.sortie.char_count], [true, court.length]);
    const trancheCourte = await execCode(RAG, 'Chunk Text', { json: g.sortie }, { 'Extract Content': g.sortie });
    controle('… et Chunk Text en fait une tranche, donc le RAG indexe trois mots',
      trancheCourte.chunk_count, 1);

    // (2) 🔴 La branche transcription N'EXISTE PLUS : fermée par la branche B de
    // #630 (arbitrage du 14/12, aucune clé de fournisseur dans la charge utile).
    // Le discriminant d'origine portait sur une lecture de champ qui n'a plus
    // lieu. Ce qui reste à prouver, et qui est l'esprit même de #624 : l'échec
    // est NOMMÉ et n'accuse pas le fichier.
    const t = await extraire('mp4', { 'video-transcription': trOk.json }, '', CONTEXTE);
    controle('mp4 → refus nommé par le TYPE, jamais attribué au fichier',
      [/^n8n_extraction_failed /.test(t.sortie.message || ''),
       /non pris en charge/.test(t.sortie.message || ''),
       /\b(vide|illisible)\b|0 caract/.test(t.sortie.message || '')],
      [true, true, false]);

    // (3) 🔴 Même chose pour la diarisation : branche fermée par #630 B.
    const sp2 = await extraire('meeting', { 'speaker-identifier': spOk }, '', CONTEXTE);
    controle('meeting → refus nommé par le TYPE',
      [/^n8n_extraction_failed /.test(sp2.sortie.message || ''),
       /non pris en charge/.test(sp2.sortie.message || '')], [true, true]);

    // (4) Le code en tête : sans lui, `Prepare Callback Error` retombe sur le code générique.
    const amontVal = { callback_urls: CONTEXTE.callback_urls, source_id: CONTEXTE.source_id, tenant_id: 't1' };
    const generique = await execCode(RAG, 'Prepare Callback Error',
      { json: { error: { message: tronquerCommeN8n('Extraction resulted in empty content') } } },
      { 'Validate Payload': amontVal });
    controle('ANCIEN message sans code en tête → `n8n_processing_failed` chez chat.api',
      generique.body.error_code, 'n8n_processing_failed');
  });

  await section('5. Les CINQ chemins, un par un, contre la forme réelle de leur réponse', async () => {
    const pdfNatif = await extraire('pdf', { 'office-extractor': offOk });
    controle('① pdf natif  — `off.text` (premier niveau) → tika_pdf_native, texte réel',
      [pdfNatif.sortie.extraction_method, pdfNatif.sortie.char_count === offOk.text.trim().length,
        pdfNatif.sortie.extraction_success],
      ['tika_pdf_native', true, true]);

    // ② 🔴 Le chemin OCR n'existe plus (#630 B) : un PDF sans texte natif
    // suffisant est refusé ici même, il ne part plus à Mistral.
    const pdfScan = await extraire('pdf', { 'office-extractor': { success: true, text: '' } });
    controle('② pdf sans texte natif — refusé, et aucun appel à pdf-ocr',
      [/non pris en charge|sans texte natif/.test(pdfScan.sortie.message || ''),
       (pdfScan.appels || []).filter(x => /pdf-ocr/.test(String(x.url))).length],
      [true, 0]);

    // ③ et ④ 🔴 audio/vidéo et réunion ne sont PLUS ingérés (#630, branche B).
    // L'ancienne attente — « le chemin aboutit avec du texte réel » — décrirait
    // aujourd'hui un chemin qui n'existe pas. L'invariant qui les remplace est
    // plus fort : ils sont refusés AVANT tout appel, donc aucune extraction
    // vide ne peut plus être attribuée au fichier.
    const audio = await extraire('mp4', { 'video-transcription': trOk.json });
    controle('③ audio/vidéo — refusé par son type, aucun appel',
      [/non pris en charge/.test(audio.sortie.message || ''), (audio.appels || []).length],
      [true, 0]);
    const reunion = await extraire('meeting', { 'speaker-identifier': spOk });
    controle('④ meeting — refusé par son type, aucun appel',
      [/non pris en charge/.test(reunion.sortie.message || ''), (reunion.appels || []).length],
      [true, 0]);

    const txt = await extraire('txt', {}, 'Contenu brut telecharge, deux phrases. Et la seconde.');
    controle('⑤ texte brut — corps du GET → raw_text, aucun webhook appelé',
      [txt.sortie.extraction_method, txt.sortie.char_count,
        txt.appels.filter(a => a.method === 'POST').length],
      ['raw_text', 'Contenu brut telecharge, deux phrases. Et la seconde.'.length, 0]);

    // Un `success: false` reste refusé sur chaque chemin, avec le code en tête.
    for (const [type, reps] of [
      ['pdf', { 'office-extractor': { success: true, text: '' }, 'pdf-ocr': { success: false, error: { message: 'cle refusee' } } }],
      ['mp4', { 'video-transcription': { success: false, statut: 400, error: { message: 'api_key requise' } } }],
      ['meeting', { 'speaker-identifier': { success: false, error: { message: 'audio illisible' } } }],
      ['docx', { 'office-extractor': { success: false, error: { message: 'tika hors service' } } }],
    ]) {
      const r = await extraire(type, reps);
      controle(`refus amont sur « ${type} » → code en tête, aucun deux-points`,
        [/^n8n_extraction_failed /.test(r.sortie.message || ''), (r.sortie.message || ':').indexOf(':')],
        [true, -1]);
    }

    const inconnu = await extraire('cbz', {});
    controle('type non implémenté → refus nommé, code en tête',
      [/^n8n_extraction_failed /.test(inconnu.sortie.message), /cbz/.test(inconnu.sortie.message)], [true, true]);
  });

  await section('6. Ce que la correction ne doit PAS avoir changé', async () => {
    const W = RAG.w;
    controle('JSON indenté à 2 espaces, UTF-8 non échappé',
      [RAG.brut.startsWith('{\n  "name"'), /\\u00e9/.test(RAG.brut)], [true, false]);
    controle('aucune clé activeVersion (copie périmée du câblage)',
      [Object.keys(W).includes('activeVersion'), W.nodes.filter(n => 'activeVersion' in n).length], [false, 0]);
    controle('noms et ids de nœuds uniques',
      [new Set(W.nodes.map(n => n.name)).size, new Set(W.nodes.map(n => n.id)).size],
      [W.nodes.length, W.nodes.length]);
    const noms = new Set(W.nodes.map(n => n.name));
    const orphelins = Object.entries(W.connections).flatMap(([src, c]) => [src, ...(c.main || []).flat().map(x => x.node)]).filter(n => !noms.has(n));
    controle('connexions vers des nœuds existants', [...new Set(orphelins)], []);
    controle('chemin du webhook d\'entrée inchangé', nd(RAG, 'Webhook').parameters.path, 'rag-ingest');
    controle('Extract Content : onError continueErrorOutput, sortie 1 vers Prepare Callback Error',
      [nd(RAG, 'Extract Content').onError, W.connections['Extract Content'].main[1].map(x => x.node)],
      ['continueErrorOutput', ['Prepare Callback Error']]);
    const src = nd(RAG, 'Extract Content').parameters.jsCode;
    controle('ni require ni process, et le corps de fonction async compile',
      [/\brequire\s*\(/.test(src.replace(/\/\/[^\n]*/g, '')), /\bprocess\s*\./.test(src.replace(/\/\/[^\n]*/g, '')),
        (() => { try { new vm.Script(`(async function(){${src}\n})`); return true; } catch (e) { return e.message; } })()],
      [false, false, true]);
    controle('`extraction_success` n\'est plus un littéral `true`',
      [/extraction_success:\s*true/.test(src), /extraction_success:\s*extractedText\.length > 0/.test(src)], [false, true]);
    // 🔴 `vuOcr` n'existe plus : la branche OCR a été retirée (#630 B). Le repli
    // de lecture qui compte désormais est celui de TIKA, qui lui reste appelé —
    // et #623 peut toujours changer son enveloppe.
    controle('le repli de lecture de Tika est conservé (`text` puis `data.text`)',
      /vuPdf = \['text', 'data\.text'\]/.test(src), true);
    controle('plus aucune lecture de pdf-ocr dans le nœud',
      /callWebhook\('pdf-ocr'/.test(src), false);
    // ⚠️ Commentaires retirés avant de chercher le bucket : le littéral de
    // production RETIRÉ par un correctif antérieur est encore CITÉ dans un
    // commentaire qui explique pourquoi il n'est plus là. Chercher dans la
    // source brute, c'est attraper sa propre documentation (vu 5 fois sur ce
    // dépôt) ; le contrôle passerait au rouge sans qu'aucun appel ne change.
    const srcSansCommentaires = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
    controle('l\'URL signée prime toujours sur `url`, et aucun bucket codé en dur',
      [/const fileUrlSignee = ctx\.file_url \|\| null;/.test(src), /backblazeb2\.com/.test(srcSansCommentaires)],
      [true, false]);
    controle('`n8n_extraction_failed` est bien dans l\'allow-list de Prepare Callback Error',
      /n8n_extraction_failed/.test(nd(RAG, 'Prepare Callback Error').parameters.jsCode), true);
    // Sans source_id ni success : le schéma de chat.api les interdit (mesuré).
    const amontVal = { callback_urls: CONTEXTE.callback_urls, source_id: CONTEXTE.source_id, tenant_id: 't1' };
    const rappel = await execCode(RAG, 'Prepare Callback Error',
      { json: { error: { message: 'n8n_extraction_failed — extraction mistral_ocr sans aucun texte [line 9]' } } },
      { 'Validate Payload': amontVal });
    controle('le rappel d\'erreur garde le schéma de chat.api (pas de success ni source_id)',
      Object.keys(rappel.body).sort(), ['error_code', 'error_message', 'stage']);
  });
}

principal().then(() => {
  console.log(`\n${echecs.length === 0 ? '✅' : '❌'} ${total - echecs.length}/${total} contrôles passent`);
  if (echecs.length) { console.log('\nÉchecs :'); echecs.forEach(e => console.log('  · ' + e)); }
  process.exit(echecs.length ? 1 : 0);
});
