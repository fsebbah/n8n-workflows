#!/usr/bin/env node
/**
 * LE `segment_id` NE SURVIT PAS AU CHEMIN MULTI-ITEMS DE LA VOCALISATION.
 *
 *     node scripts/test/test_vocalisation_segment_id.js
 *
 * LE DÉFAUT, MESURÉ EN REJOUANT LE CODE DES JSON (2026-11-29)
 *
 * Trois items portant `segment_id` entrent par la façade. Mesure, nœud par nœud :
 *
 *     façade  Validate Input       segment_id: "seg-1"            ✅
 *     worker  Validate Input       segment_id: "seg-1"            ✅
 *     worker  Prepare Batch Items  segment_id ABSENT du jeu de clés  ❌
 *                                  cacheSearchParams: ""
 *                                  canSearchCache: false
 *     worker  Process Batch Item   segmentId: undefined
 *
 * `Prepare Batch Items` ré-émettait `commentary_id` et `source_text_id`, et
 * oubliait `segment_id` — une clé manquante dans un `.map()`, que rien en amont
 * ni en aval ne justifie.
 *
 * CE QUE ÇA COÛTE, EN CHAÎNE
 *
 * Plus d'identifiant ⇒ `canSearchCache: false` (aucune lecture de cache) ⇒
 * `Should Save?` faux ⇒ `Clean Response` rend `persisted: false` avec
 * `warning.code = NOT_PERSISTABLE`, dont le message accuse « l'appelant » de
 * n'avoir fourni aucun identifiant — alors qu'il en avait fourni un et que
 * c'est NOTRE nœud qui l'a jeté. La vocalisation est calculée, facturée,
 * rendue, et jamais mémorisée ; le prochain appel identique la refacture.
 * Le commentaire de `Clean Response` datait déjà l'effet sur l'exécution
 * 746039 : 6 items, 94 s de gpt-4o générées puis jetées.
 *
 * PORTÉE EXACTE — c'est elle qui explique le dissymétrie observée en base
 *
 *   - UN SEUL item (`segment_id` à la racine du corps) : correct, le chemin
 *     simple garde l'identifiant ;
 *   - PLUSIEURS items, chemin synchrone : c'est là que ça casse ;
 *   - chemin LOT (`Torah Vocalization Batch Dispatcher`, >= 10 items) : correct,
 *     et explicitement commenté là-bas. Mais sa bascule exige
 *     `provider === 'anthropic'`, or la vocalisation part sur openai/gpt-4o par
 *     défaut — donc tout appel réel passe par la branche défaillante.
 *
 * Les commentaires marchaient parce que `commentary_id` était ré-émis. C'est la
 * seule raison.
 *
 * ⚠️ AUCUNE VICTIME CONNUE. Aucun appelant interne ne sollicite
 * `/webhook/torah-vocalization` (l'appelant est le plugin), et le nikoud du
 * texte principal du Vilna Shas arrive déjà vocalisé à l'import — torah-data l'a
 * mesuré le 2026-11-29. Ce fichier verrouille une mine dormante, pas une panne.
 *
 * ⚠️ CE QUE CETTE SUITE PROTÈGE EN PRIORITÉ : le chemin COMMENTAIRE, qui est
 * celui qui a du trafic et qui fonctionne. Les contrôles de non-régression du
 * bloc 6 valent plus que les nouveaux.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const RACINE = path.resolve(__dirname, '..', '..');
let reussis = 0, echoues = 0;
function ok(nom, condition, detail) {
  if (condition) { reussis++; }
  else { echoues++; console.log(`  ❌ ${nom}` + (detail ? `\n       ${detail}` : '')); }
}
const egal = (nom, a, b) => ok(nom, JSON.stringify(a) === JSON.stringify(b),
  `attendu ${JSON.stringify(b)}, obtenu ${JSON.stringify(a)}`);

const lire = (f) => JSON.parse(fs.readFileSync(path.join(RACINE, 'workflows', f), 'utf8'));
const WORKER = lire('Torah_Vocalization_Worker.json');
const FACADE = lire('Torah_Vocalization_(Nekudot).json');

// ⚠️ TOLÉRANT À L'ABSENCE : un nœud manquant doit faire ÉCHOUER en nommant le
// contrôle, pas PLANTER — un plantage masquerait les contrôles suivants.
const noeud = (wf, nom) => wf.nodes.find((x) => x.name === nom) || null;
function executer(wf, nom, entree, contexte) {
  const n = noeud(wf, nom);
  if (!n) return [{ _noeud_absent: nom }];
  const items = Array.isArray(entree) ? entree : [entree];
  const sortie = new Function('$input', '$', '$env', n.parameters.jsCode)(
    { first: () => ({ json: items[0] }), all: () => items.map((j) => ({ json: j })) },
    (autre) => {
      if (!(autre in (contexte || {}))) throw new Error(`Referenced node is unexecuted: ${autre}`);
      const v = contexte[autre];
      const tab = Array.isArray(v) ? v : [v];
      return { first: () => ({ json: tab[0] }), all: () => tab.map((j) => ({ json: j })) };
    },
    { TORAH_API_URL: 'http://api', N8N_WEBHOOK_URL: 'http://n8n' }
  );
  return sortie.map((x) => (x && x.json !== undefined ? x.json : x));
}

// L'enveloppe du relais LLM, telle que `Recoller Vocalisation` la rend.
const recolle = (texte) => ({ statusCode: 200, body: {
  success: true,
  data: { text: texte, model: 'gpt-4o', finish_reason: 'stop' },
  meta: { provider: 'openai', model: 'gpt-4o',
          usage: { prompt_tokens: 5, completion_tokens: 7 } } } });

// `Should Save?` est une EXPRESSION n8n, pas un Code node : on l'évalue comme
// n8n le fait, délimiteurs retirés. C'est ce test-là qui décide si la
// vocalisation est mémorisée ou jetée.
function devraitSauver(json) {
  const n = noeud(WORKER, 'Should Save?');
  if (!n) return '_noeud_absent';
  const cond = n.parameters.conditions.conditions.find((c) => c.id === 'check-has-id');
  const expr = String(cond.leftValue).replace(/^=\{\{/, '').replace(/\}\}$/, '');
  return new Function('$json', `return (${expr});`)(json);
}

// ═════════════════════════════════════════════════════════════════════════════
// Le corps exact : trois VERSETS de texte principal, en multi-items.
// ═════════════════════════════════════════════════════════════════════════════
const CORPS = {
  project_id: 'torah',
  openai_api_key: 'sk-oai',
  context: { traite: 'Pesachim', page: '23a', corpus: 'talmud', project_id: 'torah' },
  items: [
    { text: 'בראשית', segment_id: 'seg-1' },
    { text: 'ברא', segment_id: 'seg-2' },
    { text: 'אלהים', segment_id: 'seg-3' },
  ],
};
const COMMENTAIRES = {
  project_id: 'torah',
  openai_api_key: 'sk-oai',
  context: { traite: 'Pesachim', page: '23a', commentator: 'Rashi', project_id: 'torah' },
  items: [
    { text: 'פירוש', commentary_id: 'com-1' },
    { text: 'עוד', commentary_id: 'com-2' },
  ],
};

/** Rejoue façade → worker jusqu'au nœud demandé, pour un corps donné. */
function chaine(corps) {
  const hookF = { body: corps, headers: { 'x-project-id': 'torah' } };
  const fv = executer(FACADE, 'Validate Input', hookF, { 'Webhook Trigger': hookF })[0];
  const hookW = { body: {
    job_id: 'job-1', project_id: fv.projectId, items: fv.items, context: fv.context,
    openai_api_key: fv.openaiApiKey, provider: fv.provider, model: fv.model,
    provider_api_key: fv.providerCle }, headers: { 'x-project-id': 'torah' } };
  const wv = executer(WORKER, 'Validate Input', hookW, { 'Webhook Trigger': hookW })[0];
  const pb = executer(WORKER, 'Prepare Batch Items', wv);
  return { fv, wv, pb };
}

console.log('\n1. la façade et l’entrée du worker portent déjà l’identifiant');
{
  const { fv, wv } = chaine(CORPS);
  egal('façade : items[0].segment_id', (fv.items || [{}])[0].segment_id, 'seg-1');
  egal('worker Validate Input : items[0].segment_id', (wv.items || [{}])[0].segment_id, 'seg-1');
  ok('worker Validate Input : mode multi-items', wv.isBatch === true);
}

console.log('\n2. ⚠️ LE DÉFAUT — `Prepare Batch Items` doit ré-émettre segment_id');
{
  const { pb } = chaine(CORPS);
  const i0 = pb[0] || {};
  egal('segment_id ré-émis', i0.segment_id, 'seg-1');
  egal('la recherche de cache le prend pour clé', i0.cacheSearchParams, 'segment_id=seg-1');
  egal('le cache est donc consultable', i0.canSearchCache, true);
  egal('un verset n’est PAS un commentaire', i0.isCommentary, false);
  egal('les trois items gardent leur identifiant',
       pb.map((x) => x.segment_id), ['seg-1', 'seg-2', 'seg-3']);
}

console.log('\n3. `Process Batch Item` doit le transmettre à l’aval');
{
  const { pb } = chaine(CORPS);
  const px = executer(WORKER, 'Process Batch Item', pb[0])[0] || {};
  egal('segmentId transmis', px.segmentId, 'seg-1');
  egal('commentaryId reste nul sur un verset', px.commentaryId || null, null);
}

console.log('\n4. ⚠️ CE QUI DÉCIDE DE LA MÉMORISATION — _saveData et `Should Save?`');
{
  const { wv, pb } = chaine(CORPS);
  const px = executer(WORKER, 'Process Batch Item', pb[0])[0];
  const r = executer(WORKER, 'Extract GPT Response', recolle('בְּרֵאשִׁית'),
    { 'Validate Input': wv, 'Process Batch Item': px })[0] || {};
  const sd = r._saveData || {};
  egal('_saveData.segment_id', sd.segment_id, 'seg-1');
  egal('`Should Save?` trouve un identifiant', devraitSauver(r), 'seg-1');
  egal('metadata.segment_id est rendu à l’appelant', (r.metadata || {}).segment_id, 'seg-1');

  // Et le verdict visible : `Clean Response` ne doit PLUS accuser l'appelant.
  const cr = executer(WORKER, 'Clean Response', r, { 'Extract GPT Response': r })[0] || {};
  ok('aucun avertissement NOT_PERSISTABLE sur un verset identifié',
     !cr.warning, JSON.stringify(cr.warning || {}));
}

console.log('\n5. le résultat doit rester APPARIABLE par l’appelant');
{
  const { wv, pb } = chaine(CORPS);
  const resultats = pb.map((item, i) => {
    const px = executer(WORKER, 'Process Batch Item', item)[0];
    const vocalise = executer(WORKER, 'Extract GPT Response', recolle('מְנֻקָּד'),
      { 'Validate Input': wv, 'Process Batch Item': px })[0];
    return executer(WORKER, 'Collect Batch Result', vocalise,
      { 'Process Batch Item': px })[0];
  });
  egal('Collect Batch Result porte segment_id',
       resultats.map((r) => r.segment_id), ['seg-1', 'seg-2', 'seg-3']);
  const fusion = executer(WORKER, 'Merge Batch Results', resultats,
    { 'Validate Input': wv })[0] || {};
  egal('Merge Batch Results le garde dans results[]',
       (fusion.results || []).map((r) => r.segment_id), ['seg-1', 'seg-2', 'seg-3']);
  egal('les trois comptent comme réussis', (fusion.summary || {}).total, 3);
}

console.log('\n6. ⚠️ NON-RÉGRESSION — le chemin COMMENTAIRE ne change pas d’un iota');
{
  const { pb } = chaine(COMMENTAIRES);
  const i0 = pb[0] || {};
  egal('commentary_id ré-émis', i0.commentary_id, 'com-1');
  egal('la clé de cache reste celle du commentaire',
       i0.cacheSearchParams, 'commentary_id=com-1');
  egal('le cache reste consultable', i0.canSearchCache, true);
  egal('un commentaire est toujours reconnu comme tel', i0.isCommentary, true);
  const px = executer(WORKER, 'Process Batch Item', i0)[0] || {};
  egal('commentaryId transmis', px.commentaryId, 'com-1');
  const cr = executer(WORKER, 'Collect Batch Result', { vocalization: {}, success: true },
    { 'Process Batch Item': px })[0] || {};
  egal('Collect Batch Result porte toujours commentary_id', cr.commentary_id, 'com-1');
}

console.log('\n7. le cache déjà peuplé doit rendre l’identifiant, pas l’avaler');
{
  const { wv, pb } = chaine(CORPS);
  const px = executer(WORKER, 'Process Batch Item', pb[0])[0];
  const hit = executer(WORKER, 'Check Cache Result',
    { statusCode: 200, body: { found: true, vocalized_text: 'בְּרֵאשִׁית',
                               vocalized_by: 'llm:gpt-4o', vocalized_at: 'hier' } },
    { 'Validate Input': wv, 'Process Batch Item': px })[0] || {};
  egal('Check Cache Result garde segmentId sur un hit', hit.segmentId, 'seg-1');
  const rep = executer(WORKER, 'Format Cache Response', hit)[0] || {};
  egal('Format Cache Response rend metadata.segment_id',
       (rep.metadata || {}).segment_id, 'seg-1');
}

console.log('\n8. non-régression — UN SEUL item a toujours fonctionné, et continue');
{
  const hook = { body: { project_id: 'torah', openai_api_key: 'sk-oai',
                         text: 'בראשית', segment_id: 'seg-9',
                         context: { traite: 'Pesachim', page: '23a' } },
                 headers: { 'x-project-id': 'torah' } };
  const wv = executer(WORKER, 'Validate Input', hook, { 'Webhook Trigger': hook })[0];
  ok('mode simple', wv.isBatch !== true);
  // ⚠️ En mode SIMPLE, `Validate Input` rend les champs À LA RACINE, pas sous
  // `items` — lire au mauvais endroit ferait échouer un chemin qui marche.
  egal('segmentId porté', wv.segmentId, 'seg-9');
  egal('clé de cache', wv.cacheSearchParams, 'segment_id=seg-9');
  const r = executer(WORKER, 'Extract GPT Response', recolle('בְּרֵאשִׁית'),
    { 'Validate Input': wv })[0] || {};
  egal('_saveData.segment_id en mode simple', (r._saveData || {}).segment_id, 'seg-9');
  egal('`Should Save?` en mode simple', devraitSauver(r), 'seg-9');
}

console.log();
console.log(`${reussis} contrôles réussis, ${echoues} échoués`);
process.exit(echoues === 0 ? 0 : 1);
