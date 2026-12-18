#!/usr/bin/env node
/**
 * `RAG - Ingest` EXIGEAIT UNE CLÉ QU'IL NE LIT NULLE PART.
 *
 *     node scripts/test/test_rag_exigence_openai_obsolete.js
 *
 * LE DÉFAUT
 *
 *     if (!openaiApiKey) errors.push('openai_api_key requis (BYOT embeddings)');
 *
 * Mesuré sur le workflow EN BASE : la chaîne `openai_api_key` / `openaiApiKey`
 * n'apparaît que dans `Validate Payload`, et NULLE PART ailleurs dans les 27
 * nœuds. On refuse une ingestion faute d'une clé qu'on ne transmet à personne.
 *
 * ⚠️ POURQUOI ELLE EST OBSOLÈTE, daté par git :
 *
 *     « openai_api_key requis »  → 3ef3ddb8  (sortir require/process.env du sandbox)
 *     « embedding_provider requis » → 49c2e95a (= le commit #223)
 *
 * `3ef3ddb8` est ANTÉRIEUR à #223. À l'époque, n8n vectorisait lui-même et avait
 * réellement besoin d'une clé OpenAI. #223 a déplacé l'indexation chez MCP : les
 * embeddings se font désormais avec `embedding_api_key`, que `Préparer Tranches`
 * transmet effectivement. Le message « BYOT embeddings » décrit un travail que ce
 * workflow ne fait plus.
 *
 * L'IMPACT, MESURÉ EN SERVICE le 2026-11-30 — c'était l'un des DEUX derniers
 * obstacles à l'ingestion RAG de staging. Exécution 1354592, e2e d'api :
 *
 *     erreurs de charge = ['service_token requis (BYOT, relayé en Authorization: Bearer)',
 *                          'openai_api_key requis (BYOT embeddings)']
 *
 * et le corps portait bien `openai_api_key: null` — la clé traverse toute la
 * chaîne chat.api → MCP → n8n avec une valeur nulle, et c'est NOTRE validation
 * qui la refuse. L'autre obstacle (`service_token`) est chez MCP.
 *
 * ⚠️ ON ARRÊTE AUSSI DE LA RECOPIER DANS LA SORTIE. `Validate Payload` plaçait
 * `openai_api_key` dans son propre retour, ce qui en fait une SECONDE copie dans
 * les données d'exécution — lisibles par `GET /executions/{id}?includeData=true`.
 * Le corps du webhook en garde une, qu'on ne peut pas empêcher ; celle-là, si.
 * C'est le même raisonnement que pour `qdrant_target` : un champ de forme
 * « credential » que personne ne lit n'a rien à faire dans un journal.
 *
 * ⚠️ CE QUE CETTE SUITE PROTÈGE EN PRIORITÉ (blocs 2 à 5) : les DOUZE autres
 * exigences. Retirer la mauvaise est facile ; en retirer une de trop ferait
 * partir des documents dans le mauvais espace vectoriel, ce qui ne se voit qu'à
 * l'usage — la recherche ne rend rien, sans qu'aucune erreur n'ait été levée.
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

/** Rejoue `Validate Payload` EXTRAIT du JSON, derrière `Verify HMAC`. */
function valider(body) {
  const n = noeud('Validate Payload');
  if (!n) return { _absent: true };
  const item = { json: { body: body, headers: {}, params: {}, query: {} } };
  const faux = { first: () => item, all: () => [item], item: item };
  const f = new Function('$input', '$', '$env',
    'return (async () => {\n' + n.parameters.jsCode + '\n})();');
  return f.call({}, faux, (autre) => {
    if (autre !== 'Verify HMAC') throw new Error(`nœud « ${autre} » non fourni`);
    return faux;
  }, {}).then((r) => (Array.isArray(r) ? (r[0].json || r[0]) : (r.json || r)));
}

/** Une charge COMPLÈTE au contrat d'aujourd'hui, openai_api_key exclue. */
const COMPLET = () => ({
  source_id: 'src_essai', tenant_id: 'WXCE7EBS', scope_id: 'scope_essai',
  active: true, file_type: 'md', url: 'https://exemple.test/x.md',
  // ⚠️ Hôte conforme à la liste blanche posée par le contrôle d'hôte des rappels
  // (azy.daily#757) : sans ça, `Validate Payload` refuserait pour une AUTRE
  // raison et cette suite ne mesurerait plus ce qu'elle annonce.
  callback_urls: {
    progress: 'https://apistaging.azy.solutions/api/n8n/rag-sources/src_essai/progress',
    complete: 'https://apistaging.azy.solutions/api/n8n/rag-sources/src_essai/complete',
    error: 'https://apistaging.azy.solutions/api/n8n/rag-sources/src_essai/error',
  },
  mcp_api_url: 'http://llm.local:8002',
  embedding_provider: 'openai', embedding_model: 'text-embedding-3-small',
  embedding_dims: 1536, embedding_api_key: 'cle-embedding',
});
const sans = (cle) => { const b = COMPLET(); delete b[cle]; return b; };
const err = (vi, motif) => (vi.errors || []).filter((e) => motif.test(e));

(async () => {

console.log('\n1. ⚠️ LE DÉFAUT — une charge complète SANS openai_api_key doit passer');
{
  // Le cas mesuré en service (exécution 1354592) : la clé arrive à null, et
  // c'est notre validation qui refuse.
  const vi = await valider(COMPLET());
  ok('la charge est VALIDE', vi.valid === true,
     `errors = ${JSON.stringify(vi.errors)}`);
  egal('aucune erreur ne parle d’openai', err(vi, /openai/i), []);

  // Et explicitement avec la valeur nulle telle qu'elle arrive réellement.
  const nul = Object.assign(COMPLET(), { openai_api_key: null });
  ok('openai_api_key: null est accepté', (await valider(nul)).valid === true);
  const vide = Object.assign(COMPLET(), { openai_api_key: '' });
  ok('openai_api_key: "" est accepté', (await valider(vide)).valid === true);
}

console.log('\n2. ⚠️ NON-RÉGRESSION — les DOUZE autres exigences refusent toujours');
{
  // Retirer une exigence de trop enverrait les documents dans le mauvais espace
  // vectoriel, invisible au retrieval et sans erreur. Ce bloc vaut plus que le 1.
  const CAS = [
    ['source_id', /source_id/], ['tenant_id', /tenant_id/],
    ['scope_id', /scope_id/], ['file_type', /file_type/],
    ['active', /active/], ['callback_urls', /callback_urls/],
    ['mcp_api_url', /mcp_api_url/],
    // ⚠️ `service_token` NE FIGURE PLUS ICI : depuis la décision du 2026-11-30,
    // le jeton vers MCP est lu dans l'environnement n8n et n'est plus attendu
    // dans le corps. Voir test_rag_jeton_mcp_environnement.js.
    ['embedding_provider', /embedding_provider/],
    ['embedding_model', /embedding_model/],
    ['embedding_dims', /embedding_dims/],
    // ⚠️ `embedding_api_key` NE FIGURE PLUS ICI, pour la même raison et de la même
    // façon que `service_token` ci-dessus : étape 1 de azy.daily#764. La clé
    // système se recopiait dans la sortie de huit nœuds — 202 occurrences sur les
    // 14 exécutions du 30/11, une seule empreinte — et les données d'exécution
    // sont en clair. `Envoyer Chunks (MCP)` la lit désormais dans le corps du
    // webhook par une expression, qui n'atterrit dans ces données que sur échec.
    //
    // ⚠️ L'EXIGENCE DEVAIT PARTIR AVANT que chat.api cesse d'envoyer la clé
    // (étape 3) : laissée ici, elle aurait transformé la fuite en 400 sur TOUTE
    // l'ingestion. Les trois champs au-dessus restent exigés — eux décident de
    // l'espace vectoriel, et un document mal rangé est invisible au retrieval
    // sans la moindre erreur. Voir test_rag_cle_embedding_ne_se_propage_plus.js.
  ];
  for (const [cle, motif] of CAS) {
    const vi = await valider(sans(cle));
    ok(`sans ${cle} : REFUSÉ`, vi.valid === false, `errors = ${JSON.stringify(vi.errors)}`);
    ok(`sans ${cle} : le refus le nomme`, err(vi, motif).length >= 1,
       `errors = ${JSON.stringify(vi.errors)}`);
  }
}

console.log('\n3. ⚠️ `active: false` RESTE UNE VALEUR VALIDE, pas une absence');
{
  // Le test est contre undefined/null : un `false` légitime ne doit pas être
  // confondu avec un champ manquant.
  const vi = await valider(Object.assign(COMPLET(), { active: false }));
  ok('active: false est accepté', vi.valid === true, JSON.stringify(vi.errors));
  const vi2 = await valider(Object.assign(COMPLET(), { active: null }));
  ok('active: null est refusé', vi2.valid === false);
}

console.log('\n4. LA SOURCE DU FICHIER — b2_file_key OU url, pas les deux exigées');
{
  // ⚠️ CONTRÔLE INVERSÉ (chat.api#3479, 2026-11-30). `b2_file_key` seule NE
  // SUFFIT PLUS : le bucket est privé, il diffère par environnement, et l'objet
  // vit sous `<tenant>/<b2_file_key>`. Il faut une URL signée `file_url`, ou un
  // lien `url`. Voir test_rag_file_url_signee.js.
  const b1 = COMPLET(); delete b1.url; b1.b2_file_key = 'tenant/rag/x.md';
  const vi1 = await valider(b1);
  ok('b2_file_key seule NE suffit plus', vi1.valid === false,
     `errors = ${JSON.stringify(vi1.errors)}`);
  ok('et le refus nomme file_url',
     (vi1.errors || []).some((e) => /file_url/.test(e)),
     `errors = ${JSON.stringify(vi1.errors)}`);
  // Une URL signée, elle, suffit.
  const b1b = COMPLET(); delete b1b.url;
  b1b.file_url = 'https://s3.test/bucket/obj?X-Amz-Signature=x';
  ok('file_url seule suffit', (await valider(b1b)).valid === true);
  const b2 = COMPLET();   // url seule
  ok('url seule suffit', (await valider(b2)).valid === true);
  const b3 = COMPLET(); delete b3.url;
  const vi = await valider(b3);
  ok('aucune des deux : refusé', vi.valid === false);
  ok('et le refus nomme les deux', err(vi, /b2_file_key|url/).length >= 1,
     JSON.stringify(vi.errors));
}

console.log('\n5. LES EXIGENCES CONDITIONNELLES NE DEVIENNENT PAS INCONDITIONNELLES');
{
  // assemblyai n'est exigé que pour file_type meeting ; mistral jamais.
  ok('mistral_api_key reste optionnelle', (await valider(COMPLET())).valid === true);
  const reunion = Object.assign(COMPLET(), { file_type: 'meeting' });
  const vi = await valider(reunion);
  ok('file_type meeting : refusé', vi.valid === false, JSON.stringify(vi.errors));
  // 🔴 Depuis la branche B (#630, arbitrage du 14/12), `meeting` n'exige PLUS
  // `assemblyai_api_key` : aucune clé de fournisseur ne transite par la charge
  // utile, donc la réclamer revenait à exiger une clé qui ne viendrait jamais.
  // L'intention de ce bloc — « une exigence conditionnelle ne devient pas
  // inconditionnelle » — tient toujours, mais s'énonce à l'envers : le refus
  // porte sur le TYPE et ne doit nommer AUCUNE clé.
  ok('le refus nomme le type, pas une clé', err(vi, /non pris en charge/).length === 1,
     JSON.stringify(vi.errors));
  ok('⚠️ et ne nomme plus assemblyai', err(vi, /assemblyai/i).length === 0,
     JSON.stringify(vi.errors));
  const ok2 = Object.assign(reunion, { assemblyai_api_key: 'cle-aai' });
  ok('fournir la clé ne débloque pas le type', (await valider(ok2)).valid === false);
}

console.log('\n6. ⚠️ LA CLÉ INUTILISÉE N’EST PLUS RECOPIÉE DANS LA SORTIE');
{
  // Une seconde copie dans les données d'exécution, pour un champ que personne
  // ne lit. Même raisonnement que pour `qdrant_target`.
  const vi = await valider(Object.assign(COMPLET(), { openai_api_key: 'sk-ne-doit-pas-ressortir' }));
  ok('la sortie ne porte plus openai_api_key',
     !('openai_api_key' in vi), `clés = ${JSON.stringify(Object.keys(vi))}`);
  ok('et la valeur n’apparaît nulle part dans la sortie',
     JSON.stringify(vi).indexOf('sk-ne-doit-pas-ressortir') === -1);
  // Les clés RÉELLEMENT utilisées en aval doivent, elles, rester transmises.
  const avec = await valider(Object.assign(COMPLET(), {
    mistral_api_key: 'm', assemblyai_api_key: 'a', b2_bucket_url: 'https://b2.test' }));
  for (const c of ['mistral_api_key', 'assemblyai_api_key', 'b2_bucket_url'])
    ok(`${c} est toujours transmise (lue par Extract Content)`, c in avec,
       `clés = ${JSON.stringify(Object.keys(avec))}`);
  // ⚠️ CE CONTRÔLE A ÉTÉ RETOURNÉ (azy.daily#764, étape 1). Il exigeait
  // `embedding.api_key` dans la sortie, au motif que `Préparer Tranches` le lit.
  // C'était vrai, et c'était justement le vecteur de propagation : la clé partait
  // dans le contexte que tous les nœuds en aval réémettent. `Préparer Tranches`
  // ne la met plus dans la charge ; `Envoyer Chunks (MCP)` l'injecte au dernier
  // moment depuis le corps du webhook.
  //
  // L'invariant utile n'est donc plus « la clé est transmise » mais « l'embedder
  // est transmis SANS la clé » — les trois champs qui décident de l'espace
  // vectoriel d'un côté, le secret de l'autre.
  ok('l’embedder est toujours transmis (lu par Préparer Tranches)',
     !!(avec.embedding && avec.embedding.provider && avec.embedding.model
        && avec.embedding.dims), `embedding = ${JSON.stringify(avec.embedding)}`);
  ok('⚠️ mais SANS la clé — elle ne doit plus voyager dans le contexte',
     !(avec.embedding || {}).api_key, `embedding = ${JSON.stringify(avec.embedding)}`);
}

console.log('\n7. AUCUN AUTRE NŒUD NE LIT openai_api_key — la preuve, pas l’hypothèse');
{
  // Si un jour quelqu'un la rebranche, ce contrôle tombe et le retrait de
  // l'exigence devra être rediscuté.
  const porteurs = WF.nodes.filter((n) => n.name !== 'Validate Payload'
    && /openai_api_key|openaiApiKey/.test(JSON.stringify(n.parameters || {})));
  egal('aucun nœud hors Validate Payload ne la mentionne',
       porteurs.map((n) => n.name), []);
}

console.log(`\n${reussis} contrôles réussis, ${echoues} échoués`);
process.exit(echoues === 0 ? 0 : 1);

})();
