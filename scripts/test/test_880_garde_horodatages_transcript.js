#!/usr/bin/env node
/**
 * azy.daily#880 — garde-fou sur les horodatages d'un transcript SRT.
 *
 * Garde-fou proposé par MCP et adopté par n8n sur l'issue : comparer la fin du
 * dernier bloc à la fenêtre demandée, ET contrôler la cohérence du champ des
 * heures — ce second contrôle attrape le défaut mesuré SANS connaître la durée
 * de la vidéo, ce que le premier ne sait pas faire quand aucune borne n'est
 * donnée.
 *
 * Défaut mesuré le 19/12 (exécution 1436541, vidéo CoalkrlKVfU, 17 min 35 s) :
 * le modèle a écrit la MINUTE écoulée dans le champ des HEURES.
 *
 *   [18]  00:00:55 --> 00:00:57
 *   [19]  00:00:57 --> 01:00:00     <-- la bascule, à la 57e seconde
 *   [20]  01:00:00 --> 01:00:02
 *
 * Le texte, lui, n'était PAS fabriqué : 294 blocs, 4 485 mots, continus.
 * Le garde-fou SIGNALE donc, il ne répare ni ne jette : jeter 4 485 mots bons
 * parce que leurs horodatages sont faux coûterait plus cher que de les livrer
 * marqués. Le consommateur tranche.
 *
 *   node scripts/test/test_880_garde_horodatages_transcript.js
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const RACINE = path.resolve(__dirname, '../..');
const WF = JSON.parse(fs.readFileSync(path.join(RACINE, 'workflows/MCP_-_Transcriber.json'), 'utf8'));

let ok = 0;
const echecs = [];
const T = (nom, attendu, obtenu) => {
  const bon = JSON.stringify(attendu) === JSON.stringify(obtenu);
  if (bon) ok++; else echecs.push(`${nom} — attendu ${JSON.stringify(attendu)}, obtenu ${JSON.stringify(obtenu)}`);
  console.log(`  ${bon ? '✅' : '❌'} ${nom.padEnd(58)} ${String(JSON.stringify(obtenu)).slice(0, 44)}`);
};

const N = (nom) => {
  const n = WF.nodes.find((x) => x.name === nom);
  if (!n) throw new Error(`nœud absent : ${nom}`);
  return n;
};

// ── Exécution du nœud dans un bac à sable sans require ni process ───────────
function formatResponse(reponseGemini, amont) {
  const code = N('Format Response').parameters.jsCode;
  const ctx = {
    $input: { first: () => ({ json: reponseGemini }) },
    $: (nom) => {
      if (nom !== 'Validate Input') throw new Error(`nœud inattendu : ${nom}`);
      return { first: () => ({ json: amont }) };
    },
    Date, JSON, Math, String, Number, Array, Object, parseInt, parseFloat, isNaN,
  };
  vm.createContext(ctx);
  return vm.runInContext(`(function(){${code}})()`, ctx)[0].json;
}

// ── Le nœud qui construit le corps du RAPPEL ────────────────────────────────
function preparerRappel(sortieFormat, amont) {
  const code = N('Préparer le rappel').parameters.jsCode;
  const ctx = {
    $input: { first: () => ({ json: sortieFormat }) },
    $: (nom) => {
      if (nom !== 'Validate Input') throw new Error(`nœud inattendu : ${nom}`);
      return { first: () => ({ json: amont }) };
    },
    JSON, String, Number, Object, Array,
  };
  vm.createContext(ctx);
  return vm.runInContext(`(function(){${code}})()`, ctx)[0].json;
}

// ── Fabriques ───────────────────────────────────────────────────────────────
const bloc = (n, deb, fin, txt) => `${n}\n${deb} --> ${fin}\n${txt}\n`;

const amontAvecFenetre = (debutS, finS) => {
  const meta = {};
  if (debutS !== undefined) meta.start_offset = { seconds: debutS };
  if (finS !== undefined) meta.end_offset = { seconds: finS };
  return {
    provider: 'google', model: 'gemini-3.1-flash-lite', operation: 'transcribe',
    langue: 'fr', source: 'url', video_url: 'https://youtu.be/CoalkrlKVfU',
    job_id: 'j-1', callback_url: 'https://chat.api/cb', debut_ms: Date.now(),
    corps: { contents: [{ role: 'user', parts: [
      Object.keys(meta).length ? { video_metadata: meta } : {}, { text: 'consigne' },
    ] }] },
  };
};

const reponse = (texte) => ({
  statusCode: 200,
  body: {
    candidates: [{ content: { parts: [{ text: texte }] }, finishReason: 'STOP' }],
    modelVersion: 'gemini-3.1-flash-lite',
    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 20, totalTokenCount: 30 },
  },
});

// ── Échantillons ────────────────────────────────────────────────────────────

// Le défaut EXACT mesuré le 19/12, repris verbatim de l'exécution 1436541.
const SRT_DEFAUT = [
  bloc(17, '00:00:53,000', '00:00:55,000', "Donc premierement, d'ou sort ce modele ?"),
  bloc(18, '00:00:55,000', '00:00:57,000', 'Il a ete fait en partenariat avec Nvidia.'),
  bloc(19, '00:00:57,000', '01:00:00,000', 'Les donnees viennent principalement de Mistral.'),
  bloc(20, '01:00:00,000', '01:00:02,000', "L'architecture vient entierement de Mistral."),
  bloc(21, '01:00:02,000', '01:00:05,000', 'Le pre-training a ete fait en partenariat.'),
].join('\n');

// Le même contenu, horodatages sains.
const SRT_SAIN = [
  bloc(17, '00:00:53,000', '00:00:55,000', "Donc premierement, d'ou sort ce modele ?"),
  bloc(18, '00:00:55,000', '00:00:57,000', 'Il a ete fait en partenariat avec Nvidia.'),
  bloc(19, '00:00:57,000', '00:01:00,000', 'Les donnees viennent principalement de Mistral.'),
  bloc(20, '00:01:00,000', '00:01:02,000', "L'architecture vient entierement de Mistral."),
].join('\n');

// Un VRAI passage d'heure : les minutes passent bien par 59.
const SRT_HEURE_LEGITIME = [
  bloc(1, '00:59:54,000', '00:59:57,000', 'avant la bascule'),
  bloc(2, '00:59:57,000', '01:00:01,000', 'pendant la bascule'),
  bloc(3, '01:00:01,000', '01:00:04,000', 'apres la bascule'),
].join('\n');

// Pas du SRT du tout : une opération de résumé.
const TEXTE_LIBRE = "Cette video presente un modele francais. Elle dure environ dix-sept minutes.";

// ════════════════════════════════════════════════════════════════════════════
console.log('\n══ 1 · Le défaut mesuré est attrapé ════════════════════════════════════\n');

let r = formatResponse(reponse(SRT_DEFAUT), amontAvecFenetre(0, 1200));
T('défaut du 19/12 — transcript_suspect', true, r.transcript_suspect);
T('défaut du 19/12 — anomalie « heures » nommée', true,
  (r.transcript_anomalies || []).some((a) => /heure/i.test(a)));
T('défaut du 19/12 — le texte N EST PAS modifié', SRT_DEFAUT.trim(), r.transcript);
T('défaut du 19/12 — data.transcript suit le texte', SRT_DEFAUT.trim(), r.data.transcript);
T('défaut du 19/12 — success reste true (le texte est bon)', true, r.success);
T('défaut du 19/12 — un warning lisible est posé', true, typeof r.warning === 'string' && r.warning.length > 0);

console.log('\n══ 2 · Le contrôle discrimine — aucun faux positif ═════════════════════\n');

r = formatResponse(reponse(SRT_SAIN), amontAvecFenetre(0, 1200));
T('horodatages sains — pas suspect', undefined, r.transcript_suspect);
T('horodatages sains — aucun warning', undefined, r.warning);

r = formatResponse(reponse(SRT_HEURE_LEGITIME), amontAvecFenetre(0, 7200));
T('vraie bascule d heure (59:57 → 01:00:01) — pas suspect', undefined, r.transcript_suspect);

r = formatResponse(reponse(TEXTE_LIBRE), amontAvecFenetre(0, 1200));
T('texte libre (résumé, pas du SRT) — pas suspect', undefined, r.transcript_suspect);
T('texte libre — rendu intact', TEXTE_LIBRE, r.transcript);

console.log('\n══ 3 · La fin du transcript contre la fenêtre demandée ═════════════════\n');

const SRT_HORS_FENETRE = [
  bloc(1, '00:00:01,000', '00:00:04,000', 'debut'),
  bloc(2, '00:19:50,000', '00:19:58,000', 'juste avant la borne'),
  bloc(3, '00:25:10,000', '00:25:14,000', 'bien au dela de la borne'),
].join('\n');

r = formatResponse(reponse(SRT_HORS_FENETRE), amontAvecFenetre(0, 1200));
T('dernier bloc au-delà de la fenêtre — suspect', true, r.transcript_suspect);
T('dernier bloc au-delà — anomalie « fenêtre » nommée', true,
  (r.transcript_anomalies || []).some((a) => /fen[eê]tre/i.test(a)));

const SRT_DANS_FENETRE = [
  bloc(1, '00:00:01,000', '00:00:04,000', 'debut'),
  bloc(2, '00:19:50,000', '00:19:58,000', 'juste avant la borne'),
].join('\n');

r = formatResponse(reponse(SRT_DANS_FENETRE), amontAvecFenetre(0, 1200));
T('dernier bloc dans la fenêtre — pas suspect', undefined, r.transcript_suspect);

// La fenêtre peut commencer ailleurs qu'à zéro : la borne est la DURÉE.
r = formatResponse(reponse(SRT_DANS_FENETRE), amontAvecFenetre(600, 1800));
T('fenêtre décalée 600→1800 (1200 s) — pas suspect', undefined, r.transcript_suspect);

r = formatResponse(reponse(SRT_HORS_FENETRE), amontAvecFenetre(600, 1800));
T('fenêtre décalée, dépassement réel — suspect', true, r.transcript_suspect);

console.log('\n══ 4 · Sans borne, le contrôle des heures tient seul ═══════════════════\n');

r = formatResponse(reponse(SRT_DEFAUT), amontAvecFenetre(undefined, undefined));
T('aucune borne — le défaut des heures est QUAND MÊME attrapé', true, r.transcript_suspect);
T('aucune borne — aucune anomalie de fenêtre inventée', false,
  (r.transcript_anomalies || []).some((a) => /fen[eê]tre/i.test(a)));

r = formatResponse(reponse(SRT_DANS_FENETRE), amontAvecFenetre(undefined, undefined));
T('aucune borne, horodatages sains — pas suspect', undefined, r.transcript_suspect);

console.log('\n══ 5 · Les chemins d erreur ne sont pas touchés ════════════════════════\n');

r = formatResponse({ statusCode: 500, body: { error: { message: 'boom' } } }, amontAvecFenetre(0, 1200));
T('erreur amont — success false', false, r.success);
T('erreur amont — pas de champ suspect', undefined, r.transcript_suspect);

r = formatResponse({ statusCode: 200, body: { candidates: [{ content: { parts: [{ text: '' }] }, finishReason: 'SAFETY' }] } },
  amontAvecFenetre(0, 1200));
T('réponse vide — success false', false, r.success);
T('réponse vide — pas de champ suspect', undefined, r.transcript_suspect);

console.log('\n══ 6 · Le garde-fou coexiste avec l avertissement finish_reason ════════\n');

const repTronquee = reponse(SRT_DEFAUT);
repTronquee.body.candidates[0].finishReason = 'MAX_TOKENS';
r = formatResponse(repTronquee, amontAvecFenetre(0, 1200));
T('MAX_TOKENS + horodatages faux — truncated conservé', true, r.truncated);
T('MAX_TOKENS + horodatages faux — suspect conservé', true, r.transcript_suspect);
T('MAX_TOKENS + horodatages faux — les DEUX dans le warning', true,
  /TRONQUEE/.test(r.warning) && /horodatage/i.test(r.warning));

// ════════════════════════════════════════════════════════════════════════════
let sync = formatResponse(reponse(SRT_SAIN), amontAvecFenetre(0, 1200));
T('réponse synchrone — transcript à la racine (référence)', SRT_SAIN.trim(), sync.transcript);
T('réponse synchrone — data.transcript aussi (référence)', SRT_SAIN.trim(), sync.data.transcript);

console.log('\n══ 7 · Le RAPPEL porte les champs — c est le chemin DIFFÉRÉ ═══════════\n');

// azy.daily#880 est une issue sur le mode DIFFÉRÉ. Dans ce mode la réponse HTTP
// est un 202 vide : le rappel est la SEULE sortie qui porte le résultat. Un
// garde-fou qui ne vit que dans la réponse synchrone serait donc muet là où
// l'issue a été ouverte. L'Api lit ces champs dans `extra_data` de la
// génération (chat.api#3661) — elle ne lira rien si nous ne les envoyons pas.

const amontRappel = { job_id: 'j-1', callback_url: 'https://chat.api/cb' };

let sortie = formatResponse(reponse(SRT_DEFAUT), amontAvecFenetre(0, 1200));
let rappel = preparerRappel(sortie, amontRappel);
T('rappel — transcript_suspect transmis', true, rappel.body.transcript_suspect);
T('rappel — transcript_anomalies transmises', sortie.transcript_anomalies, rappel.body.transcript_anomalies);
T('rappel — warning transmis', sortie.warning, rappel.body.warning);
T('rappel — le transcript reste intact', SRT_DEFAUT.trim(), rappel.body.data.transcript);
T('rappel — status completed malgré le doute', 'completed', rappel.body.status);
T('rappel — octets signés = octets envoyés', JSON.stringify(rappel.body), rappel.corps_json);

// Emplacement EXACT, épinglé : l'Api a décrit ces champs de deux façons qui ne
// coïncident pas — « à plat dans le corps, à côté de `transcript` » et « comme
// `warning` et `truncated` ». Or `transcript` n'est PAS à la racine du corps du
// rappel, il est sous `data`. Nous posons les champs à la RACINE, avec
// `warning` et `truncated`. Ces deux contrôles interdisent la dérive.
T('rappel — transcript_suspect à la RACINE', true, Object.prototype.hasOwnProperty.call(rappel.body, 'transcript_suspect'));
T('rappel — PAS sous data', false, Object.prototype.hasOwnProperty.call(rappel.body.data, 'transcript_suspect'));

// Le rappel DOIT refléter la réponse synchrone. `Format Response` pose le texte
// aux DEUX endroits — racine et `data.transcript` — depuis toujours ; le rappel
// ne le posait que sous `data`. Cette divergence n'avait aucune raison d'être,
// et chat.api lève `invalid_response` sur un corps sans `transcript` à la
// racine : le travail passe à `failed` et le texte DÉJÀ PAYÉ est perdu.
// Jamais vu parce que `Préparer le rappel` n'a jamais tourné.
T('rappel — transcript à la RACINE, comme la réponse synchrone', SRT_DEFAUT.trim(), rappel.body.transcript);
T('rappel — data.transcript conservé', SRT_DEFAUT.trim(), rappel.body.data.transcript);
T('rappel — les deux portent le MÊME texte', true, rappel.body.transcript === rappel.body.data.transcript);

sortie = formatResponse(reponse(SRT_SAIN), amontAvecFenetre(0, 1200));
rappel = preparerRappel(sortie, amontRappel);
T('rappel nominal — aucun champ suspect inventé', undefined, rappel.body.transcript_suspect);
T('rappel nominal — aucune anomalie inventée', undefined, rappel.body.transcript_anomalies);
T('rappel nominal — aucun warning inventé', undefined, rappel.body.warning);

sortie = formatResponse({ statusCode: 500, body: { error: { message: 'boom' } } }, amontAvecFenetre(0, 1200));
rappel = preparerRappel(sortie, amontRappel);
T('rappel en échec — status failed', 'failed', rappel.body.status);
T('rappel en échec — aucun champ suspect', undefined, rappel.body.transcript_suspect);

console.log(`\n${'─'.repeat(74)}`);
if (!echecs.length) {
  console.log(`✅ ${ok}/${ok} contrôles — le garde-fou attrape le défaut mesuré et discrimine.\n`);
  process.exit(0);
}
console.log(`❌ ${ok} réussis, ${echecs.length} échec(s) :\n`);
for (const e of echecs) console.log('   ·', e);
process.exit(1);
