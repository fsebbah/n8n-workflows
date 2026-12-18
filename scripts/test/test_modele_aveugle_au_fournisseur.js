#!/usr/bin/env node
/**
 * LE REPLI `gpt-4o` ÉTAIT AVEUGLE AU FOURNISSEUR.
 *
 *     node scripts/test/test_modele_aveugle_au_fournisseur.js
 *
 * LE DÉFAUT
 *
 *     const model = body.model || 'gpt-4o';     // Validate Input, ligne 57
 *
 * Une seule ligne, sans aucune mention du fournisseur. Mesuré avant correctif en
 * rejouant le code du JSON :
 *
 *     body = { provider: 'anthropic', provider_api_key: 'k', text: '…' }
 *     → model = "gpt-4o"
 *
 * `gpt-4o` partait donc vers `api.anthropic.com`. Le fournisseur refuse un
 * identifiant qu'il ne connaît pas, et l'échec se lit comme une panne du relais
 * — pas comme un champ que l'appelant a oublié. On passe une demi-journée à
 * chercher chez nous ce qui manquait chez lui.
 *
 * ⚠️ POURQUOI CE DÉFAUT ARRIVE MAINTENANT. plugin-torah s'apprêtait à basculer
 * `LLM_PROVIDER_NEKUDOT_CLI` sur `anthropic` (claude-haiku-5-5) ou `mistral`
 * (mistral-large-latest). Je leur ai dit d'envoyer `model` explicitement, ce qui
 * suffit. Mais compter sur la discipline de l'appelant est exactement ce qui a
 * coûté 49 % des appels de vocalisation la veille (azy.daily, Gemini) : le code
 * doit nommer ce qui manque, pas deviner.
 *
 * ⚠️ CE QUE CE CORRECTIF NE DOIT SURTOUT PAS CHANGER — et c'est ce qui en dicte
 * la forme. Le défaut `openai` + `gpt-4o` pour un appelant qui ne pose RIEN est
 * voulu, documenté dans le nœud, et l'invite est calibrée dessus :
 *
 *     « Un appelant qui n'envoie rien doit obtenir exactement ce qu'il obtenait
 *       hier, à la nekuda près. »
 *
 * Le correctif est donc étroit. Un seul cas change :
 *
 *     provider absent              → openai + gpt-4o      INCHANGÉ (blocs 2, 3)
 *     provider: 'openai', pas de model → gpt-4o            INCHANGÉ (bloc 3)
 *     provider: 'anthropic', pas de model → REFUS NOMMÉ    NOUVEAU  (bloc 1)
 *
 * Les blocs 2 et 3 valent plus que le bloc 1 : ils protègent le chemin qui porte
 * le trafic. Un correctif qui casserait le défaut historique serait pire que le
 * défaut qu'il corrige.
 *
 * ⚠️ ET LE REFUS NE DOIT PAS LAISSER FUIR `gpt-4o` (bloc 4). Refuser tout en
 * posant quand même `model = 'gpt-4o'` dans la sortie serait un faux correctif :
 * `Recoller Vocalisation` lit `prevData.model` avec son propre repli `|| 'gpt-4o'`,
 * et une valeur posée ici réapparaîtrait ailleurs.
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

const noeud = (wf, nom) => wf.nodes.find((x) => x.name === nom) || null;

/** Rejoue le JavaScript de `Validate Input` EXTRAIT du JSON, pas une copie. */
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

const TEXTE = { text: 'בראשית ברא' };
/** Une erreur qui parle du champ `model`, quelle qu'en soit la formulation. */
const erreurModele = (vi) => (vi.errors || []).filter((e) => /\bmodel\b/.test(e));

console.log('\n1. ⚠️ LE DÉFAUT — fournisseur explicite + modèle absent = REFUS NOMMÉ');
{
  // Le cas exact que plugin-torah allait rencontrer.
  const vi = valider(Object.assign({ provider: 'anthropic', provider_api_key: 'k' }, TEXTE));
  ok('la requête est REFUSÉE', vi.valid === false,
     `valid = ${JSON.stringify(vi.valid)}`);
  ok('le refus NOMME le champ `model`', erreurModele(vi).length === 1,
     `errors = ${JSON.stringify(vi.errors)}`);
  ok('le refus nomme AUSSI le fournisseur concerné',
     erreurModele(vi).some((e) => /anthropic/.test(e)),
     `errors = ${JSON.stringify(vi.errors)}`);
  ok('⚠️ et `gpt-4o` n’est PAS parti chez anthropic',
     vi.model !== 'gpt-4o', `model = ${JSON.stringify(vi.model)}`);
}

console.log('\n2. ⚠️ NON-RÉGRESSION — l’appelant qui ne pose RIEN est intouché');
{
  // Le chemin qui porte le trafic. Il vaut plus que le bloc 1.
  const vi = valider(Object.assign({ openai_api_key: 'sk-oai' }, TEXTE));
  ok('la requête reste VALIDE', vi.valid === true,
     `errors = ${JSON.stringify(vi.errors)}`);
  egal('le fournisseur par défaut reste openai', vi.provider, 'openai');
  egal('le modèle par défaut est gpt-6-luna', vi.model, 'gpt-6-luna');
  egal('aucune erreur sur `model`', erreurModele(vi), []);
}

console.log('\n3. ⚠️ NON-RÉGRESSION — openai EXPLICITE sans modèle garde son repli');
{
  // Le repli `gpt-4o` n'est pas supprimé : il est restreint au seul fournisseur
  // pour lequel il a un sens.
  const vi = valider(Object.assign({ provider: 'openai', openai_api_key: 'sk-oai' }, TEXTE));
  ok('la requête reste VALIDE', vi.valid === true,
     `errors = ${JSON.stringify(vi.errors)}`);
  egal('le repli gpt-6-luna s’applique encore', vi.model, 'gpt-6-luna');
  // Et la casse ne doit pas faire basculer dans le refus.
  const maj = valider(Object.assign({ provider: 'OpenAI', openai_api_key: 'sk-oai' }, TEXTE));
  ok('`OpenAI` en capitales garde le repli', maj.valid === true && maj.model === 'gpt-6-luna',
     `valid=${maj.valid} model=${JSON.stringify(maj.model)}`);
}

console.log('\n4. ⚠️ LE REFUS NE DOIT PAS LAISSER FUIR UN IDENTIFIANT OPENAI');
{
  // `Recoller Vocalisation` fait `metaRelais.model || prevData.model || 'gpt-4o'`.
  // Poser 'gpt-4o' ici le ferait réapparaître plus loin, dans `vocalized_by`.
  for (const p of ['anthropic', 'google', 'mistral', 'ollama-cloud']) {
    const vi = valider(Object.assign({ provider: p, provider_api_key: 'k' }, TEXTE));
    ok(`${p} : refusé`, vi.valid === false, `valid=${vi.valid}`);
    ok(`${p} : aucun identifiant openai dans la sortie`,
       !/gpt-4o/.test(JSON.stringify(vi.model)), `model = ${JSON.stringify(vi.model)}`);
  }
}

console.log('\n5. UN MODÈLE EXPLICITE PRIME TOUJOURS, chez tous les fournisseurs');
{
  const cas = [
    ['anthropic', 'claude-haiku-5-5'],
    ['mistral', 'mistral-large-latest'],
    ['google', 'gemini-4-carbon'],
    ['openai', 'gpt-5-mini'],
  ];
  for (const [p, m] of cas) {
    const vi = valider(Object.assign({ provider: p, model: m, provider_api_key: 'k' }, TEXTE));
    ok(`${p} + ${m} : valide`, vi.valid === true, `errors = ${JSON.stringify(vi.errors)}`);
    egal(`${p} + ${m} : le modèle est transmis tel quel`, vi.model, m);
    egal(`${p} + ${m} : aucune erreur sur model`, erreurModele(vi), []);
  }
}

console.log('\n6. UN MODÈLE VIDE COMPTE COMME ABSENT, pas comme un identifiant');
{
  // `body.model = ''` passait l'ancien `||` et retombait sur gpt-4o. Une chaîne
  // blanche aussi : elle serait partie telle quelle chez le fournisseur.
  for (const vide of ['', '   ']) {
    const vi = valider(Object.assign(
      { provider: 'anthropic', model: vide, provider_api_key: 'k' }, TEXTE));
    ok(`model ${JSON.stringify(vide)} : refusé`, vi.valid === false,
       `valid=${vi.valid} model=${JSON.stringify(vi.model)}`);
  }
  // Et côté openai, un modèle vide retombe sur le repli historique.
  const oai = valider(Object.assign(
    { provider: 'openai', model: '', openai_api_key: 'sk-oai' }, TEXTE));
  egal('model "" + openai : repli gpt-6-luna', oai.model, 'gpt-6-luna');
  ok('model "" + openai : valide', oai.valid === true, JSON.stringify(oai.errors));
}

console.log('\n7. UN FOURNISSEUR INCONNU NE DOIT PAS AJOUTER UNE ERREUR INUTILE');
{
  // « model requis pour le fournisseur xyz » n'est pas actionnable quand `xyz`
  // est déjà refusé juste au-dessus. Un refus se lit, il ne s'empile pas.
  const vi = valider(Object.assign({ provider: 'gemini', provider_api_key: 'k' }, TEXTE));
  ok('refusé', vi.valid === false);
  ok('le fournisseur inconnu est nommé',
     (vi.errors || []).some((e) => /provider/.test(e)), JSON.stringify(vi.errors));
  egal('aucune erreur `model` empilée par-dessus', erreurModele(vi), []);
}

console.log('\n8. LE MODE LOT SUIT LA MÊME RÈGLE QUE LE MODE SIMPLE');
{
  // Deux sorties distinctes dans le nœud : une règle appliquée à une seule des
  // deux serait un correctif à moitié posé — c'est exactement le défaut
  // `segment_id` de la veille, six nœuds pour une seule clé.
  const lot = (extra) => valider(Object.assign(
    { items: [{ text: 'א', segment_id: 's1' }] }, extra));

  const ko = lot({ provider: 'anthropic', provider_api_key: 'k' });
  ok('lot + anthropic sans modèle : refusé', ko.valid === false,
     `valid=${ko.valid} model=${JSON.stringify(ko.model)}`);
  ok('lot : aucun modèle OpenAI posé sur anthropic',
     !/gpt-/.test(JSON.stringify(ko.model)), `model = ${JSON.stringify(ko.model)}`);

  const defaut = lot({ openai_api_key: 'sk-oai' });
  ok('lot sans fournisseur : valide', defaut.valid === true, JSON.stringify(defaut.errors));
  egal('lot sans fournisseur : gpt-6-luna', defaut.model, 'gpt-6-luna');

  const explicite = lot({ provider: 'mistral', model: 'mistral-large-latest', provider_api_key: 'k' });
  ok('lot + modèle explicite : valide', explicite.valid === true, JSON.stringify(explicite.errors));
  egal('lot + modèle explicite : transmis', explicite.model, 'mistral-large-latest');
  ok('lot : le mode est bien le mode lot', explicite.isBatch === true);
}

console.log('\n9. LE DISCRIMINANT DE RAISONNEMENT SURVIT À UN `model` NUL');
{
  // `MODELE_RAISONNEMENT.test(String(model || '').trim())` et son homologue
  // Gemini sont lus APRÈS le calcul de `model`. Un `model = null` doit les
  // traverser sans lever — une ReferenceError ici ne serait vue par aucun
  // `node --check`.
  for (const p of ['anthropic', 'google', 'mistral']) {
    const vi = valider(Object.assign({ provider: p, provider_api_key: 'k' }, TEXTE));
    ok(`${p} : le nœud rend une sortie au lieu de lever`, vi && vi._absent !== true);
    egal(`${p} : aucun effort inventé`, vi.reasoningEffort, null);
    egal(`${p} : aucun fragment inventé`, vi.reasoningConfig, null);
  }
}

console.log(`\n${reussis} contrôles réussis, ${echoues} échoués`);
process.exit(echoues === 0 ? 0 : 1);
