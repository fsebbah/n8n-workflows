#!/usr/bin/env node
/**
 * UN REFUS DE SIGNATURE DISPARAISSAIT, ET LA SIGNATURE PORTAIT SUR UNE
 * RE-SÉRIALISATION PLUTÔT QUE SUR LES OCTETS REÇUS.
 *
 *     node scripts/test/test_rag_signature_brute.js
 *
 * ── CE QUI S'EST PASSÉ LE 2026-11-30 (azy.daily#757) ────────────────────────
 *
 * Trois sources de l'essai de bout en bout RAG de staging sont restées `pending`
 * plus de cinq minutes. Mesuré sur llm.local :
 *
 *     exec 1354088  08:45:36Z  src_ff70d19f10d9aea4  lastNodeExecuted = Respond HMAC Error
 *     exec 1354096  08:48:46Z  src_9cf0bc4b290c7a9f  lastNodeExecuted = Respond HMAC Error
 *     exec 1354145  09:10:58Z  src_52666957b039f505  lastNodeExecuted = Respond HMAC Error
 *
 * La cause immédiate était un secret désaligné, et elle ne nous appartient pas
 * (provisionnement). Mais l'épisode a mis au jour DEUX défauts qui sont à nous,
 * et c'est eux que cette suite verrouille.
 *
 * ── DÉFAUT 1 · UN REFUS NE LAISSE AUCUNE TRACE EXPLOITABLE ──────────────────
 *
 * Les trois exécutions sont marquées `success` par n8n, parce que
 * `respondToWebhook` a réussi. Un `status=error` ne les voit pas. Et la branche
 * de refus s'arrête là : aucun rappel n'est émis, donc chat.api n'apprend jamais
 * l'échec par le canal qu'il écoute, et la source reste `pending` au lieu de
 * passer `error`. Un refus d'authentification devient un abandon silencieux.
 *
 * ⚠️ ET POURTANT ON N'ÉMET PAS DE RAPPEL SUR CETTE BRANCHE — bloc 6, et c'est
 * le point de conception le plus important de ce correctif. Une signature
 * invalide signifie qu'AUCUN champ du corps n'est digne de confiance,
 * `callback_urls` comprise. POSTer vers une URL fournie par une requête non
 * authentifiée ferait de ce webhook un relais SSRF : n'importe qui pourrait
 * faire émettre à notre n8n — qui est sur le LAN — une requête POST vers une
 * adresse de son choix. C'est pire que le défaut qu'on corrige.
 *
 * Ce qui est fait à la place :
 *   · la branche se termine par une erreur explicite, donc l'exécution est
 *     marquée `error` et un refus devient VISIBLE (bloc 1) ;
 *   · le rappel `error` est posé sur la branche « signature VALIDE, charge
 *     invalide » (bloc 2), qui est authentifiée et où l'URL est donc digne de
 *     confiance. Cette branche laissait elle aussi des sources en `pending`.
 *   · le 401 synchrone reste la seule information sur la branche non
 *     authentifiée. C'est à l'appelant d'en tirer un `error` — signalé à mcp.
 *
 * ── DÉFAUT 2 · ON SIGNAIT UNE RE-SÉRIALISATION, PAS LES OCTETS REÇUS ────────
 *
 *     "value": "={{ JSON.stringify($json.body) }}"
 *
 * `$json.body` est le corps DÉJÀ ANALYSÉ par n8n. Le re-sérialiser ne redonne
 * pas forcément les octets signés par l'appelant. Mesuré sur les trois requêtes
 * du 30/11 : ça tombait juste par coïncidence —
 *
 *     Content-Length reçu                      987 / 983 / 987
 *     octets de JSON.stringify(body)           987 / 983 / 987   identique
 *     octets de json.dumps(ensure_ascii=False) 1048 / 1044 / 1048
 *     non-ASCII dans le corps                  AUCUN
 *
 * httpx 0.28 sérialise en compact, ce qui tombe exactement sur `JSON.stringify`,
 * et les trois corps étaient purement ASCII. Le jour où un corps portera un
 * accent (un `title` de document français suffit) ou un flottant, raw ≠
 * re-stringify et le 401 reviendra sans que le secret ait bougé — bloc 5.
 *
 * ⚠️ LE CORRECTIF EST À SÛRETÉ INTÉGRÉE, et c'est délibéré. Je ne peux pas
 * exercer ce chemin de bout en bout : la vérification dépend d'un secret que je
 * n'ai pas, et la sémantique de `rawBody` a été lue dans le n8n 2.20.9 installé
 * localement, la version en service sur llm.local n'étant pas lisible sans
 * authentification. Donc les DEUX signatures sont calculées et l'une OU l'autre
 * est acceptée :
 *
 *     octets bruts récupérés      → voie « brute »        correction acquise
 *     octets bruts indisponibles  → voie « re-stringify » comportement d'hier
 *
 * Aucune régression possible, et la première exécution réelle dit quelle voie a
 * servi (`hmac_voie`). ⚠️ Accepter deux signatures N'AFFAIBLIT RIEN : les deux
 * dérivent du même secret, et le bloc 4 vérifie qu'une signature fausse est
 * toujours refusée.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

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
const SECRET = 'secret-d-essai-partage';

/** Les cibles d'une sortie donnée, telles que le JSON les câble. */
function cibles(nom, sortie) {
  const c = ((WF.connections[nom] || {}).main || [])[sortie] || [];
  return c.map((x) => x.node);
}

/** Évalue une expression n8n `={{ … }}` comme n8n le fait. */
function expr(valeur, json) {
  const s = String(valeur);
  if (!s.startsWith('=')) return s;
  const corps = s.replace(/^=\{\{/, '').replace(/\}\}$/, '');
  return new Function('$json', '$env', `return (${corps});`)(json, {});
}

/** Rejoue un nœud Code du JSON. */
function codeNoeud(nom, json, binaire) {
  const n = noeud(nom);
  if (!n) return { _absent: true };
  const item = { json: json, binary: binaire };
  const faux = { first: () => item, all: () => [item], item: item };
  const self = {
    helpers: {
      getBinaryDataBuffer: async () => {
        if (!binaire || !binaire.data) throw new Error('aucun binaire');
        return Buffer.from(binaire.data.data, 'base64');
      },
    },
  };
  // ⚠️ n8n enveloppe le code du nœud dans une fonction ASYNCHRONE : `await` y est
  // licite au premier niveau. `new Function` ne l'accepte pas, donc on reproduit
  // l'enveloppe — sinon la suite échouerait sur une erreur de syntaxe au lieu de
  // mesurer le nœud. La fonction fléchée capture le `this` posé par `.call`.
  const f = new Function('$input', '$', '$env', 'Buffer',
    'return (async () => {\n' + n.parameters.jsCode + '\n})();');
  const r = f.call(self, faux, (a) => {
    if (a !== 'Webhook' && a !== 'Verify HMAC' && a !== 'Extraire Corps Brut') {
      throw new Error(`nœud « ${a} » non fourni`);
    }
    return faux;
  }, {}, Buffer);
  return (r && typeof r.then === 'function') ? r : Promise.resolve(r);
}

/** Rejoue un nœud Crypto du JSON : signe ce que SON expression désigne. */
function cryptoNoeud(nom, json) {
  const n = noeud(nom);
  if (!n) return json;
  const aSigner = expr(n.parameters.value, json);
  const sig = crypto.createHmac('sha256', SECRET)
    .update(String(aSigner == null ? '' : aSigner), 'utf8').digest('hex');
  const sortie = Object.assign({}, json);
  sortie[n.parameters.dataPropertyName] = sig;
  return sortie;
}

/**
 * Rejoue la chaîne COMPLÈTE du webhook jusqu'à `Verify HMAC`, en suivant les
 * connexions réelles du JSON : un nœud qu'on déplacerait sans le recâbler ferait
 * échouer la suite, pas passer.
 */
async function verifier(corpsBrutEnvoye, signatureFournie, corpsParseSurcharge) {
  const corps = corpsParseSurcharge !== undefined
    ? corpsParseSurcharge : JSON.parse(corpsBrutEnvoye);
  let json = {
    headers: signatureFournie === null
      ? { 'content-type': 'application/json' }
      : { 'content-type': 'application/json',
          'x-webhook-signature': 'sha256=' + signatureFournie },
    params: {}, query: {}, body: corps,
  };
  const binaire = { data: {
    data: Buffer.from(corpsBrutEnvoye, 'utf8').toString('base64'),
    mimeType: 'application/json',
  } };

  // On parcourt le chemin tel qu'il est CÂBLÉ, de Webhook à Verify HMAC.
  let courant = cibles('Webhook', 0)[0];
  let garde = 0;
  while (courant && courant !== 'Verify HMAC' && garde++ < 10) {
    const n = noeud(courant);
    if (!n) return { _noeudAbsent: courant };
    if (n.type === 'n8n-nodes-base.code') {
      const r = await codeNoeud(courant, json, binaire);
      json = Array.isArray(r) ? (r[0].json || r[0]) : (r.json || r);
    } else if (n.type === 'n8n-nodes-base.crypto') {
      json = cryptoNoeud(courant, json);
    } else {
      return { _typeInattendu: n.type };
    }
    courant = cibles(courant, 0)[0];
  }
  if (courant !== 'Verify HMAC') return { _cheminRompu: courant || null };
  const r = await codeNoeud('Verify HMAC', json, binaire);
  return Array.isArray(r) ? (r[0].json || r[0]) : (r.json || r);
}

/** Les octets EXACTEMENT tels que httpx 0.28 les émet (compact, ensure_ascii=False). */
const compact = (o) => JSON.stringify(o);
const signer = (s) => crypto.createHmac('sha256', SECRET).update(s, 'utf8').digest('hex');

const CORPS = {
  source_id: 'src_52666957b039f505', scope_id: 'e2e_scope_86d18278',
  tenant_id: 'WXCE7EBS', active: true, file_type: 'md',
  url: 'https://exemple.test/essai.md',
  callback_urls: {
    progress: 'https://chat.test/api/n8n/rag-sources/src_1/progress',
    complete: 'https://chat.test/api/n8n/rag-sources/src_1/complete',
    error: 'https://chat.test/api/n8n/rag-sources/src_1/error',
  },
  mcp_api_url: 'https://mcp.test', service_token: 'jeton',
  embedding_provider: 'openai', embedding_model: 'text-embedding-3-small',
  embedding_dims: 1536, embedding_api_key: 'cle',
  openai_api_key: 'cle-oai',
};

(async () => {

console.log('\n1. ⚠️ DÉFAUT 1 — un refus de signature doit être VISIBLE');
{
  // Les trois refus du 30/11 sont marqués `success` : respondToWebhook a réussi.
  // Un `status=error` ne les voit pas, et personne ne sait que le secret a glissé.
  const apres = cibles('Respond HMAC Error', 0);
  ok('la branche de refus ne s’arrête plus sur la réponse',
     apres.length > 0, 'aucun nœud après « Respond HMAC Error »');
  const stop = apres.map(noeud).filter(Boolean)
    .find((n) => n.type === 'n8n-nodes-base.stopAndError');
  ok('elle se termine par une erreur explicite (exécution marquée `error`)',
     !!stop, `types trouvés = ${JSON.stringify(apres.map((x) => (noeud(x) || {}).type))}`);
  // ⚠️ L'ordre compte : la réponse 401 doit partir AVANT qu'on lève.
  ok('⚠️ et elle lève APRÈS la réponse 401, qui part donc bien',
     cibles('HMAC Valid?', 1).indexOf('Respond HMAC Error') !== -1,
     'la sortie fausse de « HMAC Valid? » ne va plus vers la réponse 401');
}

console.log('\n2. ⚠️ DÉFAUT 1 bis — charge invalide mais AUTHENTIFIÉE : rappel `error`');
{
  // Cette branche laissait aussi des sources en `pending`. Elle est authentifiée,
  // donc `callback_urls` y est digne de confiance : le rappel est sûr ici.
  const apres = cibles('Respond Validation Error', 0);
  ok('la branche « charge invalide » ne s’arrête plus sur la réponse',
     apres.length > 0, 'aucun nœud après « Respond Validation Error »');
  const chaine = [];
  let c = apres[0], garde = 0;
  while (c && garde++ < 6) { chaine.push(c); c = cibles(c, 0)[0]; }
  const http = chaine.map(noeud).filter(Boolean)
    .find((n) => n.type === 'n8n-nodes-base.httpRequest');
  ok('un appel de rappel y est posé', !!http, `chaîne = ${JSON.stringify(chaine)}`);
  if (http) {
    ok('le rappel ne lève pas sur une erreur du destinataire',
       ((http.parameters.options || {}).response || {}).response?.neverError === true,
       'neverError absent — un chat.api en panne ferait échouer notre branche d’erreur');
  }
}

console.log('\n3. ⚠️ DÉFAUT 2 — la signature doit porter sur les OCTETS REÇUS');
{
  const wh = noeud('Webhook');
  ok('le webhook demande le corps brut',
     !!(wh && (wh.parameters.options || {}).rawBody === true),
     `options = ${JSON.stringify((wh || {}).parameters && wh.parameters.options)}`);

  const brut = compact(CORPS);
  const r = await verifier(brut, signer(brut));
  ok('une signature sur les octets reçus est ACCEPTÉE', r.hmac_valid === true,
     `hmac_valid=${JSON.stringify(r.hmac_valid)} error=${JSON.stringify(r.error)}`
     + ` _diag=${JSON.stringify({ a: r._noeudAbsent, b: r._cheminRompu, c: r._typeInattendu })}`);
  egal('et la voie empruntée est nommée', r.hmac_voie, 'brute');
}

console.log('\n4. ⚠️ UNE SIGNATURE FAUSSE RESTE REFUSÉE — accepter deux voies n’affaiblit rien');
{
  const brut = compact(CORPS);
  const fausse = crypto.createHmac('sha256', 'mauvais-secret').update(brut).digest('hex');
  const r = await verifier(brut, fausse);
  ok('secret faux : refusé', r.hmac_valid === false, JSON.stringify(r));
  egal('code 401', r.http_code, 401);

  // Signature valide, mais pour un AUTRE corps : rejeu interdit.
  const autre = compact(Object.assign({}, CORPS, { source_id: 'src_autre' }));
  const r2 = await verifier(brut, signer(autre));
  ok('signature d’un autre corps : refusée', r2.hmac_valid === false, JSON.stringify(r2));

  // En-tête absent.
  const r3 = await verifier(brut, null);
  ok('en-tête absent : refusé', r3.hmac_valid === false, JSON.stringify(r3));
  ok('et le refus nomme l’en-tête manquant', /signature/i.test(String(r3.error || '')),
     `error = ${JSON.stringify(r3.error)}`);
}

console.log('\n5. ⚠️ LE DÉFAUT LATENT — un corps NON-ASCII cassait tout silencieusement');
{
  // Le cas qui attendait : un `title` accentué. `json.dumps(ensure_ascii=False)`
  // côté appelant émet l'octet UTF-8 littéral ; `JSON.stringify` en JS aussi,
  // mais l'appelant peut tout aussi bien émettre `é`. Les deux chaînes
  // diffèrent alors, et seule la voie BRUTE s'en sort.
  const corpsAccent = Object.assign({}, CORPS, { title: 'Traité des bénédictions' });
  // L'appelant signe ses octets à lui, avec l'échappement \u — ce que fait
  // json.dumps() par DÉFAUT en Python.
  const brutEchappe = JSON.stringify(corpsAccent)
    .replace(/[\u0080-￿]/g, (c) =>
      '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
  const parse = JSON.parse(brutEchappe);

  ok('les deux sérialisations DIFFÈRENT bien (sinon le test ne mesure rien)',
     brutEchappe !== JSON.stringify(parse),
     `brut=${brutEchappe.length} restringify=${JSON.stringify(parse).length}`);

  const r = await verifier(brutEchappe, signer(brutEchappe), parse);
  ok('⚠️ la voie brute accepte là où la re-sérialisation refusait',
     r.hmac_valid === true, JSON.stringify(r));
  egal('voie empruntée', r.hmac_voie, 'brute');
}

console.log('\n6. ⚠️⚠️ AUCUN RAPPEL SUR LA BRANCHE NON AUTHENTIFIÉE (garde SSRF)');
{
  // Le point de conception. Une signature invalide ⇒ aucun champ du corps n'est
  // digne de confiance, `callback_urls` comprise. POSTer là ferait de ce webhook
  // un relais SSRF vers le LAN, utilisable par n'importe qui, SANS le secret.
  const vus = [];
  let file = cibles('Respond HMAC Error', 0).slice();
  let garde = 0;
  while (file.length && garde++ < 20) {
    const nom = file.shift();
    if (vus.indexOf(nom) !== -1) continue;
    vus.push(nom);
    file = file.concat(cibles(nom, 0), cibles(nom, 1));
  }
  const httpAval = vus.map(noeud).filter(Boolean)
    .filter((n) => n.type === 'n8n-nodes-base.httpRequest');
  egal('aucun appel HTTP en aval d’un refus de signature',
       httpAval.map((n) => n.name), []);
  // Et le même garde en amont : la branche de refus ne doit pas rejoindre la
  // chaîne de rappel par un chemin détourné.
  ok('la branche de refus ne rejoint pas « Prepare Callback Error »',
     vus.indexOf('Prepare Callback Error') === -1,
     `aval du refus = ${JSON.stringify(vus)}`);
}

console.log('\n7. ⚠️ NON-RÉGRESSION — la voie re-stringify reste acceptée');
{
  // C'est la sûreté intégrée : si les octets bruts ne sont pas récupérables sur
  // la version en service, on retombe EXACTEMENT sur le comportement d'hier.
  const brut = compact(CORPS);
  const r = await verifier(brut, signer(brut), JSON.parse(brut));
  ok('signature compatible : acceptée', r.hmac_valid === true, JSON.stringify(r));

  // Et le cas vraiment critique : binaire INDISPONIBLE (helpers en échec).
  // Simulé en privant la chaîne de son binaire.
  const n = noeud('Extraire Corps Brut');
  if (n) {
    const item = { json: { headers: { 'content-type': 'application/json',
      'x-webhook-signature': 'sha256=' + signer(brut) },
      params: {}, query: {}, body: JSON.parse(brut) }, binary: undefined };
    const faux = { first: () => item, all: () => [item], item: item };
    const self = { helpers: { getBinaryDataBuffer: async () => {
      throw new Error('binaire indisponible'); } } };
    let sortie;
    try {
      const f = new Function('$input', '$', '$env', 'Buffer',
        'return (async () => {\n' + n.parameters.jsCode + '\n})();');
      const r0 = await f.call(self, faux, () => faux, {}, Buffer);
      sortie = Array.isArray(r0) ? (r0[0].json || r0[0]) : (r0.json || r0);
    } catch (e) { sortie = { _leve: e.message }; }
    ok('⚠️ binaire indisponible : le nœud NE LÈVE PAS',
       sortie && !sortie._leve, `levé : ${(sortie || {})._leve}`);
    if (sortie && !sortie._leve) {
      ok('il le signale au lieu de l’inventer', sortie.brutDisponible === false,
         `brutDisponible = ${JSON.stringify(sortie.brutDisponible)}`);
      // et la vérification passe quand même, par la voie de repli
      let j = sortie;
      for (const c of ['Compute HMAC', 'Compute HMAC (repli)']) {
        if (noeud(c)) j = cryptoNoeud(c, j);
      }
      const rv = await codeNoeud('Verify HMAC', j, undefined);
      const vr = Array.isArray(rv) ? (rv[0].json || rv[0]) : (rv.json || rv);
      ok('⚠️ et la signature reste ACCEPTÉE par la voie de repli',
         vr.hmac_valid === true, JSON.stringify(vr));
      egal('voie empruntée', vr.hmac_voie, 'restringify');
    }
  } else {
    ok('⚠️ binaire indisponible : le nœud NE LÈVE PAS', false, 'nœud absent');
  }
}

console.log('\n8. LE CONTRAT AVAL EST INTACT — `body` et `headers` survivent');
{
  // `Validate Payload` lit `$('Verify HMAC').item.json.body`. Perdre `body` ici
  // ferait échouer TOUTES les ingestions, y compris celles qui marchent.
  const brut = compact(CORPS);
  const r = await verifier(brut, signer(brut));
  egal('le corps analysé est transmis intact', r.body, CORPS);
  ok('les en-têtes sont transmis', !!(r.headers && r.headers['x-webhook-signature']),
     JSON.stringify(r.headers));
  // Et le nœud aval le lit bien là où il est.
  const vp = noeud('Validate Payload');
  ok('`Validate Payload` lit toujours la sortie de « Verify HMAC »',
     !!vp && vp.parameters.jsCode.indexOf("$('Verify HMAC')") !== -1);
  egal('et il est bien câblé derrière la bonne branche',
       cibles('HMAC Valid?', 0), ['Validate Payload']);
}

console.log(`\n${reussis} contrôles réussis, ${echoues} échoués`);
process.exit(echoues === 0 ? 0 : 1);

})();
