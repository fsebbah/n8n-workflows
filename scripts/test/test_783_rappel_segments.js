#!/usr/bin/env node
/**
 * AUDIO - Transcription : le minutage du fournisseur est relayé dans le rappel — azy.daily#783.
 *
 *     node scripts/test/test_783_rappel_segments.js
 *
 * CE QUE LE TEST PROTÈGE
 * ----------------------
 * `Construire le rappel` construisait `data` par LISTE BLANCHE `{ text, language }`.
 * Le champ `segments` de la réponse fournisseur n'était jamais lu : sur un appel
 * `whisper*` (le seul à qui nous demandons `verbose_json`), le minutage arrivait et
 * repartait à la poubelle sans qu'aucun compteur ne bouge. Média affichait une
 * transcription sans minutage (azy.daily#783).
 *
 * Forme posée par l'équipe API dans #783, et confirmée par elle le 2026-12-03 :
 *
 *     data.segments: [{ start, end, text }]   secondes, dans l'ordre
 *     CLÉ ABSENTE quand le moteur ne minute pas — jamais `null`, jamais `[]`
 *     data.text inchangé
 *
 * ⚠️ « ABSENTE » N'EST PAS UN DÉTAIL DE STYLE. C'est la convention déjà en vigueur
 *    sur `usage.duration_seconds` (omis quand le fournisseur ne le donne pas), et
 *    chat.api comme MCP discriminent sur la PRÉSENCE de la clé. Émettre `[]` ou
 *    `null` ferait passer « ce moteur ne minute pas » pour « ce moteur a minuté zéro
 *    segment ». Les contrôles de la section 3 sont là pour ça.
 *
 * ⚠️ CE QUE CE TEST NE PROUVE PAS, et il faut le savoir avant de lire ses ✅ :
 *    la SEULE réponse `whisper-1` mesurée du dépôt (test_296, fixture du 2026-09-17)
 *    porte `"segments":[]` — un tableau VIDE. Nous n'avons donc aucune observation
 *    d'un `segments` réellement peuplé, et aucun appel OpenAI ni Mistral dans la
 *    rétention n8n au 2026-12-03 (plancher 2026-12-01T06:48Z, 5 exécutions, toutes
 *    `whisper-local`). Les charges peuplées utilisées ici viennent du CONTRAT
 *    `verbose_json` d'OpenAI, pas d'une exécution observée. Ce test prouve que le
 *    relais est correct SI le fournisseur minute ; il ne prouve pas qu'il minute.
 *
 * ⚠️ Et le chemin RÉELLEMENT en service n'est pas concerné : en `whisper-local`,
 *    n8n s'arrête sur « Terminé — le moteur rappellera » et `Construire le rappel`
 *    ne s'exécute jamais. C'est le moteur de prod001 qui rappelle chat.api en
 *    direct, et il a été corrigé de son côté (azy.infra#95, en ligne le 2026-12-03
 *    à 11:32:41Z). Ce correctif-ci ne concerne que le chemin OpenAI.
 *
 * Le test exécute le JavaScript extrait du JSON du workflow : c'est le code importé
 * qui est testé, pas une copie.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const RACINE = path.resolve(__dirname, '..', '..');
const FICHIER = path.join(RACINE, 'workflows', 'AUDIO_-_Transcription.json');

// ⚠️ Pas de `continue` silencieux sur un fichier manquant : un test qui ne trouve
//    pas sa cible doit ÉCHOUER, pas passer en annonçant 0 contrôle.
if (!fs.existsSync(FICHIER)) {
  console.log(`❌ fichier introuvable : ${FICHIER}`);
  process.exit(1);
}

const W = JSON.parse(fs.readFileSync(FICHIER, 'utf8'));
const nd = n => W.nodes.find(x => x.name === n) || { parameters: {} };

const V_REQ = 'Valider la requête';
const RAPPEL = 'Construire le rappel';
const CLE = 'sk-proj-ZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZ0000';

const echecs = [];
let total = 0;
function controle(libelle, obtenu, attendu) {
  total++;
  const ok = JSON.stringify(obtenu) === JSON.stringify(attendu);
  const vu = JSON.stringify(obtenu);
  console.log(`  ${ok ? '✅' : '❌'} ${libelle.padEnd(72)} ${vu && vu.length > 38 ? vu.slice(0, 38) + '…' : vu}`
    + (ok ? '' : `  (attendu ${JSON.stringify(attendu)})`));
  if (!ok) echecs.push(libelle);
}
function section(titre, fn) {
  console.log(`\n${titre}`);
  try { fn(); } catch (e) { total++; echecs.push(titre); console.log(`  ❌ la section a levé : ${e.stack}`); }
}

/** Un Code node dans un bac à sable proche de n8n (ni require, ni process). */
function execCode(nom, item, prev = {}) {
  const src = nd(nom).parameters.jsCode;
  if (typeof src !== 'string') throw new Error(`nœud « ${nom} » absent ou sans jsCode`);
  const items = [item];
  const r = vm.runInNewContext(`(function(){${src}})()`, {
    $input: { first: () => items[0], all: () => items },
    $: n => ({ first: () => ({ json: prev[n] }) }),
    JSON, Object, Array, String, Number, Math, Boolean, isNaN, parseInt, parseFloat, Date, RegExp, Error,
  }, { timeout: 5000 });
  return Array.isArray(r) ? r[0] : r;
}

const BASE = {
  job_id: 'job-783',
  callback_url: 'https://api.test/api/v1/webhooks/transcription-callback?tenant_id=t1&job_id=job-783',
  audio_url: 'https://stockage.test/file/azy-audio/t1/reunion.ogg?Authorization=3_SIGNATURE',
  mime_type: 'audio/ogg',
  filename: 'reunion.ogg',
  size_bytes: 21140,
  provider: 'openai',
  model: 'whisper-1',
  api_key: CLE,
  language: 'fr',
  duration_seconds: 7,
};
const valider = body => execCode(V_REQ, { json: { body, headers: {}, query: {} } }).json;
const rappel = (req, corpsFournisseur, statut = 200) => {
  const s = execCode(RAPPEL, {
    json: { statusCode: statut, statusMessage: '', headers: { 'content-type': 'application/json' }, body: corpsFournisseur },
  }, { [V_REQ]: req });
  return { ...s.json, corps: JSON.parse(s.json.corps_json) };
};

const REQ_WHISPER = valider(BASE);
const REQ_GPT4O = valider({ ...BASE, model: 'gpt-4o-transcribe' });
const REQ_MISTRAL = valider({ ...BASE, provider: 'mistralai', model: 'voxtral-mini-2602' });

/** Charge `verbose_json` PEUPLÉE — forme du contrat OpenAI, pas une mesure (voir l'en-tête). */
const TROIS_SEGMENTS = {
  task: 'transcribe', language: 'french', duration: 7.0,
  text: 'Bonjour. Nous parlerons du budget. Et du calendrier.',
  segments: [
    { id: 0, seek: 0, start: 0.0, end: 1.84, text: ' Bonjour.', tokens: [50364, 7610], temperature: 0, avg_logprob: -0.31, compression_ratio: 1.2, no_speech_prob: 0.01 },
    { id: 1, seek: 0, start: 1.84, end: 4.52, text: ' Nous parlerons du budget.', tokens: [50456, 9834], temperature: 0, avg_logprob: -0.22, compression_ratio: 1.4, no_speech_prob: 0.01 },
    { id: 2, seek: 0, start: 4.52, end: 7.0, text: ' Et du calendrier.', tokens: [50590, 1123], temperature: 0, avg_logprob: -0.19, compression_ratio: 1.1, no_speech_prob: 0.02 },
  ],
  usage: { type: 'duration', seconds: 7 },
};

section('1. Le nœud lit bien le champ, et il est documenté', () => {
  const src = nd(RAPPEL).parameters.jsCode;
  controle('« Construire le rappel » porte du jsCode', typeof src, 'string');
  controle('le code LIT c.segments', /\bc\.segments\b/.test(src), true);
  controle('azy.daily#783 est cité en commentaire', /783/.test(src), true);
  controle('ni require ni process dans le nœud', [/\brequire\s*\(/.test(src), /\bprocess\s*\./.test(src)], [false, false]);
  // Le contrôle ne doit pas attraper sa propre documentation : on ne cherche la
  // liste blanche que dans les lignes de CODE, commentaires retirés.
  const codeSeul = src.split('\n').filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
  controle('la liste blanche start/end/text est dans le CODE, pas que dans un commentaire',
    [/start/.test(codeSeul), /end/.test(codeSeul), /text/.test(codeSeul)], [true, true, true]);
});

section('2. Le minutage est relayé quand le fournisseur le rend', () => {
  const r = rappel(REQ_WHISPER, TROIS_SEGMENTS);
  controle('data.segments : trois segments, dans l’ordre, start/end/text seulement', r.corps.data.segments, [
    { start: 0, end: 1.84, text: ' Bonjour.' },
    { start: 1.84, end: 4.52, text: ' Nous parlerons du budget.' },
    { start: 4.52, end: 7.0, text: ' Et du calendrier.' },
  ]);
  controle('les clés d’un segment sont exactement start, end, text', Object.keys(r.corps.data.segments[0]), ['start', 'end', 'text']);
  controle('start et end sont des nombres (secondes)',
    [typeof r.corps.data.segments[1].start, typeof r.corps.data.segments[1].end], ['number', 'number']);
  controle('les champs parasites de verbose_json ne sont PAS relayés',
    ['tokens', 'seek', 'id', 'avg_logprob', 'compression_ratio', 'no_speech_prob', 'temperature']
      .some(k => r.corps_json.includes(`"${k}"`)), false);
  controle('data.text reste celui du fournisseur', r.corps.data.text, 'Bonjour. Nous parlerons du budget. Et du calendrier.');
  controle('data.language reste normalisé (french → fr)', r.corps.data.language, 'fr');
  controle('usage.duration_seconds reste lu', r.corps.meta.usage.duration_seconds, 7);
  controle('le minutage est DANS le corps signé (corps_json)', /"segments":\[\{"start":0,"end":1.84/.test(r.corps_json), true);
  controle('un seul segment valide suffit',
    rappel(REQ_WHISPER, { text: 'x', segments: [{ start: 1, end: 2, text: 'a' }] }).corps.data.segments, [{ start: 1, end: 2, text: 'a' }]);
  controle('start à 0 est gardé (0 est une valeur, pas une absence)',
    rappel(REQ_WHISPER, { text: 'x', segments: [{ start: 0, end: 0.5, text: 'a' }] }).corps.data.segments[0].start, 0);
  controle('un texte de segment VIDE reste un segment valide',
    rappel(REQ_WHISPER, { text: 'x', segments: [{ start: 0, end: 1, text: '' }] }).corps.data.segments, [{ start: 0, end: 1, text: '' }]);
  controle('le relais est génériques : voxtral en rendrait aussi (non mesuré chez eux)',
    rappel(REQ_MISTRAL, { text: 'x', language: 'fr', segments: [{ start: 0, end: 1, text: 'a' }], usage: { prompt_audio_seconds: 1 } }).corps.data.segments,
    [{ start: 0, end: 1, text: 'a' }]);
});

section('3. La CLÉ EST ABSENTE quand il n’y a rien à relayer — jamais null, jamais []', () => {
  // La fixture MESURÉE de whisper-1 (test_296, 2026-09-17) porte justement segments: [].
  const vide = rappel(REQ_WHISPER, {
    task: 'transcribe', language: 'french', duration: 7.0, text: 'Bonjour.', segments: [], usage: { type: 'duration', seconds: 7 },
  });
  controle('segments: [] (cas MESURÉ de whisper-1) → clé absente', 'segments' in vide.corps.data, false);
  controle('segments: [] → le mot n’apparaît pas dans le corps signé', vide.corps_json.includes('segments'), false);
  controle('segments: [] → data vaut exactement { text, language }', vide.corps.data, { text: 'Bonjour.', language: 'fr' });

  const sans = rappel(REQ_GPT4O, { text: 'Bonjour.', usage: { type: 'tokens', input_tokens: 14, output_tokens: 45 } });
  controle('gpt-4o-transcribe (format json, aucun segment) → clé absente', 'segments' in sans.corps.data, false);
  controle('gpt-4o-transcribe → corps exact inchangé', sans.corps, {
    success: true, job_id: 'job-783',
    data: { text: 'Bonjour.', language: 'fr' },
    meta: { provider: 'openai', model: 'gpt-4o-transcribe', usage: {} },
  });
  for (const [libelle, valeur] of [['null', null], ['une chaîne', 'segments'], ['un nombre', 3], ['un objet', { 0: { start: 0, end: 1, text: 'a' } }]]) {
    controle(`segments = ${libelle} → clé absente (aucune levée)`,
      'segments' in rappel(REQ_WHISPER, { text: 'x', segments: valeur }).corps.data, false);
  }
  const mi = rappel(REQ_MISTRAL, { text: 'x', language: 'fr', usage: { prompt_audio_seconds: 5 } });
  controle('Mistral sans segments → clé absente', 'segments' in mi.corps.data, false);
});

section('4. Les entrées inutilisables sont écartées, et le reste passe', () => {
  const bancal = rappel(REQ_WHISPER, {
    text: 'x',
    segments: [
      { start: 0, end: 1, text: 'gardé' },
      { start: 1, end: 2 },                       // pas de text
      { end: 3, text: 'sans start' },
      { start: 3, text: 'sans end' },
      { start: 'abc', end: 5, text: 'start non numérique' },
      { start: 5, end: null, text: 'end null' },
      null,
      'pas un objet',
      { start: 6, end: 7, text: 'gardé aussi' },
    ],
  });
  controle('seuls les segments complets sont relayés, dans l’ordre', bancal.corps.data.segments,
    [{ start: 0, end: 1, text: 'gardé' }, { start: 6, end: 7, text: 'gardé aussi' }]);
  controle('un text non-chaîne est écarté (un nombre n’est pas un texte)',
    'segments' in rappel(REQ_WHISPER, { text: 'x', segments: [{ start: 0, end: 1, text: 42 }] }).corps.data, false);
  controle('tous les segments écartés → clé absente, pas un tableau vide',
    'segments' in rappel(REQ_WHISPER, { text: 'x', segments: [{ start: 1, end: 2 }, null] }).corps.data, false);
  controle('start/end en chaîne de chiffres → convertis en nombres',
    rappel(REQ_WHISPER, { text: 'x', segments: [{ start: '1.5', end: '2.5', text: 'a' }] }).corps.data.segments,
    [{ start: 1.5, end: 2.5, text: 'a' }]);
  controle('NaN et Infinity sont écartés',
    'segments' in rappel(REQ_WHISPER, { text: 'x', segments: [{ start: NaN, end: 1, text: 'a' }, { start: 0, end: Infinity, text: 'b' }] }).corps.data, false);
});

section('5. Sécurité et emplacement', () => {
  const fuite = rappel(REQ_WHISPER, { text: 'ok', segments: [{ start: 0, end: 1, text: `ma clé est ${CLE} voilà` }] });
  controle('une clé citée dans un texte de segment est MASQUÉE',
    [fuite.corps_json.includes(CLE), fuite.corps.data.segments[0].text.includes('[clé masquée]')], [false, true]);
  const r = rappel(REQ_WHISPER, TROIS_SEGMENTS);
  controle('segments est dans data, et nulle part ailleurs',
    ['segments' in r.corps.data, 'segments' in r.corps, 'segments' in r.corps.meta], [true, false, false]);
  controle('ordre des clés de data : text, language, segments', Object.keys(r.corps.data), ['text', 'language', 'segments']);
  controle('ordre des clés racine inchangé', r.corps_json.slice(0, 40), '{"success":true,"job_id":"job-783","data');
  // Un rappel d'échec n'a pas de `data` du tout : le minutage ne doit pas s'y inviter.
  const ko = rappel(REQ_WHISPER, { error: { message: 'Incorrect API key provided' } }, 401);
  controle('rappel d’ÉCHEC : ni data ni segments', ['data' in ko.corps, ko.corps_json.includes('segments')], [false, false]);
  controle('rappel d’ÉCHEC : la classification tient toujours', ko.corps.error.code, 'provider_auth');
});

section('6. Non-régression sur ce qui existait', () => {
  const mi = rappel(REQ_MISTRAL, {
    model: 'voxtral-mini-2602', text: 'Bonjour.', language: 'fr', usage: { prompt_audio_seconds: 7 },
  });
  controle('succès Mistral : corps exact, inchangé par #783', mi.corps, {
    success: true, job_id: 'job-783',
    data: { text: 'Bonjour.', language: 'fr' },
    meta: { provider: 'mistralai', model: 'voxtral-mini-2602', usage: { duration_seconds: 7 } },
  });
  const w = rappel(REQ_WHISPER, {
    task: 'transcribe', language: 'french', duration: 7.0, text: 'Bonjour.', segments: [], usage: { type: 'duration', seconds: 7 },
  });
  controle('succès whisper-1 (fixture mesurée) : corps exact, inchangé par #783', w.corps, {
    success: true, job_id: 'job-783',
    data: { text: 'Bonjour.', language: 'fr' },
    meta: { provider: 'openai', model: 'whisper-1', usage: { duration_seconds: 7 } },
  });
  const sansText = rappel(REQ_WHISPER, { task: 'transcribe', segments: [{ start: 0, end: 1, text: 'a' }] });
  controle('réponse sans champ text → internal_error, le minutage ne sauve pas la réponse',
    [sansText.corps.success, sansText.corps.error.code], [false, 'internal_error']);
});

console.log();
if (echecs.length) { console.log(`❌ ${echecs.length}/${total} contrôle(s) en échec`); process.exit(1); }
console.log(`✅ tous les contrôles passent  (${total}/${total})`);
