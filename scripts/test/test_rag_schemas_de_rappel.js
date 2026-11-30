#!/usr/bin/env node
/**
 * NOS CORPS DE RAPPEL NE RESPECTAIENT PAS LE SCHÉMA DE chat.api.
 *
 *     node scripts/test/test_rag_schemas_de_rappel.js
 *
 * LE DÉFAUT, MESURÉ EN SERVICE (exécution 1354994, 2026-11-30T13:36:09Z)
 *
 *     POST /api/n8n/rag-sources/src_071788f30e255105/error
 *     ⇒ 400  {"error":{"code":1103,"message":"Erreur de validation…"}}
 *        field_errors :
 *          error_code   missing          Field required
 *          success      extra_forbidden  Extra inputs are not permitted
 *          source_id    extra_forbidden  Extra inputs are not permitted
 *
 * ⚠️ CE N'ÉTAIT PAS UN 401. L'authentification est passée — `verify_n8n_auth` a
 * accepté `X-Service-Token` et la requête est allée jusqu'à la validation du
 * corps. C'est ce qui a clos une journée de spéculation sur le jeton : la valeur
 * de `BACKEND_SERVICE_TOKEN` EST une ligne active de `public.service_tokens`, et
 * il n'y avait rien à créer.
 *
 * ⚠️ ET CE N'ÉTAIT PAS LE SEUL NŒUD. Les schémas exacts, donnés par api
 * (`app/schemas/rag_source_schemas.py`, `extra="forbid"` sur progress et error) :
 *
 *   /progress   requis  progress_percent (entier 0–100)
 *                       status ∈ pending | transcription | embedding | indexing
 *               option  message (≤ 500)
 *               ⚠️ chunk_count INTERDIT      ← `Prepare Callback Start` l'envoyait
 *
 *   /complete   requis  chunk_count (entier ≥ 0)
 *               option  duration_seconds | duration_ms, success (ignoré),
 *                       chunks_indexed, collection, chunks
 *               ⇒ `Prepare Callback Complete` était DÉJÀ conforme
 *
 *   /error      requis  error_code (TEXTE libre ≤ 100), error_message (≤ 4000)
 *               option  stage (≤ 50)
 *               ⚠️ success ET source_id INTERDITS   ← les deux nœuds d'erreur
 *
 * Donc trois des quatre préparateurs étaient refusés, et personne ne l'avait vu :
 * aucune ingestion n'allait jamais jusqu'à `complete`, et `fullResponse` manquait
 * sur les nœuds HTTP — le `statusCode` n'était donc pas lisible et `neverError`
 * étouffait le reste. Le défaut d'observabilité a masqué le défaut de contrat
 * pendant des mois.
 *
 * ⚠️ LES CODES D'ERREUR SONT DISTINCTS DE CEUX DE mcp, et c'est délibéré. mcp émet
 * `n8n_http_4xx`, `n8n_http_401`, `n8n_unreachable` (stage `relay`) par son filet
 * azy.mcp#906. Le code stocké dans la source est `[stage] code: message` : si nous
 * réutilisions les leurs, on ne saurait plus lequel des deux a parlé — et c'est
 * exactement la confusion qu'on a passé la journée à démêler.
 *
 * ⚠️ ON NE DEVINE PAS LE STAGE. `Prepare Callback Error` est alimenté par QUATRE
 * nœuds (Extract Content, Chunk Text, Tag Content, Vérifier Envoi) et n8n ne dit
 * pas lequel a échoué. Un `stage` inventé serait stocké tel quel dans la source et
 * mentirait. On émet donc un stage honnête (`process`) et le message d'origine
 * verbatim, qui nomme l'étape réelle. Mieux vaut un stage vague et vrai qu'un
 * stage précis et faux.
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

const CTX = {
  source_id: 'src_essai', tenant_id: 'WXCE7EBS',
  callback_urls: {
    progress: 'https://chat.test/api/n8n/rag-sources/src_essai/progress',
    complete: 'https://chat.test/api/n8n/rag-sources/src_essai/complete',
    error: 'https://chat.test/api/n8n/rag-sources/src_essai/error',
  },
};

function rejouer(nom, entree, amont) {
  const n = noeud(nom);
  if (!n) return { _absent: nom };
  const item = { json: entree };
  const faux = { first: () => item, all: () => [item], item: item };
  const f = new Function('$input', '$', '$env',
    'return (' + '(' + 'function(){' + n.parameters.jsCode + '})()' + ');');
  const r = f.call({}, faux, (autre) => {
    if (!(autre in amont)) throw new Error(`nœud « ${autre} » non fourni`);
    const it = { json: amont[autre] };
    return { first: () => it, all: () => [it], item: it };
  }, {});
  return Array.isArray(r) ? (r[0].json || r[0]) : (r.json || r);
}

/** Les schémas, tels qu'api les a donnés. */
const SCHEMAS = {
  progress: { requis: ['progress_percent', 'status'], option: ['message'],
              interdits: ['chunk_count', 'success', 'source_id'] },
  complete: { requis: ['chunk_count'],
              option: ['duration_seconds', 'duration_ms', 'success',
                       'chunks_indexed', 'collection', 'chunks'],
              interdits: ['source_id', 'error_code'] },
  error:    { requis: ['error_code', 'error_message'], option: ['stage'],
              interdits: ['success', 'source_id'] },
};
function controler(role, corps, etiquette) {
  const s = SCHEMAS[role];
  const cles = Object.keys(corps || {});
  for (const r of s.requis)
    ok(`${etiquette} : « ${r} » présent (requis)`, cles.indexOf(r) !== -1,
       `corps = ${JSON.stringify(corps)}`);
  for (const i of s.interdits)
    ok(`${etiquette} : ⚠️ « ${i} » ABSENT (interdit)`, cles.indexOf(i) === -1,
       `corps = ${JSON.stringify(corps)}`);
  const permis = s.requis.concat(s.option);
  const surplus = cles.filter((c) => permis.indexOf(c) === -1);
  egal(`${etiquette} : aucun champ hors schéma (extra="forbid")`, surplus, []);
}

console.log('\n1. ⚠️ /progress — `chunk_count` est INTERDIT et était envoyé');
{
  const r = rejouer('Prepare Callback Start', {}, { 'Validate Payload': CTX });
  controler('progress', r.body, 'Prepare Callback Start');
  egal('status dans l’énumération admise', r.body.status, 'pending');
  ok('progress_percent est un ENTIER de 0 à 100',
     Number.isInteger(r.body.progress_percent)
     && r.body.progress_percent >= 0 && r.body.progress_percent <= 100,
     `progress_percent = ${JSON.stringify(r.body.progress_percent)}`);
  ok('l’URL reste celle du payload', r.url === CTX.callback_urls.progress);
}

console.log('\n2. ⚠️ /error — `error_code` requis, `success` et `source_id` interdits');
{
  const r = rejouer('Prepare Callback Error',
    { error: { message: 'Tika a rendu un document vide' } },
    { 'Validate Payload': CTX });
  controler('error', r.body, 'Prepare Callback Error');
  ok('error_code est du TEXTE', typeof r.body.error_code === 'string');
  ok('error_code ≤ 100 caractères', String(r.body.error_code).length <= 100);
  ok('error_message ≤ 4000 caractères', String(r.body.error_message).length <= 4000);
  ok('le message d’origine est conservé',
     /Tika a rendu un document vide/.test(r.body.error_message),
     `error_message = ${JSON.stringify(r.body.error_message)}`);
  if (r.body.stage !== undefined)
    ok('stage ≤ 50 caractères', String(r.body.stage).length <= 50);
}

console.log('\n3. ⚠️ /error — la branche « charge refusée » suit le même schéma');
{
  const r = rejouer('Prepare Callback Refus',
    { valid: false, errors: ['service_token requis', 'file_type requis'],
      source_id: CTX.source_id },
    { 'Verify HMAC': { body: Object.assign({}, CTX) } });
  controler('error', r.body, 'Prepare Callback Refus');
  ok('la liste des champs manquants est dans error_message',
     /service_token requis/.test(r.body.error_message)
     && /file_type requis/.test(r.body.error_message),
     `error_message = ${JSON.stringify(r.body.error_message)}`);
}

console.log('\n4. ⚠️ LES CODES SONT DISTINCTS DE CEUX DE mcp');
{
  // Le code stocké dans la source est `[stage] code: message`. Réutiliser les
  // codes de mcp rendrait les deux émetteurs indiscernables.
  const MCP = ['n8n_http_4xx', 'n8n_http_401', 'n8n_unreachable'];
  const r1 = rejouer('Prepare Callback Error', { error: { message: 'x' } },
                     { 'Validate Payload': CTX });
  const r2 = rejouer('Prepare Callback Refus',
    { valid: false, errors: ['x'], source_id: CTX.source_id },
    { 'Verify HMAC': { body: Object.assign({}, CTX) } });
  for (const [nom, b] of [['Error', r1.body], ['Refus', r2.body]])
    ok(`${nom} : le code n’est pas un code mcp`,
       MCP.indexOf(b.error_code) === -1, `error_code = ${b.error_code}`);
  ok('les deux branches ont des codes DISTINCTS entre elles',
     r1.body.error_code !== r2.body.error_code,
     `${r1.body.error_code} vs ${r2.body.error_code}`);
}

console.log('\n5. ⚠️ ON NE DEVINE PAS LE STAGE — un stage faux serait stocké tel quel');
{
  // `Prepare Callback Error` est alimenté par 4 nœuds et n8n ne dit pas lequel a
  // échoué. Le stage doit rester honnête, et le message d'origine porter la vérité.
  const STAGES_INVENTES = ['extract', 'chunk', 'index', 'embedding'];
  const r = rejouer('Prepare Callback Error',
    { error: { message: 'Chunk Text : aucun chunk produit' } },
    { 'Validate Payload': CTX });
  ok('⚠️ aucun stage précis deviné sur la branche à 4 origines',
     STAGES_INVENTES.indexOf(r.body.stage) === -1,
     `stage = ${JSON.stringify(r.body.stage)} — n8n ne dit pas quel nœud a échoué`);
  ok('mais le message nomme l’étape réelle',
     /Chunk Text/.test(r.body.error_message));
  // La branche de refus, elle, SAIT où elle est : validation.
  const r2 = rejouer('Prepare Callback Refus',
    { valid: false, errors: ['x'], source_id: CTX.source_id },
    { 'Verify HMAC': { body: Object.assign({}, CTX) } });
  egal('la branche de refus nomme son stage, qu’elle connaît', r2.body.stage, 'validate');
}

console.log('\n6. NON-RÉGRESSION — /complete était DÉJÀ conforme, ne pas le casser');
{
  const ctxOk = Object.assign({}, CTX, {
    chunk_count: 7, chunks_indexed: 7, qdrant_collection: 'c1', duration_ms: 1234 });
  const r = rejouer('Prepare Callback Complete', {}, { 'Vérifier Envoi': ctxOk });
  controler('complete', r.body, 'Prepare Callback Complete');
  ok('chunk_count est un entier ≥ 0', Number.isInteger(r.body.chunk_count)
     && r.body.chunk_count >= 0, `chunk_count = ${JSON.stringify(r.body.chunk_count)}`);
  ok('l’URL reste celle du payload', r.url === CTX.callback_urls.complete);
}

console.log('\n7. CE QUI NE DOIT PAS BOUGER — l’enveloppe des nœuds HTTP');
{
  for (const nom of ['Callback Progress (10%)', 'Callback Complete',
                     'Callback Error', 'Callback Refus']) {
    const n = noeud(nom);
    const hp = ((n.parameters.headerParameters || {}).parameters || [])
      .map((h) => h.name);
    const rep = (((n.parameters.options || {}).response || {}).response || {});
    ok(`${nom} : X-Service-Token conservé`, hp.indexOf('X-Service-Token') !== -1);
    ok(`${nom} : fullResponse conservé`, rep.fullResponse === true);
    ok(`${nom} : neverError conservé`, rep.neverError === true);
  }
}

console.log(`\n${reussis} contrôles réussis, ${echoues} échoués`);
process.exit(echoues === 0 ? 0 : 1);
