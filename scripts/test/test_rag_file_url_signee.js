#!/usr/bin/env node
/**
 * L'EXTRACTION APPELAIT UN BUCKET DE PRODUCTION CODÉ EN DUR.
 *
 *     node scripts/test/test_rag_file_url_signee.js
 *
 * LE DÉFAUT, MESURÉ EN SERVICE (exécutions 1355102, 1355110, 1355125)
 *
 *     Extract Content → { "error": "Request failed with status code 404 " }
 *
 *     const B2_BUCKET_URL = ctx.b2_bucket_url
 *       || 'https://f005.backblazeb2.com/file/azy-storage';   ← CODÉ EN DUR
 *     fileUrl = `${B2_BUCKET_URL}/${b2FileKey}`;
 *
 * api n'envoyant pas `b2_bucket_url`, c'est ce littéral qui servait. Vérifié dans
 * leur `storage_service.py` : il est faux sur TROIS points, donc envoyer
 * `b2_bucket_url` n'aurait rien réglé —
 *   · `azy-storage` est le bucket de PRODUCTION ; staging dépose ailleurs ;
 *   · l'objet réel est sous `<tenant>/<b2_file_key>`, préfixe absent de la clé ;
 *   · le bucket est PRIVÉ : une lecture non signée est refusée de toute façon.
 *
 * LA RÉPONSE : chat.api envoie désormais `file_url`, une URL de lecture SIGNÉE
 * (chat.api#3479). Mesurée à l'arrivée sur l'exécution 1355125 :
 *
 *     hôte    https://s3.eu-central-003.backblazeb2.com
 *     chemin  /azy-storage-staging/WXCE7EBS/rag/WXCE7EBS/<scope>/<source>/essai.md
 *     requête X-Amz-Algorithm, X-Amz-Credential, X-Amz-Date, X-Amz-Expires,
 *             X-Amz-Signature, X-Amz-SignedHeaders
 *
 * ⚠️ ET NOTRE NŒUD NE LA LISAIT PAS. `if (b2FileKey)` passait AVANT, donc même
 * avec `file_url` présent dans le corps, le littéral gagnait. Le champ arrivait et
 * était ignoré — c'est la troisième fois aujourd'hui qu'un correctif amont est
 * neutralisé par une priorité en aval.
 *
 * ⚠️⚠️ LE COUPLAGE QU'IL NE FAUT PAS RATER (bloc 3). `Extract Content` lit son
 * contexte dans `$('Prepare Callback Start').item.json.context`, c'est-à-dire la
 * SORTIE de `Validate Payload`. Et `Validate Payload` ne lisait ni ne transmettait
 * `file_url`. Corriger le seul `Extract Content` aurait donc donné `ctx.file_url`
 * undefined, et le défaut aurait survécu au correctif — exactement le piège de
 * `RAG_CALLBACK_HOSTS` le matin même, où un changement incomplet avait remplacé un
 * blocage par un autre.
 *
 * ⚠️ LA SIGNATURE EST DANS L'URL, PAS DANS UN EN-TÊTE (bloc 5). Ajouter un
 * `Authorization` sur cet appel ferait échouer la signature AWS. L'absence
 * d'en-tête est donc un contrat, pas un oubli.
 *
 * ⚠️ `b2_file_key` N'EST PLUS UNE SOURCE UTILISABLE (bloc 4) : le bucket est
 * privé. Un fichier sans `file_url` ni `url` est désormais un REFUS NOMMÉ, et non
 * plus un 404 opaque qui se lit comme un fichier manquant alors que c'est un champ
 * qui manque.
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

/** L'URL signée telle qu'elle arrive réellement (mesurée, signature remplacée). */
const SIGNEE = 'https://s3.eu-central-003.backblazeb2.com'
  + '/azy-storage-staging/WXCE7EBS/rag/WXCE7EBS/sc/src_1/essai.md'
  + '?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=XXX&X-Amz-Date=20261130T141444Z'
  + '&X-Amz-Expires=1800&X-Amz-SignedHeaders=host&X-Amz-Signature=SIGNATURE';

const CORPS = (extra) => Object.assign({
  source_id: 'src_1', tenant_id: 'WXCE7EBS', scope_id: 'sc',
  active: true, file_type: 'md',
  callback_urls: {
    progress: 'https://chat.test/api/n8n/rag-sources/src_1/progress',
    complete: 'https://chat.test/api/n8n/rag-sources/src_1/complete',
    error: 'https://chat.test/api/n8n/rag-sources/src_1/error',
  },
  mcp_api_url: 'http://llm2.local:8002',
  embedding_provider: 'openai', embedding_model: 'text-embedding-3-small',
  embedding_dims: 1536, embedding_api_key: 'cle',
}, extra);

function valider(body) {
  const n = noeud('Validate Payload');
  const item = { json: { body: body, headers: {}, params: {}, query: {} } };
  const faux = { first: () => item, all: () => [item], item: item };
  const f = new Function('$input', '$', '$env',
    'return (async () => {\n' + n.parameters.jsCode + '\n})();');
  return f.call({}, faux, () => faux, {})
    .then((r) => (Array.isArray(r) ? (r[0].json || r[0]) : (r.json || r)));
}

/**
 * Rejoue `Extract Content` en espionnant `helpers.httpRequest` : on capture
 * l'URL réellement appelée et les options, ce qui est le seul moyen de prouver
 * la PRIORITÉ (et non la simple présence d'une lecture).
 */
function extraire(ctx) {
  const n = noeud('Extract Content');
  const appels = [];
  const item = { json: { context: ctx } };
  const faux = { first: () => item, all: () => [item], item: item };
  const self = { helpers: { httpRequest: async (opts) => {
    appels.push(opts);
    return 'contenu du fichier';
  } } };
  const f = new Function('$input', '$', '$env', 'Buffer',
    'return (async () => {\n' + n.parameters.jsCode + '\n})();');
  return f.call(self, faux, (a) => {
    if (a !== 'Prepare Callback Start') throw new Error(`nœud « ${a} » non fourni`);
    return faux;
  }, {}, Buffer)
    .then((r) => ({ appels: appels, sortie: r }))
    .catch((e) => ({ appels: appels, leve: e.message }));
}

(async () => {

console.log('\n1. ⚠️ LE DÉFAUT — l’URL signée doit être appelée, pas le littéral');
{
  const r = await extraire({ file_type: 'md', file_url: SIGNEE,
    b2_file_key: 'rag/WXCE7EBS/sc/src_1/essai.md' });
  const urls = r.appels.map((a) => a.url);
  ok('un appel a bien eu lieu', urls.length >= 1, `levé : ${r.leve}`);
  egal('⚠️ c’est l’URL SIGNÉE qui est appelée', urls[0], SIGNEE);
  ok('⚠️ et PAS le bucket codé en dur',
     !urls.some((u) => /f005\.backblazeb2\.com/.test(String(u))), `urls = ${JSON.stringify(urls)}`);
  // ⚠️ `b2_file_key` est présent DANS LE MÊME corps : c'est le cas réel mesuré,
  // et c'est lui qui faisait gagner le littéral par l'ordre des `if`.
}

console.log('\n2. ⚠️ LE REPLI CODÉ EN DUR A DISPARU DU NŒUD');
{
  const c = noeud('Extract Content').parameters.jsCode;
  // ⚠️ On ne scanne que les LIGNES DE CODE : le littéral reste VOLONTAIREMENT
  // dans un commentaire, pour expliquer pourquoi il a été retiré. Un scan global
  // tomberait sur sa propre documentation — c'est la troisième fois aujourd'hui
  // que ce piège se referme (après `openaiApiKey` et `service_token`), et la
  // leçon est d'écrire ces contrôles sur le code dès le départ.
  const codeSeul = c.split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
  ok('plus aucune URL de bucket littérale DANS LE CODE',
     !/f005\.backblazeb2\.com/.test(codeSeul),
     codeSeul.split('\n').filter((l) => /f005/.test(l)).join(' | '));
  ok('le nœud lit bien ctx.file_url', /ctx\.file_url/.test(codeSeul));
  ok('et la priorité est explicite', /if \(fileUrlSignee\)/.test(codeSeul));
}

console.log('\n3. ⚠️⚠️ LE COUPLAGE — Validate Payload doit TRANSMETTRE file_url');
{
  // `Extract Content` lit `$('Prepare Callback Start').item.json.context`, donc la
  // sortie de `Validate Payload`. Sans ce passage, `ctx.file_url` est undefined et
  // le correctif d'Extract Content ne sert à rien.
  const vi = await valider(CORPS({ file_url: SIGNEE,
    b2_file_key: 'rag/WXCE7EBS/sc/src_1/essai.md' }));
  ok('la charge est valide', vi.valid === true, JSON.stringify(vi.errors));
  egal('⚠️ file_url est transmis au contexte', vi.file_url, SIGNEE);
}

console.log('\n4. ⚠️ `b2_file_key` SEUL N’EST PLUS UNE SOURCE — refus NOMMÉ');
{
  // Le bucket est privé : une clé sans URL signée est inutilisable. Un refus
  // nommé vaut mieux qu'un 404 qui se lit comme un fichier manquant.
  const vi = await valider(CORPS({ b2_file_key: 'rag/WXCE7EBS/sc/src_1/essai.md' }));
  ok('REFUSÉ', vi.valid === false, `valid=${vi.valid}`);
  ok('et le refus nomme file_url',
     (vi.errors || []).some((e) => /file_url/.test(e)), JSON.stringify(vi.errors));
  // Et au niveau du nœud d'extraction aussi, en ceinture.
  const r = await extraire({ file_type: 'md',
    b2_file_key: 'rag/WXCE7EBS/sc/src_1/essai.md' });
  ok('Extract Content lève un message explicite', !!r.leve, `sortie = ${JSON.stringify(r.sortie)}`);
  ok('et ce message nomme ce qui manque',
     /file_url|url/.test(String(r.leve)), `levé : ${r.leve}`);
  egal('aucun appel réseau tenté', r.appels.map((a) => a.url), []);
}

console.log('\n5. ⚠️ LA SIGNATURE EST DANS L’URL — aucun en-tête d’autorisation');
{
  // Ajouter un `Authorization` ferait échouer la signature AWS. L'absence
  // d'en-tête est un contrat, pas un oubli.
  const r = await extraire({ file_type: 'md', file_url: SIGNEE });
  const a = r.appels[0] || {};
  const h = a.headers || {};
  egal('aucun en-tête Authorization', Object.keys(h).filter(
    (k) => /^authorization$/i.test(k)), []);
  ok('les paramètres de signature survivent intacts dans l’URL',
     /X-Amz-Signature=/.test(String(a.url)) && /X-Amz-Expires=/.test(String(a.url)),
     `url = ${a.url}`);
}

console.log('\n6. NON-RÉGRESSION — une source de type LIEN marche toujours');
{
  const LIEN = 'https://exemple.test/doc.md';
  const vi = await valider(CORPS({ url: LIEN }));
  ok('url seule : charge valide', vi.valid === true, JSON.stringify(vi.errors));
  const r = await extraire({ file_type: 'md', url: LIEN });
  egal('et c’est bien ce lien qui est appelé', (r.appels[0] || {}).url, LIEN);
  // Et `file_url` prime sur `url` quand les deux sont là.
  const r2 = await extraire({ file_type: 'md', url: LIEN, file_url: SIGNEE });
  egal('file_url prime sur url', (r2.appels[0] || {}).url, SIGNEE);
}

console.log('\n7. NON-RÉGRESSION — les autres types reçoivent la même URL');
{
  // pdf/office/audio passent par des webhooks MCP avec `file_url`/`video_url` :
  // ils doivent recevoir l'URL SIGNÉE, pas le littéral.
  const c = noeud('Extract Content').parameters.jsCode;
  for (const motif of ['office-extractor', 'pdf-ocr', 'video-transcription'])
    ok(`le chemin « ${motif} » existe toujours`, c.indexOf(motif) !== -1);
  ok('et tous passent par la variable fileUrl unique',
     (c.match(/file_url: fileUrl|video_url: fileUrl|data: fileUrl/g) || []).length >= 3);
}

console.log(`\n${reussis} contrôles réussis, ${echoues} échoués`);
process.exit(echoues === 0 ? 0 : 1);

})();
