#!/usr/bin/env node
/**
 * AUCUNE CONDITION D'IF NE DOIT PORTER UN NOM D'OPÉRATION QUE n8n IGNORE.
 *
 *     node scripts/test/test_882_operateurs_if_inexistants.js
 *
 * LE DÉFAUT, MESURÉ LE 2026-12-19 (azy.daily#882)
 * -----------------------------------------------
 * `MCP - Transcriber` n'engageait jamais son mode différé. L'exécution 1436541
 * montre l'item entrant dans `Mode différé ?` AVEC un `callback_url` non vide,
 * et l'IF le routant sur sa sortie « faux ».
 *
 * La condition écrivait `operation: 'isNotEmpty'`. Ce nom N'EXISTE PAS dans le
 * moteur de filtre de n8n : ses opérations unaires se nomment `notEmpty`,
 * `empty`, `exists` et `notExists`. Un nom inconnu ne lève pas — il tombe au
 * travers du `switch` et rend **false**, toujours, quelle que soit la valeur.
 *
 * Vérifié contre le moteur lui-même (`executeFilter` de n8n-workflow) :
 *
 *     isNotEmpty  « https://… »  → false      notEmpty  « https://… » → true
 *     isNotEmpty  « »            → false      notEmpty  « »           → false
 *     isEmpty     « »            → false      empty     « »           → true
 *
 * Soit 31 conditions mortes dans 20 workflows ACTIFS, en trois gravités :
 *  - la branche « valide » d'un `Validate Input` est inatteignable → l'outil
 *    répond toujours par son erreur (academic/google/news/youtube-searcher,
 *    web-scraper, chart-generator, metadata/table-extractor, documents-save,
 *    les trois LEARNING, channels private-check) ;
 *  - une branche de rappel ne part jamais → le mode différé n'existe pas
 *    (transcriber, youtube-transcribe, image-generator, classroom-sync) ;
 *  - `LEARNING - Generate Worker` : 146 687 exécutions dont la condition lit
 *    `$json.propertyName`, le nom de champ PAR DÉFAUT de n8n, jamais configuré.
 *
 * POURQUOI UN TEST DE FORME NE SUFFISAIT PAS
 * ------------------------------------------
 * Une liste blanche de noms écrite à la main se périmerait avec n8n. Ce fichier
 * interroge donc LE MOTEUR : pour chaque opération rencontrée dans le parc, il
 * lui soumet une valeur qui doit passer et une qui doit échouer, et exige que
 * l'opération DISCRIMINE. Un nom inconnu rend la même chose des deux côtés.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const RACINE = path.resolve(__dirname, '..', '..');
const MOTEUR = '/home/fsebb/.n8n/nodes/node_modules/n8n-workflow';

let reussis = 0;
const echecs = [];
function ok(nom, condition, detail) {
  if (condition) reussis++;
  else echecs.push(nom + (detail ? ` — ${detail}` : ''));
}

let executeFilter;
try {
  ({ executeFilter } = require(MOTEUR));
} catch (e) {
  console.log(`❌ moteur de filtre n8n introuvable : ${MOTEUR}`);
  console.log('   Ce test MESURE le comportement de n8n, il ne le devine pas.');
  console.log('   Sans le paquet, il ne peut rien affirmer : échec volontaire.');
  process.exit(1);
}

/** Évalue UNE condition unaire sur une valeur, avec le moteur de n8n. */
const evaluer = (operation, type, valeur) => {
  try {
    return executeFilter({
      options: { caseSensitive: true, leftValue: '', typeValidation: 'loose' },
      // ⚠️ PAS de `rightValue`. Un opérateur unaire ne la lit pas, mais le moteur
      // la VALIDE quand même contre le type déclaré : une chaîne vide face à un
      // type `array` ou `object` lève une « Conversion error » qui n'a rien à voir
      // avec l'opération. C'est le deuxième faux positif que ce harnais a produit,
      // après le couple d'épreuve d'`exists` — un garde-fou qui crie à tort est
      // pire que pas de garde-fou, puisqu'on finit par ne plus le lire.
      conditions: [{ leftValue: valeur, operator: { type, operation } }],
      combinator: 'and',
    }, { itemIndex: 0 });
  } catch (e) {
    // Le moteur lève une `FilterError` quand la valeur ne convient pas au type
    // déclaré. C'est un troisième résultat, distinct de true et de false, et il
    // compte comme une discrimination : il ne passe pas en silence.
    return `LEVÉE:${e.message}`;
  }
};

// Valeurs d'épreuve : l'une doit passer, l'autre non — peu importe laquelle,
// seul compte que l'opération fasse la DIFFÉRENCE.
//
// ⚠️ LE COUPLE D'ÉPREUVE DÉPEND DE LA FAMILLE, et s'y tromper fabrique un faux
// positif. `exists` ne teste pas la vacuité mais la PRÉSENCE : une chaîne vide
// existe, donc `exists('')` vaut true — à juste titre. L'opposer à une chaîne
// pleine ne discrimine donc rien, et un premier jet de ce test a signalé à tort
// trois conditions saines, dont le `Should Save?` du Vocalization Worker qui
// fonctionne en production. Pour cette famille, l'opposé d'une valeur est son
// ABSENCE.
const VIDE = { string: '', array: [], object: {}, number: 0, boolean: false, any: '' };
const PLEIN = { string: 'du texte', array: [1], object: { a: 1 }, number: 1, boolean: true, any: 'du texte' };
const epreuves = (operation, type) => (/exists$/i.test(operation)
  ? [PLEIN[type] ?? PLEIN.any, undefined]
  : [PLEIN[type] ?? PLEIN.any, VIDE[type] ?? VIDE.any]);
const UNAIRES = /^(?:is)?(?:not)?(?:Empty|Exists)$/i;

/** Toute condition, quelle que soit sa profondeur : IF, Switch, Filter. */
function* conditionsProfondes(obj) {
  if (Array.isArray(obj)) {
    for (const v of obj) yield* conditionsProfondes(v);
  } else if (obj && typeof obj === 'object') {
    if (Array.isArray(obj.conditions)) {
      for (const c of obj.conditions) if (c && typeof c === 'object') yield c;
    }
    for (const v of Object.values(obj)) yield* conditionsProfondes(v);
  }
}

// ═════════════════════════════════════════════════════════════════════════════
// 1 · LE MOTEUR : les noms valides discriminent, les inventés non
// ═════════════════════════════════════════════════════════════════════════════
{
  for (const op of ['notEmpty', 'empty', 'exists', 'notExists']) {
    const [plein, vide] = epreuves(op, 'string');
    ok(`\`${op}\` discrimine`, evaluer(op, 'string', plein) !== evaluer(op, 'string', vide),
       `rend ${evaluer(op, 'string', plein)} des deux côtés`);
  }
  // ⚠️ Et la preuve que le couple d'épreuve compte : opposé à une chaîne VIDE,
  // `exists` ne discrimine pas non plus — sans que ce soit un défaut.
  ok('⚠️ `exists` ne distingue pas le vide du plein (et c\'est normal)',
     evaluer('exists', 'string', 'du texte') === evaluer('exists', 'string', ''));
  // Contre-épreuve : les deux noms trouvés dans le parc ne discriminent PAS.
  for (const op of ['isNotEmpty', 'isEmpty']) {
    ok(`⚠️ \`${op}\` ne discrimine pas — c'est le défaut`,
       evaluer(op, 'string', 'du texte') === evaluer(op, 'string', ''));
    ok(`⚠️ et \`${op}\` rend toujours false`, evaluer(op, 'string', 'du texte') === false);
  }
}

// ═════════════════════════════════════════════════════════════════════════════
// 2 · AUCUN WORKFLOW DU PARC NE PORTE UN OPÉRATEUR UNAIRE QUI NE DISCRIMINE PAS
// ═════════════════════════════════════════════════════════════════════════════
{
  const dossier = path.join(RACINE, 'workflows');
  const fichiers = fs.readdirSync(dossier).filter((f) => f.endsWith('.json'));
  let vues = 0;
  const morts = [];

  for (const f of fichiers) {
    let wf;
    try { wf = JSON.parse(fs.readFileSync(path.join(dossier, f), 'utf8')); }
    catch (e) { ok(`${f} est du JSON valide`, false, e.message); continue; }
    for (const n of wf.nodes || []) {
      // ⚠️ ANGLE MORT CORRIGÉ LE 2026-12-19 : ce test ne regardait que
      // `parameters.conditions`, la forme d'un nœud IF. Les conditions d'un **Switch**
      // vivent sous `parameters.rules.values[].conditions`, et n'étaient donc JAMAIS
      // inspectées. C'est ainsi que `MCP - PDF Extractor` a survécu à la première
      // passe : ses DEUX routes (`pdf_url` et `$binary`) portaient un opérateur mort,
      // tout appel tombait sur `Error: No Input` — et l'outil est publié au registre
      // MCP sous `pdf-extractor`. Zéro succès depuis toujours, ce qui concordait sans
      // que personne ne le lise.
      // On cherche désormais toute structure `{conditions:[…]}`, où qu'elle soit.
      for (const cond of conditionsProfondes(n.parameters || {})) {
        const op = (cond.operator || {}).operation;
        const type = (cond.operator || {}).type || 'string';
        if (!op || !UNAIRES.test(op)) continue;
        vues++;
        const [plein, vide] = epreuves(op, type);
        if (evaluer(op, type, plein) === evaluer(op, type, vide)) {
          morts.push(`${wf.name} / ${n.name} : operation="${op}" (type ${type})`);
        }
      }
    }
  }
  ok('des opérateurs unaires ont bien été inspectés', vues > 0, `${vues} trouvés`);
  ok(`⚠️ aucun opérateur unaire mort dans le parc (${vues} inspectés)`,
     morts.length === 0, morts.length ? `${morts.length} morts :\n       ` + morts.join('\n       ') : '');
}

// ═════════════════════════════════════════════════════════════════════════════
// 3 · LES CONDITIONS CORRIGÉES FONT VRAIMENT CE QU'ON ATTEND D'ELLES
// ═════════════════════════════════════════════════════════════════════════════
// Renommer sans vérifier le SENS retournerait la branche : `empty` et `notEmpty`
// sont opposés, et se tromper d'un enverrait tout le trafic dans l'erreur.
{
  const cas = [
    ['MCP_-_Transcriber', 'Mode différé ?', 'https://exemple/cb', true],
    ['MCP_-_Transcriber', 'Mode différé ?', '', false],
    ['MCP_-_Transcriber', 'Rappel attendu ?', 'https://exemple/cb', true],
    ['MCP_-_Google_Searcher', 'Validate Input', 'une requête', true],
    ['MCP_-_Google_Searcher', 'Validate Input', '', false],
    ['MCP_-_Table_Extractor', 'Has Callback URL?', 'https://exemple/cb', true],
  ];
  for (const [stem, nom, valeur, attendu] of cas) {
    let wf;
    try { wf = JSON.parse(fs.readFileSync(path.join(RACINE, 'workflows', `${stem}.json`), 'utf8')); }
    catch (e) { ok(`${stem} lisible`, false, e.message); continue; }
    const n = (wf.nodes || []).find((x) => x.name === nom);
    if (!n) { ok(`${stem} / ${nom} existe`, false); continue; }
    const c = n.parameters.conditions;
    const cond = (c.conditions || [])[0];
    if (!cond) { ok(`${stem} / ${nom} porte une condition`, false); continue; }
    const r = evaluer(cond.operator.operation, cond.operator.type || 'string', valeur);
    ok(`${nom} (${stem}) sur ${JSON.stringify(valeur).slice(0, 22)} → ${attendu}`, r === attendu,
       `obtenu ${r} avec operation="${cond.operator.operation}"`);
  }
}

console.log(`\n${reussis} contrôles réussis, ${echecs.length} échoués`);
if (!echecs.length) process.exit(0);
for (const e of echecs) console.log('   · ' + e);
process.exit(1);
