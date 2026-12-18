#!/usr/bin/env node
/**
 * n8n-workflows#630 — branche B : l'ingestion RAG refuse les médias, par leur TYPE.
 *
 * Arbitrage rendu par Franck le 2026-12-14 : AUCUNE clé de fournisseur dans la
 * charge utile de `/api/rag/ingest`. chat.api prépare le texte, n8n l'indexe.
 *
 * 🔴 Ce que ce fichier testait AVANT, et pourquoi c'était faux : la PR #632
 * faisait exiger `google_api_key` pour les 9 types audio/vidéo. La prémisse —
 * « chat.api injecte déjà des clés de fournisseur, comme pour Mistral et
 * AssemblyAI » — était fausse : chat.api n'en envoie AUCUNE. Le refus réclamait
 * donc une clé qui ne viendrait jamais, ce qui est pire qu'un refus net : il
 * envoie l'appelant chercher une solution qui n'existe pas.
 *
 * Les contrôles portent désormais sur l'invariant inverse : le refus nomme le
 * TYPE et ne mentionne aucune clé. La section 5 rejoue l'état #632 pour prouver
 * que ces contrôles discriminent.
 *
 *   node scripts/test/test_630_media_non_pris_en_charge.js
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
  console.log('\n════════ #630 — l\'ingestion RAG refuse les médias par leur type (branche B) ════════');

  const TYPES_VP = listeDeSource(RAG, 'Validate Payload', 'TYPES_TRANSCRIPTION_630');
  const TYPES_EC = listeDeSource(RAG, 'Extract Content', 'TRANSCRIBE_TYPES');

  const TYPES_REUNION = listeDeSource(RAG, 'Validate Payload', 'TYPES_REUNION_630');
  const MEETING_EC = listeDeSource(RAG, 'Extract Content', 'MEETING_TYPES');

  // ───────────────────────────────────────────────────────────────────────
  await section('1. \u26a0\ufe0f Les listes de types doivent rester \u00c9GALES de part et d\'autre', async () => {
    controle('la liste de Validate Payload est lisible', Array.isArray(TYPES_VP) && TYPES_VP.length > 0, true);
    controle('la liste d\'Extract Content est lisible', Array.isArray(TYPES_EC) && TYPES_EC.length > 0, true);
    controle('\u26a0\ufe0f \u00c9GALIT\u00c9 des listes audio/vid\u00e9o', TYPES_VP, TYPES_EC);
    controle('\u26a0\ufe0f \u00c9GALIT\u00c9 des listes r\u00e9union', TYPES_REUNION, MEETING_EC);
    controle('les 9 types annonc\u00e9s dans l\'issue', TYPES_VP,
      ['audio', 'mp3', 'mp4', 'wav', 'm4a', 'video', 'mov', 'youtube', 'yt']);
    controle('meeting, et lui seul', TYPES_REUNION, ['meeting']);
  });

  // ───────────────────────────────────────────────────────────────────────
  await section('2. Branche B : le refus nomme le TYPE, avant le 202', async () => {
    for (const type of [...TYPES_EC, ...MEETING_EC]) {
      const v = await valider(CORPS({ file_type: type }));
      const nomme = (v.errors || []).some(e => e.includes('non pris en charge par l\'ingestion RAG'));
      controle(`\u00ab ${type} \u00bb refus\u00e9 et nomm\u00e9`, [v.valid, nomme], [false, true]);
    }
    const v = await valider(CORPS({ file_type: 'mp4' }));
    const msg = (v.errors || []).find(e => /non pris en charge/.test(e)) || '';
    controle('le message dit O\u00d9 faire le travail (en amont)', /en amont/.test(msg), true);
    controle('le message dit ce que l\'ingestion accepte (du texte)', /texte/.test(msg), true);
    controle('le message cite le type re\u00e7u', /mp4/.test(msg), true);
  });

  // ───────────────────────────────────────────────────────────────────────
  await section('3. \ud83d\udd34 Le refus ne r\u00e9clame PLUS de cl\u00e9 \u2014 c\'\u00e9tait la faute de #632', async () => {
    // Sous la branche B, aucune cl\u00e9 de fournisseur ne transite par la charge
    // utile : r\u00e9clamer `google_api_key` envoyait l\'appelant chercher une cl\u00e9 qui
    // ne viendra jamais. Le contr\u00f4le porte donc sur l\'ABSENCE de cette demande.
    const v = await valider(CORPS({ file_type: 'mp4' }));
    const tout = (v.errors || []).join(' | ');
    controle('aucune mention de google_api_key', /google_api_key/.test(tout), false);
    controle('aucune mention de plugin_context', /plugin_context/.test(tout), false);
    controle('aucune mention d\'assemblyai_api_key sur meeting',
      /assemblyai/i.test(((await valider(CORPS({ file_type: 'meeting' }))).errors || []).join(' | ')), false);
    // Et fournir la cl\u00e9 ne change RIEN : le type reste refus\u00e9.
    const avecCle = await valider(CORPS({ file_type: 'mp4', google_api_key: CLE }));
    controle('fournir la cl\u00e9 ne d\u00e9bloque pas le type', avecCle.valid, false);
    controle('le refus reste le m\u00eame', (avecCle.errors || []).some(e => /non pris en charge/.test(e)), true);
    controle('le refus ne divulgue aucune valeur de cl\u00e9',
      JSON.stringify(avecCle).includes(CLE), false);
  });

  // ───────────────────────────────────────────────────────────────────────
  await section('4. Ceinture : la m\u00eame chose est dite \u00e0 l\'extraction', async () => {
    const r = await extraire('mp4', { google_api_key: CLE }, { 'video-transcription': REPONSE_TR });
    controle('le n\u0153ud l\u00e8ve', r.sortie.leve, true);
    controle('code en t\u00eate', /^n8n_extraction_failed /.test(r.sortie.message || ''), true);
    controle('\u26a0\ufe0f aucun deux-points (n8n tronque apr\u00e8s le dernier)', (r.sortie.message || ':').indexOf(':'), -1);
    controle('le message nomme le TYPE, pas une cl\u00e9',
      [/non pris en charge/.test(r.sortie.message || ''), /google_api_key/.test(r.sortie.message || '')],
      [true, false]);
    controle('\u26a0\ufe0f AUCUN appel r\u00e9seau \u2014 MCP - Transcriber n\'est plus appel\u00e9 d\'ici', r.appels.length, 0);
    const rm = await extraire('meeting', {}, {});
    controle('meeting : m\u00eame refus', /non pris en charge/.test(rm.sortie.message || ''), true);
    controle('meeting : aucun appel r\u00e9seau', rm.appels.length, 0);
  });

  // ───────────────────────────────────────────────────────────────────────
  await section('5. Discriminant : l\'\u00e9tat #632 fait tomber les contr\u00f4les', async () => {
    // On remet la demande de cl\u00e9 \u00e0 la place du refus de type, et on v\u00e9rifie que
    // les contr\u00f4les ci-dessus deviennent FAUX : sans \u00e7a, ils ne prouveraient rien.
    const srcVp = nd(RAG, 'Validate Payload').parameters.jsCode;
    const ancre = 'errors.push(\'file_type "\' + typeRecu630 + \'" non pris en charge par l\\\'ingestion RAG\'';
    controle('le bloc de refus est localisable dans le source', srcVp.includes(ancre), true);
    const vpVersion632 = srcVp.replace(ancre, 'errors.push(\'google_api_key requis dans le payload\'');
    const v = await execCode(RAG, 'Validate Payload',
      { json: { body: CORPS({ file_type: 'mp4' }), headers: {}, query: {} } },
      { 'Verify HMAC': { body: CORPS({ file_type: 'mp4' }) } }, null, vpVersion632);
    controle('\u00c9TAT #632 : le refus r\u00e9clamait une cl\u00e9',
      (v.errors || []).some(e => /google_api_key/.test(e)), true);
    controle('\u00c9TAT #632 : et ne nommait pas le type',
      (v.errors || []).some(e => /non pris en charge/.test(e)), false);
  });

  // ───────────────────────────────────────────────────────────────────────
  await section('6. Ce que la fermeture ne doit PAS avoir chang\u00e9', async () => {
    for (const type of ['txt', 'md', 'markdown', 'docx', 'xlsx', 'pptx', 'pdf']) {
      const v = await valider(CORPS({ file_type: type }));
      controle(`\u00ab ${type} \u00bb toujours accept\u00e9, sans aucune cl\u00e9`, v.valid, true);
    }
    // Les refus d\u00e9j\u00e0 en place ne doivent pas avoir boug\u00e9.
    const sansUrl = await valider(CORPS({ file_type: 'pdf', file_url: null, b2_file_key: 'x/y.pdf' }));
    controle('file_url toujours exig\u00e9', [sansUrl.valid, (sansUrl.errors || []).some(e => /file_url/.test(e))], [false, true]);
    const sansMcp = await valider(CORPS({ file_type: 'pdf', mcp_api_url: null }));
    controle('mcp_api_url toujours exig\u00e9', [sansMcp.valid, (sansMcp.errors || []).some(e => /mcp_api_url/.test(e))], [false, true]);
    // Le PDF natif passe toujours par Tika, et le seuil de bascule OCR est inchang\u00e9.
    const srcEc = nd(RAG, 'Extract Content').parameters.jsCode;
    controle('seuil de texte natif inchang\u00e9 (100 caract\u00e8res)', /NATIVE_MIN_CHARS = 100/.test(srcEc), true);
    controle('le type pdf reste trait\u00e9', /OCR_TYPES = \['pdf'\]/.test(srcEc), true);
    // 🔴 Mais la bascule OCR, elle, a \u00e9t\u00e9 retir\u00e9e le 18/12 : un PDF scann\u00e9 arrive
    // d\u00e9sormais en `md` avec l\'adresse sign\u00e9e du texte, lu par chat.api.
    controle('plus aucun appel \u00e0 pdf-ocr', /callWebhook\('pdf-ocr'/.test(srcEc), false);
    controle('le seuil REFUSE au lieu d\'aiguiller',
      /viaTika\.length < NATIVE_MIN_CHARS/.test(srcEc), true);
  });

  console.log(`\n════════ ${total - echecs.length}/${total} contrôles passés ════════`);
  if (echecs.length) {
    console.log('\nÉchecs :');
    echecs.forEach(e => console.log('  · ' + e));
    process.exit(1);
  }
})();
