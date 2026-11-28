#!/usr/bin/env node
/**
 * Mathpix ne doit JAMAIS entraîner ses modèles sur une copie d'élève. azy.daily#743
 *
 *     node scripts/test/test_mathpix_opt_out_entrainement.js
 *
 * POURQUOI CE TEST EXISTE
 * `metadata.improve_mathpix` vaut **`true` par défaut** chez Mathpix : ne rien envoyer
 * AUTORISE la réutilisation des documents pour l'entraînement. Mesuré le 2026-11-27 :
 * `MCP - PDF OCR` (le chemin qui porte le trafic) n'envoyait aucun `metadata`, donc les
 * PDF partaient sans opt-out — alors que `MCP - Mathpix` (/v3/text) envoyait bien le
 * drapeau à `false`. Deux chemins, deux comportements, aucun signal fonctionnel : la
 * requête réussit à l'identique dans les deux cas.
 *
 * ⚠️ Ce test lit le corps RÉELLEMENT envoyé (`parameters.jsonBody`), pas un commentaire.
 * ⚠️ Et il lit `wf.nodes`, jamais `activeVersion` — instantané périmé sur 250 workflows.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const RACINE = path.resolve(__dirname, '..', '..');
let reussis = 0, echoues = 0;
function ok(nom, condition, detail) {
  if (condition) { reussis++; console.log(`  ✅ ${nom}`); }
  else { echoues++; console.log(`  ❌ ${nom}` + (detail ? `\n       ${detail}` : '')); }
}

// fichier → nœuds qui appellent Mathpix
// `mode` dit COMMENT le drapeau doit valoir false :
//   'litteral' → la valeur est écrite en dur dans le corps (chemins PDF) ;
//   'variable' → le corps relaie une variable, et c'est `Validate Input` qui porte
//                le défaut `false` (chemin image, construit ainsi depuis l'origine).
// Exiger un littéral partout était une erreur de ma part : ça aurait demandé de
// réécrire un nœud correct.
const EXIGENCES = {
  'MCP_-_PDF_OCR.json': [['Mathpix OCR (Sync)', 'litteral'], ['Mathpix OCR (Async)', 'litteral']],
  'MCP_-_Mathpix.json': [['Mathpix OCR', 'variable']],
};

for (const [fichier, noeuds] of Object.entries(EXIGENCES)) {
  const p = path.join(RACINE, 'workflows', fichier);
  ok(`${fichier} présent`, fs.existsSync(p));
  if (!fs.existsSync(p)) continue;
  const wf = JSON.parse(fs.readFileSync(p, 'utf8'));
  const parNom = {};
  for (const n of wf.nodes || []) parNom[n.name] = n;

  for (const [nom, mode] of noeuds) {
    const n = parNom[nom];
    ok(`${fichier} → nœud « ${nom} »`, !!n,
       'nœuds : ' + Object.keys(parNom).join(', ').slice(0, 200));
    if (!n) continue;
    const corps = String((n.parameters || {}).jsonBody || '');

    ok(`${nom} : envoie improve_mathpix`, corps.includes('improve_mathpix'),
       'corps : ' + corps.slice(0, 160));

    if (mode === 'litteral') {
      ok(`${nom} : improve_mathpix à false, en dur`,
         /improve_mathpix\s*:\s*false/.test(corps),
         'corps : ' + corps.slice(0, 200));
    } else {
      // Le corps relaie la variable ; le défaut vit dans `Validate Input`.
      ok(`${nom} : improve_mathpix relayé depuis Validate Input`,
         /improve_mathpix\s*:\s*[A-Za-z_$]/.test(corps),
         'corps : ' + corps.slice(0, 200));
      const v = (wf.nodes || []).find((x) => x.name === 'Validate Input');
      const src = String(((v || {}).parameters || {}).jsCode || '');
      ok(`${fichier} → Validate Input : défaut de improve_mathpix à false`,
         /improve_mathpix[^\n]*\|\|\s*false/.test(src),
         'ligne absente : le défaut n\'est plus false');
    }
    ok(`${nom} : jamais improve_mathpix à true`,
       !/improve_mathpix\s*:\s*true/.test(corps));

    // Garde-fou : l'URL reste européenne (doublon avec test_646, assumé —
    // les deux exigences portent sur la même ligne et se perdent ensemble).
    const url = String((n.parameters || {}).url || '');
    ok(`${nom} : point d'accès européen`, url.includes('eu.api.mathpix.com'),
       'url : ' + url);
  }
}

// ── Le défaut du chemin image reste surchargeable : on le CONSTATE, sans l'exiger.
// Décision en attente (azy.daily#743) : faut-il interdire à l'appelant de passer à
// `true` quand le contexte est un mineur ? Tant qu'elle n'est pas prise, ce test
// ne doit pas verrouiller un comportement que Franck n'a pas arbitré.
{
  const p = path.join(RACINE, 'workflows', 'MCP_-_Mathpix.json');
  if (fs.existsSync(p)) {
    const wf = JSON.parse(fs.readFileSync(p, 'utf8'));
    const v = (wf.nodes || []).find((n) => n.name === 'Validate Input');
    const src = String(((v || {}).parameters || {}).jsCode || '');
    const surchargeable = /body\.improve_mathpix\s*\|\|/.test(src);
    console.log(`  ℹ️  MCP - Mathpix : l'appelant ${surchargeable ? 'PEUT' : 'ne peut pas'} forcer improve_mathpix à true (décision en attente)`);
  }
}

console.log(`\n${reussis} contrôles réussis, ${echoues} échoués`);
process.exit(echoues === 0 ? 0 : 1);
