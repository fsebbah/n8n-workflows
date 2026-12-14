#!/usr/bin/env node
/**
 * RAG - Ingest : le chemin audio/vidéo exigeait une clé Google que personne n'envoyait
 * — n8n-workflows#630.
 *
 *     node scripts/test/test_630_cle_google_transcription.js
 *
 * Le fait
 * -------
 * `MCP - Transcriber` › `Validate Input` EXIGE une clé dans le corps (`api_key`,
 * `apiKey`, `google_api_key` ou `plugin_context.api_keys.google`) et refuse en 400
 * sinon, sans aucun repli d'environnement — délibérément : une clé système dormante
 * contournerait la facturation de l'api, qui débite sur la clé qu'elle a injectée.
 *
 * Or `RAG - Ingest` n'en acceptait aucune et n'en relayait aucune. Les 9 types
 * `audio, mp3, mp4, wav, m4a, video, mov, youtube, yt` ne pouvaient donc PAS aboutir,
 * et l'échec arrivait chez chat.api en « transcription échec » — attribué au FICHIER.
 * La PR #627 avait corrigé la LECTURE de la réponse ; le chemin restait bloqué pour
 * cette seconde raison, indépendante.
 *
 * Ce que ce test protège
 * ----------------------
 *  1. l'ÉGALITÉ des deux listes de types (validation et extraction) : un type accepté
 *     d'un côté et absent de l'autre repart sans clé ou tombe dans le refus générique ;
 *  2. un refus NOMMÉ, en 400 avant le 202, pour chacun des 9 types ;
 *  3. la clé n'est PAS recopiée dans la sortie de `Validate Payload` — un secret dans la
 *     sortie d'un Code node est enregistré dans les données d'exécution à chaque nœud
 *     qui le réémet (azy.daily#764, 29 copies mesurées sur `embedding_api_key`) ;
 *  4. la clé est réellement RELAYÉE dans l'appel, mesurée sur le réseau espionné ;
 *  5. la preuve croisée : le corps que nous envoyons est passé au VRAI `Validate Input`
 *     de `MCP - Transcriber`. Avant #630 il le refuse, après il l'accepte ;
 *  6. les discriminants : on retire le refus, et on vérifie que les contrôles tombent ;
 *  7. ce que la correction ne doit PAS avoir changé (pdf, meeting, txt, docx).
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const RACINE = path.resolve(__dirname, '..', '..');
const charger = f => JSON.parse(fs.readFileSync(path.join(RACINE, 'workflows', f), 'utf8'));
const RAG = charger('RAG_-_Ingest_(RFC-099).json');
const TRS = charger('MCP_-_Transcriber.json');
const nd = (wf, nom) => wf.nodes.find(x => x.name === nom) || { parameters: {} };

const echecs = [];
let total = 0;
function controle(libelle, obtenu, attendu) {
  total++;
  const ok = JSON.stringify(obtenu) === JSON.stringify(attendu);
  const vu = JSON.stringify(obtenu);
  console.log(`  ${ok ? '✅' : '❌'} ${libelle.padEnd(74)} ${vu && vu.length > 42 ? vu.slice(0, 42) + '…' : vu}`
    + (ok ? '' : `  (attendu ${JSON.stringify(attendu)})`));
  if (!ok) echecs.push(libelle);
}
async function section(titre, fn) {
  console.log(`\n${titre}`);
  try { await fn(); } catch (e) { total++; echecs.push(titre); console.log(`  ❌ la section a levé : ${e.stack}`); }
}

const CLE = 'AIza-test-630-CLE-FACTICE';
const SIGNEE = 'https://f003.backblazeb2.test/file/azy/t1/reunion.mp4?Authorization=SIGNATURE';

/** Exécute un Code node ; `$('X')` LÈVE pour un nœud absent de `prev` (comportement mesuré). */
async function execCode(wf, nom, item, prev = {}, helpers = null, source = null) {
  const src = source !== null ? source : nd(wf, nom).parameters.jsCode;
  if (typeof src !== 'string') throw new Error(`nœud ${nom} absent`);
  const items = [item];
  const acces = n => {
    if (!(n in prev)) throw new Error(`$('${n}') noeud non execute dans ce run`);
    const it = { json: prev[n] };
    return { first: () => it, all: () => [it], item: it };
  };
  try {
    const fn = vm.runInNewContext(`(async function(){${src}\n})`, {
      $input: { first: () => items[0], all: () => items },
      $: acces, $env: {},
      Buffer, JSON, Date, Math, String, Number, Object, Array, RegExp, Error,
    }, { timeout: 5000 });
    const r = await fn.call({ helpers: helpers || { httpRequest: async () => { throw new Error('reseau inattendu'); } } });
    const s = Array.isArray(r) ? r[0] : r;
    return (s && typeof s === 'object' && s.json !== undefined) ? s.json : s;
  } catch (e) {
    return { leve: true, message: e.message };
  }
}

/** Le corps d'ingestion minimal valide, auquel on retire ou ajoute la clé. */
const CORPS = (extra = {}) => Object.assign({
  source_id: 'src-630', tenant_id: 't1', scope_id: 'sc1', active: true,
  file_type: 'mp4', file_url: SIGNEE,
  mcp_api_url: 'http://mcp.test/api/',
  embedding_provider: 'openai', embedding_model: 'text-embedding-3-small', embedding_dims: 1536,
  callback_urls: { progress: 'https://chat.api.test/p', complete: 'https://chat.api.test/c', error: 'https://chat.api.test/e' },
}, extra);

const valider = body => execCode(RAG, 'Validate Payload',
  { json: { body, headers: {}, query: {} } }, { 'Verify HMAC': { body } });

/** Rejoue `Extract Content` avec un réseau espionné. */
async function extraire(fileType, corpsWebhook, reponses, source = null) {
  const appels = [];
  const helpers = {
    httpRequest: async opts => {
      appels.push({ method: opts.method, url: opts.url, body: opts.body });
      if (opts.method === 'GET') return 'contenu';
      const chemin = String(opts.url).split('/webhook/')[1];
      if (!(chemin in reponses)) throw new Error('ECONNREFUSED ' + chemin);
      return { statusCode: 200, headers: {}, body: JSON.parse(JSON.stringify(reponses[chemin])) };
    },
  };
  const amont = { context: { source_id: 'src-630', tenant_id: 't1', scope_id: 'sc1', file_type: fileType, file_url: SIGNEE, lang: 'fr' } };
  const sortie = await execCode(RAG, 'Extract Content', { json: amont },
    { 'Prepare Callback Start': amont, 'Verify HMAC': { body: corpsWebhook } }, helpers, source);
  return { sortie, appels };
}

const REPONSE_TR = { success: true, transcript: 'On demarre la revue de projet. Le lot deux est livre.', data: { transcript: 'On demarre la revue de projet. Le lot deux est livre.' } };

/** Le code d'un nœud, avec UN remplacement — pour réinjecter l'état pré-#630. */
function sourceAvec(wf, nom, ancien, nouveau) {
  const src = nd(wf, nom).parameters.jsCode;
  if (src.indexOf(ancien) === -1) throw new Error('motif introuvable pour le discriminant — ' + ancien.slice(0, 60));
  return src.replace(ancien, nouveau);
}

// Les deux listes, extraites du JSON — jamais recopiées à la main.
const listeDeSource = (wf, nom, nomConstante) => {
  const m = nd(wf, nom).parameters.jsCode.match(new RegExp(nomConstante + '\\s*=\\s*\\[([^\\]]*)\\]'));
  return m ? m[1].split(',').map(s => s.trim().replace(/^'|'$/g, '')).filter(Boolean) : null;
};

(async () => {
  console.log('\n════════ #630 — la clé Google du chemin audio/vidéo de RAG - Ingest ════════');

  const TYPES_VP = listeDeSource(RAG, 'Validate Payload', 'TYPES_TRANSCRIPTION_630');
  const TYPES_EC = listeDeSource(RAG, 'Extract Content', 'TRANSCRIBE_TYPES');

  // ───────────────────────────────────────────────────────────────────────
  await section('1. ⚠️ Les deux listes de types doivent être ÉGALES', async () => {
    controle('la liste de Validate Payload est lisible', Array.isArray(TYPES_VP) && TYPES_VP.length > 0, true);
    controle('la liste d\'Extract Content est lisible', Array.isArray(TYPES_EC) && TYPES_EC.length > 0, true);
    controle('⚠️ ÉGALITÉ des deux listes', TYPES_VP, TYPES_EC);
    controle('les 9 types annoncés dans l\'issue', TYPES_VP,
      ['audio', 'mp3', 'mp4', 'wav', 'm4a', 'video', 'mov', 'youtube', 'yt']);
  });

  // ───────────────────────────────────────────────────────────────────────
  await section('2. Sans clé Google : REFUS nommé, avant le 202, pour les 9 types', async () => {
    for (const type of TYPES_EC) {
      const v = await valider(CORPS({ file_type: type }));
      const nomme = (v.errors || []).some(e => /google_api_key/.test(e));
      controle(`« ${type} » refusé et nommé`, [v.valid, nomme], [false, true]);
    }
    const v = await valider(CORPS({ file_type: 'mp4' }));
    const msg = (v.errors || []).find(e => /google_api_key/.test(e)) || '';
    controle('le message dit POURQUOI (facturation, aucun repli)',
      [/factur/.test(msg), /repli/.test(msg)], [true, true]);
    controle('le refus ne divulgue aucune valeur de clé', /AIza/.test(msg), false);
  });

  // ───────────────────────────────────────────────────────────────────────
  await section('3. Avec la clé : accepté, et la clé n\'est PAS recopiée en sortie', async () => {
    for (const champ of ['google_api_key', 'api_key']) {
      const v = await valider(CORPS({ [champ]: CLE }));
      controle(`« ${champ} » au premier niveau suffit`, v.valid, true);
    }
    const vctx = await valider(CORPS({ plugin_context: { api_keys: { google: CLE } } }));
    controle('`plugin_context.api_keys.google` suffit aussi', vctx.valid, true);

    const v = await valider(CORPS({ google_api_key: CLE }));
    const serialise = JSON.stringify(v);
    controle('⚠️ la clé n\'apparaît NULLE PART dans la sortie du nœud', serialise.includes(CLE), false);
    controle('aucun champ google_api_key en sortie', Object.keys(v).filter(k => /google/i.test(k)), []);
    // Les deux autres clés BYOT, elles, restent transmises : c'est le contrat actuel,
    // et le changer serait un autre correctif. On le constate, on ne le modifie pas.
    const vm2 = await valider(CORPS({ file_type: 'pdf', mistral_api_key: 'mk-630' }));
    controle('constat : mistral_api_key reste transmise (hors #630)', vm2.mistral_api_key, 'mk-630');
  });

  // ───────────────────────────────────────────────────────────────────────
  await section('4. La clé est RELAYÉE dans l\'appel (réseau espionné)', async () => {
    const r = await extraire('mp4', { google_api_key: CLE }, { 'video-transcription': REPONSE_TR });
    const appel = r.appels.find(a => /video-transcription/.test(String(a.url)));
    controle('le webhook de transcription est bien appelé', !!appel, true);
    controle('⚠️ la clé part dans `api_key`', (appel || {}).body && appel.body.api_key, CLE);
    controle('l\'URL signée est transmise telle quelle', (appel || {}).body && appel.body.video_url, SIGNEE);
    controle('le chemin ABOUTIT', [r.sortie.extraction_method, r.sortie.char_count > 0], ['gemini_transcription', true]);

    // La clé peut n'exister que dans plugin_context : l'extraction doit la trouver aussi.
    const rc = await extraire('mp4', { plugin_context: { api_keys: { google: CLE } } }, { 'video-transcription': REPONSE_TR });
    const ac = rc.appels.find(a => /video-transcription/.test(String(a.url)));
    controle('clé lue dans plugin_context et relayée', (ac || {}).body && ac.body.api_key, CLE);
  });

  // ───────────────────────────────────────────────────────────────────────
  await section('5. Ceinture : sans clé à l\'extraction, refus nommé (pas un 400 opaque)', async () => {
    const r = await extraire('mp4', {}, { 'video-transcription': REPONSE_TR });
    controle('le nœud lève', r.sortie.leve, true);
    controle('code en tête', /^n8n_extraction_failed /.test(r.sortie.message || ''), true);
    controle('⚠️ aucun deux-points (n8n tronque après le dernier)', (r.sortie.message || ':').indexOf(':'), -1);
    controle('le message nomme la clé', /google_api_key/.test(r.sortie.message || ''), true);
    controle('aucun appel réseau n\'a eu lieu', r.appels.length, 0);
  });

  // ───────────────────────────────────────────────────────────────────────
  await section('6. ⚠️ Preuve croisée : le VRAI `Validate Input` de MCP - Transcriber', async () => {
    // Le corps que nous envoyons réellement, passé au nœud de l'autre workflow.
    const r = await extraire('mp4', { google_api_key: CLE }, { 'video-transcription': REPONSE_TR });
    const corpsEnvoye = r.appels.find(a => /video-transcription/.test(String(a.url))).body;
    const v = await execCode(TRS, 'Validate Input', { json: { body: corpsEnvoye, headers: {}, query: {} } });
    controle('MCP - Transcriber ACCEPTE notre corps', v.valide, true);
    controle('et ne liste aucune erreur', (v.erreurs || []).length, 0);

    // Et l'état d'AVANT #630 : le même corps sans api_key.
    const sansCle = { ...corpsEnvoye };
    delete sansCle.api_key;
    const v0 = await execCode(TRS, 'Validate Input', { json: { body: sansCle, headers: {}, query: {} } });
    controle('⚠️ sans la clé, il REFUSE — c\'est le blocage de #630', v0.valide, false);
    controle('et son refus nomme api_key', (v0.erreurs || []).some(e => /api_key/.test(e)), true);
  });

  // ───────────────────────────────────────────────────────────────────────
  await section('7. Discriminants : l\'état pré-#630 fait tomber les contrôles', async () => {
    // (a) Sans le refus de validation, un audio sans clé est accepté.
    const srcVp = nd(RAG, 'Validate Payload').parameters.jsCode;
    const debut = srcVp.indexOf('const TYPES_TRANSCRIPTION_630');
    const fin = srcVp.indexOf('}', srcVp.indexOf('errors.push(\'google_api_key requis')) + 1;
    controle('le bloc de refus est localisable dans le source', debut > 0 && fin > debut, true);
    const vpSansRefus = srcVp.slice(0, debut) + srcVp.slice(fin);
    const v = await execCode(RAG, 'Validate Payload',
      { json: { body: CORPS({ file_type: 'mp4' }), headers: {}, query: {} } },
      { 'Verify HMAC': { body: CORPS({ file_type: 'mp4' }) } }, null, vpSansRefus);
    controle('ANCIEN : un mp4 sans clé passait la validation', v.valid, true);

    // (b) Sans le relais, l'appel partait sans api_key — et MCP le refusait.
    const ecSansRelais = sourceAvec(RAG, 'Extract Content',
      'api_key: cleGoogle630, ...mcpCaller });',
      '...mcpCaller });');
    const r = await extraire('mp4', { google_api_key: CLE }, { 'video-transcription': REPONSE_TR }, ecSansRelais);
    const appel = r.appels.find(a => /video-transcription/.test(String(a.url)));
    controle('ANCIEN : aucun api_key dans le corps envoyé', appel.body.api_key, undefined);
    const v0 = await execCode(TRS, 'Validate Input', { json: { body: appel.body, headers: {}, query: {} } });
    controle('ANCIEN : MCP - Transcriber refusait donc en 400', v0.valide, false);
  });

  // ───────────────────────────────────────────────────────────────────────
  await section('8. Ce que la correction ne doit PAS avoir changé', async () => {
    const pdf = await valider(CORPS({ file_type: 'pdf' }));
    controle('pdf : aucune clé Google exigée', pdf.valid, true);
    const txt = await valider(CORPS({ file_type: 'txt' }));
    controle('txt : aucune clé exigée', txt.valid, true);
    const docx = await valider(CORPS({ file_type: 'docx' }));
    controle('docx : aucune clé exigée', docx.valid, true);

    const reunion = await valider(CORPS({ file_type: 'meeting' }));
    controle('meeting : assemblyai_api_key toujours exigée',
      [reunion.valid, (reunion.errors || []).some(e => /assemblyai_api_key/.test(e))], [false, true]);
    const reunionOk = await valider(CORPS({ file_type: 'meeting', assemblyai_api_key: 'aai-630' }));
    controle('meeting : acceptée avec sa clé, sans clé Google', reunionOk.valid, true);

    // Les refus déjà en place ne doivent pas avoir bougé.
    const sansUrl = await valider(CORPS({ file_type: 'mp4', google_api_key: CLE, file_url: null, b2_file_key: 'x/y.mp4' }));
    controle('file_url toujours exigé', [sansUrl.valid, (sansUrl.errors || []).some(e => /file_url/.test(e))], [false, true]);
    const sansMcp = await valider(CORPS({ google_api_key: CLE, mcp_api_url: null }));
    controle('mcp_api_url toujours exigé', [sansMcp.valid, (sansMcp.errors || []).some(e => /mcp_api_url/.test(e))], [false, true]);
  });

  console.log(`\n════════ ${total - echecs.length}/${total} contrôles passés ════════`);
  if (echecs.length) {
    console.log('\nÉchecs :');
    echecs.forEach(e => console.log('  · ' + e));
    process.exit(1);
  }
})();
