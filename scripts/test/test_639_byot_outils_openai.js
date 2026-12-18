#!/usr/bin/env node
/**
 * Les outils OpenAI de #639 lisent la clé de l'appelant, et plus aucune credential.
 *
 *     node scripts/test/test_639_byot_outils_openai.js
 *
 * Le cas de référence, mesuré le 2026-12-18
 * -----------------------------------------
 * Quatre workflows portaient un nœud OpenAI NATIF dont la credential `openAiApi`
 * référençait `openai-credentials`. Mesuré sur `credentials_entity` : l'instance
 * compte 6 credentials, AUCUNE de type `openAiApi`. La référence était pendante,
 * donc ces outils ne facturaient rien — ils échouaient à chaque appel. Compteur
 * cumulatif `workflow_statistics` : 0 succès ET 0 erreur, `latestEvent` « jamais ».
 * Ils étaient pourtant publiés au registre vivant (v4.4, 240 outils).
 *
 * Décision de Franck du 2026-12-18 : BYOT, pas de credential partagée.
 *
 * Ce que ce test protège
 * ----------------------
 *  - plus aucune credential ni aucune trace de `openai-credentials` ;
 *  - plus aucun nœud de type `n8n-nodes-base.openAi` (il ne sait lire une clé que
 *    depuis une credential stockée — la conversion est structurelle, pas un réglage) ;
 *  - la clé est lue dans les QUATRE noms du contrat de `MCP - Text Generator`, et son
 *    absence rend une erreur NOMMÉE, pas un 500 du fournisseur ;
 *  - le nœud HTTP lit la sortie de `Validate Input`, jamais `$env` ;
 *  - ⚠️ la forme de réponse a changé avec le nœud : `$json.message.content` (natif)
 *    devient `$json.choices[0].message.content`. Un oubli ici rendrait `undefined`
 *    dans un `success: true` — défaut muet, c'est le vrai risque de la conversion ;
 *  - un échec amont ne devient PAS un `success: true` ;
 *  - la clé ne ressort jamais dans la réponse.
 *
 * Le test exécute le JavaScript extrait du JSON : c'est le code importé qui est testé.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const RACINE = path.resolve(__dirname, '..', '..');
const echecs = [];
let total = 0;

function controle(libelle, obtenu, attendu) {
  total++;
  const ok = JSON.stringify(obtenu) === JSON.stringify(attendu);
  const vu = JSON.stringify(obtenu);
  console.log(`  ${ok ? '✅' : '❌'} ${libelle.padEnd(60)} ${vu && vu.length > 40 ? vu.slice(0, 40) + '…' : vu}`
    + (ok ? '' : `  (attendu ${JSON.stringify(attendu)})`));
  if (!ok) echecs.push(libelle);
}

function execCode(src, entree, prev) {
  if (typeof src !== 'string') return { erreur: 'code absent' };
  try {
    const r = vm.runInNewContext(`(function(){${src}})()`, {
      $input: { first: () => ({ json: entree }), all: () => [{ json: entree }] },
      $: () => ({ first: () => ({ json: prev }) }),
      JSON, Object, Array, String, Number, Math, RegExp, Date, parseFloat, parseInt, isNaN,
    }, { timeout: 5000 });
    return Array.isArray(r) ? r[0].json : (r && r.json !== undefined ? r.json : r);
  } catch (e) {
    return { erreur: `a levé ${e.message}` };
  }
}

const CLE = 'sk-essai-ne-doit-jamais-ressortir';

// Les trois outils `chat/message`. Le TTS (`audio/generate`, binaire) est traité à part.
const OUTILS = [
  {
    stem: 'MCP_-_Code_Generator',
    appel: 'OpenAI Generate Code',
    format: 'Format Output',
    champ: 'prompt',
    corpsValide: { prompt: 'écris un tri' },
    corpsIncomplet: {},
  },
  {
    stem: 'MCP_-_Entity_Extractor',
    appel: 'OpenAI Extract Entities',
    format: 'Parse Response',
    champ: 'text',
    corpsValide: { text: 'Paris, 1789' },
    corpsIncomplet: {},
  },
  {
    stem: 'MCP_-_Text_Classifier',
    appel: 'Single Label Classification',
    format: 'Format Single Label',
    champ: 'text',
    corpsValide: { text: 'bonjour', categories: ['a', 'b'] },
    corpsIncomplet: { text: 'bonjour' },   // categories manquant
  },
];

for (const o of OUTILS) {
  const brut = fs.readFileSync(path.join(RACINE, 'workflows', `${o.stem}.json`), 'utf8');
  const W = JSON.parse(brut);
  const nd = nom => W.nodes.find(x => x.name === nom);
  console.log(`\n── ${W.name}`);

  // (1) plus aucune credential, plus aucune trace de la référence pendante
  const avecCred = W.nodes.filter(n => (n.credentials || {}).openAiApi).map(n => n.name);
  controle('aucun nœud ne porte de credential openAiApi', avecCred, []);
  // ⚠️ Le premier jet de ce contrôle attrapait sa propre documentation : le commentaire
  // de `Validate Input` NOMME `openai-credentials` pour expliquer la panne, et c'est
  // précisément ce commentaire qui m'a permis de la trouver dans `MCP - Text Generator`.
  // Ce qui doit disparaître, c'est la RÉFÉRENCE, pas la mention. On vérifie donc qu'aucun
  // nœud ne porte de bloc `credentials`, et que le nom ne subsiste qu'en commentaire.
  controle('plus aucun nœud ne porte de bloc credentials',
    W.nodes.filter(n => n.credentials && Object.keys(n.credentials).length).map(n => n.name), []);
  const horsCommentaire = W.nodes.flatMap(n => {
    const code = (n.parameters || {}).jsCode || '';
    const reste = JSON.stringify(Object.assign({}, n.parameters, { jsCode: undefined }));
    const lignesCode = code.split('\n').filter(l => !l.trim().startsWith('//') && l.includes('openai-credentials'));
    return [...lignesCode, ...(reste.includes('openai-credentials') ? [`${n.name} (paramètre)`] : [])];
  });
  controle('« openai-credentials » ne subsiste qu\'en commentaire', horsCommentaire, []);

  // (2) plus aucun nœud natif : il ne sait pas lire une clé du corps
  const natifs = W.nodes.filter(n => n.type === 'n8n-nodes-base.openAi').map(n => n.name);
  controle('aucun nœud n8n-nodes-base.openAi', natifs, []);

  // (3) le nœud d'appel lit la sortie de Validate Input, jamais $env
  const appel = nd(o.appel);
  controle(`${o.appel} est un httpRequest`, appel && appel.type, 'n8n-nodes-base.httpRequest');
  const entetes = JSON.stringify((appel.parameters.headerParameters || {}).parameters || []);
  controle('Authorization lit $json.openaiApiKey',
    /Bearer \{\{ \$json\.openaiApiKey \}\}/.test(entetes), true);
  controle('aucun $env dans tout le workflow', /\$env/.test(brut), false);
  controle('appelle bien /v1/chat/completions',
    String(appel.parameters.url).includes('api.openai.com/v1/chat/completions'), true);

  // (4) les quatre noms du contrat de Text Generator, et l'absence NOMMÉE
  const vi = nd('Validate Input');
  controle('Validate Input est un Code node', vi && vi.type, 'n8n-nodes-base.code');
  const src = (vi.parameters || {}).jsCode;
  for (const [nom, corps] of [
    ['body.openai_api_key', { ...o.corpsValide, openai_api_key: CLE }],
    ['context.openai_api_key', { ...o.corpsValide, context: { openai_api_key: CLE } }],
    ['plugin_context.api_keys.openai', { ...o.corpsValide, plugin_context: { api_keys: { openai: CLE } } }],
    ['body.api_key', { ...o.corpsValide, api_key: CLE }],
  ]) {
    const r = execCode(src, { body: corps });
    controle(`clé acceptée via ${nom}`, r.valid === true && r.openaiApiKey === CLE, true);
  }
  const sansCle = execCode(src, { body: o.corpsValide });
  controle('clé absente → refus', sansCle.valid, false);
  controle('… et l\'erreur NOMME openai_api_key',
    /openai_api_key/.test(JSON.stringify(sansCle.errors || sansCle.erreurs || '')), true);
  const incomplet = execCode(src, { body: { ...o.corpsIncomplet, openai_api_key: CLE } });
  controle(`champ ${o.champ} manquant → refus distinct`, incomplet.valid, false);

  // (5) la forme de réponse du nœud HTTP, pas celle du nœud natif
  const aval = JSON.stringify(nd(o.format).parameters);
  controle('l\'aval ne lit plus la forme native $json.message.content',
    /\$json\.message[?.]*\.content/.test(aval), false);
  controle('l\'aval lit bien choices[0].message.content',
    /choices\[0\]|choices\?\.\[0\]/.test(aval), true);

  // (6) un échec amont ne devient pas un succès
  controle('l\'aval distingue un échec amont',
    /\$json\.error|statusCode|\berror\b/.test(aval), true);

  // (7) la clé ne ressort pas
  controle('la clé n\'est recopiée nulle part en aval', aval.includes('openaiApiKey'), false);
}

// ── Le registre doit POUVOIR annoncer la clé ───────────────────────────────
// Convertir les nœuds ne suffit pas : si le registre publie un schéma VIDE, le modèle
// ne sait pas qu'une clé est attendue, et MCP n'en envoie aucune — l'outil répond alors
// le 400 de validation. Deux défauts qui se masquent l'un l'autre (azy.mcp, 2026-12-18).
//
// ⚠️ Le motif est RELU dans `Build Registry` au lieu d'être recopié : si le registre
// change sa façon de lire les stickies, ce test tombe au lieu de rester vert sur une
// copie périmée. Et `Build Registry` ne consulte que la PREMIÈRE sticky du tableau.
console.log('\n── Le registre publie un schéma pour les trois outils');
{
  const reg = JSON.parse(fs.readFileSync(path.join(RACINE, 'workflows', 'MCP_-_Tools_-_Registry.json'), 'utf8'));
  const src = reg.nodes.find(n => n.name === 'Build Registry').parameters.jsCode;
  const litteral = /schemaMatch = stickyContent\.match\(\/(.*?)\/i\)/.exec(src);
  controle('le motif InputSchema est bien lisible dans Build Registry', !!litteral, true);
  const motif = new RegExp(litteral[1], 'i');

  for (const o of OUTILS) {
    const W = JSON.parse(fs.readFileSync(path.join(RACINE, 'workflows', `${o.stem}.json`), 'utf8'));
    const premiere = W.nodes.find(n => String(n.type).endsWith('stickyNote'));
    const m = motif.exec((premiere.parameters || {}).content || '');
    controle(`${o.stem} : la 1re sticky porte un InputSchema`, !!m, true);
    let schema = null;
    try { schema = JSON.parse(m[1]); } catch (e) { schema = { erreur: e.message }; }
    controle(`${o.stem} : le JSON du schéma est valide`, !schema.erreur, true);
    // ⚠️ RETOURNÉ le 2026-12-18, et il faut dire pourquoi : ce contrôle exigeait
    // d'abord `openai_api_key` DANS `required`. C'était un défaut de sécurité que MCP a
    // relevé — le schéma est ce que le MODÈLE voit et remplit. L'y laisser revenait à
    // charger le modèle de fournir un secret qu'il n'a pas : il en inventerait un, ou
    // recopierait une clé vue dans la conversation, qui partirait alors dans les
    // arguments d'outil, les journaux et Langfuse. La clé arrive HORS du modèle, sous
    // `plugin_context.api_keys.openai` (contrat azy.daily#791).
    const nomsDeCle = JSON.stringify(schema).match(/api_key|apiKey|openai_api_key/gi) || [];
    controle(`${o.stem} : AUCUN nom de clé dans le schéma publié`, nomsDeCle, []);
    controle(`${o.stem} : le champ métier reste requis`,
      (schema.required || []).includes(o.champ), true);
    controle(`${o.stem} : le schéma n'est plus vide`,
      Object.keys(schema.properties || {}).length > 0, true);
  }
}

// ── Discrimination : l'état d'AVANT doit échouer ────────────────────────────
console.log('\n── Les contrôles discriminent');
{
  const avant = {
    type: 'n8n-nodes-base.openAi',
    credentials: { openAiApi: { id: 'openai-credentials', name: 'OpenAI account' } },
    parameters: { resource: 'chat', operation: 'message', model: 'gpt-6-luna' },
  };
  controle('(a) le nœud natif serait détecté', avant.type === 'n8n-nodes-base.openAi', true);
  controle('(b) la credential pendante serait détectée',
    JSON.stringify(avant).includes('openai-credentials'), true);
  const avalNatif = '{"jsonOutput":"={{ JSON.parse($json.message.content) }}"}';
  controle('(c) la forme native en aval serait détectée',
    /\$json\.message[?.]*\.content/.test(avalNatif), true);
}

console.log(`\n${'='.repeat(60)}`);
if (echecs.length === 0) {
  console.log(`✅ ${total}/${total} contrôles verts`);
  process.exit(0);
}
console.log(`❌ ${echecs.length} échec(s) sur ${total}`);
for (const e of echecs.slice(0, 30)) console.log('   ·', e);
process.exit(1);
