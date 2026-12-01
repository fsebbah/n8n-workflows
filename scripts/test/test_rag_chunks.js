#!/usr/bin/env node
/**
 * Bascule de l'ingestion RAG : n8n livre des chunks, MCP embarque et écrit
 * (azy.daily#223).
 *
 *     node scripts/test/test_rag_chunks.js
 *
 * Ce que remplaçait le nœud supprimé
 * ----------------------------------
 * `Embed + Upsert Qdrant` appelait OpenAI en dur (`text-embedding-3-small`),
 * créait la collection, et fabriquait ses identifiants de point en
 * `${source_id}_chunk_${index}` — que Qdrant refuse :
 *
 *     HTTP 400 — value src_abc_chunk_0 is not a valid point ID,
 *                valid values are either an unsigned integer or a UUID
 *
 * Chaque upsert échouait, trois tentatives, puis `throw`. **Aucun point n'a
 * jamais été écrit** : la base ne contenait aucune collection `tenant_*`.
 *
 * Ce que le test verrouille
 * -------------------------
 *  - une configuration incomplète échoue EN LA NOMMANT : un embedder absent ferait
 *    écrire dans le mauvais espace vectoriel, ce qui ne se voit qu'à l'usage —
 *    la recherche ne rend rien, sans qu'aucune erreur n'ait été levée ;
 *  - `prune_from` n'est posé que sur la DERNIÈRE tranche. La purge est en queue :
 *    purger d'abord laisserait une ingestion interrompue amputée, et servie comme
 *    complète au retrieval ;
 *  - une tranche perdue fait échouer l'ingestion entière. Avec
 *    onError=continueRegularOutput, un appel raté n'émet pas {statusCode, body} :
 *    sans lecture du statut réel, elle passerait pour indexée.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const RACINE = path.resolve(__dirname, '..', '..');
const WF = JSON.parse(fs.readFileSync(path.join(RACINE, 'workflows/RAG_-_Ingest_(RFC-099).json'), 'utf8'));
const noeud = n => WF.nodes.find(x => x.name === n);
const code = n => noeud(n).parameters.jsCode;

const echecs = [];
function controle(libelle, obtenu, attendu) {
  const ok = JSON.stringify(obtenu) === JSON.stringify(attendu);
  const vu = typeof obtenu === 'string' && obtenu.length > 56 ? obtenu.slice(0, 56) + '…' : JSON.stringify(obtenu);
  console.log(`  ${ok ? '✅' : '❌'} ${libelle.padEnd(54)} ${vu}` + (ok ? '' : `  (attendu ${JSON.stringify(attendu)})`));
  if (!ok) echecs.push(libelle);
}

function exec(src, entree, refs = {}, env = {}) {
  const enrobe = v => (Array.isArray(v) ? v : [v]).map(x => (x && x.json !== undefined ? x : { json: x }));
  const items = enrobe(entree);
  const ctx = {
    $input: { all: () => items, first: () => items[0] },
    $: n => {
      if (!(n in refs)) throw new Error(`nœud « ${n} » non fourni`);
      const v = enrobe(refs[n]);
      return { all: () => v, first: () => v[0], item: v[0] };
    },
    $env: env,
    console: { log() {} }, JSON, Object, Array, String, Number, Math, parseInt, isNaN, RegExp, Date, Error,
  };
  return enrobe(vm.runInNewContext(`(function(){${src}})()`, ctx));
}

const PAYLOAD = {
  source_id: 'src_1', tenant_id: 't1', guild_id: 'g1', bot_id: 'b1', scope_id: 'sc1',
  active: true, file_type: 'pdf', url: 'https://exemple.test/doc.pdf',
  callback_urls: {
    progress: 'https://apistaging.azy.solutions/api/n8n/rag-sources/src_1/progress',
    complete: 'https://apistaging.azy.solutions/api/n8n/rag-sources/src_1/complete',
    error: 'https://apistaging.azy.solutions/api/n8n/rag-sources/src_1/error' },
  mcp_api_url: 'https://mcp.test/',
  service_token: 'svc-abc',
  embedding_provider: 'mistral', embedding_model: 'mistral-embed',
  embedding_dims: 1024, embedding_api_key: 'sk-mistral',
  openai_api_key: 'sk-oai',
};
const valider = p =>
  exec(code('Validate Payload'), {}, { 'Verify HMAC': { body: p } })[0].json;

console.log('\n1. contrat d’entrée — ce qui manque est nommé');
{
  const ok = valider(PAYLOAD);
  controle('payload complet accepté', ok.valid, true);
  controle('barre oblique finale retirée de l’URL MCP', ok.mcp_api_url, 'https://mcp.test');
  // ⚠️ `api_key` A QUITTÉ L'EMBEDDER PORTÉ (azy.daily#764, étape 1), et c'est
  // l'application au secret d'embedding du raisonnement que ce fichier tient déjà
  // ci-dessous pour `openai_api_key` : une copie d'un champ de forme
  // « credential » dans les données d'exécution ne sert personne. Ici elle servait
  // à quelqu'un — `Préparer Tranches` la lisait — mais elle se dupliquait dans
  // huit nœuds au passage. Mesuré le 30/11 : 202 occurrences sur 14 exécutions,
  // une seule empreinte, donc la clé de la plateforme. `Envoyer Chunks (MCP)` la
  // lit maintenant dans le corps du webhook, par une expression qui n'atterrit
  // dans les données d'exécution que si le nœud échoue.
  controle('embedder porté, SANS la clé', ok.embedding,
    { provider: 'mistral', model: 'mistral-embed', dims: 1024 });
  // ⚠️ CE CONTRÔLE ÉTAIT INVERSÉ, et il affirmait quelque chose de faux.
  // Il vérifiait que `openai_api_key` est « conservé pour l'extraction ». Mesuré :
  // `Extract Content` ne contient AUCUNE occurrence d'« openai », et aucun nœud du
  // workflow ne lit cette clé — les seules mentions restantes sont des
  // commentaires. L'exigence et la propagation datent d'AVANT #223, quand n8n
  // vectorisait lui-même ; depuis, les embeddings utilisent `embedding_api_key`.
  // La suite encodait donc une hypothèse, pas une mesure.
  //
  // Retourné en garde-fou : la clé ne doit PLUS ressortir, parce qu'une seconde
  // copie d'un champ de forme « credential » dans les données d'exécution (lisibles
  // par `GET /executions/{id}?includeData=true`) ne sert personne.
  controle('openai_api_key N’EST PLUS propagée (personne ne la lit)',
    'openai_api_key' in ok, false);
  controle('plus aucune config Qdrant', 'qdrant' in ok, false);

  // Plusieurs serveurs MCP existent : aucun défaut d'environnement n'est possible,
  // sinon un appelant distrait enverrait ses documents dans la mauvaise base.
  const sansUrl = Object.assign({}, PAYLOAD); delete sansUrl.mcp_api_url;
  const r0 = valider(sansUrl);
  controle('URL MCP absente → refus nommé',
    r0.valid === false && (r0.errors || []).some(e => /mcp_api_url requis dans le payload/.test(e)), true);
  controle('aucun repli d’environnement dans le code',
    code('Validate Payload').includes('$env.MCP_API_URL'), false);

  for (const [champ, motif] of [
    // ⚠️ `service_token` RETIRÉ de cette liste (décision du 2026-11-30) : le jeton
    // vers MCP est lu dans l'environnement n8n et n'est plus attendu dans le
    // corps. L'exiger ici bloquait l'ingestion pour un champ que personne
    // n'injectait — c'était la dernière erreur de charge de la journée.
    // Voir test_rag_jeton_mcp_environnement.js.
    ['embedding_provider', /embedding_provider/],
    ['embedding_model', /embedding_model/],
    ['embedding_dims', /embedding_dims/],
    // ⚠️ `embedding_api_key` RETIRÉ DE CETTE LISTE — azy.daily#764 étape 1, même
    // mouvement que `service_token` juste au-dessus. Son absence est maintenant
    // légitime, et c'est vérifié explicitement après la boucle.
  ]) {
    const p = Object.assign({}, PAYLOAD); delete p[champ];
    const r = valider(p);
    controle(`${champ} absent → refus nommé`,
      r.valid === false && (r.errors || []).some(e => motif.test(e)), true);
  }
  // On mesure l'acceptation au lieu de se contenter d'avoir ôté une ligne : un
  // champ retiré d'une liste d'exigences ne se distingue pas d'un oubli.
  const sansCle = Object.assign({}, PAYLOAD); delete sansCle.embedding_api_key;
  controle('⚠️ embedding_api_key absent → ACCEPTÉ', valider(sansCle).valid, true);
}

console.log('\n2. découpage en tranches et purge en queue');
{
  const ctx = Object.assign({}, valider(PAYLOAD), {
    chunks: Array.from({ length: 625 }, (_, i) => ({ index: i, text: `chunk ${i}`, char_count: 9 })),
    chunk_count: 625,
    tags: { subject: 'maths', authority_role: 'officiel' },
    start_time: 0,
  });
  const tr = exec(code('Préparer Tranches'), {}, { 'Tag Content': ctx }).map(i => i.json);

  controle('4 tranches de 200/200/200/25', tr.map(t => t._taille), [200, 200, 200, 25]);
  controle('tous les index couverts, sans trou ni doublon',
    tr.flatMap(t => t.charge.chunks.map(c => c.index)).every((v, i) => v === i), true);
  controle('chunk réduit à {index, text}',
    Object.keys(tr[0].charge.chunks[0]).sort(), ['index', 'text']);
  controle('tags au niveau requête, pas par chunk',
    tr[0].charge.tags, { subject: 'maths', authority_role: 'officiel' });
  controle('embedder sur chaque tranche',
    tr.every(t => t.charge.embedding_provider === 'mistral' && t.charge.embedding_dims === 1024), true);

  // La purge est en QUEUE : purger d'abord laisserait une ingestion interrompue
  // amputée et servie comme complète.
  controle('prune_from absent des tranches 1 à 3',
    tr.slice(0, 3).some(t => 'prune_from' in t.charge), false);
  controle('prune_from sur la dernière seulement', tr[3].charge.prune_from, 625);
  controle('URL cible', tr[0].url, 'https://mcp.test/api/rag/chunks');
  // ⚠️ CONTRÔLE INVERSÉ (décision du 2026-11-30). Le jeton vers MCP est lu dans
  // l'environnement n8n par `Envoyer Chunks (MCP)`, plus recopié ici : la sortie
  // json d'un nœud Code est TOUJOURS enregistrée dans les données d'exécution,
  // donc le recopier en faisait une copie par TRANCHE dans l'historique.
  controle('jeton NON recopié dans les tranches', 'service_token' in tr[0], false);

  const petit = exec(code('Préparer Tranches'), {}, {
    'Tag Content': Object.assign({}, ctx, {
      chunks: [{ index: 0, text: 'a' }], chunk_count: 1 }),
  }).map(i => i.json);
  controle('document d’un seul chunk : une tranche qui purge',
    [petit.length, petit[0].charge.prune_from], [1, 1]);
}

console.log('\n3. vérification de l’envoi — une tranche perdue vaut échec');
{
  const ctx = Object.assign({}, valider(PAYLOAD), {
    chunks: Array.from({ length: 250 }, (_, i) => ({ index: i, text: 'x' })),
    chunk_count: 250, tags: {}, start_time: 0,
  });
  const lots = exec(code('Préparer Tranches'), {}, { 'Tag Content': ctx });
  const verif = (reponses) => exec(code('Vérifier Envoi'), reponses,
    { 'Préparer Tranches': lots, 'Tag Content': ctx })[0].json;

  const ok = (n) => ({ statusCode: 200, body: { success: true, indexed: n, collection: 'tenant_t1_mistral_1024' } });
  const r = verif([ok(200), ok(50)]);
  controle('total indexé', r.chunks_indexed, 250);
  controle('collection remontée', r.qdrant_collection, 'tenant_t1_mistral_1024');
  controle('nombre de tranches', r.tranches, 2);

  const attrape = (reponses) => { try { verif(reponses); return null; } catch (e) { return e.message; } };

  // ⚠️ FORMAT DU MESSAGE CHANGÉ (2026-11-30). Il ne contient plus AUCUN
  // deux-points : n8n ne garde d'une erreur de Code node que ce qui suit le
  // DERNIER « : », et le diagnostic était détruit avant d'atteindre chat.api
  // (mesuré sur les exécutions 1355179 et 1355258). Le code d'erreur est
  // désormais en TÊTE du message. L'INTENTION de ces contrôles est inchangée :
  // une tranche perdue fait échouer l'ingestion, et la cause est conservée.
  // Voir test_rag_message_erreur_lisible.js.
  const refus = attrape([ok(200),
    { statusCode: 200, body: { success: false, error: { message: 'embedder inconnu' } } }]);
  controle('MCP refuse une tranche → échec global',
    /indexation incomplete 200 sur 250/.test(refus), true);
  controle('  └ un HTTP 200 avec success false est une erreur d’INDEXATION',
    /^n8n_index_incomplete/.test(refus), true);
  controle('  └ la cause d’origine est conservée', /embedder inconnu/.test(refus), true);

  // Forme émise par onError=continueRegularOutput : pas de statusCode.
  // Le message porte l'erreur d'origine, pas un « HTTP 502 » générique : c'est ce
  // qui permet de savoir POURQUOI la tranche a échoué, pas seulement qu'elle a échoué.
  const perdue = attrape([ok(200), { error: { message: '502 - {"detail":"bad gateway"}', code: 'ERR_BAD_RESPONSE' } }]);
  controle('tranche perdue (onError) → échec global',
    /indexation incomplete 200 sur 250/.test(perdue), true);
  controle('  └ tranche nommée et cause conservée',
    /tranche 2 sur 2 — 502 - .*bad gateway/.test(perdue), true);
  controle('  └ classée comme erreur HTTP du relais',
    /^n8n_mcp_http_error/.test(perdue), true);
  // ⚠️ LE CONTRÔLE QUI PROTÈGE LE CORRECTIF : aucun deux-points, sinon n8n
  // tronque et api reçoit « bad gateway"} [line 41] » comme avant.
  controle('⚠️ aucun deux-points dans le message levé', perdue.indexOf(':') === -1, true);

  controle('timeout → échec, jamais un succès',
    attrape([ok(200), { error: { message: 'The connection was aborted', code: 'ECONNABORTED' } }]) !== null, true);
}

console.log('\n4. câblage et garde-fous');
{
  const co = WF.connections;
  controle('nœud d’écriture Qdrant supprimé',
    WF.nodes.some(n => n.name === 'Embed + Upsert Qdrant'), false);
  controle('plus aucun appel d’embedding en dur',
    JSON.stringify(WF).includes('api.openai.com/v1/embeddings'), false);
  controle('succès → callback de complétion',
    co['Vérifier Envoi'].main[0].map(t => t.node), ['Prepare Callback Complete']);
  controle('échec → callback d’erreur',
    co['Vérifier Envoi'].main[1].map(t => t.node), ['Prepare Callback Error']);
  const http = noeud('Envoyer Chunks (MCP)');
  controle('réessai par tranche', [http.retryOnFail, http.maxTries], [true, 3]);
  controle('chaque tranche produit un item', http.onError, 'continueRegularOutput');
  controle('jeton en en-tête Bearer, lu dans l’environnement',
    http.parameters.headerParameters.parameters[0].value,
    '=Bearer {{ $env.AZY_MCP_SERVICE_TOKEN }}');
  controle('Prepare Callback Complete lit le nouveau nœud',
    code('Prepare Callback Complete').includes("$('Vérifier Envoi')"), true);
}

console.log();
if (echecs.length) { console.log(`❌ ${echecs.length} contrôle(s) en échec : ${echecs.join(', ')}`); process.exit(1); }
console.log('✅ tous les contrôles passent');
