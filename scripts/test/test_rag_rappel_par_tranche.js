#!/usr/bin/env node
/**
 * ENTRE 10 % ET 100 %, L'INGESTION RAG NE DISAIT PLUS RIEN.
 *
 *     node scripts/test/test_rag_rappel_par_tranche.js
 *
 * LE DÉFAUT
 *
 *   `Prepare Callback Start` annonce `progress_percent: 10`, puis `Callback
 *   Complete` annonce la fin. Entre les deux, rien. Or `Envoyer Chunks (MCP)`
 *   porte `timeout: 300000` et `maxTries: 3` : une seule tranche peut occuper
 *   quinze minutes, et un document de 500 000 caractères en compte quatre
 *   (TAILLE_TRANCHE = 200, ~625 chunks).
 *
 *   Côté chat.api, la route /progress écrit `status`, `progress_percent` et
 *   `updated_at = NOW()`. Sans rappel intermédiaire, `updated_at` ne bouge pas,
 *   et leur balayage des sources bloquées attend 45 minutes avant de conclure.
 *   Une ingestion qui travaille est donc indistinguable d'une ingestion morte.
 *
 * ⚠️ POURQUOI ON NE PEUT PAS SIMPLEMENT AJOUTER UN NŒUD HTTP À LA SUITE
 *
 *   Un nœud n8n s'exécute UNE fois pour TOUS ses items. `Préparer Tranches`
 *   émet N items, `Envoyer Chunks (MCP)` les traite séquentiellement dans une
 *   seule exécution, puis `Vérifier Envoi` les agrège. Un rappel placé après
 *   l'envoi partirait donc une fois, après la dernière tranche — exactement le
 *   silence qu'on veut supprimer. Intercaler exige une BOUCLE.
 *
 * ⚠️ LA SORTIE `done` DE splitInBatches v3 ACCUMULE — mesuré dans la source
 *
 *   SplitInBatchesV3.node.js, `execute()` :
 *
 *       nodeContext.processedItems = [...nodeContext.processedItems, ...newItems];
 *       if (returnItems.length === 0) { return [nodeContext.processedItems, []]; }
 *       return [[], returnItems];
 *
 *   `newItems` est l'entrée du tour courant, c'est-à-dire ce qui vient de
 *   reboucler. La sortie 0 (`done`) rend donc TOUT ce qui a rebouclé, dans
 *   l'ordre, et la sortie 1 (`loop`) le lot courant. ⚠️ v3 INVERSE les sorties
 *   par rapport à v1/v2 : 0 = done, 1 = loop. Un câblage 0 ↔ 1 inversé fait que
 *   le corps de boucle ne tourne jamais (vécu sur #165).
 *
 *   C'est cette accumulation qui permet à `Vérifier Envoi` de rester INCHANGÉ
 *   dans sa logique : il reçoit les N réponses HTTP dans l'ordre, comme avant.
 *
 * ⚠️ LE RAPPEL PART D'UN Code NODE, PAS D'UN NŒUD HTTP
 *
 *   Placer un nœud HTTP entre la boucle et `Envoyer Chunks (MCP)` changerait
 *   `$json` sous les pieds de ce dernier : il lit `$json.url` et `$json.charge`.
 *   Il faudrait réécrire ses expressions en `$('…').item.json`, dont la
 *   résolution par item apparié est justement ce que splitInBatches perturbe
 *   (`sourceOverwrite` dans le `pairedItem`). On préfère ne pas y toucher : le
 *   chemin vient de réussir pour la première fois (exécution 1355298).
 *
 *   `this.helpers.httpRequest` est en liste blanche RPC du task runner
 *   (EXPOSED_RPC_METHODS, @n8n/task-runner), et le dépôt s'en sert déjà dans
 *   neuf workflows. Le précédent exact est `DOC - Render PDF` / « Tracer
 *   l'échec » : un appel de traçage dans un try/catch, pour qu'une panne du
 *   service de trace ne change pas le verdict du travail.
 *
 * ⚠️ ET UN RAPPEL QUI ÉCHOUE NE DOIT RIEN CASSER (bloc 3, le plus important).
 *   Le rappel est un confort d'observabilité ; l'indexation est le travail. Si
 *   chat.api répond 403, ou ne répond pas, les chunks doivent partir quand même.
 *   L'inverse — perdre une indexation parce qu'un rappel a échoué — serait un
 *   correctif pire que le défaut.
 *
 * ⚠️ ET IL NE DOIT RIEN DIVULGUER (bloc 7). L'en-tête du rappel porte
 *   `X-Service-Token` ; une erreur de `httpRequest` peut charrier la
 *   configuration de la requête, et n8n stocke les erreurs EN CLAIR dans les
 *   données d'exécution, lisibles par GET /executions/<id>?includeData=true.
 *   On ne range donc jamais l'erreur brute dans l'item.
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
const sorties = (nom) => {
  const c = (WF.connections[nom] || {}).main || [];
  return c.map((lst) => (lst || []).map((x) => x.node));
};
/** Qui renvoie vers `cible`, et par quelle sortie. */
const entrants = (cible) => {
  const r = [];
  for (const [src, outs] of Object.entries(WF.connections)) {
    (outs.main || []).forEach((lst, i) => {
      if ((lst || []).some((x) => x.node === cible)) r.push(`${src}[${i}]`);
    });
  }
  return r;
};

const LOOP = 'Loop Over Tranches';
const RAPPEL = 'Rappel Tranche';

/** Statuts acceptés par chat.api sur /progress (app/schemas/rag_source_schemas.py). */
const STATUTS = ['pending', 'transcription', 'embedding', 'indexing'];

const CTX = {
  source_id: 'src_1', scope_id: 'sc_1', tenant_id: 'WXCE7EBS', chunk_count: 625,
  start_time: Date.now() - 9000,
  callback_urls: {
    progress: 'https://chat.test/api/n8n/rag-sources/src_1/progress',
    complete: 'https://chat.test/api/n8n/rag-sources/src_1/complete',
    error: 'https://chat.test/api/n8n/rag-sources/src_1/error',
  },
};

/**
 * Rejoue `Rappel Tranche` sur un lot d'items, avec un `httpRequest` espionné.
 * Rend { items, appels, leve } — `leve` non nul veut dire que le nœud a levé,
 * ce qui est un échec de conception : il ne doit JAMAIS lever.
 */
async function rejouerRappel(itemsEntree, httpRequest, env) {
  const n = noeud(RAPPEL);
  // ⚠️ Nœud absent ⇒ on rend une LEVÉE, pas `leve: null`. Sinon « le nœud ne
  // lève pas » passerait par absence de nœud, et le bloc 3 se féliciterait du
  // défaut qu'il mesure. C'est le piège déjà rencontré trois fois ce mois-ci.
  if (!n) return { items: null, appels: [],
                   leve: new Error(`nœud « ${RAPPEL} » absent du workflow`) };
  const its = itemsEntree.map((j) => ({ json: j }));
  const faux = { all: () => its, first: () => its[0], item: its[0], last: () => its[its.length - 1] };
  const appels = [];
  const espion = async (opts) => {
    appels.push(JSON.parse(JSON.stringify(opts)));
    return httpRequest ? httpRequest(opts) : { statusCode: 200, body: { success: true } };
  };
  const f = new Function('$input', '$', '$env',
    'return (async () => {' + n.parameters.jsCode + '})();');
  try {
    const sortie = await f.call({ helpers: { httpRequest: espion } }, faux,
      () => ({ all: () => [{ json: CTX }], first: () => ({ json: CTX }), item: { json: CTX } }),
      env || { BACKEND_SERVICE_TOKEN: 'jeton-de-test-ABCDEFGH12345678', AZY_MCP_SERVICE_TOKEN: 'mcp-xyz' });
    const liste = Array.isArray(sortie) ? sortie : [sortie];
    return { items: liste.map((x) => (x && x.json !== undefined ? x.json : x)), appels, leve: null };
  } catch (e) {
    return { items: null, appels, leve: e };
  }
}

/** Fabrique les N items que `Préparer Tranches` émettrait pour `total` chunks. */
function tranchesAttendues(total, taille) {
  const n = noeud('Préparer Tranches');
  const chunks = Array.from({ length: total }, (_, i) => ({ index: i, text: 't' + i }));
  const ctx = { ...CTX, chunks, chunk_count: total, mcp_api_url: 'http://mcp.test:8002',
                tags: { a: 1 }, embedding: { provider: 'openai', model: 'm', dims: 3, api_key: 'k' } };
  const f = new Function('$', 'return (function(){' + n.parameters.jsCode + '})();');
  const out = f.call({}, () => ({ item: { json: ctx }, first: () => ({ json: ctx }),
                                  all: () => [{ json: ctx }] }));
  void taille;
  return out.map((x) => x.json);
}

(async () => {

console.log('\n1. LE CÂBLAGE DE LA BOUCLE');
{
  const l = noeud(LOOP);
  ok(`« ${LOOP} » existe`, !!l);
  if (l) {
    ok('c’est bien un splitInBatches', String(l.type).endsWith('.splitInBatches'), l.type);
    egal('typeVersion 3', l.typeVersion, 3);
    egal('batchSize 1 — une tranche par tour', l.parameters.batchSize, 1);
    const opts = l.parameters.options || {};
    ok('⚠️ options.reset absent ou faux (reset:true ⇒ boucle infinie)',
       opts.reset !== true, JSON.stringify(opts));
  }
  egal('Préparer Tranches alimente la boucle', sorties('Préparer Tranches')[0], [LOOP]);
  const s = sorties(LOOP);
  egal('⚠️ sortie[0] = done → Vérifier Envoi (v3 inverse les sorties)', s[0], ['Vérifier Envoi']);
  egal('⚠️ sortie[1] = loop → le rappel', s[1], [RAPPEL]);
  egal(`${RAPPEL} alimente l’envoi`, sorties(RAPPEL)[0], ['Envoyer Chunks (MCP)']);
  egal('⚠️ Envoyer Chunks reboucle (sinon un seul tour)',
       sorties('Envoyer Chunks (MCP)')[0], [LOOP]);
  ok('Envoyer Chunks ne va plus droit à Vérifier Envoi',
     !(sorties('Envoyer Chunks (MCP)')[0] || []).includes('Vérifier Envoi'));
  egal('Vérifier Envoi n’a plus qu’une source, la sortie done',
       entrants('Vérifier Envoi'), [`${LOOP}[0]`]);
  const ec = noeud('Envoyer Chunks (MCP)');
  if (ec) {
    egal('⚠️ onError reste continueRegularOutput (une tranche ratée ne casse pas la boucle)',
         ec.onError, 'continueRegularOutput');
    egal('fullResponse conservé', ec.parameters.options.response.response.fullResponse, true);
    egal('retryOnFail conservé', ec.retryOnFail, true);
  }
}

console.log('\n2. LE RAPPEL PAR TRANCHE RESPECTE LE SCHÉMA /progress DE chat.api');
{
  const lots = tranchesAttendues(625);
  egal('625 chunks ⇒ 4 tranches', lots.length, 4);
  const pourcents = [];
  for (const lot of lots) {
    const r = await rejouerRappel([lot]);
    ok(`tranche ${lot._tranche + 1} — un rappel émis`, r.appels.length === 1,
       `${r.appels.length} appel(s)` + (r.leve ? ` — a levé : ${r.leve.message}` : ''));
    if (r.appels.length !== 1) continue;
    const a = r.appels[0];
    egal(`tranche ${lot._tranche + 1} — URL = callback_urls.progress`, a.url, CTX.callback_urls.progress);
    egal(`tranche ${lot._tranche + 1} — méthode POST`, String(a.method || '').toUpperCase(), 'POST');
    const corps = typeof a.body === 'string' ? JSON.parse(a.body) : a.body;
    const cles = Object.keys(corps).sort();
    for (const requis of ['progress_percent', 'status'])
      ok(`tranche ${lot._tranche + 1} — « ${requis} » présent`, cles.includes(requis), cles.join(','));
    for (const interdit of ['chunk_count', 'success', 'source_id', 'chunks_indexed'])
      ok(`⚠️ tranche ${lot._tranche + 1} — « ${interdit} » absent (extra="forbid")`,
         !cles.includes(interdit), cles.join(','));
    ok(`tranche ${lot._tranche + 1} — aucune clé hors schéma`,
       cles.every((k) => ['progress_percent', 'status', 'message'].includes(k)), cles.join(','));
    ok(`tranche ${lot._tranche + 1} — status dans la liste`, STATUTS.includes(corps.status), String(corps.status));
    ok(`tranche ${lot._tranche + 1} — percent entier`, Number.isInteger(corps.progress_percent),
       String(corps.progress_percent));
    ok(`tranche ${lot._tranche + 1} — percent > 10 (le départ valait déjà 10)`,
       corps.progress_percent > 10, String(corps.progress_percent));
    ok(`⚠️ tranche ${lot._tranche + 1} — percent < 100 (100 appartient à Complete)`,
       corps.progress_percent < 100, String(corps.progress_percent));
    ok(`tranche ${lot._tranche + 1} — message ≤ 500 caractères`,
       String(corps.message || '').length <= 500);
    pourcents.push(corps.progress_percent);
  }
  ok('⚠️ les pourcentages sont strictement croissants',
     pourcents.every((p, i) => i === 0 || p > pourcents[i - 1]), JSON.stringify(pourcents));
}

console.log('\n3. ⚠️ UN RAPPEL QUI ÉCHOUE NE CASSE PAS L’INGESTION');
{
  const lot = tranchesAttendues(300)[0];
  const cas = [
    ['chat.api injoignable', async () => { throw new Error('connect ETIMEDOUT 192.168.1.42:8001'); }],
    ['chat.api refuse (403)', async () => { const e = new Error('403 - {"detail":"forbidden"}'); e.statusCode = 403; throw e; }],
    ['chat.api répond 400 hors schéma', async () => ({ statusCode: 400, body: { detail: 'extra fields not permitted' } })],
    ['réponse vide', async () => undefined],
  ];
  for (const [nom, h] of cas) {
    const r = await rejouerRappel([lot], h);
    ok(`${nom} — le nœud NE LÈVE PAS`, r.leve === null, r.leve ? r.leve.message : '');
    ok(`${nom} — l’item sort quand même`, !!(r.items && r.items.length === 1));
    if (r.items && r.items[0]) {
      egal(`${nom} — url de MCP intacte`, r.items[0].url, lot.url);
      ok(`${nom} — charge intacte`,
         JSON.stringify(r.items[0].charge) === JSON.stringify(lot.charge));
      ok(`${nom} — l’échec du rappel est tracé dans l’item`,
         r.items[0]._rappel && r.items[0]._rappel.ok === false,
         JSON.stringify(r.items[0]._rappel));
    }
  }
  // Et le cas nominal laisse une trace lisible, avec le statut HTTP.
  const bon = await rejouerRappel([lot], async () => ({ statusCode: 200, body: { success: true } }));
  ok('⚠️ succès — le statusCode est LU et conservé (la leçon de fullResponse)',
     bon.items && bon.items[0]._rappel && bon.items[0]._rappel.statusCode === 200,
     JSON.stringify(bon.items && bon.items[0]._rappel));
  const a = bon.appels[0] || {};
  ok('returnFullResponse demandé — sans quoi le statusCode n’existe pas',
     a.returnFullResponse === true, JSON.stringify(Object.keys(a)));
  ok('timeout borné (≤ 15 s) — le rappel ne retarde pas l’indexation',
     typeof a.timeout === 'number' && a.timeout > 0 && a.timeout <= 15000, String(a.timeout));
}

console.log('\n4. LES EN-TÊTES D’AUTHENTIFICATION DU RAPPEL');
{
  const lot = tranchesAttendues(300)[0];
  const r = await rejouerRappel([lot]);
  const h = (r.appels[0] || {}).headers || {};
  const clefs = Object.keys(h);
  const trouve = (nom) => clefs.find((k) => k.toLowerCase() === nom.toLowerCase());
  ok('X-Service-Token présent (verify_n8n_auth de chat.api)', !!trouve('X-Service-Token'), clefs.join(','));
  ok('X-Tenant-ID présent', !!trouve('X-Tenant-ID'), clefs.join(','));
  if (trouve('X-Tenant-ID')) egal('X-Tenant-ID = celui du payload', h[trouve('X-Tenant-ID')], CTX.tenant_id);
  if (trouve('X-Service-Token'))
    ok('le jeton vient de $env, pas du corps de la requête entrante',
       h[trouve('X-Service-Token')] === 'jeton-de-test-ABCDEFGH12345678',
       String(h[trouve('X-Service-Token')]).slice(0, 8));
  ok('Content-Type application/json', !!trouve('Content-Type') &&
     /application\/json/.test(h[trouve('Content-Type')]), clefs.join(','));
}

console.log('\n5. VÉRIFIER ENVOI SURVIT À LA SORTIE done');
{
  const n = noeud('Vérifier Envoi');
  const code = (n && n.parameters.jsCode) || '';
  // ⚠️ `$('X').item` dépend de l'item apparié ; splitInBatches réécrit le
  // pairedItem avec `sourceOverwrite`, et la branche done porte N items pour
  // un seul item de `Tag Content`. Les deux boucles déjà en service dans ce
  // dépôt (Document Translate Worker, MCP Dataset Generator) utilisent
  // `.first()` dans leur branche done, jamais `.item`.
  ok('⚠️ Vérifier Envoi n’utilise plus $(\'Tag Content\').item',
     !/\$\('Tag Content'\)\s*\.item/.test(code),
     (code.match(/\$\('Tag Content'\)[^;\n]*/) || [''])[0]);
  ok('il lit le contexte par .first()', /\$\('Tag Content'\)\s*\.first\(\)/.test(code));

  // Rejoue la branche done : N réponses dans l'ordre de rebouclage.
  const lots = tranchesAttendues(625);
  const reponses = lots.map((l) => ({ statusCode: 200,
    body: { success: true, indexed: l._taille, collection: 'tenant_WXCE7EBS_default' } }));
  const its = reponses.map((j) => ({ json: j }));
  const ctxTag = { ...CTX, chunk_count: 625 };
  const f = new Function('$input', '$', '$env', 'return (function(){' + code + '})();');
  const src = { 'Préparer Tranches': lots, 'Tag Content': [ctxTag] };
  let sortie = null, leve = null;
  try {
    sortie = f.call({}, { all: () => its, first: () => its[0], item: its[0] },
      (nom) => { const l = (src[nom] || [ctxTag]).map((x) => ({ json: x }));
                 return { all: () => l, first: () => l[0], item: l[0] }; }, {});
  } catch (e) { leve = e; }
  ok('4 réponses OK ⇒ ne lève pas', leve === null, leve ? leve.message : '');
  if (sortie) {
    egal('chunks_indexed = 625', sortie.chunks_indexed, 625);
    egal('tranches = 4', sortie.tranches, 4);
    egal('collection remontée', sortie.qdrant_collection, 'tenant_WXCE7EBS_default');
  }
  // La tranche 2 échoue : l'ingestion doit échouer, avec le code en tête.
  const mix = reponses.slice();
  mix[1] = { error: { message: 'connect ETIMEDOUT 192.168.1.180:8002' } };
  const its2 = mix.map((j) => ({ json: j }));
  let msg = null;
  try {
    f.call({}, { all: () => its2, first: () => its2[0], item: its2[0] },
      (nom) => { const l = (src[nom] || [ctxTag]).map((x) => ({ json: x }));
                 return { all: () => l, first: () => l[0], item: l[0] }; }, {});
  } catch (e) { msg = e.message; }
  ok('une tranche perdue ⇒ lève', msg !== null);
  if (msg) {
    ok('le code part en tête', /^n8n_mcp_unreachable/.test(msg), msg);
    ok('⚠️ aucun deux-points (la troncature n8n garderait le reste)', msg.indexOf(':') === -1, msg);
    ok('aucune IP interne divulguée', !/\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}/.test(msg), msg);
  }
}

console.log('\n6. L’ORDRE DES TRANCHES, ET prune_from EN QUEUE');
{
  const lots = tranchesAttendues(625);
  egal('_tranche numérote 0..3', lots.map((l) => l._tranche), [0, 1, 2, 3]);
  egal('_nbTranches identique partout', [...new Set(lots.map((l) => l._nbTranches))], [4]);
  egal('tailles 200/200/200/25', lots.map((l) => l._taille), [200, 200, 200, 25]);
  const avecPrune = lots.filter((l) => l.charge.prune_from !== undefined).map((l) => l._tranche);
  egal('⚠️ prune_from sur la DERNIÈRE tranche seulement', avecPrune, [3]);
  egal('prune_from = total', lots[3].charge.prune_from, 625);
  // `splitInBatches` consomme par `items.splice(0, batchSize)` : l'ordre d'entrée
  // est l'ordre de sortie, donc la tranche qui purge part bien en dernier.
  ok('_chunksAvant exact sur chaque tranche',
     JSON.stringify(lots.map((l) => l._chunksAvant)) === JSON.stringify([0, 200, 400, 600]),
     JSON.stringify(lots.map((l) => l._chunksAvant)));
}

console.log('\n7. ⚠️ AUCUNE FUITE DANS LA TRACE DU RAPPEL');
{
  const lot = tranchesAttendues(300)[0];
  // Une erreur de httpRequest peut charrier la configuration de la requête,
  // en-têtes compris. n8n stocke les données d'exécution en clair.
  const bavard = async () => {
    const e = new Error('403 - request to https://chat.test/api/n8n/rag-sources/src_1/progress '
      + 'failed, headers: {"X-Service-Token":"jeton-de-test-ABCDEFGH12345678"} '
      + 'from 192.168.1.42 via llm.local:5678');
    e.statusCode = 403;
    e.config = { headers: { 'X-Service-Token': 'jeton-de-test-ABCDEFGH12345678' } };
    throw e;
  };
  const r = await rejouerRappel([lot], bavard);
  const trace = JSON.stringify(r.items ? r.items[0]._rappel : null);
  ok('le nœud ne lève pas', r.leve === null, r.leve ? r.leve.message : '');
  ok('⚠️ le jeton n’apparaît pas dans la trace', trace.indexOf('ABCDEFGH12345678') === -1, trace);
  ok('⚠️ aucune IPv4 dans la trace', !/\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}/.test(trace), trace);
  ok('⚠️ aucun nom d’hôte .local dans la trace', !/\.local/.test(trace), trace);
  ok('la trace reste courte (≤ 300 caractères)', trace.length <= 300, String(trace.length));
  ok('le statut HTTP est quand même lisible',
     r.items && r.items[0]._rappel && r.items[0]._rappel.statusCode === 403, trace);
  // Et l'item lui-même ne doit pas se mettre à porter le jeton.
  ok('l’item ne porte aucun jeton de service',
     JSON.stringify(r.items).indexOf('ABCDEFGH12345678') === -1);
}

console.log(`\n${reussis} contrôles réussis, ${echoues} échoués`);
process.exit(echoues === 0 ? 0 : 1);

})();
