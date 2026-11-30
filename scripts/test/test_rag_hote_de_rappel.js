#!/usr/bin/env node
/**
 * NOS RAPPELS PARTENT VERS L'HÔTE QUE L'APPELANT DÉSIGNE.
 *
 *     node scripts/test/test_rag_hote_de_rappel.js
 *
 * LE DÉFAUT, ET POURQUOI IL DEVIENT GRAVE MAINTENANT
 *
 * `callback_urls` vient du payload. Avant correctif, `Validate Payload` n'en
 * contrôlait que la PRÉSENCE — ni le schéma, ni l'hôte, ni le chemin. Tant que
 * nos rappels n'étaient pas authentifiés, ça ne coûtait qu'un POST sortant.
 *
 * Mais chat.api refuse nos rappels faute d'authentification (mesuré le
 * 2026-11-30, exécution 1354592 : `{"detail": "Token CSRF manquant"}`), et le
 * correctif retenu est un credential n8n portant `X-Service-Token`. Un credential
 * s'attache à la requête que le NŒUD émet, donc à l'URL du payload.
 *
 *     ⇒ Sans ce contrôle, un appelant qui connaît le secret HMAC pose
 *       `callback_urls.error = https://chez-moi.example/collecte` et nous lui
 *       livrons le jeton de service de chat.api.
 *
 * Ce n'est pas une fuite passive comme `qdrant_target` : c'est une ESCALADE. La
 * connaissance du secret HMAC devient un jeton de service, sans même avoir à
 * lire notre historique d'exécution. Et ce secret a déjà glissé une fois ce
 * jour-là.
 *
 * LES CONDITIONS, POSÉES PAR api (azy.daily#757) ET REPRISES TELLES QUELLES
 *
 *  (a) comparaison EXACTE du schéma et de l'hôte. Pas de `startsWith` :
 *      `https://apistaging.azy.solutions.evil.example` doit être REFUSÉ — c'est
 *      le piège classique, et le bloc 2 est là pour ça. Port et identifiants
 *      (`user@`) refusés aussi : `https://hote-permis@evil.example/` enverrait
 *      la requête chez `evil.example`.
 *  (b) chemin attendu `/api/n8n/rag-sources/<source_id>/<progress|complete|error>`,
 *      avec le `source_id` IDENTIQUE à celui du corps. Sinon un appelant pourrait
 *      faire marquer la source d'un autre.
 *  (c) aucune redirection suivie : sinon l'en-tête, donc le jeton, suit le 302.
 *      Mesuré : les cinq nœuds HTTP du workflow suivaient les redirections par
 *      défaut. Bloc 6.
 *
 * ⚠️ DEUX COPIES DU CONTRÔLE, ET C'EST ASSUMÉ. Le sandbox n8n interdit
 * `require`, donc aucune fonction partagée n'est possible. `Validate Payload`
 * couvre `progress`, `complete` et `error` — les trois préparateurs lisent son
 * `ctx.callback_urls`, vérifié. `Prepare Callback Refus` a besoin de sa propre
 * copie : il tourne précisément quand `Validate Payload` a ÉCHOUÉ, donc il lit le
 * corps brut. Les deux copies sont testées séparément (blocs 1 et 5), pour qu'une
 * divergence entre elles fasse échouer la suite.
 *
 * ⚠️ UNE LISTE NON POSÉE DOIT ÊTRE BRUYANTE, PAS PERMISSIVE NI MUETTE (bloc 7).
 * `RAG_CALLBACK_HOSTS` absent ⇒ refus nommé. Une liste vide qui laisserait tout
 * passer serait un garde-fou décoratif ; un refus silencieux ferait croire à une
 * panne de chat.api.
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

const HOTES = 'apistaging.azy.solutions,api.azy.solutions';
const SID = 'src_essai';
const u = (hote, role, sid) =>
  `https://${hote}/api/n8n/rag-sources/${sid || SID}/${role}`;

const COMPLET = (cb) => ({
  source_id: SID, tenant_id: 'WXCE7EBS', scope_id: 'scope_essai',
  active: true, file_type: 'md', url: 'https://exemple.test/x.md',
  callback_urls: cb || {
    progress: u('apistaging.azy.solutions', 'progress'),
    complete: u('apistaging.azy.solutions', 'complete'),
    error: u('apistaging.azy.solutions', 'error'),
  },
  mcp_api_url: 'http://llm.local:8002', service_token: 'jeton-mcp',
  embedding_provider: 'openai', embedding_model: 'text-embedding-3-small',
  embedding_dims: 1536, embedding_api_key: 'cle-embedding',
});

function rejouer(nom, json, env, amont) {
  const n = noeud(nom);
  if (!n) return Promise.resolve({ _absent: nom });
  const item = { json: json };
  const faux = { first: () => item, all: () => [item], item: item };
  const f = new Function('$input', '$', '$env',
    'return (async () => {\n' + n.parameters.jsCode + '\n})();');
  return f.call({}, faux, (autre) => {
    const src = (amont || {})[autre];
    if (src === undefined) throw new Error(`nœud « ${autre} » non fourni`);
    const it = { json: src };
    return { first: () => it, all: () => [it], item: it };
  }, env || {}).then((r) => {
    if (Array.isArray(r)) return r.length === 0 ? { _aucunItem: true } : (r[0].json || r[0]);
    return r.json || r;
  });
}

const valider = (body, env) => rejouer('Validate Payload',
  { body: body, headers: {}, params: {}, query: {} },
  env === undefined ? { RAG_CALLBACK_HOSTS: HOTES } : env,
  { 'Verify HMAC': { body: body, headers: {} } });

const refus = (body, errors, env) => rejouer('Prepare Callback Refus',
  { valid: false, errors: errors || ['charge invalide'], source_id: body.source_id },
  env === undefined ? { RAG_CALLBACK_HOSTS: HOTES } : env,
  { 'Verify HMAC': { body: body, headers: {} } });

const err = (vi, motif) => (vi.errors || []).filter((e) => motif.test(e));

(async () => {

console.log('\n1. ⚠️ LE DÉFAUT — un hôte hors liste doit être REFUSÉ');
{
  const pirate = COMPLET({
    progress: u('apistaging.azy.solutions', 'progress'),
    complete: u('apistaging.azy.solutions', 'complete'),
    error: 'https://chez-moi.example/collecte',
  });
  const vi = await valider(pirate);
  ok('Validate Payload refuse', vi.valid === false, JSON.stringify(vi.errors));
  ok('et le refus nomme le rappel fautif',
     err(vi, /callback|rappel|h[oô]te/i).length >= 1, JSON.stringify(vi.errors));

  // ⚠️ La seconde copie : c'est elle qui garde la branche de refus.
  const r = await refus(pirate);
  ok('⚠️ Prepare Callback Refus n’émet RIEN vers l’hôte pirate',
     r._aucunItem === true, `a rendu ${JSON.stringify(r)}`);
}

console.log('\n2. ⚠️ COMPARAISON EXACTE — le piège du suffixe');
{
  const CAS = [
    ['apistaging.azy.solutions.evil.example', false, 'suffixe ajouté'],
    ['evil-apistaging.azy.solutions', false, 'préfixe ajouté'],
    ['apistaging.azy.solutions', true, 'exact, 1er de la liste'],
    ['api.azy.solutions', true, 'exact, 2e de la liste'],
    ['azy.solutions', false, 'domaine parent'],
    ['APISTAGING.AZY.SOLUTIONS', true, 'casse différente (les hôtes sont insensibles)'],
    ['apistaging.azy.solutions:8443', false, 'port explicite'],
    ['hote@apistaging.azy.solutions', false, 'identifiants devant l’hôte'],
    ['apistaging.azy.solutions@evil.example', false, 'l’hôte permis sert d’identifiant'],
  ];
  for (const [hote, attendu, pourquoi] of CAS) {
    const b = COMPLET({
      progress: u(hote, 'progress'), complete: u(hote, 'complete'), error: u(hote, 'error'),
    });
    const vi = await valider(b);
    ok(`${attendu ? 'accepté' : 'REFUSÉ'} — ${pourquoi} (${hote})`,
       vi.valid === attendu, `valid=${vi.valid} errors=${JSON.stringify(vi.errors)}`);
  }
}

console.log('\n3. LE SCHÉMA — https seulement');
{
  for (const [sch, attendu] of [['http', false], ['https', true]]) {
    const b = COMPLET({
      progress: `${sch}://apistaging.azy.solutions/api/n8n/rag-sources/${SID}/progress`,
      complete: `${sch}://apistaging.azy.solutions/api/n8n/rag-sources/${SID}/complete`,
      error: `${sch}://apistaging.azy.solutions/api/n8n/rag-sources/${SID}/error`,
    });
    ok(`${sch}:// ${attendu ? 'accepté' : 'REFUSÉ'}`,
       (await valider(b)).valid === attendu);
  }
}

console.log('\n4. LE CHEMIN — et le source_id doit être CELUI DU CORPS');
{
  const base = 'https://apistaging.azy.solutions';
  const CAS = [
    [`${base}/api/n8n/rag-sources/${SID}/error`, true, 'chemin attendu'],
    [`${base}/api/n8n/rag-sources/src_AUTRE/error`, false, 'source_id d’une AUTRE source'],
    [`${base}/api/admin/service-tokens`, false, 'une autre route de chat.api'],
    [`${base}/api/n8n/rag-sources/${SID}/indexed`, false, 'rôle inconnu'],
    [`${base}/api/n8n/rag-sources/${SID}/error?x=1`, false, 'paramètre de requête'],
    [`${base}/api/n8n/rag-sources/${SID}/error#f`, false, 'fragment'],
    [`${base}/../api/n8n/rag-sources/${SID}/error`, false, 'remontée de chemin'],
  ];
  for (const [url, attendu, pourquoi] of CAS) {
    const b = COMPLET({
      progress: u('apistaging.azy.solutions', 'progress'),
      complete: u('apistaging.azy.solutions', 'complete'),
      error: url,
    });
    ok(`${attendu ? 'accepté' : 'REFUSÉ'} — ${pourquoi}`,
       (await valider(b)).valid === attendu,
       `errors = ${JSON.stringify((await valider(b)).errors)}`);
  }
}

console.log('\n5. LES TROIS RAPPELS SONT CONTRÔLÉS ENSEMBLE, pas seulement `error`');
{
  // Les trois porteront le credential. Contrôler le seul `error` laisserait
  // deux portes ouvertes.
  for (const role of ['progress', 'complete', 'error']) {
    const cb = {
      progress: u('apistaging.azy.solutions', 'progress'),
      complete: u('apistaging.azy.solutions', 'complete'),
      error: u('apistaging.azy.solutions', 'error'),
    };
    cb[role] = 'https://chez-moi.example/collecte';
    const vi = await valider(COMPLET(cb));
    ok(`${role} hors liste : REFUSÉ`, vi.valid === false,
       `valid=${vi.valid} errors=${JSON.stringify(vi.errors)}`);
  }
}

console.log('\n6. ⚠️ AUCUNE REDIRECTION SUIVIE — sinon le jeton suit le 302');
{
  // Mesuré avant correctif : les cinq nœuds HTTP suivaient les redirections.
  for (const nom of ['Callback Progress (10%)', 'Callback Complete',
                     'Callback Error', 'Callback Refus']) {
    const n = noeud(nom);
    const o = (n && n.parameters.options) || {};
    const red = (o.redirect || {}).redirect || {};
    ok(`${nom} : redirections désactivées`, red.followRedirects === false,
       `options.redirect = ${JSON.stringify(o.redirect)}`);
  }
}

console.log('\n7. ⚠️ UNE LISTE NON POSÉE EST BRUYANTE, pas permissive ni muette');
{
  const b = COMPLET();
  for (const [env, libelle] of [[{}, 'variable absente'],
                                [{ RAG_CALLBACK_HOSTS: '' }, 'variable vide'],
                                [{ RAG_CALLBACK_HOSTS: '   ' }, 'variable blanche']]) {
    const vi = await valider(b, env);
    ok(`${libelle} : REFUSÉ (pas de passage en force)`, vi.valid === false,
       `valid=${vi.valid} errors=${JSON.stringify(vi.errors)}`);
    ok(`${libelle} : le refus NOMME la configuration manquante`,
       err(vi, /RAG_CALLBACK_HOSTS/).length >= 1, JSON.stringify(vi.errors));
  }
  const r = await refus(b, ['charge invalide'], {});
  ok('et la branche de refus n’émet rien non plus', r._aucunItem === true,
     JSON.stringify(r));
}

console.log('\n8. ⚠️ NON-RÉGRESSION — une charge légitime passe toujours');
{
  const vi = await valider(COMPLET());
  ok('charge légitime : VALIDE', vi.valid === true, JSON.stringify(vi.errors));
  egal('les callback_urls sont transmises intactes',
       vi.callback_urls, COMPLET().callback_urls);
  // Et la branche de refus émet bien, elle, quand l'hôte est bon.
  const r = await refus(COMPLET(), ['service_token requis']);
  ok('branche de refus : émet vers un hôte permis', r._aucunItem !== true
     && typeof r.url === 'string', JSON.stringify(r));
  if (r.url) ok('vers l’URL error du payload', r.url === COMPLET().callback_urls.error,
                `url = ${r.url}`);
}

console.log(`\n${reussis} contrôles réussis, ${echoues} échoués`);
process.exit(echoues === 0 ? 0 : 1);

})();
