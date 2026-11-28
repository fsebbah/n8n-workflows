#!/usr/bin/env node
/**
 * Le verdict de relecture atteint la base, sous le BON nom. azy.daily#669
 *
 *     node scripts/test/test_verdict_atteint_la_base.js
 *
 * POURQUOI CE TEST EXISTE
 * Le relecteur indépendant fonctionnait depuis #585, et son verdict n'arrivait
 * nulle part. Mesuré le 2026-11-29 avec torah.api :
 *   · l'API n'enregistre QUE sous `review` ; notre `verification` était jeté
 *     SANS ERREUR — un POST le portant passe la validation et le champ n'est
 *     jamais vu (Pydantic ignore l'inconnu au premier niveau) ;
 *   · `Call Save Worker` ne l'incluait même pas dans son corps : le verdict
 *     mourait un cran AVANT le worker de sauvegarde ;
 *   · et les deux étages posaient `status: 'approved'` EN DUR, donc une
 *     traduction refusée était enregistrée comme approuvée.
 *
 * ⚠️ Le piège qui justifie les contrôles de forme : dans `review`, un champ
 * INCONNU donne un 422 — et sur `/save-batch`, c'est TOUT le lot qui tombe.
 * `divergence` en particulier ne doit pas être envoyé : l'API le calcule.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const RACINE = path.resolve(__dirname, '..', '..');
const lire = (f) => JSON.parse(fs.readFileSync(path.join(RACINE, 'workflows', f), 'utf8'));
const ROUTER = lire('Torah_Router.json');
const SAVE = lire('Torah_Save_Worker.json');

const noeud = (wf, nom) => {
  const n = wf.nodes.find((x) => x.name === nom);
  if (!n) throw new Error(`nœud « ${nom} » absent de ${wf.name}`);
  return n;
};

// Contrat arrêté avec torah.api (#669 + avenants), vérifié en prod le 2026-11-29.
const CHAMPS_REVIEW = ['approved', 'confidence', 'issues', 'suggestion', 'notes',
                       'reviewer', 'reviewed_at', 'issues_ecartees'];
const STATUTS = ['approved', 'rejected', 'unreviewed', 'draft', 'pending'];

const echecs = [];
function controle(libelle, obtenu, attendu) {
  const ok = JSON.stringify(obtenu) === JSON.stringify(attendu);
  const vu = JSON.stringify(obtenu);
  console.log(`  ${ok ? '✅' : '❌'} ${libelle.padEnd(56)} ${vu && vu.length > 48 ? vu.slice(0, 48) + '…' : vu}`
              + (ok ? '' : `  (attendu ${JSON.stringify(attendu)})`));
  if (!ok) echecs.push(libelle);
}

/** Évalue une expression n8n `={{ … }}` avec $json donné, et rend l'objet. */
function corps(wf, nom, json) {
  const expr = noeud(wf, nom).parameters.jsonBody.replace(/^=\{\{|\}\}$/g, '');
  const txt = vm.runInNewContext(expr, { $json: json, JSON, Object, Array, Boolean, String, Number });
  return JSON.parse(txt);
}

function execJs(wf, nom, body) {
  const items = [{ json: { body: body, headers: {} } }];
  const ctx = {
    $input: { all: () => items, first: () => items[0] },
    $env: { TORAH_API_URL: 'http://api' },
    console, JSON, Object, Array, String, Number, Math, parseInt, isNaN, RegExp, Date,
  };
  const r = vm.runInNewContext(`(function(){${noeud(wf, nom).parameters.jsCode}})()`, ctx);
  return Array.isArray(r) ? r[0].json : r;
}

// Le verdict tel que `Appliquer Vérification` le produit réellement.
const VERDICT = {
  reviewer: { provider: 'openai', model: 'gpt-4o' },
  reviewed_at: '2026-11-29T10:00:00.000Z',
  approved: false,
  confidence: 0.42,
  issues: [{ severite: 'sens', extrait: 'בְּרֵאשִׁית', explication: 'contresens' }],
  issues_ecartees: 0,
  suggestion: 'Au commencement',
  notes: null,
};
const BASE = { segment_id: 'seg-1', translation: 'une traduction', targetLanguage: 'fr',
               provider: 'anthropic', model: 'claude-sonnet-4-6', jobId: 'job-1',
               source_text: 'בְּרֵאשִׁית', qualityScore: null, requestId: 'req-1' };

console.log('\n1. Router → le verdict part, sous le nom `review`');
{
  const c = corps(ROUTER, 'Call Save Worker', Object.assign({}, BASE, { verification: VERDICT }));
  controle('`review` présent dans le corps', !!c.review, true);
  controle('`verification` ABSENT (nom jeté par l’API)', 'verification' in c, false);
  controle('les 8 champs du contrat, exactement', Object.keys(c.review || {}).sort(), [...CHAMPS_REVIEW].sort());
  controle('`divergence` jamais envoyé (sinon 422)', 'divergence' in (c.review || {}), false);
  controle('`approved` strictement booléen', typeof (c.review || {}).approved, 'boolean');
  // ⚠️ LE contrôle qui protège du 422 : l'API DÉRIVE le statut de `review.approved`.
  controle('aucun `status` envoyé avec un `review`', 'status' in c, false);
}

console.log('\n2. Router → sans verdict, rien n’est inventé');
{
  const c = corps(ROUTER, 'Call Save Worker', Object.assign({}, BASE, { verification: null }));
  controle('pas de `review`', 'review' in c, false);
  // L'API applique `approved` par défaut : identique à l'ancien `status: 'approved'`,
  // sans affirmer un verdict que personne n'a rendu.
  controle('pas de `status` en dur non plus', 'status' in c, false);
}

console.log('\n3. Save Worker → il relaie le verdict jusqu’à l’API');
{
  const pd = execJs(SAVE, 'Parse Input', { job_id: 'job-1', translated_text: 'x',
    segment_id: 'seg-1', target_language: 'fr', review: VERDICT });
  controle('Parse Input retient `review`', !!pd.review, true);
  controle('aucun statut inventé', pd.status, null);

  const c = corps(SAVE, 'Save to API', pd);
  controle('`review` dans le corps envoyé à l’API', !!c.review, true);
  controle('les 8 champs survivent au relais', Object.keys(c.review || {}).sort(), [...CHAMPS_REVIEW].sort());
  controle('aucun `status` contradictoire', 'status' in c, false);
}

console.log('\n4. Save Worker → un appelant qui n’a pas de verdict');
{
  const pd = execJs(SAVE, 'Parse Input', { job_id: 'job-1', translated_text: 'x',
    segment_id: 'seg-1', target_language: 'fr' });
  controle('`review` nul', pd.review, null);
  const c = corps(SAVE, 'Save to API', pd);
  controle('pas de `review`', 'review' in c, false);
  controle('pas de `status` inventé', 'status' in c, false);
}

console.log('\n5. Un `status` explicite reste respecté, et reste légal');
{
  const pd = execJs(SAVE, 'Parse Input', { job_id: 'job-1', translated_text: 'x',
    segment_id: 'seg-1', target_language: 'fr', status: 'draft' });
  const c = corps(SAVE, 'Save to API', pd);
  controle('`status` relayé quand il est seul', c.status, 'draft');
  controle('et il est dans l’énumération de l’API', STATUTS.indexOf(c.status) >= 0, true);
}

console.log();
if (echecs.length) {
  console.log(`❌ ${echecs.length} contrôle(s) en échec : ${echecs.join(', ')}`);
  process.exit(1);
}
console.log('✅ tous les contrôles passent');
