#!/usr/bin/env node
/**
 * UN 429 SUR LA TRADUCTION ÉTAIT UN SEGMENT PERDU, PAS UN RETARD.
 *
 *     node scripts/test/test_reprise_429_appels_llm.js
 *
 * CE QUI A ÉTÉ MESURÉ (2026-11-29), avant de toucher à quoi que ce soit
 *
 * Question posée par torah-data : plusieurs récupérations CLI en parallèle,
 * est-ce que le débit LLM tient ? Relevé des reprises sur la chaîne Torah :
 *
 *     Traduire Structuré (LLM)   retry=AUCUNE   timeout 180 s
 *     Traduire Repli (LLM)       retry=AUCUNE   timeout 180 s
 *     Traduire Direct (LLM)      retry=AUCUNE   timeout 180 s
 *     Vérifier (LLM)             retry=2, 2 s   timeout  60 s
 *     Vocaliser (LLM)            retry=2, 2 s   timeout 240 s
 *
 * Les trois appels de TRADUCTION n'avaient aucune reprise. Monter la concurrence
 * monte le taux de 429 ; sans reprise, un 429 n'est pas un retard, c'est un
 * segment perdu, silencieusement, sur un chemin payant.
 *
 * ⚠️ POURQUOI LA REPRISE n8n FONCTIONNE ICI, alors que le relais répond 200
 *
 * C'est contre-intuitif et je m'étais trompé en l'affirmant à torah-data. Le
 * relais `LLM - Call Messages` répond HTTP 200 avec `success: false` : on
 * attendrait donc que `retryOnFail` ne se déclenche pas. Mais le moteur v2.29.7
 * relance AUSSI sur la SORTIE du nœud (workflow-execute.js) :
 *
 *     const checkFailure = (data) => !isEngineRequest(data)
 *       && isErrorValue(data.data?.[0]?.[0]?.json?.error);
 *     while (nodeFailed && tryIndex !== maxTries - 1) { … }
 *
 * Autrement dit : un item de sortie portant un `error` VRAI suffit. L'enveloppe
 * d'erreur du relais en porte un. C'est ce qui fait marcher la reprise — et
 * c'est donc un CONTRAT, pas un détail : si l'enveloppe cessait un jour de
 * porter `error` à la racine sur échec, les reprises s'arrêteraient en silence.
 * Le bloc 3 verrouille ce contrat.
 *
 * ⚠️ ET SURTOUT, LE RISQUE INVERSE : si une réponse RÉUSSIE portait un `error`
 * vrai, n8n relancerait CHAQUE appel réussi `maxTries` fois — tous les appels
 * LLM de toutes les équipes, facturés deux fois. Le bloc 4 est le contrôle le
 * plus important du fichier.
 *
 * CE QUI N'A PAS ÉTÉ FAIT, ET POURQUOI
 *
 * J'avais proposé à Franck de poser un `batching` sur les nœuds fournisseurs.
 * Mesuré dans le code du nœud HTTP (HttpRequestV3.node.js) :
 *
 *     if (itemIndex > 0 && batchSize >= 0 && batchInterval > 0) { … sleep … }
 *
 * `batching` espace les ITEMS d'une même exécution. Le relais reçoit UN item par
 * appel (un webhook = un item), donc `itemIndex` vaut toujours 0 et la pause
 * n'arrive jamais. Ça ne limite RIEN entre exécutions concurrentes : ce serait
 * de la décoration. Un vrai plafond inter-exécutions se pose avec
 * `N8N_CONCURRENCY_PRODUCTION_LIMIT` (mesuré non posé sur llm.local, défaut -1),
 * ce qui est une décision d'infrastructure et un redémarrage, pas un workflow.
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

const lire = (f) => JSON.parse(fs.readFileSync(path.join(RACINE, 'workflows', f), 'utf8'));
const SIMPLE = lire('Torah_Translate_Simple.json');
const WORKER = lire('Torah_Vocalization_Worker.json');
const RELAIS = lire('LLM_-_Call_Messages.json');

const noeud = (wf, nom) => wf.nodes.find((x) => x.name === nom) || null;
const politique = (wf, nom) => {
  const n = noeud(wf, nom);
  if (!n) return { _absent: nom };
  return { retryOnFail: n.retryOnFail, maxTries: n.maxTries, waitBetweenTries: n.waitBetweenTries };
};
function executer(wf, nom, entree, contexte) {
  const n = noeud(wf, nom);
  if (!n) return [{ _noeud_absent: nom }];
  const items = Array.isArray(entree) ? entree : [entree];
  const sortie = new Function('$input', '$', '$env', n.parameters.jsCode)(
    { first: () => ({ json: items[0] }), all: () => items.map((j) => ({ json: j })) },
    (autre) => {
      if (!(autre in (contexte || {}))) throw new Error(`Referenced node is unexecuted: ${autre}`);
      const v = contexte[autre];
      const tab = Array.isArray(v) ? v : [v];
      return { first: () => ({ json: tab[0] }), all: () => tab.map((j) => ({ json: j })) };
    },
    { TORAH_API_URL: 'http://api', N8N_WEBHOOK_URL: 'http://n8n' }
  );
  const t = Array.isArray(sortie) ? sortie : [sortie];
  return t.map((x) => (x && x.json !== undefined ? x.json : x));
}

// `isErrorValue` du moteur, recopiée à l'identique depuis workflow-execute.js.
// C'est ELLE qui décide si n8n relance : on teste donc avec le même prédicat
// que la production, pas avec une approximation « truthy ».
const moteurRelancerait = (json) => {
  const v = (json || {}).error;
  return v !== undefined && v !== null && v !== false;
};

console.log('\n1. ⚠️ LE DÉFAUT — les trois appels de traduction doivent reprendre');
{
  // La référence n'est pas une valeur inventée : c'est la politique DÉJÀ en
  // vigueur sur `Vérifier (LLM)`, nœud voisin du même workflow.
  const ref = politique(SIMPLE, 'Vérifier (LLM)');
  egal('la référence « Vérifier (LLM) » est bien celle attendue', ref,
       { retryOnFail: true, maxTries: 2, waitBetweenTries: 2000 });
  for (const nom of ['Traduire Structuré (LLM)', 'Traduire Repli (LLM)', 'Traduire Direct (LLM)']) {
    egal(`${nom} reprend comme « Vérifier (LLM) »`, politique(SIMPLE, nom), ref);
  }
}

console.log('\n2. aucun appel LLM de la chaîne ne doit rester sans reprise');
{
  // Inventaire, pour qu'un nœud ajouté demain sans reprise fasse ÉCHOUER ici
  // au lieu de perdre des segments en silence.
  const appels = [];
  for (const [wf, etiquette] of [[SIMPLE, 'Torah Translate Simple'], [WORKER, 'Torah Vocalization Worker']]) {
    for (const n of wf.nodes) {
      const u = String(((n.parameters || {}).url) || '');
      if (n.type === 'n8n-nodes-base.httpRequest' && u.indexOf('llm-call-messages') !== -1) {
        appels.push([etiquette, n.name, n.retryOnFail === true]);
      }
    }
  }
  ok('des appels LLM ont bien été trouvés', appels.length >= 4, `trouvés : ${appels.length}`);
  const sansReprise = appels.filter((a) => !a[2]).map((a) => `${a[0]} / ${a[1]}`);
  egal('aucun appel LLM sans reprise', sansReprise, []);
}

console.log('\n3. ⚠️ LE MÉCANISME — un 429 doit produire un `error` que le moteur voit');
{
  const corps = {
    body: { provider: 'anthropic', model: 'claude-sonnet-4-6', api_key: 'sk-ant-x',
            messages: [{ role: 'user', content: 'שלום' }] },
    headers: {},
  };
  const vi = executer(RELAIS, 'Validate Input', corps, { Webhook: corps })[0];
  ok('le relais valide l’appel de contrôle', vi.valid !== false, JSON.stringify(vi.errors || {}));

  // La forme que n8n émet avec onError=continueRegularOutput : pas de
  // statusCode, le statut enfoui dans le message sous « 429 - … ».
  const cas = [
    ['Format Anthropic', { error: { type: 'rate_limit_error',
        message: '429 - {"type":"error","error":{"type":"rate_limit_error"}}' } }, 'rate_limit_error'],
    ['Format OpenAI', { error: { code: 'rate_limit_exceeded',
        message: '429 - {"error":{"code":"rate_limit_exceeded"}}' } }, 'rate_limit_exceeded'],
    ['Format Gemini', { error: { status: 'RESOURCE_EXHAUSTED',
        message: '429 - quota exceeded' } }, 'RESOURCE_EXHAUSTED'],
    ['Format Mistral', { error: { message: '429 - service tier capacity exceeded' } }, null],
  ];
  for (const [nom, entree, code] of cas) {
    const r = executer(RELAIS, nom, entree, { 'Validate Input': vi })[0] || {};
    egal(`${nom} · success`, r.success, false);
    egal(`${nom} · http_status reconstitué`, (r.error || {}).http_status, 429);
    ok(`${nom} · ⚠️ le moteur relancerait (error vrai à la racine)`,
       moteurRelancerait(r), JSON.stringify(Object.keys(r)));
    if (code !== null) egal(`${nom} · code du fournisseur conservé`, (r.error || {}).code, code);
  }
}

console.log('\n4. ⚠️⚠️ LE CONTRÔLE QUI COMPTE LE PLUS — un SUCCÈS ne doit PAS être relancé');
{
  // Si une réponse réussie portait un `error` vrai, n8n relancerait chaque appel
  // réussi `maxTries` fois : tous les appels LLM de toutes les équipes, facturés
  // deux fois. C'est le risque introduit par ce correctif, et il se vérifie ici.
  const corps = {
    body: { provider: 'anthropic', model: 'claude-sonnet-4-6', api_key: 'sk-ant-x',
            messages: [{ role: 'user', content: 'שלום' }] },
    headers: {},
  };
  const vi = executer(RELAIS, 'Validate Input', corps, { Webhook: corps })[0];
  const reponse = {
    id: 'msg_1', model: 'claude-sonnet-4-6', stop_reason: 'end_turn',
    content: [{ type: 'text', text: 'Bonjour' }],
    usage: { input_tokens: 5, output_tokens: 3 },
  };
  const r = executer(RELAIS, 'Format Anthropic', reponse, { 'Validate Input': vi })[0] || {};
  egal('la réponse est un succès', r.success, true);
  egal('le texte ressort', ((r.data || {}).text), 'Bonjour');
  ok('⚠️ le moteur NE relancerait PAS un succès', !moteurRelancerait(r),
     `error = ${JSON.stringify(r.error)}`);
  ok('⚠️ aucune clé `error` sur un succès', !('error' in r),
     `clés : ${Object.keys(r).join(', ')}`);
}

console.log('\n5. non-régression — les reprises déjà en place ne bougent pas');
{
  egal('Vocaliser (LLM)', politique(WORKER, 'Vocaliser (LLM)'),
       { retryOnFail: true, maxTries: 2, waitBetweenTries: 2000 });
  egal('Publier Fin Vocalisation', politique(WORKER, 'Publier Fin Vocalisation'),
       { retryOnFail: true, maxTries: 3, waitBetweenTries: 2000 });
  // Le moteur borne maxTries à [2,5] et waitBetweenTries à 5000 ms : une valeur
  // hors bornes serait silencieusement corrigée, donc trompeuse à la lecture.
  for (const [wf, nom] of [[SIMPLE, 'Traduire Structuré (LLM)'], [SIMPLE, 'Traduire Repli (LLM)'],
                           [SIMPLE, 'Traduire Direct (LLM)'], [SIMPLE, 'Vérifier (LLM)'],
                           [WORKER, 'Vocaliser (LLM)']]) {
    const p = politique(wf, nom);
    ok(`${nom} · maxTries dans les bornes du moteur [2,5]`,
       p.maxTries >= 2 && p.maxTries <= 5, String(p.maxTries));
    ok(`${nom} · waitBetweenTries <= 5000 ms`,
       p.waitBetweenTries <= 5000, String(p.waitBetweenTries));
  }
}

console.log();
console.log(`${reussis} contrôles réussis, ${echoues} échoués`);
process.exit(echoues === 0 ? 0 : 1);
