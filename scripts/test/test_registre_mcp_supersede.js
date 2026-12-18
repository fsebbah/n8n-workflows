#!/usr/bin/env node
/**
 * `MCP - Registry` est le registre PRÉDÉCESSEUR, et il ne doit pas être réactivé.
 *
 *     node scripts/test/test_registre_mcp_supersede.js
 *
 * Mesuré le 2026-12-18 sur la base partagée (compteur CUMULATIF que l'élagage n'efface pas) :
 *
 *   MCP - Registry         id=UKqO3AKOwkVmfd98  actif=false
 *                          production_success  AUCUNE LIGNE  (jamais réussi)
 *                          production_error    5             dernier 2026-09-20
 *   MCP - Tools - Registry id=2QwuEUpkgpipYjyL  actif=true
 *                          production_success  5193          dernier 2026-12-18T09:58Z
 *
 * Le registre en service est donc `mcp/tools/registry`, pas `mcp-registry` — c'est lui que
 * MCP appelle, et lui seul qui suit le curseur de l'API n8n (azy.daily#459). `MCP - Registry`
 * garde un `?active=true&limit=250` sans curseur : réactivé, il publierait un registre
 * tronqué sous un second chemin, sans que rien ne le signale.
 *
 * Pourquoi un test et pas seulement une désactivation : le 2026-12-18 à 13:21, le réimport
 * du lot « modèle OpenAI » l'a RÉACTIVÉ, parce que son fichier portait `active: true` alors
 * que la base le tenait inactif. La désactivation vivait en base seulement, donc rien ne
 * l'enregistrait et chaque réimport la défaisait. `update_workflow(activate_after=True)`
 * n'active pas un workflow dont le fichier déclare `active: false` (#646) : le fichier est
 * le seul endroit où cette intention tient.
 */

const fs = require('fs');
const path = require('path');

const PRED = path.join(__dirname, '..', '..', 'workflows', 'MCP_-_Registry.json');
const VIVANT = path.join(__dirname, '..', '..', 'workflows', 'MCP_-_Tools_-_Registry.json');

let ok = 0;
const echecs = [];

function verifier(intitule, condition, detail) {
  if (condition) { ok++; console.log(`  ✅ ${intitule}`); }
  else { echecs.push(`${intitule}${detail ? ' — ' + detail : ''}`); console.log(`  ❌ ${intitule}${detail ? ' — ' + detail : ''}`); }
}

const pred = JSON.parse(fs.readFileSync(PRED, 'utf8'));
const vivant = JSON.parse(fs.readFileSync(VIVANT, 'utf8'));

console.log('\n(1) Le prédécesseur déclare son inactivité DANS LE DÉPÔT');
verifier("MCP - Registry porte `active: false`", pred.active === false,
         `active = ${JSON.stringify(pred.active)}`);

console.log('\n(2) Le registre en service, lui, reste activable');
verifier("MCP - Tools - Registry ne porte pas `active: false`", vivant.active !== false,
         `active = ${JSON.stringify(vivant.active)}`);

console.log('\n(3) Les deux chemins restent distincts (aucune reprise du chemin vivant)');
const chemins = wf => wf.nodes.filter(n => n.type.endsWith('webhook')).map(n => n.parameters.path);
verifier("le prédécesseur garde `mcp-registry`",
         JSON.stringify(chemins(pred)) === JSON.stringify(['mcp-registry']), JSON.stringify(chemins(pred)));
verifier("le registre en service garde `mcp/tools/registry`",
         JSON.stringify(chemins(vivant)) === JSON.stringify(['mcp/tools/registry']), JSON.stringify(chemins(vivant)));

console.log('\n(4) Discrimination : le contrôle (1) doit ÉCHOUER sur l\'état d\'avant');
const avant = JSON.parse(JSON.stringify(pred));
avant.active = true;   // l'état exact du fichier avant ce correctif
verifier("avec `active: true`, le contrôle (1) tombe", !(avant.active === false));

console.log(`\n${echecs.length ? '❌' : '✅'} ${ok} contrôle(s) passé(s), ${echecs.length} échec(s)`);
if (echecs.length) { echecs.forEach(e => console.log(`   • ${e}`)); process.exit(1); }
