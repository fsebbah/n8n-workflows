#!/usr/bin/env node
/**
 * LA RÉFLEXION DE GEMINI AVALAIT LE BUDGET, ET LE DISCRIMINANT NE LA VOYAIT PAS.
 *
 *     node scripts/test/test_vocalisation_reflexion_gemini.js
 *
 * LE DÉFAUT, MESURÉ EN SERVICE (exécution 1344254, Pesachim 23b, 2026-11-29)
 *
 *     budget envoyé (max_tokens) : 1024
 *     completion_tokens          : 1024
 *     reasoning_tokens           : 1021
 *     texte rendu                : ""      finish_reason: MAX_TOKENS
 *
 * `gemini-4-carbon` dépensait 1021 de ses 1024 jetons en réflexion et ne rendait
 * rien. Sur la seule journée du 2026-11-29 : 315 appels de vocalisation sur 642
 * (49 %) ont rendu du vide et ont été facturés.
 *
 * POURQUOI LE DISCRIMINANT NE LE VOYAIT PAS
 *
 *     const modeleRaisonne = provider === 'openai'
 *       && MODELE_RAISONNEMENT.test(String(model || '').trim());
 *
 * Gemini était exclu DEUX FOIS : par le fournisseur codé en dur, et par une
 * expression qui ne connaît que `gpt-5*` et `o1`–`o9`. Ni effort transmis, ni
 * marge de budget ajoutée.
 *
 * ⚠️ ET ÉLARGIR L'EXPRESSION AURAIT ÉTÉ UN FAUX CORRECTIF. Mesuré dans le relais :
 * seule la branche OpenAI lit `reasoning_effort` ; les branches Gemini et Anthropic
 * ne lisent que `reasoning_config`. Mettre `reasoningEffort = 'minimal'` pour un
 * modèle google n'aurait RIEN envoyé à Gemini — juste ajouté 1024 jetons de marge,
 * que la réflexion aurait avalés à son tour.
 *
 * CE QUE DIT LA DOCUMENTATION GOOGLE (lue le 2026-11-29)
 *
 *  - « You cannot disable thinking for Gemini 4 Carbon » — la réflexion est
 *    INDÉSACTIVABLE : le budget doit l'absorber, on ne peut pas la supprimer ;
 *  - « max_output_tokens applies to the combined total of thinking tokens and
 *    output tokens » ; une limite basse « returns truncated or empty output
 *    (while still billing for any thinking tokens generated) » — exactement notre
 *    mesure ;
 *  - `thinkingLevel` vaut low | medium (défaut sur carbon) | high ;
 *  - ⚠️ `thinkingBudget` ET `thinking_level="MINIMAL"` sont REFUSÉS en 400 sur
 *    Gemini 4. Les envoyer ferait passer 49 % d'échec à 100 %.
 *
 * ⚠️ LE POINT DE CONCEPTION QUI COMPTE PLUS QUE LE CORRECTIF
 *
 * `thinkingLevel` n'existe pas avant Gemini 3 : l'envoyer à un `gemini-2.5` serait
 * un 400. Le défaut est donc construit pour être SÛR sur un modèle inconnu — pas
 * de fragment envoyé, seulement la marge de budget, qui ne peut rien casser. La
 * reconnaissance du modèle n'achète qu'une optimisation ; elle ne conditionne plus
 * la correction. C'est la leçon de l'expression régulière qui a raté Gemini, et le
 * bloc 3 est là pour qu'on ne la réapprenne pas.
 *
 * ⚠️ CE QUE CETTE SUITE PROTÈGE EN PRIORITÉ : le chemin par DÉFAUT (openai +
 * gpt-4o), qui est celui qui fonctionne et qui porte le trafic. Le bloc 5 vérifie
 * que son corps d'appel est inchangé, à l'octet. Il vaut plus que les nouveaux.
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

const WORKER = JSON.parse(fs.readFileSync(
  path.join(RACINE, 'workflows', 'Torah_Vocalization_Worker.json'), 'utf8'));
const RELAIS = JSON.parse(fs.readFileSync(
  path.join(RACINE, 'workflows', 'LLM_-_Call_Messages.json'), 'utf8'));

const noeud = (wf, nom) => wf.nodes.find((x) => x.name === nom) || null;

function valider(body) {
  const n = noeud(WORKER, 'Validate Input');
  if (!n) return { _absent: true };
  const hook = { body: body, headers: { 'x-project-id': 'torah' } };
  const sortie = new Function('$input', '$', '$env', n.parameters.jsCode)(
    { first: () => ({ json: hook }), all: () => [{ json: hook }] },
    (autre) => {
      if (autre !== 'Webhook Trigger') throw new Error(`nœud « ${autre} » non fourni`);
      return { first: () => ({ json: hook }), all: () => [{ json: hook }] };
    }, {});
  return sortie[0].json;
}

// Le corps envoyé au relais est une EXPRESSION n8n : on l'évalue comme n8n le fait.
function corpsAppel(json) {
  const n = noeud(WORKER, 'Vocaliser (LLM)');
  if (!n) return { _absent: true };
  const expr = String(n.parameters.jsonBody).replace(/^=\{\{/, '').replace(/\}\}$/, '');
  return JSON.parse(new Function('$json', `return (${expr});`)(json));
}

/** L'état d'un item tel qu'il arrive à `Vocaliser (LLM)` en mode simple. */
const item = (vi, texte) => Object.assign({}, vi, { text: texte, _tranche: 1, _nbNbTranches: 1 });

const BASE = { project_id: 'torah', text: 'טקסט', context: { traite: 'Pesachim', page: '23b' } };
const google = (model) => Object.assign({}, BASE,
  { provider: 'google', model: model, provider_api_key: 'k-google' });
const openai = (model) => Object.assign({}, BASE,
  { provider: 'openai', model: model, openai_api_key: 'sk-oai' });

console.log('\n1. ⚠️ LE DÉFAUT — Gemini 4 doit recevoir un pilotage de réflexion');
{
  const vi = valider(google('gemini-4-carbon'));
  egal('un fragment thinkingConfig est construit', vi.reasoningConfig,
       { thinkingConfig: { thinkingLevel: 'low' } });
  egal('aucun reasoning_effort n’est inventé pour google', vi.reasoningEffort, null);
  const c = corpsAppel(item(vi, 'טקסט קצר'));
  egal('le fragment part bien au relais', c.reasoning_config,
       { thinkingConfig: { thinkingLevel: 'low' } });
  ok('⚠️ aucun `thinkingBudget` (refusé en 400 sur Gemini 4)',
     JSON.stringify(c).indexOf('thinkingBudget') === -1);
  ok('⚠️ aucun niveau MINIMAL (refusé en 400 sur Gemini 4)',
     !/minimal/i.test(JSON.stringify(c.reasoning_config || {})));
}

console.log('\n2. ⚠️ LE BUDGET DOIT ABSORBER UNE RÉFLEXION INDÉSACTIVABLE');
{
  const vi = valider(google('gemini-4-carbon'));
  const c = corpsAppel(item(vi, 'טקסט קצר'));
  // Le cas mesuré : texte court ⇒ l'ancien code retombait sur le plancher 1024,
  // que la réflexion consommait à 1021.
  ok('le budget dépasse largement les 1021 jetons de réflexion mesurés',
     c.max_tokens >= 4096, `max_tokens = ${c.max_tokens}`);
  egal('plancher + marge google', c.max_tokens, 1024 + 4096);
  // Et il reste borné : pas de plafond ouvert sur un texte long.
  const long = corpsAppel(item(vi, 'א'.repeat(20000)));
  egal('le plafond global tient', long.max_tokens, 16000);
}

console.log('\n3. ⚠️ LE DÉFAUT DOIT ÊTRE SÛR SUR UN MODÈLE NON RECONNU');
{
  // `thinkingLevel` n'existe pas avant Gemini 3 : l'envoyer serait un 400. Un
  // modèle google non reconnu ne doit recevoir AUCUN fragment — mais garder la
  // marge, qui ne peut rien casser.
  for (const m of ['gemini-2.5-flash', 'gemini-2.0-pro', 'un-modele-inconnu']) {
    const vi = valider(google(m));
    egal(`${m} · aucun fragment envoyé`, vi.reasoningConfig, null);
    const c = corpsAppel(item(vi, 'טקסט קצר'));
    ok(`${m} · aucun reasoning_config dans le corps`,
       c.reasoning_config === undefined || c.reasoning_config === null,
       JSON.stringify(c.reasoning_config));
    ok(`${m} · la marge s’applique quand même`, c.max_tokens >= 4096,
       `max_tokens = ${c.max_tokens}`);
  }
  // Et Gemini 3 comme Gemini 4 sont pilotables.
  for (const m of ['gemini-3-pro', 'gemini-4-argon', 'google/gemini-4-carbon']) {
    egal(`${m} · pilotable`, valider(google(m)).reasoningConfig,
         { thinkingConfig: { thinkingLevel: 'low' } });
  }
}

console.log('\n4. l’appelant garde la main');
{
  const perso = { thinkingConfig: { thinkingLevel: 'high' } };
  const vi = valider(Object.assign(google('gemini-4-carbon'), { reasoning_config: perso }));
  egal('le fragment de l’appelant n’est pas écrasé', vi.reasoningConfig, perso);
  const viCtx = valider(Object.assign(google('gemini-4-carbon'),
    { context: { traite: 'Pesachim', page: '23b', reasoning_config: perso } }));
  egal('… y compris posé dans le contexte', viCtx.reasoningConfig, perso);
}

console.log('\n5. ⚠️⚠️ NON-RÉGRESSION — le chemin par DÉFAUT ne change pas d’un octet');
{
  // ⚠️ CE BLOC INSCRIVAIT LE DÉFAUT (retourné le 2026-12-19, azy.daily#881).
  // Il disait « openai + gpt-4o porte le trafic » — vrai quand il a été écrit. Le
  // 2026-12-18 le modèle a été remplacé par `gpt-6-luna` SANS revoir la prémisse :
  // celui-là RAISONNE, et sans effort imposé il dépense tout le budget. Mesuré sur
  // l'exécution 1436364 : 2048 jetons sur 2048 passés à raisonner, texte VIDE en
  // HTTP 200, 8 items perdus. Deux suites gardaient cette prémisse, ce qui explique
  // qu'une campagne verte ait pu casser la production.
  // Ne pas remettre `null` sans avoir MESURÉ qu'un modèle OpenAI du catalogue
  // refuse `reasoning_effort` — `gpt-4o` et `gpt-5-mini` sont retirés.
  const vi = valider(openai('gpt-6-luna'));
  egal('⚠️ un effort minimal est imposé à tout modèle OpenAI', vi.reasoningEffort, 'minimal');
  egal('aucun fragment inventé', vi.reasoningConfig, null);
  const c = corpsAppel(item(vi, 'טקסט קצר'));
  egal('⚠️ et le corps le porte', c.reasoning_effort, 'minimal');
  ok('aucun reasoning_config dans le corps', c.reasoning_config === undefined);
  // La règle reste bornée au fournisseur : Gemini n'invente toujours pas d'effort,
  // sa réflexion étant bornée par `thinkingLevel` et non par le plafond de jetons.
  egal("google n'est pas touché par la règle OpenAI",
       valider(google('gemini-4-carbon')).reasoningEffort, null);
  // ⚠️ 2026-12-18 : la marge de 1024 vaut désormais pour TOUT modèle OpenAI, pas
  // seulement ceux qu'une liste blanche de noms reconnaissait — sinon `gpt-6-luna`
  // partait sans slack et le raisonnement tronquait le texte en silence (#706).
  egal('plancher 1024 + marge de 1024 pour openai', c.max_tokens, 2048);
  egal('temperature préservée', c.temperature, 0.1);

  // Un modèle raisonnant d'OpenAI garde son effort ET sa marge de 1024 — chez lui
  // le raisonnement s'étend pour occuper ce qu'on lui offre, donc pas de 4096.
  const vi5 = valider(openai('gpt-5-mini'));
  egal('gpt-5-mini · effort minimal', vi5.reasoningEffort, 'minimal');
  const c5 = corpsAppel(item(vi5, 'טקסט קצר'));
  egal('gpt-5-mini · effort transmis', c5.reasoning_effort, 'minimal');
  egal('gpt-5-mini · marge de 1024, pas 4096', c5.max_tokens, 1024 + 1024);
}

console.log('\n6. le relais sait réellement acheminer ce fragment chez Gemini');
{
  // Si cette branche cessait de lire `reasoning_config`, le correctif deviendrait
  // silencieusement inopérant : c'est ce qui rendait l'ancien `reasoning_effort`
  // inutile côté google.
  const n = noeud(RELAIS, 'Gemini API');
  const jb = n ? String(n.parameters.jsonBody) : '';
  ok('`Gemini API` lit `reasoning_config`', jb.indexOf('reasoning_config') !== -1);
  ok('… et place thinkingConfig dans generationConfig',
     /generationConfig\.thinkingConfig\s*=/.test(jb));
  ok('⚠️ `Gemini API` ne lit toujours PAS `reasoning_effort` (d’où le fragment)',
     jb.indexOf('reasoning_effort') === -1);
}

console.log();
console.log(`${reussis} contrôles réussis, ${echoues} échoués`);
process.exit(echoues === 0 ? 0 : 1);
