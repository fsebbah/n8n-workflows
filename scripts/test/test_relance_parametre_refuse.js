#!/usr/bin/env node
/**
 * `LLM - Call Messages` relance UNE fois quand le fournisseur refuse un paramètre.
 *
 *     node scripts/test/test_relance_parametre_refuse.js
 *
 * Le cas de référence (mesuré le 2026-12-19, remonté par l'équipe api)
 * -------------------------------------------------------------------
 * Un appel à `mistral-5-nano` revient en HTTP 200 côté client, enveloppant :
 *
 *     Error response 400 while fetching https://api.mistral.ai/v1/chat/completions:
 *     {"message":"temperature is controlled by reasoning_effort for this model;
 *      omit it or use 1.0.","type":"invalid_request_invalid_args"}
 *
 * Notre branche Mistral posait `temperature` dès que l'appelant en fournissait
 * une — SANS la garde `echantillonnage_refuse` que porte la branche OpenAI. Le
 * nom du modèle ne pouvait pas nous sauver : la liste `FAMILLES_SANS_ECHANTILLONNAGE`
 * ne reconnaît aucun `mistral-*` (mesuré : `mistral-nano-5`, `mistral-5-nano`,
 * `magistral-small`, `mistral-small-latest`, `mistral-large-latest` → tous false).
 *
 * Pourquoi une RELANCE et non une liste blanche
 * --------------------------------------------
 * Trois listes blanches par nom de modèle ont déjà échoué dans ce dépôt
 * (azy.daily#411, #459, #881). Un modèle plus récent que la liste passe au
 * travers, à chaque fois. Le fournisseur, lui, sait. La relance lui demande.
 *
 * ⚠️ Exigence de l'équipe api, reprise telle quelle : la relance est le
 * DÉTECTEUR, pas le correctif. Elle ne doit pas « cacher une donnée fausse au
 * lieu de la corriger ». Elle émet donc `PARAM_NOT_SUPPORTED` avec le modèle,
 * le fournisseur, les paramètres retirés et l'identifiant de corrélation, pour
 * que l'appelant et le catalogue soient corrigés à la source.
 *
 * ⚠️ Et elle ne range JAMAIS la configuration de la requête dans l'item : les
 * en-têtes portent `Authorization: Bearer <clé de l'appelant>`, et n8n stocke
 * les données d'exécution EN CLAIR, lisibles par
 * `GET /executions/<id>?includeData=true`. Même règle que `RAG - Ingest` /
 * `Rappel Tranche`.
 *
 * Le test exécute le JavaScript extrait du JSON du workflow : c'est le code
 * importé qui est testé, pas une copie.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const RACINE = path.resolve(__dirname, '..', '..');
const W = JSON.parse(fs.readFileSync(path.join(RACINE, 'workflows', 'LLM_-_Call_Messages.json'), 'utf8'));
const nd = (n) => W.nodes.find((x) => x.name === n) || { parameters: {} };

const echecs = [];
let total = 0;
function controle(libelle, obtenu, attendu) {
  total += 1;
  const ok = JSON.stringify(obtenu) === JSON.stringify(attendu);
  const vu = JSON.stringify(obtenu);
  console.log(
    `  ${ok ? '✅' : '❌'} ${libelle.padEnd(60)} ${vu && vu.length > 42 ? vu.slice(0, 42) + '…' : vu}` +
      (ok ? '' : `  (attendu ${JSON.stringify(attendu)})`)
  );
  if (!ok) echecs.push(libelle);
}

/** Les appels sortants qu'une exécution a tentés, pour les inspecter. */
let appels = [];

/** Un Code node dans un bac à sable proche de n8n, avec `helpers.httpRequest` simulé. */
async function execCode(nom, entree, prev, reponseRelance) {
  const src = nd(nom).parameters.jsCode;
  if (typeof src !== 'string') return { erreur: `nœud ${nom} absent` };
  appels = [];
  const faux = {
    helpers: {
      httpRequest: async (opts) => {
        appels.push(opts);
        if (reponseRelance instanceof Error) throw reponseRelance;
        return reponseRelance;
      },
    },
  };
  try {
    const fn = vm.runInNewContext(`(async function(){${src}})`, {
      $input: { first: () => ({ json: entree }), all: () => [{ json: entree }] },
      $: () => ({ first: () => ({ json: prev }) }),
      $json: entree,
      console: { log: () => {}, warn: () => {}, error: () => {} },
      JSON,
      Math,
      Date,
      Object,
      String,
      Number,
      Array,
      parseInt,
      parseFloat,
      isNaN,
    });
    return await fn.call(faux);
  } catch (e) {
    return { erreur: String(e.message) };
  }
}

/** Le corps que construit réellement le nœud `Mistral API`, depuis son expression. */
function corpsDuNoeud(data) {
  const expr = nd('Mistral API').parameters.jsonBody;
  const src = String(expr).replace(/^=\{\{\s*/, '').replace(/\s*\}\}$/, '');
  const fn = vm.runInNewContext(`(function($json){ return (${src}); })`, { JSON, Object, Math, String, Number, Array });
  return JSON.parse(fn(data));
}

// ── Données de base ────────────────────────────────────────────────────────────
const PREV = {
  api_key: 'cle-de-l-appelant-NE-DOIT-PAS-SORTIR',
  model: 'mistral-5-nano',
  messages: [{ role: 'user', content: 'Shalom' }],
  system: null,
  max_tokens: 2048,
  temperature: 0.7,
  reasoning_effort: 'low',
  startTime: Date.now() - 120,
  metadata: { correlation_id: 'cid-abc-123', tenant: 'azy' },
};

// DEUX formes de message circulent, et l'extracteur doit tenir les deux.
//  - « 400 - {...} » : la forme de n8n, mesurée sur NOTRE chemin (azy.daily#276, #442) ;
//  - « Error response 400 while fetching <url>: {...} » : celle de langchain, vue sur
//    la capture mobile du 19/12 — cet appel-là ne passait PAS par notre relais
//    (chat.api -> MCP -> Mistral en direct), mais rien ne garantit que cette forme ne
//    nous parvienne jamais, et un extracteur qui n'en reconnaît qu'une rend 502 sur
//    l'autre : un faux « panne serveur » là où le fournisseur a dit exactement quoi
//    corriger.
const REFUS = '{"message":"temperature is controlled by reasoning_effort for this model; omit it or use 1.0.","type":"invalid_request_invalid_args"}';
const MSG_400_PARAM = `400 - ${REFUS}`;
const MSG_400_PARAM_LANGCHAIN =
  `Error response 400 while fetching https://api.mistral.ai/v1/chat/completions: ${REFUS}`;
const MSG_400_AUTRE = '400 - {"message":"Invalid model id","type":"invalid_request_error"}';
const MSG_401 = '401 - {"message":"Unauthorized","type":"authentication_error"}';

// Les refus mesurés chez OpenAI, pour que l'extracteur ne soit pas taillé sur un seul cas.
const REFUS_OPENAI = [
  ["400 - {\"error\":{\"message\":\"Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.\"}}", 'max_tokens'],
  ["400 - {\"error\":{\"message\":\"Unsupported value: 'temperature' does not support 0.7 with this model. Only the default (1) value is supported.\"}}", 'temperature'],
];

const SUCCES_RELANCE = {
  choices: [{ message: { content: 'Réponse après relance' }, finish_reason: 'stop' }],
  model: 'mistral-5-nano',
  usage: { prompt_tokens: 11, completion_tokens: 5, total_tokens: 16 },
};

(async () => {
  console.log('══ 1 · Le 400 « paramètre refusé » déclenche UNE relance ══\n');
  let r = await execCode('Format Mistral', { error: { message: MSG_400_PARAM } }, PREV, SUCCES_RELANCE);
  controle('un appel de relance, pas plus', appels.length, 1);
  controle('la relance réussit', r.success, true);
  controle('le texte vient de la relance', r.data && r.data.text, 'Réponse après relance');

  console.log('\n══ 2 · Le paramètre fautif est retiré, le reste est intact ══\n');
  const corpsRelance = appels[0] ? (typeof appels[0].body === 'string' ? JSON.parse(appels[0].body) : appels[0].body) : {};
  controle('temperature retirée du corps relancé', 'temperature' in corpsRelance, false);
  controle('le modèle est conservé', corpsRelance.model, 'mistral-5-nano');
  controle('les messages sont conservés', Array.isArray(corpsRelance.messages) && corpsRelance.messages.length, 1);
  controle('max_tokens est conservé', corpsRelance.max_tokens, 2048);
  controle('reasoning_effort est conservé', corpsRelance.reasoning_effort, 'low');
  controle('la relance vise bien Mistral', String(appels[0] && appels[0].url).includes('api.mistral.ai'), true);

  console.log('\n══ 3 · La duplication du corps est surveillée ══\n');
  // La relance reconstruit le corps : ses clés doivent être CELLES du nœud, moins
  // la fautive. Sans ce contrôle, une évolution de `jsonBody` divergerait en silence.
  const clesNoeud = Object.keys(corpsDuNoeud(PREV)).filter((k) => k !== 'temperature').sort();
  controle('mêmes clés que le nœud, moins la fautive', Object.keys(corpsRelance).sort(), clesNoeud);

  console.log('\n══ 4 · L\'avertissement exigé par api est émis ══\n');
  const av = JSON.stringify(r.meta && r.meta.warnings || r.warnings || r._trace || {});
  controle('PARAM_NOT_SUPPORTED présent', av.includes('PARAM_NOT_SUPPORTED'), true);
  controle('le modèle est nommé', av.includes('mistral-5-nano'), true);
  controle('le fournisseur est nommé', av.includes('mistral'), true);
  controle('le paramètre retiré est nommé', av.includes('temperature'), true);
  controle('l\'identifiant de corrélation est repris', av.includes('cid-abc-123'), true);

  console.log('\n══ 5 · La clé de l\'appelant ne sort JAMAIS ══\n');
  controle('absente de la réponse entière', JSON.stringify(r).includes('NE-DOIT-PAS-SORTIR'), false);

  console.log('\n══ 6 · Les autres erreurs ne relancent pas ══\n');
  r = await execCode('Format Mistral', { error: { message: MSG_400_AUTRE } }, PREV, SUCCES_RELANCE);
  controle('400 non lié à un paramètre : aucune relance', appels.length, 0);
  controle('   et l\'erreur est rendue', r.success, false);
  controle('   avec le statut 400', r.error && r.error.http_status, 400);

  r = await execCode('Format Mistral', { error: { message: MSG_401 } }, PREV, SUCCES_RELANCE);
  controle('401 : aucune relance', appels.length, 0);
  controle('   statut 401 rendu', r.error && r.error.http_status, 401);

  console.log('\n══ 7 · Une relance qui échoue ne boucle pas ══\n');
  r = await execCode('Format Mistral', { error: { message: MSG_400_PARAM } }, PREV, new Error('400 - encore refusé'));
  controle('un seul appel tenté', appels.length, 1);
  controle('l\'échec est rendu, pas masqué', r.success, false);
  controle('la clé ne fuit pas non plus là', JSON.stringify(r).includes('NE-DOIT-PAS-SORTIR'), false);

  console.log('\n══ 8 · Le chemin nominal est inchangé ══\n');
  r = await execCode('Format Mistral', SUCCES_RELANCE, PREV, null);
  controle('aucun appel sortant', appels.length, 0);
  controle('succès', r.success, true);
  controle('texte restitué', r.data && r.data.text, 'Réponse après relance');
  controle('aucun avertissement parasite',
    JSON.stringify(r.meta && r.meta.warnings || []).includes('PARAM_NOT_SUPPORTED'), false);

  console.log('\n══ 9 · L\'extracteur tient les deux formes de message ══\n');
  r = await execCode('Format Mistral', { error: { message: MSG_400_PARAM_LANGCHAIN } }, PREV, SUCCES_RELANCE);
  controle('forme langchain : relance déclenchée', appels.length, 1);
  controle('   et la temperature est retirée',
    appels[0] ? !('temperature' in (typeof appels[0].body === 'string' ? JSON.parse(appels[0].body) : appels[0].body)) : false, true);

  console.log('\n══ 10 · Les refus mesurés chez OpenAI sont reconnus ══\n');
  for (const [msg, attendu] of REFUS_OPENAI) {
    r = await execCode('Format Mistral', { error: { message: msg } }, PREV, SUCCES_RELANCE);
    const av = JSON.stringify((r.meta && r.meta.warnings) || []);
    controle(`« ${attendu} » reconnu et nommé`, av.includes(attendu), true);
  }

  console.log(`\n${echecs.length === 0 ? '✅' : '❌'} ${total - echecs.length}/${total} contrôles`);
  if (echecs.length) {
    console.log('\nÉchecs :');
    for (const e of echecs) console.log('   ·', e);
    process.exit(1);
  }
})();
