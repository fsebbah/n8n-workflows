#!/usr/bin/env node
/**
 * `DOC - Render PDF` doit laisser une trace de ses échecs — azy.daily#355.
 *
 *     node scripts/test/test_trace_erreur_export_pdf.js
 *
 * Le défaut
 * ---------
 * Ce workflow ne laissait AUCUNE trace d'un échec. Deux réglages s'additionnaient :
 *
 *     settings.saveDataSuccessExecution = 'none'   les succès ne sont pas enregistrés
 *     gotenberg.api  onError continueErrorOutput   un 400 part en branche d'erreur,
 *                                                  est mis en forme, et l'exécution
 *                                                  se termine en statut `success`
 *
 * Donc un export, réussi ou proprement échoué, ne laissait rien. « torah-pdf : 0
 * exécution sur 15 relevés » ne disait rien du trafic réel — j'en ai conclu deux fois
 * de travers en deux jours.
 *
 * Et le réglage `none` est JUSTIFIÉ : n8n stocke les binaires en base avec l'exécution
 * (aucun N8N_DEFAULT_BINARY_DATA_MODE dans le conteneur) et ce workflow rend un PDF —
 * 258 Ko pour une page de Talmud. Ces contrôles exigent donc que `none` SURVIVE : une
 * « correction » qui enregistrerait les succès serait une régression, pas un progrès.
 *
 * Ce que le test protège
 * ----------------------
 *  1. le réglage `none` est préservé, et la trace passe par un EFFET, pas par un dossier ;
 *  2. la trace part APRÈS la réponse — l'appelant n'attend jamais Redis ;
 *  3. elle ne porte JAMAIS le binaire ni les données du document ;
 *  4. une panne du service de trace n'altère rien (un échec expliqué ne devient pas
 *     un échec inexpliqué) ;
 *  5. `correlation_id` est ABSENT quand il n'existe pas, jamais une chaîne vide ;
 *  6. le nœud survit à un amont qui n'a pas tourné — `Normalize Error` est atteignable
 *     depuis trois nœuds différents, et référencer un nœud non exécuté LÈVE dans n8n.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const FICHIER = path.join(__dirname, '..', '..', 'workflows', 'DOC_-_Render_PDF.json');
const wf = JSON.parse(fs.readFileSync(FICHIER, 'utf8'));
const noeud = (nom) => wf.nodes.find((n) => n.name === nom);
const NOM = "Tracer l'échec";

let ok = 0;
const echecs = [];
const verifier = (intitule, obtenu, attendu) => {
  const a = JSON.stringify(obtenu);
  const b = JSON.stringify(attendu);
  if (a === b) { ok += 1; console.log(`  ✓ ${intitule}`); }
  else { echecs.push(intitule); console.log(`  ✗ ${intitule}\n      obtenu  : ${a}\n      attendu : ${b}`); }
};

/**
 * Exécute le nœud de trace.
 * @param erreur      sortie de `Normalize Error` (ce que `Respond Error` fait passer)
 * @param demande     sortie de `Validate Input`, ou `null` pour simuler un amont
 *                    qui n'a PAS tourné (n8n lève alors sur `$('Validate Input')`)
 * @param envUrl      $env.REDIS_XADD_SERVICE_URL
 * @param panne       true : le service de trace répond par une erreur
 */
async function tracer(erreur, demande,
                      { envUrl = 'http://host3.local:7000/', panne = false, acces = false } = {}) {
  const appels = [];
  const journal = [];
  const ctx = vm.createContext({
    $input: { first: () => ({ json: erreur }) },
    // ⚠️⚠️ LE POINT LE PLUS IMPORTANT DE CE FICHIER, et son ancien angle mort.
    // Ce bac à sable fournissait un `$()` QUI MARCHE. La suite passait donc avec des
    // champs renseignés, pendant qu'en production ils sortaient VIDES — mesuré le
    // 2026-12-09 sur toutes les traces publiées depuis le 2026-11-12, dont trois
    // échecs d'appelant réels (12/11, 20/11, 30/11). Un test plus généreux que la
    // réalité ne teste rien.
    // `Tracer l'échec` est placé APRÈS `Respond Error` : depuis cette position,
    // `$('<nœud>').first()` ne se résout pas. Le défaut est donc le DÉFAUT, et
    // `acces: true` ne sert qu'à vérifier le repli.
    $: (nom) => {
      if (!acces) throw new Error(`Referenced node is unexecuted: ${nom}`);
      if (nom === 'Validate Input' && demande === null) {
        throw new Error(`Referenced node is unexecuted: ${nom}`);
      }
      return { first: () => ({ json: demande }) };
    },
    $env: envUrl === null ? {} : { REDIS_XADD_SERVICE_URL: envUrl },
    console: { log: (m) => journal.push(String(m)) },
    helpers: {
      httpRequest: async (opts) => {
        appels.push(opts);
        if (panne) throw new Error('ECONNREFUSED host3.local:7000');
        return { ok: true };
      },
    },
  });
  const r = await vm.runInContext(
    `(async function () {\n${noeud(NOM).parameters.jsCode}\n}).call({ helpers })`, ctx);
  return { retour: r, appels, journal };
}

/**
 * Exécute « Normalize Error » — c'est LUI qui construit le diagnostic, et il est
 * placé AVANT le nœud de réponse, donc ses accès aux amonts se résolvent.
 * @param item     l'item d'erreur reçu (branche d'erreur d'un amont)
 * @param amonts   { '<nom de nœud>': json } — tout nœud absent LÈVE, comme n8n
 */
function normaliser(item, amonts = {}) {
  const ctx = vm.createContext({
    $input: { first: () => ({ json: item }) },
    $: (nom) => {
      if (!(nom in amonts)) throw new Error(`Referenced node is unexecuted: ${nom}`);
      return { first: () => ({ json: amonts[nom] }) };
    },
  });
  return vm.runInContext(
    `(function () {\n${noeud('Normalize Error').parameters.jsCode}\n})()`, ctx)[0].json;
}

const ERREUR = {
  success: false,
  error: 'Chromium failed to print the PDF; page too large',
  error_code: 'PDF_GENERATION_FAILED',
  http_status: 502,
  // Posé par « Normalize Error », qui est AVANT le nœud de réponse et peut donc
  // encore atteindre ses amonts. C'est par l'item que le diagnostic traverse.
  _trace: { template: 'bavli-visavis', format: 'pdf',
            correlation_id: 'corr-42', source: 'validation' },
};
// La même erreur telle qu'elle arrivait AVANT le correctif : sans diagnostic.
const ERREUR_SANS_TRACE = (() => {
  const e = { ...ERREUR }; delete e._trace; return e;
})();
const DEMANDE = {
  url: 'http://webs.local:3100/render/pdf',
  corps: {
    template: 'bavli-visavis',
    filename: 'Pesachim_20a.pdf',
    // ⚠️ volumineux et porteur de texte utilisateur : ne doit JAMAIS sortir.
    data: { massekhet: 'Pesachim', daf: '20a', paragraphes: ['SECRET-DU-DOCUMENT'.repeat(50)] },
  },
  correlation_id: 'corr-42',
};

(async () => {
  console.log('\nDOC - Render PDF — trace des échecs\n');

  console.log('Le réglage qui crée l\'angle mort est PRÉSERVÉ (le corriger serait la régression)');
  {
    verifier('saveDataSuccessExecution reste « none »',
      wf.settings.saveDataSuccessExecution, 'none');
    verifier('saveExecutionProgress reste false', wf.settings.saveExecutionProgress, false);
    // C'est le point de conception : la trace est un EFFET, pas un dossier d'exécution.
    verifier('le nœud de trace existe', typeof (noeud(NOM) || {}).type, 'string');
    verifier('c\'est un Code node', noeud(NOM).type, 'n8n-nodes-base.code');
  }

  console.log('\nLa trace part APRÈS la réponse — l\'appelant n\'attend pas Redis');
  {
    const depuis = (n) => ((wf.connections[n] || {}).main || []).map(
      (s) => (s || []).map((x) => x.node));
    verifier('Respond Error → Tracer l\'échec', depuis('Respond Error'), [[NOM]]);
    verifier('Normalize Error va toujours à Respond Error', depuis('Normalize Error'), [['Respond Error']]);
    // Une sortie depuis Normalize Error ferait courir la trace AVANT la réponse.
    verifier('le nœud n\'est pas branché en parallèle de la réponse',
      depuis('Normalize Error').flat().includes(NOM), false);
    verifier('un échec de trace ne fait pas échouer l\'exécution',
      noeud(NOM).onError, 'continueRegularOutput');
    verifier('la branche est terminale (elle ne réinjecte rien)',
      (wf.connections[NOM] || null), null);
  }

  console.log('\nCe qui est publié');
  {
    const { retour, appels } = await tracer(ERREUR, DEMANDE);
    verifier('un seul appel', appels.length, 1);
    verifier('vers /xadd', appels[0].url, 'http://host3.local:7000/xadd');
    verifier('stream dédié aux erreurs', appels[0].body.stream, 'n8n:errors:stream');
    verifier('max_len borné', appels[0].body.max_len, 5000);
    const f = appels[0].body.fields;
    verifier('event', f.event, 'document_render_failed');
    verifier('error_code', f.error_code, 'PDF_GENERATION_FAILED');
    verifier('http_status en CHAÎNE (convention des streams)', f.http_status, '502');
    verifier('template, depuis le diagnostic de l\'item', f.template, 'bavli-visavis');
    verifier('format, depuis le diagnostic de l\'item', f.format, 'pdf');
    verifier('trace_source dit QUEL accès a répondu', f.trace_source, 'validation');
    // ⚠️ `filename` N'EST PLUS PUBLIÉ. Décision du 2026-12-09 : le champ était INERTE
    // depuis le 2026-11-12 (toujours vide), et réparer le diagnostic l'aurait
    // RALLUMÉ. C'est un passe-plat — `body.filename` tel quel, à défaut
    // `massekhet_daf` — donc rien ne garantit ce qu'un appelant y met, et un nom de
    // document nomme souvent son sujet. `template` et `format` classent la panne.
    verifier('filename n\'est PLUS publié', 'filename' in f, false);
    verifier('correlation_id relayé', f.correlation_id, 'corr-42');
    verifier('horodatage en UTC avec le Z', /Z$/.test(f.failed_at), true);
    verifier('la branche ne réinjecte rien', retour, []);
  }

  console.log('\n⚠️ Ce qui ne doit JAMAIS sortir');
  {
    const { appels } = await tracer(ERREUR, DEMANDE);
    const charge = JSON.stringify(appels[0].body);
    verifier('aucune donnée du document', /SECRET-DU-DOCUMENT/.test(charge), false);
    verifier('pas de champ data', 'data' in appels[0].body.fields, false);
    verifier('aucun binaire', /binary|base64/i.test(charge), false);
    // La charge doit rester un diagnostic, pas un journal : un ordre de grandeur suffit.
    verifier('charge compacte (< 1 Ko)', charge.length < 1024, true);
  }

  console.log('\nLe message long est tronqué');
  {
    const longue = Object.assign({}, ERREUR, { error: 'x'.repeat(900) });
    const { appels } = await tracer(longue, DEMANDE);
    verifier('error_message tronqué à 300', appels[0].body.fields.error_message.length, 300);
  }

  console.log('\n⚠️ correlation_id ABSENT, jamais une chaîne vide');
  {
    // La source est désormais le diagnostic de l'item : c'est LÀ qu'il faut retirer
    // l'identifiant, sinon on teste un chemin qui n'est plus emprunté.
    const sansCorr = Object.assign({}, DEMANDE, { correlation_id: null });
    const errSansCorr = Object.assign({}, ERREUR,
      { _trace: Object.assign({}, ERREUR._trace, { correlation_id: '' }) });
    const { appels } = await tracer(errSansCorr, sansCorr);
    // Un repli `|| ''` publierait du vide qui a l'air présent : un consommateur
    // croirait tenir un identifiant d'appariement et n'apparierait rien.
    verifier('le champ n\'est pas posé du tout',
      'correlation_id' in appels[0].body.fields, false);
    verifier('mais la trace part quand même', appels.length, 1);
  }

  console.log('\nAucun accès, aucun diagnostic — le nœud reste inoffensif');
  {
    // Le pire cas : `$()` lève (réalité de cette position) ET l'item ne porte pas de
    // diagnostic. C'est EXACTEMENT ce qui se passait du 2026-11-12 au 2026-12-09, et
    // ce que la trace publiait alors — des champs vides. La trace doit malgré tout
    // partir, avec son code d'erreur, et `trace_source` doit DIRE que rien n'a été
    // trouvé plutôt que de laisser croire qu'il n'y avait rien à dire.
    const { appels, retour } = await tracer(ERREUR_SANS_TRACE, null);
    verifier('la trace part quand même', appels.length, 1);
    verifier('template vide plutôt qu\'une exception', appels[0].body.fields.template, '');
    verifier('format vide plutôt qu\'une exception', appels[0].body.fields.format, '');
    verifier('trace_source le DIT', appels[0].body.fields.trace_source, 'item-absent');
    verifier('error_code conservé', appels[0].body.fields.error_code, 'PDF_GENERATION_FAILED');
    verifier('correlation_id absent, pas vide',
      'correlation_id' in appels[0].body.fields, false);
    verifier('aucune exception remontée', retour, []);
  }

  console.log('\nLe repli par les amonts ne sert QUE si l\'accès fonctionne');
  {
    // `acces: true` modélise une position où `$()` se résout — ce n'est PAS celle du
    // nœud de trace. Le repli existe pour ne rien perdre si n8n change, pas pour
    // porter le diagnostic au quotidien.
    const { appels } = await tracer(ERREUR_SANS_TRACE, DEMANDE, { acces: true });
    verifier('template retrouvé par le repli', appels[0].body.fields.template, 'bavli-visavis');
    verifier('format retrouvé par le repli', appels[0].body.fields.format, 'pdf');
    verifier('correlation_id retrouvé par le repli',
      appels[0].body.fields.correlation_id, 'corr-42');
    verifier('mais trace_source dit que le diagnostic manquait',
      appels[0].body.fields.trace_source, 'item-absent');
    verifier('et filename n\'est pas publié pour autant',
      'filename' in appels[0].body.fields, false);
  }

  console.log('\nUne panne du service de trace n\'altère rien');
  {
    const { appels, retour, journal } = await tracer(ERREUR, DEMANDE, { panne: true });
    verifier('l\'appel a bien été tenté', appels.length, 1);
    verifier('aucune exception remontée', retour, []);
    verifier('la panne est journalisée', journal.some((m) => /trace non publiée/.test(m)), true);
    verifier('timeout court, pour ne pas retenir l\'exécution', appels[0].timeout, 5000);
  }

  console.log('\nSans URL de service, le nœud est inoffensif');
  {
    const { appels, retour, journal } = await tracer(ERREUR, DEMANDE, { envUrl: null });
    verifier('aucun appel', appels.length, 0);
    verifier('aucune exception', retour, []);
    verifier('et c\'est dit dans le journal',
      journal.some((m) => /REDIS_XADD_SERVICE_URL absent/.test(m)), true);
  }

  console.log('\n⚠️ Les quatre clés de rétention sont PRÉSENTES, pas seulement fausses');
  {
    // Mesuré le 2026-12-08 : le conteneur n8n ne porte AUCUNE variable
    // EXECUTIONS_DATA_*, donc une clé absente retombe sur le défaut interne de n8n,
    // qui CONSERVE. Prouvé par les deux seules exécutions en « error » du parc,
    // toutes deux sur des workflows à clé absente. Ici deux clés manquaient, et un
    // échec NON rattrapé aurait laissé le corps complet de la requête en base.
    for (const cle of ['saveDataSuccessExecution', 'saveDataErrorExecution',
                       'saveManualExecutions', 'saveExecutionProgress']) {
      verifier(`${cle} est présente`, cle in wf.settings, true);
    }
    verifier('saveDataErrorExecution = none', wf.settings.saveDataErrorExecution, 'none');
    verifier('saveManualExecutions = false', wf.settings.saveManualExecutions, false);
  }

  console.log('\n🔴 Le diagnostic ne doit PAS partir à l\'appelant');
  {
    // Le revers du correctif : un champ ajouté à l'item est renvoyé tel quel si la
    // réponse vaut `JSON.stringify($json)`. L'enveloppe doit être EXPLICITE.
    const corps = noeud('Respond Error').parameters.responseBody;
    verifier('Respond Error ne sérialise pas l\'item entier',
      /JSON\.stringify\(\$json\)\s*\}\}/.test(corps), false);
    verifier('l\'enveloppe ne mentionne pas _trace', corps.includes('_trace'), false);
    for (const cle of ['success', 'error:', 'error_code:', 'http_status:']) {
      verifier(`l'enveloppe porte ${cle}`, corps.includes(cle), true);
    }
  }

  console.log('\nNormalize Error — le diagnostic, et ses quatre amonts');
  {
    const VALIDATION = { url: 'http://prod001.local:3100/render/epub',
                         corps: { template: 'document' }, correlation_id: 'c-1' };
    let r = normaliser({ error: { message: 'boom' } }, { 'Validate Input': VALIDATION });
    verifier('source = validation', r._trace.source, 'validation');
    verifier('template depuis la validation', r._trace.template, 'document');
    verifier('format depuis l\'URL', r._trace.format, 'epub');
    verifier('correlation_id repris', r._trace.correlation_id, 'c-1');

    // Chemin du catalogue : Validate Input n'a JAMAIS tourné.
    r = normaliser({ error: { message: 'boom' } },
                   { 'Préparer catalogue': { url: 'http://prod001.local:3100/templates' } });
    verifier('source = catalogue', r._trace.source, 'catalogue');
    verifier('format = templates', r._trace.format, 'templates');
    verifier('template vide sur ce chemin', r._trace.template, '');

    // Aucun nœud intermédiaire : il reste le webhook, toujours exécuté.
    r = normaliser({ error: { message: 'boom' } },
                   { 'Webhook (générique)': { body: { template: 'transcription',
                                                      format: 'EPUB ', correlation_id: 'c-2' } } });
    verifier('source = webhook', r._trace.source, 'webhook');
    verifier('template depuis le corps reçu', r._trace.template, 'transcription');
    verifier('format normalisé en minuscules', r._trace.format, 'epub');
    verifier('correlation_id depuis le corps', r._trace.correlation_id, 'c-2');

    // Rien du tout : le diagnostic le DIT, il ne fait pas semblant.
    r = normaliser({ error: { message: 'boom' } }, {});
    verifier('source = aucune', r._trace.source, 'aucune');
    verifier('et les champs sont vides', [r._trace.template, r._trace.format], ['', '']);

    // L'item lui-même porte la demande — cas mesuré sur DOC - Pièces commerciales.
    r = normaliser({ error: { message: 'boom' }, url: 'http://x/render/pdf',
                     corps: { template: 'bavli-visavis' }, correlation_id: 'c-3' }, {});
    verifier('source = item quand l\'item suffit', r._trace.source, 'item');
    verifier('template depuis l\'item', r._trace.template, 'bavli-visavis');

    // Le classement d'erreur ne doit pas avoir bougé.
    r = normaliser({ error: { message: '400 - "{\"error\":\"x\",\"error_code\":\"INVALID_DATA\"}"' } },
                   { 'Validate Input': VALIDATION });
    verifier('le code du service est toujours restitué', r.error_code, 'INVALID_DATA');
    verifier('le statut du service est toujours restitué', r.http_status, 400);
  }

  console.log(`\nRésultat : ${ok} ok, ${echecs.length} échec(s)\n`);
  if (echecs.length) { echecs.forEach((e) => console.log(`  - ${e}`)); process.exit(1); }
})();
