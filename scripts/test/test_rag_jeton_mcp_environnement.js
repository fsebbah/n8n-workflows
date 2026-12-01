#!/usr/bin/env node
/**
 * LE JETON VERS MCP ÉTAIT ATTENDU DANS LE CORPS, ET PERSONNE NE L'Y METTAIT.
 *
 *     node scripts/test/test_rag_jeton_mcp_environnement.js
 *
 * LE DÉFAUT, MESURÉ TOUTE LA JOURNÉE DU 2026-11-30
 *
 * `Validate Payload` exigeait `service_token` dans le corps du webhook, et
 * `Envoyer Chunks (MCP)` s'authentifiait avec `=Bearer {{ $json.service_token }}`.
 * Or ce champ est ABSENT de toutes les requêtes reçues — relevé sur les
 * exécutions 1354088, 1354096, 1354145, 1354431, 1354577, 1354966, 1354994 :
 * « service_token : CLÉ ABSENTE du corps ».
 *
 * Après la correction du secret HMAC (#600), celle des schémas de rappel (#604)
 * et celle de l'authentification vers chat.api (#602), c'était la DERNIÈRE erreur
 * restante, et la seule qui empêchait encore une ingestion d'aboutir :
 *
 *     exécution 1354994, erreurs de charge :
 *       ['service_token requis (BYOT, relayé en Authorization: Bearer)']
 *
 * LA DÉCISION, prise par Franck le 2026-11-30 après arbitrage avec mcp
 *
 * Le jeton ne vient plus du corps : personne ne l'y injecte, et mcp a fermé la PR
 * qui l'aurait fait (azy.mcp#908). Il est désormais lu dans l'environnement n8n,
 * `$env.AZY_MCP_SERVICE_TOKEN`, et le garde de MCP valide déjà ce Bearer sur
 * `/api/rag/chunks` (code déployé a669348, `verify_service_token`).
 *
 * ⚠️ TROIS ENDROITS ÉTAIENT POSSIBLES, ET ILS N'EXPOSENT PAS PAREIL :
 *
 *     credential n8n         le secret ne va JAMAIS dans les données d'exécution
 *     $env dans l'expression il y va SI LE NŒUD ÉCHOUE  ← retenu
 *     le payload             il y va À CHAQUE EXÉCUTION (corps stocké verbatim)
 *
 * `Envoyer Chunks (MCP)` porte `retryOnFail` et `onError: continueRegularOutput`,
 * donc ses échecs SONT capturés, et avec eux ses en-têtes de requête. La fuite
 * est réelle mais bornée aux échecs, et acceptée en connaissance de cause — c'est
 * strictement mieux que le payload, qui fuitait à chaque appel. Bloc 4.
 *
 * ⚠️ LE PRÉFIXE N'EST PAS DANS LA VARIABLE (bloc 2). La variable porte le jeton
 * NU ; c'est le nœud qui écrit `Bearer `. L'inverse — un `Bearer ` déjà présent
 * dans la variable — donnerait `Bearer Bearer xxx` et un 401 que rien ne
 * distingue d'un mauvais jeton. C'est exactement le genre d'espace qui coûte une
 * demi-journée.
 *
 * ⚠️ LE COUPLAGE EST OBLIGATOIRE (bloc 1). Changer la source du jeton SANS
 * retirer l'exigence `service_token` laisserait le 400 en place : on aurait
 * remplacé un blocage par un autre. C'est précisément la faute commise plus tôt
 * dans la journée avec `RAG_CALLBACK_HOSTS`, et ce bloc est là pour qu'elle ne se
 * répète pas.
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

/** Une charge COMPLÈTE au contrat d'aujourd'hui, SANS service_token. */
const COMPLET = () => ({
  source_id: 'src_essai', tenant_id: 'WXCE7EBS', scope_id: 'scope_essai',
  active: true, file_type: 'md', url: 'https://exemple.test/x.md',
  callback_urls: {
    progress: 'https://chat.test/api/n8n/rag-sources/src_essai/progress',
    complete: 'https://chat.test/api/n8n/rag-sources/src_essai/complete',
    error: 'https://chat.test/api/n8n/rag-sources/src_essai/error',
  },
  mcp_api_url: 'http://llm.local:8002',
  embedding_provider: 'openai', embedding_model: 'text-embedding-3-small',
  embedding_dims: 1536, embedding_api_key: 'cle-embedding',
});

function valider(body) {
  const n = noeud('Validate Payload');
  const item = { json: { body: body, headers: {}, params: {}, query: {} } };
  const faux = { first: () => item, all: () => [item], item: item };
  const f = new Function('$input', '$', '$env',
    'return (async () => {\n' + n.parameters.jsCode + '\n})();');
  return f.call({}, faux, () => faux, {})
    .then((r) => (Array.isArray(r) ? (r[0].json || r[0]) : (r.json || r)));
}

(async () => {

console.log('\n1. ⚠️ LE COUPLAGE — l’exigence `service_token` doit DISPARAÎTRE');
{
  // Changer la source du jeton sans retirer l'exigence laisserait le 400 :
  // on remplacerait un blocage par un autre. C'est la faute déjà commise
  // aujourd'hui avec RAG_CALLBACK_HOSTS.
  const vi = await valider(COMPLET());
  ok('une charge sans service_token est VALIDE', vi.valid === true,
     `errors = ${JSON.stringify(vi.errors)}`);
  egal('aucune erreur ne parle de service_token',
       (vi.errors || []).filter((e) => /service_token/.test(e)), []);
  ok('⚠️ et la clé n’est plus propagée dans la sortie',
     !('service_token' in vi), `clés = ${JSON.stringify(Object.keys(vi))}`);
}

console.log('\n2. ⚠️ LE JETON VIENT DE L’ENVIRONNEMENT, et le préfixe est dans le NŒUD');
{
  const n = noeud('Envoyer Chunks (MCP)');
  const hp = ((n.parameters.headerParameters || {}).parameters || []);
  const auth = hp.find((h) => h.name === 'Authorization');
  ok('l’en-tête Authorization existe', !!auth);
  const v = String((auth || {}).value || '');
  ok('il lit $env.AZY_MCP_SERVICE_TOKEN',
     v.indexOf('$env.AZY_MCP_SERVICE_TOKEN') !== -1, `value = ${v}`);
  ok('⚠️ il ne lit PLUS $json.service_token',
     v.indexOf('$json.service_token') === -1, `value = ${v}`);
  // Le préfixe est écrit par le nœud, UNE seule fois : la variable porte le
  // jeton nu. Un `Bearer ` en double donnerait un 401 indistinguable.
  ok('le préfixe `Bearer ` est écrit par le nœud', /^=Bearer \{\{/.test(v),
     `value = ${v}`);
  egal('et il n’apparaît qu’UNE fois', (v.match(/Bearer/g) || []).length, 1);
  ok('aucune valeur littérale de jeton dans le JSON',
     !/[A-Za-z0-9_\-]{24,}/.test(v.replace('AZY_MCP_SERVICE_TOKEN', '')),
     `value = ${v}`);
}

console.log('\n3. ⚠️ LE JETON NE TRANSITE PLUS PAR UN NŒUD CODE');
{
  // La sortie json d'un nœud Code est TOUJOURS enregistrée dans les données
  // d'exécution. `Préparer Tranches` recopiait le jeton à chaque tranche.
  // ⚠️ On ne scanne que les LIGNES DE CODE : les commentaires ont le droit de
  // nommer le jeton — c'est même tout leur intérêt d'expliquer pourquoi il n'y
  // est plus. Un scan global tomberait sur sa propre documentation, piège déjà
  // rencontré le même jour avec `openaiApiKey`.
  const codeSeul = (c) => String(c || '').split('\n')
    .filter((l) => !l.trim().startsWith('//')).join('\n');
  // ⚠️ On cherche un TRANSPORT du jeton, pas une occurrence du mot. `Vérifier
  // Envoi` cite `invalid_service_token` dans une expression régulière de
  // classification : c'est un libellé d'erreur de MCP, pas un secret qui
  // transite. Un motif trop large tombe sur ce genre de chaîne — quatrième fois
  // dans la même journée que ce piège se referme sur moi.
  const TRANSPORT = /(service_token|serviceToken)\s*[:=]|\.(service_token)\b|AZY_MCP_SERVICE_TOKEN/;
  const fautifs = WF.nodes.filter((n) => n.type === 'n8n-nodes-base.code'
    && TRANSPORT.test(codeSeul((n.parameters || {}).jsCode)));
  egal('aucun nœud Code ne transporte le jeton', fautifs.map((n) => n.name), []);
}

console.log('\n4. LA FUITE RÉSIDUELLE EST CONNUE ET BORNÉE');
{
  // On documente l'arbitrage plutôt que de le découvrir plus tard : les échecs
  // de ce nœud sont capturés, donc ses en-têtes sont enregistrés.
  const n = noeud('Envoyer Chunks (MCP)');
  ok('les échecs de ce nœud sont bien capturés (donc en-têtes enregistrés)',
     n.retryOnFail === true || n.onError === 'continueRegularOutput',
     `retryOnFail=${n.retryOnFail} onError=${n.onError}`);
  // Et le corps du webhook, lui, ne porte plus de jeton du tout.
  const vp = noeud('Validate Payload').parameters.jsCode;
  ok('le corps du webhook n’est plus censé porter de jeton',
     vp.indexOf("body.service_token") === -1, 'Validate Payload le lit encore');
}

console.log('\n5. NON-RÉGRESSION — les autres exigences tiennent toujours');
{
  const sans = (cle) => { const b = COMPLET(); delete b[cle]; return b; };
  for (const cle of ['source_id', 'tenant_id', 'scope_id', 'file_type', 'active',
                     'callback_urls', 'mcp_api_url', 'embedding_provider',
                     'embedding_model', 'embedding_dims']) {
    const vi = await valider(sans(cle));
    ok(`sans ${cle} : toujours REFUSÉ`, vi.valid === false,
       `errors = ${JSON.stringify(vi.errors)}`);
  }
  // ⚠️ `embedding_api_key` A QUITTÉ CETTE LISTE, et son absence est désormais
  // ACCEPTÉE — étape 1 de azy.daily#764, exactement le mouvement que ce fichier
  // a documenté pour `service_token` : la clé système n'a plus à transiter par le
  // contexte, donc n8n ne peut plus la réclamer. Le retrait devait précéder
  // l'étape 3 (chat.api cesse de l'envoyer), sous peine de 400 généralisé.
  //
  // On ne se contente pas de l'ôter de la boucle : on VÉRIFIE l'acceptation.
  // Une exigence silencieusement retirée d'une liste ne se distingue pas d'un
  // oubli ; une acceptation mesurée, si.
  {
    const vi = await valider(sans('embedding_api_key'));
    ok('⚠️ sans embedding_api_key : désormais ACCEPTÉ', vi.valid === true,
       `errors = ${JSON.stringify(vi.errors)}`);
  }
  // `mcp_api_url` reste exigé sans défaut d'environnement : plusieurs serveurs
  // MCP existent, et un défaut enverrait les documents dans la mauvaise base.
  ok('⚠️ aucun défaut d’environnement pour mcp_api_url',
     noeud('Validate Payload').parameters.jsCode.indexOf('$env.MCP_API_URL') === -1);
}

console.log('\n6. CE QUI NE DOIT PAS BOUGER — l’envoi des tranches');
{
  const n = noeud('Envoyer Chunks (MCP)');
  const o = n.parameters.options || {};
  egal('timeout de 5 min par tranche conservé', o.timeout, 300000);
  ok('fullResponse conservé',
     ((o.response || {}).response || {}).fullResponse === true);
  const pt = noeud('Préparer Tranches').parameters.jsCode;
  ok('la taille de tranche reste 200', /TAILLE_TRANCHE = 200/.test(pt));
  ok('l’URL des tranches vient toujours du payload',
     /ctx\.mcp_api_url/.test(pt));
  ok('prune_from reste sur la DERNIÈRE tranche', /prune_from/.test(pt));
}

console.log(`\n${reussis} contrôles réussis, ${echoues} échoués`);
process.exit(echoues === 0 ? 0 : 1);

})();
