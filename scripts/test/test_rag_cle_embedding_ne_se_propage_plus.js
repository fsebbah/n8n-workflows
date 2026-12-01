#!/usr/bin/env node
/**
 * LA CLÉ D'EMBEDDING SE RECOPIAIT DANS LA SORTIE DE HUIT NŒUDS.
 *
 *     node scripts/test/test_rag_cle_embedding_ne_se_propage_plus.js
 *
 * LE DÉFAUT, MESURÉ EN SERVICE le 2026-11-30 (exécution 1356171, depuis purgée)
 *
 *   `embedding_api_key` apparaissait 29 fois dans les données stockées d'UNE
 *   exécution, réparties sur 17 nœuds. Balayage des 24 exécutions de ce workflow
 *   encore en base ce soir-là : 202 occurrences sur 14 exécutions, et UNE SEULE
 *   empreinte distincte. Une seule empreinte sur 202 occurrences dit que ce n'est
 *   pas une clé par profil : c'est la clé système de la plateforme, posée par
 *   `embedder_fields(..., with_key=True)` de chat.api parce que MCP vectorise en
 *   direct et ne l'a pas.
 *
 *   n8n stocke les données d'exécution EN CLAIR. Tout cela était relisible par
 *   GET /executions/<id>?includeData=true avec la clé API n8n.
 *
 * ⚠️ CE QUE CE CORRECTIF NE PEUT PAS FAIRE, et il faut le dire ici pour que
 * personne ne lise « 0 » dans le nom de ce fichier :
 *
 *   Un plancher d'environ sept copies par exécution SUBSISTE tant que la clé
 *   voyage dans le corps du webhook —
 *
 *       Webhook              1   le corps reçu, stocké verbatim
 *       Extraire Corps Brut  2   les octets bruts
 *       Compute HMAC         2   idem
 *       Compute HMAC (repli) 2   idem
 *
 *   La vérification de signature DOIT voir les octets reçus, et ces octets
 *   portent la clé. Supprimer ce plancher exige que chat.api cesse de l'envoyer,
 *   ce qui est l'étape 3 de azy.daily#764. Ce correctif est l'étape 1 : il retire
 *   les ~22 copies ajoutées par la propagation du contexte, soit 29 → ~7.
 *
 * ⚠️ ET C'EST L'ÉTAPE 1 D'UN ORDRE OBLIGATOIRE (azy.daily#764) :
 *
 *       1. n8n       cesse d'EXIGER la clé, cesse de la propager
 *       2. MCP       lit la clé système chez lui, cesse d'exiger le champ
 *       3. chat.api  cesse de l'envoyer
 *
 *   Dans cet ordre, les deux comportements coexistent à chaque étape. Dans
 *   l'autre sens, chat.api retire la clé alors que `Validate Payload` l'exige
 *   encore, et TOUTE l'ingestion tombe en 400. C'est la faute déjà commise deux
 *   fois le 30/11 — sur `RAG_CALLBACK_HOSTS`, puis sur `service_token` : changer
 *   la source d'un secret sans retirer l'exigence correspondante. Le bloc 1
 *   verrouille le retrait de l'exigence, le bloc 2 verrouille qu'on n'en a pas
 *   retiré trop.
 *
 * ⚠️ POURQUOI LE NŒUD HTTP ET PAS UN Code NODE, alors qu'on m'a appris
 * l'inverse la semaine dernière : parce que l'asymétrie de stockage est exactement
 * inverse pour la charge utile. La sortie json d'un Code node est TOUJOURS
 * enregistrée ; une expression résolue de nœud HTTP n'atterrit dans les données
 * d'exécution QUE si le nœud échoue. Mettre la clé dans l'expression `jsonBody`
 * de `Envoyer Chunks (MCP)` la fait donc disparaître des exécutions qui
 * réussissent, ce qu'aucun Code node ne permet.
 *
 *   Contrepartie assumée, et mesurée nulle part — je ne peux pas provoquer un
 *   échec de ce nœud sans casser une ingestion réelle : sur ÉCHEC, et avec
 *   `onError: continueRegularOutput`, la configuration de requête peut être
 *   recopiée dans l'item. Le risque passe donc de « à chaque exécution » à
 *   « sur échec d'envoi », ce qui est un progrès net mais pas une garantie.
 *
 * ⚠️ ON NE MESURE PAS PAR grep DU SOURCE. Un contrôle « cette chaîne ne doit
 * apparaître nulle part » attrape sa propre documentation — vu cinq fois ce
 * mois-ci sur ce même workflow, dont une fois sur ce fichier-ci si on l'écrivait
 * ainsi, puisqu'il écrit `embedding_api_key` vingt fois. On REJOUE donc le code
 * avec une SENTINELLE et on regarde ce qui sort.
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

const WF = JSON.parse(fs.readFileSync(
  path.join(RACINE, 'workflows', 'RAG_-_Ingest_(RFC-099).json'), 'utf8'));
const noeud = (nom) => WF.nodes.find((x) => x.name === nom) || null;

/** La valeur qu'on suit à la trace. Assez longue et assez bavarde pour qu'aucune
 *  collision fortuite ne soit crédible, et assez distincte d'une vraie clé pour
 *  qu'un lecteur de ce test ne la prenne jamais pour un secret. */
const SENTINELLE = 'SENTINELLE-CLE-EMBEDDING-NE-DOIT-PAS-SE-PROPAGER-0123456789';

const CORPS = {
  source_id: 'src_essai', tenant_id: 'WXCE7EBS', scope_id: 'scope_essai',
  active: true, file_type: 'md',
  file_url: 'https://exemple.test/essai.md?X-Amz-Signature=xxx',
  mcp_api_url: 'http://mcp.test:8080',
  embedding_provider: 'openai', embedding_model: 'text-embedding-3-small',
  embedding_dims: 1536, embedding_api_key: SENTINELLE,
  callback_urls: {
    progress: 'https://chat.test/api/n8n/rag-sources/src_essai/progress',
    complete: 'https://chat.test/api/n8n/rag-sources/src_essai/complete',
    error: 'https://chat.test/api/n8n/rag-sources/src_essai/error',
  },
};

/**
 * Rejoue le `jsCode` d'un nœud.
 *
 * ⚠️ RENVOIE UNE LEVÉE SI LE NŒUD EST ABSENT, jamais un succès vide. Un nœud
 * manquant doit faire ÉCHOUER le contrôle, pas le satisfaire par absence de
 * sortie : « la sentinelle n'apparaît pas » serait vrai d'un nœud qui n'existe
 * pas, et le test se féliciterait du défaut qu'il mesure. Piège déjà rencontré
 * trois fois ce mois-ci.
 */
function rejouer(nom, entree, amont) {
  const n = noeud(nom);
  if (!n) throw new Error(`nœud « ${nom} » absent du workflow`);
  const item = { json: entree };
  const faux = { first: () => item, all: () => [item], item: item };
  const f = new Function('$input', '$', '$env', '$json',
    'return (async () => {' + n.parameters.jsCode + '})();');
  return f.call({}, faux, (autre) => {
    if (!(autre in amont)) throw new Error(`nœud « ${autre} » non fourni au rejeu`);
    const liste = Array.isArray(amont[autre]) ? amont[autre] : [amont[autre]];
    const items = liste.map((j) => ({ json: j }));
    return { first: () => items[0], all: () => items, item: items[0] };
  }, {}, entree);
}

/** Évalue l'expression n8n d'un paramètre `={{ … }}`, avec $json et $('…'). */
function evaluerExpression(expr, $json, amont) {
  const m = /^=\{\{([\s\S]*)\}\}\s*$/.exec(expr);
  if (!m) throw new Error(`paramètre non expressionnel : ${expr}`);
  const f = new Function('$json', '$', '$env', 'return (' + m[1] + ');');
  return f($json, (autre) => {
    if (!(autre in amont)) throw new Error(`nœud « ${autre} » non fourni à l'expression`);
    const it = { json: amont[autre] };
    return { first: () => it, all: () => [it], item: it };
  }, {});
}

const porte = (valeur) => JSON.stringify(valeur === undefined ? null : valeur)
  .indexOf(SENTINELLE) !== -1;

(async () => {

console.log('\n1. ⚠️ `Validate Payload` n’EXIGE plus la clé — sinon l’étape 3 casse tout');
{
  const sans = Object.assign({}, CORPS);
  delete sans.embedding_api_key;
  const r = await rejouer('Validate Payload', {}, { 'Verify HMAC': { body: sans } });
  ok('un payload SANS embedding_api_key est accepté', r.valid === true,
     `valid=${r.valid}, errors=${JSON.stringify(r.errors)}`);
  const mentionne = (r.errors || []).filter((e) => /embedding_api_key/.test(e));
  egal('aucune erreur ne réclame embedding_api_key', mentionne, []);
}

console.log('\n2. …mais on n’en a pas retiré TROP : provider, model, dims restent exigés');
{
  for (const champ of ['embedding_provider', 'embedding_model', 'embedding_dims']) {
    const amoche = Object.assign({}, CORPS);
    delete amoche[champ];
    const r = await rejouer('Validate Payload', {}, { 'Verify HMAC': { body: amoche } });
    ok(`sans ${champ} : refusé`, r.valid === false, `valid=${r.valid}`);
    ok(`sans ${champ} : l’erreur le NOMME`,
       (r.errors || []).some((e) => e.indexOf(champ.replace('embedding_', '')) !== -1),
       JSON.stringify(r.errors));
  }
  // Un document ingéré avec le mauvais espace vectoriel est INVISIBLE au
  // retrieval, sans erreur. Ces trois-là doivent rester des refus francs.
  const r = await rejouer('Validate Payload', {},
    { 'Verify HMAC': { body: Object.assign({}, CORPS) } });
  ok('un payload complet reste accepté', r.valid === true, JSON.stringify(r.errors));
}

console.log('\n3. ⚠️ La sortie de `Validate Payload` ne PORTE plus la clé');
{
  const r = await rejouer('Validate Payload', {},
    { 'Verify HMAC': { body: Object.assign({}, CORPS) } });
  ok('la sentinelle n’est pas dans la sortie', !porte(r),
     'la clé repart dans le contexte et se recopie dans tous les nœuds en aval');
  // Les trois champs utiles DOIVENT rester : MCP en a besoin pour dériver la
  // collection, et sans eux le document part dans le mauvais espace vectoriel.
  const emb = r.embedding || {};
  egal('provider conservé', emb.provider, 'openai');
  egal('model conservé', emb.model, 'text-embedding-3-small');
  egal('dims conservé', emb.dims, 1536);
  ok('api_key absente ou nulle dans le contexte',
     emb.api_key === undefined || emb.api_key === null, `api_key=${typeof emb.api_key}`);
}

console.log('\n4. ⚠️ `Préparer Tranches` ne met plus la clé dans la charge');
{
  /**
   * ⚠️ CE BLOC A EU UN FAUX SUCCÈS, et le noter ici vaut mieux que de le taire.
   *
   * Première version : on rejouait `Validate Payload`, puis on passait SA sortie
   * à `Préparer Tranches`. Comme cette sortie ne porte plus `api_key`, le
   * `ctx.embedding.api_key` du nœud valait `undefined`, `JSON.stringify`
   * l'effaçait, et la sentinelle n'apparaissait pas. Résultat : en remettant la
   * ligne fautive `embedding_api_key: ctx.embedding.api_key` dans
   * `Préparer Tranches`, la suite rendait toujours 37/0.
   *
   * Le contrôle était satisfait par une garantie D'AMONT (bloc 3) et non par la
   * propriété qu'il annonce. Deux correctifs indépendants auraient donc été
   * gardés par un seul contrôle, et un retour en arrière sur l'un des deux
   * serait passé inaperçu.
   *
   * ON MESURE DONC AVEC UNE ENTRÉE HOSTILE : on force la clé dans le contexte
   * et on exige que le nœud ne la relaie pas. C'est l'invariant utile — « même
   * si la clé lui arrive, elle ne repart pas dans la charge » — et il tient
   * indépendamment du bloc 3.
   */
  const vp = await rejouer('Validate Payload', {},
    { 'Verify HMAC': { body: Object.assign({}, CORPS) } });
  const chunks = Array.from({ length: 450 }, (_, i) => ({ index: i, text: 'x' }));

  const CAS = [
    ['contexte réel (sans la clé)', Object.assign({}, vp, { chunks, chunk_count: 450 })],
    ['⚠️ contexte HOSTILE (la clé forcée dans le contexte)',
     Object.assign({}, vp, { chunks, chunk_count: 450,
       embedding: Object.assign({}, vp.embedding, { api_key: SENTINELLE }) })],
  ];

  for (const [etiquette, ctx] of CAS) {
    const tranches = await rejouer('Préparer Tranches', ctx, { 'Tag Content': ctx });
    const liste = Array.isArray(tranches) ? tranches.map((t) => t.json || t) : [tranches];
    ok(`${etiquette} : plusieurs tranches produites`, liste.length >= 2,
       `${liste.length} tranche(s)`);
    ok(`${etiquette} : aucune tranche ne porte la sentinelle`, !porte(liste),
       'la charge voyage ensuite dans la boucle : Loop, Rappel Tranche, Vérifier Envoi');
    for (const t of liste) {
      const ch = t.charge || {};
      ok(`${etiquette} : tranche ${t._tranche} — embedding_api_key absent de la charge`,
         ch.embedding_api_key === undefined,
         `présent = ${ch.embedding_api_key !== undefined}`);
      egal(`${etiquette} : tranche ${t._tranche} — provider toujours transmis à MCP`,
           ch.embedding_provider, 'openai');
    }
  }
}

console.log('\n5. ⚠️ …mais `Envoyer Chunks (MCP)` l’envoie BIEN — sinon MCP ne peut pas vectoriser');
{
  const n = noeud('Envoyer Chunks (MCP)');
  ok('le nœud existe', !!n);
  const charge = { chunks: [], embedding_provider: 'openai',
                   embedding_model: 'text-embedding-3-small', embedding_dims: 1536 };
  const corps = evaluerExpression(n.parameters.jsonBody,
    { url: 'http://mcp.test:8080/api/rag/chunks', charge: charge },
    { 'Verify HMAC': { body: Object.assign({}, CORPS) } });
  const envoye = JSON.parse(corps);
  egal('le corps envoyé porte la clé', envoye.embedding_api_key, SENTINELLE);
  egal('et les trois autres champs d’embedding', [
    envoye.embedding_provider, envoye.embedding_model, envoye.embedding_dims,
  ], ['openai', 'text-embedding-3-small', 1536]);
  ok('la charge d’origine n’a pas été mutée', charge.embedding_api_key === undefined,
     'muter $json.charge la rendrait à nouveau visible dans les données d’exécution');
}

console.log('\n6. COEXISTENCE — l’étape 3 de #764 ne doit rien casser quand elle arrive');
{
  const n = noeud('Envoyer Chunks (MCP)');
  const sans = Object.assign({}, CORPS);
  delete sans.embedding_api_key;
  let corps = null, leve = null;
  try {
    corps = evaluerExpression(n.parameters.jsonBody,
      { url: 'http://mcp.test:8080/api/rag/chunks',
        charge: { chunks: [], embedding_provider: 'openai' } },
      { 'Verify HMAC': { body: sans } });
  } catch (e) { leve = e; }
  ok('sans clé dans le corps reçu, l’expression ne LÈVE pas', leve === null,
     leve && leve.message);
  if (corps) {
    const envoye = JSON.parse(corps);
    ok('le champ est OMIS, pas envoyé à null ni à "undefined"',
       !('embedding_api_key' in envoye),
       `embedding_api_key = ${JSON.stringify(envoye.embedding_api_key)}`);
    egal('le reste de la charge est intact', envoye.embedding_provider, 'openai');
  }
}

console.log('\n7. Le câblage et la boucle de #609 ne bougent pas');
{
  const cx = WF.connections;
  const cibles = (src, i) => ((cx[src] || {}).main || [])[i] ?
    cx[src].main[i].map((l) => l.node) : [];
  egal('Loop Over Tranches [0] (done) → Vérifier Envoi',
       cibles('Loop Over Tranches', 0), ['Vérifier Envoi']);
  egal('Loop Over Tranches [1] (loop) → Rappel Tranche',
       cibles('Loop Over Tranches', 1), ['Rappel Tranche']);
  egal('Rappel Tranche → Envoyer Chunks (MCP)',
       cibles('Rappel Tranche', 0), ['Envoyer Chunks (MCP)']);
  egal('Envoyer Chunks (MCP) → reboucle', cibles('Envoyer Chunks (MCP)', 0),
       ['Loop Over Tranches']);
  const b = noeud('Loop Over Tranches');
  ok('reset n’est pas vrai (sinon boucle infinie)',
     (b.parameters.options || {}).reset !== true);
  const env = noeud('Envoyer Chunks (MCP)');
  egal('fullResponse conservé (sinon statusCode illisible)',
       ((env.parameters.options || {}).response || {}).response.fullResponse, true);
  egal('timeout conservé', (env.parameters.options || {}).timeout, 300000);
  egal('maxTries conservé', env.maxTries, 3);
}

console.log(`\n${reussis} contrôle(s) réussi(s), ${echoues} échec(s)`);
process.exit(echoues ? 1 : 0);

})().catch((e) => { console.error('\n💥 ' + (e && e.stack || e)); process.exit(2); });
