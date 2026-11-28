#!/usr/bin/env node
/**
 * L'événement de fin du chemin SYNCHRONE dit la vérité. azy.daily#481 / #669
 *
 *     node scripts/test/test_evenement_fin_sync_compteurs.js
 *
 * POURQUOI CE TEST EXISTE
 * Le 2026-11-28, un run `--traite Pesachim --start 23a --end 24b` s'est « planté » :
 * seule 23a avait été écrite. torah-data a mesuré en base 17/17 segments, 13 approuvés
 * et 4 refusés, tous avec verdict complet. Donc rien n'avait échoué.
 *
 * Le défaut était le COMPTE-RENDU. `Préparer Fin Sync` lisait `$input`, qui porte la
 * RÉPONSE DE L'API (`Set Completed`) où les compteurs sont imbriqués sous `output`.
 * Au premier niveau, `total` et `ok_count` valaient `undefined` → `0`. L'événement
 * publiait donc `success: false, total: 0` sur un travail réussi, le client a conclu
 * à un échec et a ARRÊTÉ la série : 23b, 24a et 24b n'ont jamais été demandées.
 *
 * ⚠️ Le piège à ne pas réintroduire : les deux objets ont des formes PROCHES et des
 * clés qui se ressemblent (`jobId` chez nous, `job_id` côté API ; compteurs à plat
 * chez nous, sous `output` côté API). Lire le mauvais ne lève AUCUNE erreur — ça
 * rend des zéros plausibles. D'où un test qui fournit les DEUX et vérifie qu'on a
 * pris le bon.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const RACINE = path.resolve(__dirname, '..', '..');
const ROUTER = JSON.parse(fs.readFileSync(path.join(RACINE, 'workflows', 'Torah_Router.json'), 'utf8'));
const code = (nom) => {
  const n = ROUTER.nodes.find((x) => x.name === nom);
  if (!n) throw new Error(`nœud « ${nom} » absent`);
  return n.parameters.jsCode;
};

const echecs = [];
function controle(libelle, obtenu, attendu) {
  const ok = JSON.stringify(obtenu) === JSON.stringify(attendu);
  console.log(`  ${ok ? '✅' : '❌'} ${libelle.padEnd(54)} ${JSON.stringify(obtenu)}`
              + (ok ? '' : `  (attendu ${JSON.stringify(attendu)})`));
  if (!ok) echecs.push(libelle);
}

/** Ce que `Conclure Job` calcule réellement (relevé sur l'exécution 1342542). */
const CONCLURE = {
  jobId: '253dcade-ef77-4be6-8632-ea0494c87a39',
  statut: 'completed', total: 17, ok_count: 17, fail_count: 0, echecs: [],
  relecture: { relus: 7, non_relus: 10, approuves: 3, refuses: 4, avec_reserves: 3,
               issues_ecartees: 0, sauts: { relecteur_json_illisible: 7, relecteur_reponse_vide: 3 } },
};

/** Ce que `Set Completed` rend : la réponse de l'API, compteurs sous `output`. */
const REPONSE_API = {
  job_id: '253dcade-ef77-4be6-8632-ea0494c87a39',
  status: 'completed',
  progress: { current: 17, total: 17, percentage: 100 },
  output: { total: 17, ok_count: 17, fail_count: 0, echecs: [] },
  error: null,
};

const PARSE = { jobId: '253dcade-ef77-4be6-8632-ea0494c87a39',
                correlationId: 'corr-abc', metadata: { reference: 'Pesachim 23a' } };

function evenement(entree, conclure) {
  const items = [{ json: entree }];
  const refs = { 'Conclure Job': conclure, 'Parse Input': PARSE };
  const ctx = {
    $input: { all: () => items, first: () => items[0] },
    $: (n) => {
      if (!(n in refs)) throw new Error(`nœud « ${n} » non fourni`);
      return { first: () => ({ json: refs[n] }), all: () => [{ json: refs[n] }] };
    },
    $env: {}, console, JSON, Object, Array, String, Number, Math, parseInt, isNaN, Date,
  };
  const r = vm.runInNewContext(`(function(){${code('Préparer Fin Sync')}})()`, ctx);
  return (Array.isArray(r) ? r[0].json : r).fields;
}

console.log('\n1. Le cas réel du 2026-11-28 — 17 segments réussis');
{
  const f = evenement(REPONSE_API, CONCLURE);
  controle('total', f.total, '17');
  controle('ok_count', f.ok_count, '17');
  controle('fail_count', f.fail_count, '0');
  // ⚠️ LE contrôle qui aurait évité l'incident : le client s'arrête là-dessus.
  controle('success', f.success, 'true');
  controle('aucun ALL_FAILED sur un succès', f.error_code, '');
  controle('aucun message d’erreur', f.error_message, '');
  controle('job_id', f.job_id, CONCLURE.jobId);
}

console.log('\n2. Les statistiques de relecture ne disparaissent plus');
{
  const f = evenement(REPONSE_API, CONCLURE);
  controle('relus', f.relus, '7');
  controle('approuves', f.approuves, '3');
  controle('refuses', f.refuses, '4');
  controle('avec_reserves', f.avec_reserves, '3');
  controle('sauts transmis', JSON.parse(f.sauts).relecteur_json_illisible, 7);
}

console.log('\n3. Un échec réel reste un échec');
{
  const ko = Object.assign({}, CONCLURE, { total: 17, ok_count: 0, fail_count: 17,
    echecs: [{ index: 0, cause: 'provider_error' }] });
  const f = evenement(REPONSE_API, ko);
  controle('success faux', f.success, 'false');
  controle('ALL_FAILED posé', f.error_code, 'ALL_FAILED');
  controle('message compté', f.error_message, '17 segment(s) en erreur');
  controle('échecs joints', JSON.parse(f.echecs).length, 1);
}

console.log('\n4. Un succès PARTIEL n’est pas un échec total');
{
  const mix = Object.assign({}, CONCLURE, { total: 17, ok_count: 15, fail_count: 2 });
  const f = evenement(REPONSE_API, mix);
  controle('success vrai (au moins un passé)', f.success, 'true');
  controle('pas de ALL_FAILED', f.error_code, '');
  controle('mais les échecs sont dits', f.error_message, '2 segment(s) en erreur');
}

console.log('\n5. Repli : si les compteurs n’arrivent que par la réponse API');
{
  // Garde-fou de forme. `Conclure Job` vide ⇒ on lit `output`, pas le premier niveau.
  const f = evenement(REPONSE_API, {});
  controle('total repris sous `output`', f.total, '17');
  controle('ok_count repris sous `output`', f.ok_count, '17');
}

console.log();
if (echecs.length) {
  console.log(`❌ ${echecs.length} contrôle(s) en échec : ${echecs.join(', ')}`);
  process.exit(1);
}
console.log('✅ tous les contrôles passent');
