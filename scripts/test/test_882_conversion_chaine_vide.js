#!/usr/bin/env node
/**
 * Une condition de type `array` ou `object` LÈVE sur la chaîne vide.
 *
 * Mesuré en production le 2026-12-20, exécution 1440347 de `MCP - PDF Extractor`,
 * premier passage réel du workflow depuis sa création :
 *
 *     Conversion error: the string '' can't be converted to an object [condition 0, item 0]
 *
 * La cause : `{{ $binary }}` sans pièce jointe ne résout PAS vers `{}` mais vers une
 * chaîne vide, et `typeValidation: loose` tente de la convertir vers le type déclaré.
 *
 * Contre-épreuve chiffrée sur l'évaluateur réel de n8n :
 *
 *     type/opération            ''        undefined   null
 *     number/equals             false*    false       false     (* true face à 0 : faux positif, pas une levée)
 *     number/gt                 false     false       false
 *     array/notEmpty            LÈVE      false       false
 *     object/notEmpty           LÈVE      false       false
 *     object/exists             LÈVE      false       false
 *
 * Les types `number` ne lèvent jamais : ils sont HORS de ce contrôle.
 *
 * L'invariant : aucune condition de type `array` ou `object` ne doit porter une valeur
 * gauche CALCULÉE sans garde. Une garde est ce qui normalise la valeur avant comparaison
 * (`Array.isArray`, `Object.keys`, `!!`, `||`, `?.`, `??`, `!= null`).
 *
 * Et le contrôle ne se contente pas de lire le JSON : il REJOUE l'évaluateur de n8n sur
 * les trois états, pour prouver qu'il discrimine — sans quoi il n'attraperait que sa
 * propre documentation.
 */

const fs = require('fs');
const path = require('path');

const RACINE = path.resolve(__dirname, '..', '..');
const DOSSIER = path.join(RACINE, 'workflows');

let executeFilter;
try {
  ({ executeFilter } = require('/home/fsebb/.n8n/nodes/node_modules/n8n-workflow'));
} catch (e) {
  console.log('⚠️  n8n-workflow introuvable : le rejeu de l\'évaluateur est sauté.');
}

// ── Toute condition, quelle que soit sa profondeur : IF, Switch, Filter ──────────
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

const TYPES_QUI_LEVENT = new Set(['array', 'object']);
const GARDE = /\|\||\?\.|\?\?|Object\.keys|Array\.isArray|!!|!=\s*null|!==\s*null|!==\s*undefined/;

const echecs = [];
let inspectees = 0;
let fichiers = 0;

for (const nom of fs.readdirSync(DOSSIER).filter((f) => f.endsWith('.json')).sort()) {
  let wf;
  try {
    wf = JSON.parse(fs.readFileSync(path.join(DOSSIER, nom), 'utf8'));
  } catch (e) {
    continue;
  }
  fichiers += 1;
  for (const n of wf.nodes || []) {
    if ((n.type || '').endsWith('stickyNote')) continue;
    for (const c of conditionsProfondes(n.parameters || {})) {
      const op = c.operator || {};
      if (!TYPES_QUI_LEVENT.has(op.type)) continue;
      inspectees += 1;
      const gauche = String(c.leftValue ?? '');
      if (!gauche.startsWith('=')) continue;          // littéral : rien à convertir
      if (GARDE.test(gauche)) continue;               // normalisée : sûre
      echecs.push(
        `${nom.replace(/\.json$/, '')} / ${n.name} : ` +
          `type="${op.type}" operation="${op.operation}" leftValue=${gauche.slice(0, 54)}`
      );
    }
  }
}

// ── Le contrôle discrimine-t-il ? On rejoue l'évaluateur sur les trois états ─────
const preuves = [];
if (executeFilter) {
  const evalue = (type, operation, valeur) => {
    try {
      executeFilter(
        {
          options: { caseSensitive: false, leftValue: '', typeValidation: 'loose', version: 2 },
          conditions: [{ id: 'x', leftValue: valeur, rightValue: '', operator: { type, operation, singleValue: true } }],
          combinator: 'and',
        },
        { itemIndex: 0, errorFormat: 'inline' }
      );
      return 'ok';
    } catch (e) {
      return 'leve';
    }
  };

  // a) la forme fautive DOIT lever sur ''
  for (const [type, operation] of [['object', 'notEmpty'], ['object', 'exists'], ['array', 'notEmpty']]) {
    if (evalue(type, operation, '') !== 'leve') {
      preuves.push(`${type}/${operation} devrait LEVER sur la chaîne vide — l'évaluateur a changé, ce contrôle ne vaut plus rien`);
    }
    if (evalue(type, operation, undefined) !== 'ok') {
      preuves.push(`${type}/${operation} ne devrait PAS lever sur undefined`);
    }
  }
  // b) les types number sont bien hors sujet
  for (const operation of ['equals', 'gt', 'exists']) {
    if (evalue('number', operation, '') !== 'ok') {
      preuves.push(`number/${operation} lève sur '' — le périmètre de ce contrôle est à revoir`);
    }
  }
  // c) la forme corrigée ne lève sur aucun état
  for (const v of ['', undefined, null, true, false]) {
    if (evalue('boolean', 'true', v) !== 'ok') {
      preuves.push(`boolean/true lève sur ${JSON.stringify(v)} — la forme de remplacement n'est pas sûre`);
    }
  }
}

console.log('══ Conditions array/object sur une valeur gauche calculée ══\n');
console.log(`  ${fichiers} fichiers, ${inspectees} condition(s) array/object inspectée(s)`);

if (preuves.length) {
  console.log('\n🔴 Le contrôle lui-même ne discrimine plus :');
  for (const p of preuves) console.log('   ·', p);
  process.exit(1);
}
if (executeFilter) {
  console.log('  ✅ évaluateur rejoué : la forme fautive lève sur \'\', les number non, le booléen jamais');
}

if (echecs.length === 0) {
  console.log('\n✅ aucune condition array/object sans garde — rien ne peut lever sur la chaîne vide');
  process.exit(0);
}

console.log(`\n❌ ${echecs.length} condition(s) peuvent lever sur la chaîne vide :\n`);
for (const e of echecs) console.log('   ·', e);
process.exit(1);
