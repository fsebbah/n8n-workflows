#!/usr/bin/env node
/**
 * azy.daily#638 — mode différé de MCP - Transcriber.
 *
 * Go de Franck du 2026-12-18, termes arrêtés avec l'équipe API :
 *   202 immédiat · rappel signé en hexa NU · essais successifs ESPACÉS puis
 *   échec nommé · finish_reason au premier niveau · media_resolution relayée
 *   · 404 job_not_found distingué d'un échec de transport.
 *
 * Le JS est EXTRAIT du workflow et exécuté dans un bac à sable sans require
 * ni process, comme celui de n8n.
 *
 *   node scripts/test/test_638_transcriber_mode_differe.js
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const RACINE = path.resolve(__dirname, '../..');
const WF = JSON.parse(fs.readFileSync(path.join(RACINE, 'workflows/MCP_-_Transcriber.json'), 'utf8'));

let ok = 0, ko = 0;
const T = (nom, attendu, obtenu) => {
  const bon = JSON.stringify(attendu) === JSON.stringify(obtenu);
  bon ? ok++ : ko++;
  console.log(`  ${bon ? '✅' : '❌'} ${nom.padEnd(56)} ${String(JSON.stringify(obtenu)).slice(0, 56)}`);
  if (!bon) console.log(`     attendu : ${JSON.stringify(attendu)}`);
};

const N = (nom) => {
  const n = WF.nodes.find((x) => x.name === nom);
  if (!n) throw new Error(`nœud absent : ${nom}`);
  return n;
};
const existe = (nom) => WF.nodes.some((x) => x.name === nom);

function execCode(nom, entree, precedents = {}, env = {}) {
  const code = N(nom).parameters.jsCode;
  const ctx = {
    $input: { first: () => ({ json: entree }), all: () => [{ json: entree }] },
    $: (n) => {
      if (!(n in precedents)) throw new Error(`nœud amont non fourni au test : ${n}`);
      return { first: () => ({ json: precedents[n] }) };
    },
    $env: env,
    JSON, Date, Math, String, Number, Array, Object, parseInt, parseFloat, isNaN, RegExp, Error,
    console: { log() {} },
  };
  const r = vm.runInNewContext(`(function(){${code}})()`, ctx, { timeout: 5000 });
  return Array.isArray(r) ? r[0].json : r;
}

/** Évalue une expression n8n « ={{ ... }} » avec $json fourni. */
function evalExpr(expr, $json, $env = {}) {
  const m = String(expr).match(/^=\{\{([\s\S]*)\}\}$/);
  if (!m) throw new Error(`expression non reconnue : ${expr}`);
  return vm.runInNewContext(`(${m[1]})`, { $json, $env, JSON, String, Number, Boolean });
}

const entrants = () => {
  const e = {};
  for (const [src, v] of Object.entries(WF.connections)) {
    for (const outs of (v.main || [])) for (const c of (outs || [])) (e[c.node] ||= []).push(src);
  }
  return e;
};
const sortants = (nom, i) => ((WF.connections[nom] || {}).main || [])[i]?.map((c) => c.node) || [];

const CORPS = {
  video_url: 'https://cdn.exemple.test/reunion.mp4',
  api_key: 'AIza-clef-de-l-appelant',
  job_id: 'job-638-abc',
  callback_url: 'https://chat.api.test/api/v1/video/callback?tenant_id=t1&user_id=u1&job_id=job-638-abc',
  max_tokens: 4096,
  media_resolution: 'MEDIA_RESOLUTION_LOW',
};

// ══════════════════════════════════════════════════════════════
console.log('\n1. les nœuds du mode différé existent');
for (const n of ['Mode différé ?', 'Enregistrer le contexte', 'Répondre 202',
                 'Rappel attendu ?', 'Préparer le rappel', 'Secret configuré ?',
                 'Erreur — secret absent', 'Signer le rappel', 'Envoyer le rappel',
                 'Rappel accepté ?', 'Échec du rappel']) {
  T(`nœud « ${n} »`, true, existe(n));
}

// ══════════════════════════════════════════════════════════════
console.log('\n2. le câblage : 202 avant la transcription, rappel après');
T('Valid? (vrai) → Mode différé ?', ['Mode différé ?'], sortants('Valid?', 0));
T('Mode différé ? (vrai) → Enregistrer le contexte', ['Enregistrer le contexte'], sortants('Mode différé ?', 0));
T('Mode différé ? (faux) → Transcribe (Gemini)', ['Transcribe (Gemini)'], sortants('Mode différé ?', 1));
T('Enregistrer le contexte → Répondre 202', ['Répondre 202'], sortants('Enregistrer le contexte', 0));
T('Répondre 202 → Transcribe (Gemini)', ['Transcribe (Gemini)'], sortants('Répondre 202', 0));
T('Format Response → Rappel attendu ?', ['Rappel attendu ?'], sortants('Format Response', 0));
T('Rappel attendu ? (vrai) → Préparer le rappel', ['Préparer le rappel'], sortants('Rappel attendu ?', 0));
T('Rappel attendu ? (faux) → Respond', ['Respond'], sortants('Rappel attendu ?', 1));
T('Préparer le rappel → Secret configuré ?', ['Secret configuré ?'], sortants('Préparer le rappel', 0));
T('Secret configuré ? (vrai) → Signer le rappel', ['Signer le rappel'], sortants('Secret configuré ?', 0));
T('Secret configuré ? (faux) → Erreur — secret absent', ['Erreur — secret absent'], sortants('Secret configuré ?', 1));
T('Signer le rappel → Envoyer le rappel', ['Envoyer le rappel'], sortants('Signer le rappel', 0));
T('Envoyer le rappel → Rappel accepté ?', ['Rappel accepté ?'], sortants('Envoyer le rappel', 0));
T('Rappel accepté ? (faux) → Échec du rappel', ['Échec du rappel'], sortants('Rappel accepté ?', 1));
const ent = entrants();
T('Respond a un SEUL entrant (plus Format Response)', ['Rappel attendu ?'], ent['Respond']);
T('Transcribe a DEUX entrants (sync + différé)',
  ['Mode différé ?', 'Répondre 202'].sort(), (ent['Transcribe (Gemini)'] || []).sort());

// ══════════════════════════════════════════════════════════════
console.log('\n3. Validate Input expose job_id, callback_url, media_resolution');
const v = execCode('Validate Input', { body: CORPS });
T('valide', true, v.valide);
T('job_id remonté', 'job-638-abc', v.job_id);
T('callback_url remontée entière', CORPS.callback_url, v.callback_url);
T('media_resolution remontée', 'MEDIA_RESOLUTION_LOW', v.media_resolution);
T('max_tokens lu au PREMIER niveau', 4096, v.corps.generationConfig.maxOutputTokens);
T('media_resolution relayée à Gemini', 'MEDIA_RESOLUTION_LOW', v.corps.generationConfig.mediaResolution);
const sansMr = execCode('Validate Input', { body: { ...CORPS, media_resolution: undefined } });
T('sans media_resolution : clé ABSENTE du corps Gemini', false,
  Object.prototype.hasOwnProperty.call(sansMr.corps.generationConfig, 'mediaResolution'));
T('sans media_resolution : null au premier niveau', null, sansMr.media_resolution);
const sansRappel = execCode('Validate Input', { body: { ...CORPS, callback_url: undefined, job_id: undefined } });
T('sans callback_url : null (mode synchrone)', null, sansRappel.callback_url);
T('sans job_id : null', null, sansRappel.job_id);

// ══════════════════════════════════════════════════════════════
console.log('\n4. l\'aiguillage différé, expression évaluée');
const exprMode = N('Mode différé ?').parameters.conditions.conditions[0].leftValue;
T('Mode différé ? lit callback_url', true, /callback_url/.test(exprMode));
T('avec callback_url → vrai', CORPS.callback_url, evalExpr(exprMode, v));
T('sans callback_url → vide', null, evalExpr(exprMode, sansRappel));
// ⚠️ CE CONTRÔLE ÉPINGLAIT LE DÉFAUT (corrigé le 2026-12-19, azy.daily#882).
// Il exigeait `operation === 'isNotEmpty'` — un nom que le moteur de filtre de n8n
// NE CONNAÎT PAS. Ses opérations unaires se nomment `notEmpty`, `empty`, `exists`
// et `notExists` ; un nom inconnu ne lève pas, il tombe au travers du `switch` et
// rend **false**, toujours. Le mode différé n'a donc jamais pu s'engager, et ce
// contrôle verrouillait précisément la cause.
//
// Il vérifiait pourtant les deux moitiés : que l'expression rend bien l'URL (deux
// lignes plus haut) et que l'opérateur porte le nom attendu. Ce qu'il ne demandait
// à personne, c'est ce que les deux donnent ENSEMBLE. On le demande au moteur.
{
  const cond = N('Mode différé ?').parameters.conditions.conditions[0];
  let executeFilter;
  try { ({ executeFilter } = require('/home/fsebb/.n8n/nodes/node_modules/n8n-workflow')); }
  catch (e) { executeFilter = null; }
  if (!executeFilter) {
    T('⚠️ moteur de filtre n8n disponible (sinon on ne mesure rien)', true, false);
  } else {
    const juge = (valeur) => executeFilter({
      options: { caseSensitive: true, leftValue: '', typeValidation: 'loose' },
      conditions: [{ leftValue: valeur, operator: cond.operator }],
      combinator: 'and',
    }, { itemIndex: 0 });
    T('⚠️ une callback_url non vide route sur VRAI', true, juge(CORPS.callback_url));
    T('⚠️ et une absente route sur FAUX', false, juge(''));
    T("⚠️ l'opérateur discrimine (un nom inconnu rendrait false des deux côtés)",
      true, juge(CORPS.callback_url) !== juge(''));
  }
}
T('Répondre 202 rend bien 202', 202, N('Répondre 202').parameters.options.responseCode);

// ══════════════════════════════════════════════════════════════
console.log('\n5. finish_reason au premier niveau, avertissement si ≠ STOP');
const reponseGemini = (finishReason, texte = 'Bonjour [00:01] le monde.') => ({
  statusCode: 200,
  body: {
    candidates: [{ finishReason, content: { parts: [{ text: texte }] } }],
    modelVersion: 'gemini-3.6-flash',
    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
  },
});
const fr = (motif) => execCode('Format Response', reponseGemini(motif), { 'Validate Input': v });
const stop = fr('STOP');
T('STOP : success', true, stop.success);
T('STOP : finish_reason au premier niveau', 'STOP', stop.finish_reason);
T('STOP : truncated faux', false, stop.truncated);
T('STOP : aucun avertissement', undefined, stop.warning);
const coupe = fr('MAX_TOKENS');
T('MAX_TOKENS : finish_reason', 'MAX_TOKENS', coupe.finish_reason);
T('MAX_TOKENS : truncated VRAI', true, coupe.truncated);
T('MAX_TOKENS : avertissement présent', true, typeof coupe.warning === 'string' && coupe.warning.length > 10);
T('MAX_TOKENS : le texte est QUAND MÊME rendu', 'Bonjour [00:01] le monde.', coupe.transcript);
const securite = fr('SAFETY');
T('SAFETY : finish_reason', 'SAFETY', securite.finish_reason);
T('SAFETY : truncated faux', false, securite.truncated);
T('SAFETY : avertissement présent', true, typeof securite.warning === 'string');
T('media_resolution renvoyée dans la réponse', 'MEDIA_RESOLUTION_LOW', stop.media_resolution);
T('job_id renvoyé dans la réponse', 'job-638-abc', stop.job_id);

// ══════════════════════════════════════════════════════════════
console.log('\n6. le rappel : octets signés = octets envoyés, et aucun secret dans la charge');
const prep = execCode('Préparer le rappel', stop, { 'Validate Input': v });
T('corps_json est une chaîne', 'string', typeof prep.corps_json);
T('corps_json == JSON.stringify(body)', JSON.stringify(prep.body), prep.corps_json);
T('callback_url portée par l\'item', CORPS.callback_url, prep.callback_url);
T('job_id dans le corps du rappel', 'job-638-abc', prep.body.job_id);
T('success dans le corps du rappel', true, prep.body.success);
T('transcript dans data', 'Bonjour [00:01] le monde.', prep.body.data.transcript);
T('finish_reason dans le corps du rappel', 'STOP', prep.body.finish_reason);
const serialise = JSON.stringify(prep);
T('AUCUNE clé de fournisseur dans l\'item du rappel', false, serialise.includes('AIza-clef-de-l-appelant'));
T('aucun champ api_key', false, Object.prototype.hasOwnProperty.call(prep, 'api_key'));
const ctxStocke = execCode('Enregistrer le contexte', v);
T('Enregistrer le contexte ne recopie PAS la clé', false, JSON.stringify(ctxStocke).includes('AIza-clef-de-l-appelant'));
T('Enregistrer le contexte garde job_id', 'job-638-abc', ctxStocke.job_id);
T('Enregistrer le contexte marque le mode', true, ctxStocke.async_mode === true || ctxStocke.mode_differe === true);

// ══════════════════════════════════════════════════════════════
console.log('\n7. la signature : préfixe sha256=, SHA256, secret d\'environnement SANS repli');
const sign = N('Signer le rappel');
T('nœud Crypto', 'n8n-nodes-base.crypto', sign.type);
T('action hmac', 'hmac', sign.parameters.action);
T('SHA256', 'SHA256', sign.parameters.type);
T('encodage hexa', 'hex', sign.parameters.encoding);
T('signe corps_json', '={{ $json.corps_json }}', sign.parameters.value);
T('secret = $env.N8N_WEBHOOK_SECRET', '={{ $env.N8N_WEBHOOK_SECRET }}', sign.parameters.secret);
T('AUCUN repli « default-secret »', false, /default-secret/.test(JSON.stringify(sign.parameters)));
T('sortie dans signature', 'signature', sign.parameters.dataPropertyName);
const envoi = N('Envoyer le rappel');
const enTetes = Object.fromEntries(envoi.parameters.headerParameters.parameters.map((p) => [p.name, p.value]));
// ⚠️ CES DEUX CONTRÔLES ÉPINGLAIENT LE DÉFAUT (corrigé le 2026-12-19, azy.daily#882).
// Le second l'affirmait même explicitement : « hexa NU, pas de préfixe sha256= ».
// Il décrivait ce que NOTRE code faisait, sans savoir ce que l'AVAL exige. L'équipe
// api a donné le contrat le 2026-12-19 : `X-N8N-Signature: sha256=<hex>`, HMAC-SHA256
// du corps brut, 401 sinon. Le hex nu aurait donc été rejeté à chaque rappel.
//
// Le défaut avait dormi parce que le nœud n'a JAMAIS tourné : la branche différée
// était inatteignable derrière un opérateur mort. Deux défauts l'un derrière
// l'autre, et réparer le premier seul aurait cassé un chemin qui marchait.
T('⚠️ en-tête X-N8N-Signature préfixé', '=sha256={{ $json.signature }}', enTetes['X-N8N-Signature']);
T('⚠️ le préfixe sha256= est bien là', true, /^=sha256=\{\{/.test(enTetes['X-N8N-Signature']));
T('⚠️ et le hex nu ne passe plus', false, enTetes['X-N8N-Signature'] === '={{ $json.signature }}');
T('AUCUN X-N8N-Secret', false, Object.keys(enTetes).some((k) => /secret/i.test(k)));
T('octets envoyés = octets signés', '={{ $json.corps_json }}', envoi.parameters.jsonBody);
T('aucune credential attachée', undefined, envoi.credentials);
T('authentification none', 'none', envoi.parameters.authentication);
const garde = N('Secret configuré ?').parameters.conditions.conditions[0];
T('le garde lit N8N_WEBHOOK_SECRET', true, /N8N_WEBHOOK_SECRET/.test(garde.leftValue));
T('Erreur — secret absent est un stopAndError', 'n8n-nodes-base.stopAndError', N('Erreur — secret absent').type);

// ══════════════════════════════════════════════════════════════
console.log('\n8. les reprises : successives, espacées, et un échec NOMMÉ');
T('retryOnFail activé', true, envoi.retryOnFail === true);
T('maxTries >= 2', true, (envoi.maxTries || 0) >= 2);
T('essais espacés de >= 3 s', true, (envoi.waitBetweenTries || 0) >= 3000);
T('un échec ne casse pas l\'exécution', 'continueRegularOutput', envoi.onError);
T('fullResponse pour LIRE le statut', true, envoi.parameters.options.response.response.fullResponse);
T('neverError pour atteindre le garde-fou', true, envoi.parameters.options.response.response.neverError);
const accepte = N('Rappel accepté ?').parameters.conditions.conditions[0];
T('le garde-fou lit statusCode', true, /statusCode/.test(accepte.leftValue));
const echec = execCode('Échec du rappel', { statusCode: 404, body: { error: 'job_not_found' } }, { 'Validate Input': v, 'Préparer le rappel': prep });
T('404 → code nommé job_not_found', 'JOB_NOT_FOUND', echec.error.code);
T('404 : non réessayable', false, echec.error.retryable);
const echec503 = execCode('Échec du rappel', { statusCode: 503, body: {} }, { 'Validate Input': v, 'Préparer le rappel': prep });
T('503 → CALLBACK_FAILED', 'CALLBACK_FAILED', echec503.error.code);
T('503 : réessayable', true, echec503.error.retryable);
const echecReseau = execCode('Échec du rappel', { error: { message: 'getaddrinfo ENOTFOUND chat.api.test' } }, { 'Validate Input': v, 'Préparer le rappel': prep });
T('transport → CALLBACK_UNREACHABLE', 'CALLBACK_UNREACHABLE', echecReseau.error.code);
T('transport distingué du 404', true, echecReseau.error.code !== echec.error.code);
T('l\'échec nomme le job', 'job-638-abc', echec.job_id);
T('l\'échec ne recopie pas la clé', false, JSON.stringify(echec).includes('AIza-clef-de-l-appelant'));

// ══════════════════════════════════════════════════════════════
console.log('\n9. le chemin synchrone n\'a pas bougé');
const vSync = execCode('Validate Input', { body: { video_url: CORPS.video_url, api_key: 'AIza-x' } });
T('sync : valide', true, vSync.valide);
T('sync : consigne par défaut de transcribe', true,
  /Transcris integralement/.test(vSync.corps.contents[0].parts[1].text));
T('sync : maxOutputTokens par défaut 16384', 16384, vSync.corps.generationConfig.maxOutputTokens);
const syncRep = execCode('Format Response', reponseGemini('STOP'), { 'Validate Input': vSync });
T('sync : Rappel attendu ? → faux', null, evalExpr(N('Rappel attendu ?').parameters.conditions.conditions[0].leftValue, syncRep));
T('sync : Respond rend 200', true, /statut/.test(N('Respond').parameters.options.responseCode));
const invalide = execCode('Validate Input', { body: { api_key: 'AIza-x' } });
T('sync : sans vidéo → refus 400', 400, invalide.statut);
T('sync : Build Error inchangé', 'BAD_REQUEST', execCode('Build Error', invalide).error.status);

// ══════════════════════════════════════════════════════════════
console.log('\n10. le bac à sable (ni require, ni process)');
for (const n of WF.nodes.filter((x) => x.type.endsWith('.code'))) {
  const nu = n.parameters.jsCode.replace(/\/\/[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/'(?:[^'\\]|\\.)*'/g, "''").replace(/"(?:[^"\\]|\\.)*"/g, '""');
  T(`${n.name} : ni require ni process`, false, /\brequire\s*\(|\bprocess\./.test(nu));
}

console.log(`\n${ko === 0 ? '✅' : '❌'} ${ok}/${ok + ko} contrôles\n`);
process.exit(ko === 0 ? 0 : 1);
