#!/usr/bin/env node
/**
 * NOS RAPPELS VERS chat.api PARTAIENT SANS AUCUNE AUTHENTIFICATION.
 *
 *     node scripts/test/test_rag_rappels_authentifies.js
 *
 * LE DÉFAUT, MESURÉ EN SERVICE (exécution 1354592, 2026-11-30T11:13:26Z)
 *
 *     POST https://apistaging.azy.solutions/api/n8n/rag-sources/src_484…/error
 *     ⇒ {"detail": "Token CSRF manquant"}
 *
 * Le rappel partait, atteignait la route, et se faisait refuser. Le passage de
 * la source à `error` observé par api venait du filet de mcp (azy.mcp#906), pas
 * de nous.
 *
 * ⚠️ ET CE N'ÉTAIT PAS UN NŒUD, C'ÉTAIT LES QUATRE. Relevé avant correctif :
 *
 *     Callback Progress (10%)   en-têtes [Content-Type, X-Tenant-ID]
 *     Callback Complete         en-têtes [Content-Type, X-Tenant-ID]
 *     Callback Error            en-têtes [Content-Type, X-Tenant-ID]
 *     Callback Refus            en-têtes [Content-Type, X-Tenant-ID]
 *
 * Donc `progress`, `complete` et `error` étaient refusés de la même façon depuis
 * toujours — et aucune exécution ne prouve le contraire, puisque aucune
 * ingestion n'est jamais allée jusqu'à `complete`.
 *
 * ⚠️⚠️ LA CONSÉQUENCE LA PLUS GRAVE N'EST PAS L'ERREUR, C'EST LA RÉUSSITE :
 * `Callback Complete` portant les mêmes en-têtes, une ingestion COMPLÈTE laissait
 * la source en `pending`. L'ingestion RAG ne pouvait pas aboutir, quoi qu'on
 * corrige ailleurs.
 *
 * POURQUOI PERSONNE NE L'A VU PENDANT DES MOIS
 *
 * Les quatre nœuds portent `neverError: true` et AUCUN ne portait
 * `fullResponse`. Sans `fullResponse`, n8n ne rend pas le `statusCode` : un 403
 * était indétectable, et `neverError` empêchait toute alerte. Le rappel
 * « réussissait » toujours. Un garde-fou qui se lit comme une protection et qui
 * masque l'échec — la même famille que `onError` masquant le statut HTTP (#442).
 *
 * `neverError` est VOLONTAIRE et on le GARDE (bloc 3) : un chat.api en panne ne
 * doit pas faire échouer notre branche d'erreur. Ce qui manquait, c'est de
 * pouvoir LIRE le refus.
 *
 * ⚠️ RIEN À CRÉER : TOUT EXISTAIT DÉJÀ DANS LE PARC. api prescrivait de créer un
 * jeton de service et de monter un credential. Mesuré avant d'écrire une ligne :
 *
 *     X-Service-Token        en-tête déjà utilisé par 5 workflows — Credits_Debit,
 *                            Credits_Refund, DISCORD - DM Resolve,
 *                            GUILD - Credits Exhausted, GUILD - Member Leave
 *     BACKEND_SERVICE_TOKEN  variable déjà posée, qui l'alimente
 *     BACKEND_API_URL        désigne déjà chat.api, et ne sert QUE des routes
 *                            /api/n8n/… — la famille de nos rappels
 *
 * On reprend donc le motif en service, on n'en invente pas un.
 *
 * ⚠️ LE JETON EST LU DIRECTEMENT DANS L'EN-TÊTE, PAS RECOPIÉ DANS UN NŒUD CODE
 * (bloc 4), et c'est un choix de conception. La sortie json d'un nœud Code est
 * TOUJOURS enregistrée dans les données d'exécution, lisibles par
 * `GET /executions/{id}?includeData=true`. Une expression d'en-tête, elle, n'y
 * atterrit que si le nœud ÉCHOUE. Faire passer le jeton par
 * `Prepare Callback *` aurait garanti une copie en clair à chaque exécution.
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

/** Les quatre rappels vers chat.api. `Envoyer Chunks (MCP)` n'en est PAS un. */
const RAPPELS = ['Callback Progress (10%)', 'Callback Complete',
                 'Callback Error', 'Callback Refus'];
const enTetes = (n) => ((n.parameters.headerParameters || {}).parameters || []);
const entete = (n, nom) => enTetes(n).find((h) => h.name === nom);
const reponse = (n) => (((n.parameters.options || {}).response || {}).response || {});

console.log('\n1. ⚠️ LE DÉFAUT — les quatre rappels doivent s’authentifier');
{
  for (const nom of RAPPELS) {
    const n = noeud(nom);
    ok(`${nom} : le nœud existe`, !!n);
    if (!n) continue;
    const h = entete(n, 'X-Service-Token');
    ok(`${nom} : porte X-Service-Token`, !!h,
       `en-têtes = ${JSON.stringify(enTetes(n).map((x) => x.name))}`);
  }
}

console.log('\n2. LE JETON VIENT DE L’ENVIRONNEMENT, il n’est pas écrit en dur');
{
  for (const nom of RAPPELS) {
    const n = noeud(nom);
    if (!n) continue;
    const h = entete(n, 'X-Service-Token');
    const v = String((h || {}).value || '');
    ok(`${nom} : lit $env.BACKEND_SERVICE_TOKEN`,
       v.indexOf('$env.BACKEND_SERVICE_TOKEN') !== -1, `value = ${v}`);
    // ⚠️ Un jeton en dur dans le JSON du workflow serait commité dans git.
    ok(`${nom} : aucune valeur littérale`, v.startsWith('='), `value = ${v}`);
    ok(`${nom} : pas de jeton en clair dans le fichier`,
       !/[A-Za-z0-9_\-]{32,}/.test(v.replace('$env.BACKEND_SERVICE_TOKEN', '')),
       `value = ${v}`);
  }
}

console.log('\n3. ⚠️ fullResponse AJOUTÉ, neverError PRÉSERVÉ');
{
  // C'est l'absence de fullResponse qui a caché le refus. Et neverError doit
  // rester : un chat.api en panne ne doit pas faire échouer notre branche
  // d'erreur, qui est justement celle qui signale les pannes.
  for (const nom of RAPPELS) {
    const n = noeud(nom);
    if (!n) continue;
    const r = reponse(n);
    ok(`${nom} : fullResponse activé (le statusCode devient lisible)`,
       r.fullResponse === true, `response = ${JSON.stringify(r)}`);
    ok(`${nom} : ⚠️ neverError TOUJOURS actif`, r.neverError === true,
       `response = ${JSON.stringify(r)}`);
  }
}

// ⚠️ À partir d'ici les contrôles rejouent du code qui `await` : IIFE asynchrone.
// (`await` est licite au premier niveau d'un Code node — n8n l'enveloppe dans une
//  fonction async — donc le rejeu doit reproduire cette enveloppe.)
(async () => {

  console.log('\n4. ⚠️ LE JETON N’ATTERRIT DANS LA SORTIE D’AUCUN NŒUD CODE');
  {
    // L'INVARIANT, et il n'a pas changé : la sortie json d'un nœud Code est
    // TOUJOURS enregistrée dans les données d'exécution, lisible par
    // `GET /executions/{id}?includeData=true`. Le jeton ne doit donc jamais s'y
    // trouver.
    //
    // ⚠️ CE CONTRÔLE MESURAIT UN PROXY, ET LE PROXY ÉTAIT FAUX. Il interdisait
    // qu'un nœud Code MENTIONNE `BACKEND_SERVICE_TOKEN`, ce qui n'est pas la même
    // chose que de le DIVULGUER :
    //   · il rendait fautif un commentaire citant le nom de la variable — le piège
    //     déjà rencontré quatre fois sur ce workflow, où un contrôle « cette
    //     chaîne ne doit apparaître nulle part » attrapait sa propre documentation ;
    //   · il interdisait un appel authentifié depuis un Code node, motif pourtant
    //     en service dans le dépôt (`DOC - Render PDF` / « Tracer l'échec »), et
    //     seul moyen d'émettre un rappel DANS une boucle sans déplacer `$json`
    //     sous les pieds de `Envoyer Chunks (MCP)` ;
    //   · et surtout il ne voyait PAS le vrai danger : un jeton reconstitué par
    //     morceaux, ou lu sous un autre nom, passait sous le grep.
    //
    // On mesure donc la sortie. Chaque nœud Code qui lit un secret est rejoué avec
    // une valeur sentinelle, et cette sentinelle ne doit apparaître ni dans ce
    // qu'il rend, ni dans l'erreur qu'il lève.
    const SENTINELLE = 'SENTINELLE-JETON-NE-DOIT-PAS-FUIR-0123456789';
    const ENV = { BACKEND_SERVICE_TOKEN: SENTINELLE, AZY_MCP_SERVICE_TOKEN: SENTINELLE,
                  N8N_RAG_WEBHOOK_SECRET: SENTINELLE };

    const lecteurs = WF.nodes.filter((n) => n.type === 'n8n-nodes-base.code'
      && /\$env\.[A-Z0-9_]*(TOKEN|KEY|SECRET)/.test(
           (n.parameters || {}).jsCode || ''));
    ok('au moins un nœud Code lit un secret (sinon le contrôle ne mesure rien)',
       lecteurs.length > 0, `${lecteurs.length} nœud(s)`);

    for (const n of lecteurs) {
      const its = [{ json: { _tranche: 0, _nbTranches: 2, _taille: 200, _chunksAvant: 0,
                             url: 'http://mcp.test/api/rag/chunks', charge: { chunks: [] } } }];
      const faux = { all: () => its, first: () => its[0], item: its[0] };
      const ctx = { tenant_id: 'WXCE7EBS', chunk_count: 400,
                    callback_urls: { progress: 'https://chat.test/p' } };
      // Le httpRequest espionné rend une erreur BAVARDE : c'est le cas qui fuit,
      // si fuite il y a. Un nœud qui recopierait `e.message` tel quel échouerait.
      const espion = async () => {
        const e = new Error('403 - refused, headers {"X-Service-Token":"' + SENTINELLE + '"}');
        e.statusCode = 403;
        e.config = { headers: { 'X-Service-Token': SENTINELLE } };
        throw e;
      };
      const f = new Function('$input', '$', '$env',
        'return (async () => {' + n.parameters.jsCode + '})();');
      let trace;
      try {
        const sortie = await f.call({ helpers: { httpRequest: espion } }, faux,
          () => ({ all: () => [{ json: ctx }], first: () => ({ json: ctx }), item: { json: ctx } }),
          ENV);
        trace = JSON.stringify(sortie);
      } catch (e) {
        trace = 'LEVÉE ' + String(e && e.message);
      }
      ok(`« ${n.name} » — la sentinelle n’apparaît pas dans sa sortie`,
         trace.indexOf(SENTINELLE) === -1, trace.slice(0, 220));
      ok(`« ${n.name} » — ni fragment de 16 caractères de la sentinelle`,
         trace.indexOf(SENTINELLE.slice(0, 16)) === -1, trace.slice(0, 220));
    }

    // Et le motif à proscrire reste proscrit : le jeton ne doit pas transiter par
    // un champ d'item, où il serait enregistré à CHAQUE exécution.
    const parItem = WF.nodes.filter((n) => n.type === 'n8n-nodes-base.code'
      && /(service_token|serviceToken)\s*:/.test((n.parameters || {}).jsCode || ''));
    egal('aucun nœud Code ne publie un champ service_token', parItem.map((n) => n.name), []);
  }

  console.log('\n5. ⚠️ NON-RÉGRESSION — fullResponse change la forme de la réponse');
  {
    // `Callback Progress (10%)` alimente `Extract Content`. Avec fullResponse,
    // $json devient { body, headers, statusCode }. Si `Extract Content` lisait
    // $json ou $input, il casserait — mesuré : il ne lit QUE
    // $('Prepare Callback Start').
    const ec = noeud('Extract Content');
    ok('Extract Content existe', !!ec);
    if (ec) {
      const c = ec.parameters.jsCode;
      ok('⚠️ Extract Content ne lit ni $json ni $input',
         !/\$json|\$input/.test(c),
         'il lirait la réponse du rappel, dont la forme change');
      // ⚠️ RESSERRÉ (#630) : le contrôle exigeait la liste EXACTE
      // `['Prepare Callback Start']`. Ce n'était pas l'invariant — l'invariant est
      // que le nœud ne lise AUCUNE source dont la forme dépend du rappel de
      // progression. `Verify HMAC` a été ajouté pour relire la clé Google dans le
      // corps du webhook au dernier moment : sa sortie est stable et antérieure au
      // rappel, donc licite. On vérifie donc l'appartenance à une liste blanche
      // justifiée, et surtout qu'aucun nœud de rappel n'y figure.
      const lus = [...new Set((c.match(/\$\('([^']+)'\)/g) || []).map((m) => m.slice(3, -2)))].sort();
      const AUTORISES = ['Prepare Callback Start', 'Verify HMAC'];
      ok('il ne lit que des sources stables et antérieures au rappel',
         lus.every((n) => AUTORISES.includes(n)),
         `référence ${JSON.stringify(lus)}`);
      ok('⚠️ aucune lecture de la sortie d\'un nœud de rappel',
         !lus.some((n) => /^Callback /.test(n)), `référence ${JSON.stringify(lus)}`);
    }
    // Les trois autres rappels sont terminaux : personne ne lit leur sortie.
    for (const nom of ['Callback Complete', 'Callback Error', 'Callback Refus']) {
      const aval = ((WF.connections[nom] || {}).main || [])
        .flatMap((s) => (s || []).map((c) => c.node));
      egal(`${nom} : terminal, aucun aval à casser`, aval, []);
    }
  }

  console.log('\n6. CE QUI NE DOIT PAS BOUGER');
  {
    // X-Tenant-ID est exigé par verify_n8n_auth en plus du jeton.
    for (const nom of RAPPELS) {
      const n = noeud(nom);
      if (!n) continue;
      ok(`${nom} : X-Tenant-ID conservé`, !!entete(n, 'X-Tenant-ID'),
         `en-têtes = ${JSON.stringify(enTetes(n).map((x) => x.name))}`);
      ok(`${nom} : Content-Type conservé`, !!entete(n, 'Content-Type'));
    }
    // `Envoyer Chunks (MCP)` vise MCP, pas chat.api : il garde SON jeton, celui du
    // payload. Lui poser X-Service-Token serait une confusion de destinataire.
    const mcp = noeud('Envoyer Chunks (MCP)');
    ok('Envoyer Chunks (MCP) : pas de X-Service-Token', !entete(mcp, 'X-Service-Token'),
       `en-têtes = ${JSON.stringify(enTetes(mcp).map((x) => x.name))}`);
    ok('Envoyer Chunks (MCP) : garde son Authorization Bearer',
       !!entete(mcp, 'Authorization'));
    ok('Envoyer Chunks (MCP) : garde son fullResponse',
       reponse(mcp).fullResponse === true);
  }

  console.log('\n7. LE MOTIF EST CELUI DÉJÀ EN SERVICE, pas un motif inventé');
  {
    // Si les cinq workflows de référence changeaient de convention, ce contrôle
    // tombe et on saurait qu'il faut s'aligner.
    const REF = ['Credits_Debit', 'Credits_Refund', 'DISCORD_-_DM_Resolve',
                 'GUILD_-_Credits_Exhausted_Notification', 'GUILD_-_Member_Leave_Credits'];
    let trouves = 0;
    for (const f of REF) {
      const p = path.join(RACINE, 'workflows', f + '.json');
      if (!fs.existsSync(p)) continue;
      const w = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (w.nodes.some((n) => ((n.parameters || {}).headerParameters || {}).parameters
          && n.parameters.headerParameters.parameters.some((h) => h.name === 'X-Service-Token')))
        trouves++;
    }
    ok('les workflows de référence utilisent bien X-Service-Token', trouves >= 4,
       `${trouves} workflow(s) sur ${REF.length}`);
  }

  console.log(`\n${reussis} contrôles réussis, ${echoues} échoués`);
  process.exit(echoues === 0 ? 0 : 1);

})();
