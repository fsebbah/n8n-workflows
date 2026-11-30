#!/usr/bin/env node
/**
 * LE MESSAGE D'ERREUR ENVOYÉ À chat.api ÉTAIT DÉTRUIT EN ROUTE.
 *
 *     node scripts/test/test_rag_message_erreur_lisible.js
 *
 * LE DÉFAUT, MESURÉ DEUX FOIS EN SERVICE
 *
 *   exécution 1355179 — MCP injoignable
 *     ce qui s'est passé : connect ETIMEDOUT 192.168.1.180:8002
 *     ce qu'api a reçu   : n8n_processing_failed: [process] 8002 [line 41]
 *
 *   exécution 1355258 — MCP refuse le jeton
 *     ce qui s'est passé : 401 {"error":"invalid_service_token",
 *                               "message":"Service token validation failed."}
 *     ce qu'api a reçu   : n8n_processing_failed: [process]
 *                          \"Service token validation failed.\"}}\" [line 41]
 *
 * ⚠️ LA CAUSE : n8n ne conserve d'une erreur de Code node QUE ce qui suit le
 * DERNIER « : », suivi de « [line N] ». `Vérifier Envoi` levait une `Error` dont
 * le message contenait des deux-points — une adresse `192.168.1.180:8002`, ou le
 * JSON d'une réponse HTTP — et tout ce qui précédait était jeté.
 *
 * Conséquence concrète : api m'a redemandé l'URL et le statusCode à CHAQUE essai,
 * parce que le message qu'on lui envoyait ne disait rien. L'information existait
 * à la source et on la détruisait au dernier mètre. C'est la même famille que le
 * `fullResponse` manquant : un signal supprimé avant d'être lisible.
 *
 * ⚠️ ET LE CORRECTIF NE DOIT PAS ÊTRE « LAISSER PASSER LE MESSAGE ENTIER » — ce
 * serait MOINS sûr qu'aujourd'hui (bloc 4). Le message brut contient l'adresse IP
 * interne de notre réseau (`192.168.1.180`), que chat.api enregistrerait dans le
 * champ d'erreur de la source. La troncature actuelle la cache par accident ; un
 * passe-plat la divulguerait. On CONSTRUIT donc le message au lieu de le relayer.
 *
 * ⚠️ LES CODES SONT DISTINCTS DE CEUX DE mcp (bloc 3). Ils émettent
 * `n8n_http_4xx`, `n8n_http_401`, `n8n_unreachable` (stage `relay`) par leur filet
 * azy.mcp#906. Le code stocké par chat.api est `[stage] code: message` : si nous
 * réutilisions les leurs, on ne saurait plus lequel des deux a parlé.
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

/** Reproduit la troncature de n8n : ce qui suit le DERNIER « : » + « [line N] ». */
const tronqueCommeN8n = (msg) => String(msg).split(':').pop().trim() + ' [line 41]';

const CTX = {
  source_id: 'src_1', tenant_id: 'WXCE7EBS', chunk_count: 7, start_time: Date.now() - 4000,
  callback_urls: { progress: 'https://chat.test/p', complete: 'https://chat.test/c',
                   error: 'https://chat.test/api/n8n/rag-sources/src_1/error' },
};

/** Rejoue `Vérifier Envoi` et rend le message levé, tel quel. */
function verifier(reponses, lots) {
  const n = noeud('Vérifier Envoi');
  const items = reponses.map((j) => ({ json: j }));
  const faux = { all: () => items, first: () => items[0], item: items[0] };
  const f = new Function('$input', '$', '$env',
    'return (function(){' + n.parameters.jsCode + '})();');
  try {
    const r = f.call({}, faux, (a) => {
      const src = a === 'Préparer Tranches'
        ? (lots || reponses.map((_, i) => ({ _taille: 1, _tranche: i })))
        : [CTX];
      const its = src.map((x) => ({ json: x }));
      return { all: () => its, first: () => its[0], item: its[0] };
    }, {});
    return { sortie: Array.isArray(r) ? (r[0].json || r[0]) : (r.json || r) };
  } catch (e) { return { message: e.message }; }
}

/** Rejoue `Prepare Callback Error` avec le message TEL QUE n8n le livre. */
function preparer(messageLeve) {
  const n = noeud('Prepare Callback Error');
  const item = { json: { error: { message: tronqueCommeN8n(messageLeve) } } };
  const faux = { first: () => item, all: () => [item], item: item };
  const f = new Function('$input', '$', '$env',
    'return (function(){' + n.parameters.jsCode + '})();');
  const r = f.call({}, faux, () => ({ first: () => ({ json: CTX }),
    all: () => [{ json: CTX }], item: { json: CTX } }), {});
  return Array.isArray(r) ? (r[0].json || r[0]) : (r.json || r);
}

console.log('\n1. ⚠️ LE DÉFAUT — le message levé ne doit contenir AUCUN deux-points');
{
  // C'est la seule défense possible : n8n tronque au dernier « : ». Un message
  // sans deux-points traverse intact.
  const CAS = [
    ['MCP injoignable', [{ error: { message: 'connect ETIMEDOUT 192.168.1.180:8002' } }]],
    ['MCP refuse le jeton', [{ error: { message:
      '401 - "{\\"detail\\":{\\"error\\":\\"invalid_service_token\\"}}"' } }]],
    ['HTTP 502 du relais', [{ error: { message: '502 - {"err":"bad gateway"}' } }]],
  ];
  for (const [libelle, reponses] of CAS) {
    const r = verifier(reponses);
    ok(`${libelle} : une erreur est levée`, !!r.message, JSON.stringify(r.sortie));
    if (!r.message) continue;
    ok(`${libelle} : ⚠️ AUCUN deux-points dans le message levé`,
       r.message.indexOf(':') === -1, `message = ${r.message}`);
    // La preuve par la troncature : le message doit survivre entier.
    egal(`${libelle} : il survit à la troncature de n8n`,
         tronqueCommeN8n(r.message), r.message + ' [line 41]');
  }
}

console.log('\n2. ⚠️ LE CODE D’ERREUR DISTINGUE LES CAUSES');
{
  const CAS = [
    ['injoignable', 'connect ETIMEDOUT 192.168.1.180:8002', 'n8n_mcp_unreachable'],
    ['jeton refusé', '401 - "{\\"error\\":\\"invalid_service_token\\"}"', 'n8n_mcp_auth_refused'],
    ['autre HTTP', '502 - {"err":"bad gateway"}', 'n8n_mcp_http_error'],
  ];
  for (const [libelle, brut, codeAttendu] of CAS) {
    const r = verifier([{ error: { message: brut } }]);
    if (!r.message) { ok(`${libelle} : erreur levée`, false); continue; }
    const p = preparer(r.message);
    egal(`${libelle} : error_code`, p.body.error_code, codeAttendu);
    ok(`${libelle} : error_message non vide et lisible`,
       String(p.body.error_message).length > 5
       && !/\[line \d+\]/.test(p.body.error_message),
       `error_message = ${JSON.stringify(p.body.error_message)}`);
  }
  // Une indexation partielle n'est pas une panne de transport.
  const partiel = verifier([{ statusCode: 200, body: { success: true, indexed: 3 } },
                            { statusCode: 200, body: { success: false } }],
                           [{ _taille: 4 }, { _taille: 3 }]);
  if (partiel.message) {
    const p = preparer(partiel.message);
    egal('indexation incomplète : code dédié', p.body.error_code, 'n8n_index_incomplete');
  } else ok('indexation incomplète : erreur levée', false, JSON.stringify(partiel.sortie));
}

console.log('\n3. ⚠️ LES CODES NE COLLISIONNENT PAS AVEC CEUX DE mcp');
{
  const MCP = ['n8n_http_4xx', 'n8n_http_401', 'n8n_unreachable'];
  const NOTRES = ['n8n_mcp_unreachable', 'n8n_mcp_auth_refused',
                  'n8n_mcp_http_error', 'n8n_index_incomplete'];
  for (const c of NOTRES)
    ok(`${c} : distinct de ceux de mcp`, MCP.indexOf(c) === -1);
  ok('et tous ≤ 100 caractères (limite chat.api)',
     NOTRES.every((c) => c.length <= 100));
}

console.log('\n4. ⚠️⚠️ AUCUNE ADRESSE INTERNE NE DOIT FUITER VERS chat.api');
{
  // Le message brut porte `192.168.1.180:8002`. chat.api l'enregistre dans le
  // champ d'erreur de la source. Un passe-plat divulguerait notre topologie —
  // ce serait MOINS sûr qu'aujourd'hui, où la troncature la cache par accident.
  const r = verifier([{ error: { message: 'connect ETIMEDOUT 192.168.1.180:8002' } }]);
  ok('une erreur est levée', !!r.message);
  if (r.message) {
    const p = preparer(r.message);
    const tout = JSON.stringify(p.body);
    ok('⚠️ aucune adresse IPv4 dans ce qu’on envoie',
       !/\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}/.test(tout), `corps = ${tout}`);
    ok('⚠️ aucun nom d’hôte interne (.local)', tout.indexOf('.local') === -1, `corps = ${tout}`);
    ok('⚠️ aucun port explicite', !/:\d{4,5}\b/.test(tout), `corps = ${tout}`);
  }
}

console.log('\n5. NON-RÉGRESSION — le succès reste un succès');
{
  const r = verifier([{ statusCode: 200, body: { success: true, indexed: 7, collection: 'c1' } }],
                     [{ _taille: 7 }]);
  ok('aucune erreur levée sur un envoi réussi', !r.message, `levé : ${r.message}`);
  if (r.sortie) {
    egal('mcp_success', r.sortie.mcp_success, true);
    egal('chunks_indexed', r.sortie.chunks_indexed, 7);
    egal('collection remontée', r.sortie.qdrant_collection, 'c1');
    ok('duration_ms calculé', typeof r.sortie.duration_ms === 'number');
  }
}

console.log('\n6. NON-RÉGRESSION — le schéma /error de chat.api reste respecté');
{
  const r = verifier([{ error: { message: 'connect ETIMEDOUT 10.0.0.1:1' } }]);
  const p = preparer(r.message);
  const cles = Object.keys(p.body);
  for (const requis of ['error_code', 'error_message'])
    ok(`« ${requis} » présent`, cles.indexOf(requis) !== -1, JSON.stringify(cles));
  for (const interdit of ['success', 'source_id'])
    ok(`⚠️ « ${interdit} » absent (interdit par chat.api)`,
       cles.indexOf(interdit) === -1, JSON.stringify(cles));
  ok('stage ≤ 50 caractères', String(p.body.stage || '').length <= 50);
  ok('error_message ≤ 4000 caractères', String(p.body.error_message).length <= 4000);
  ok('l’URL de rappel reste celle du payload', p.url === CTX.callback_urls.error);
}

console.log(`\n${reussis} contrôles réussis, ${echoues} échoués`);
process.exit(echoues === 0 ? 0 : 1);
