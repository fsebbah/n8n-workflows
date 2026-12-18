#!/usr/bin/env node
/**
 * Registre : `providers` et `providers_optional` — contrat azy.daily#791.
 *
 *     node scripts/test/test_791_registre_providers.js
 *
 * À quoi ça sert
 * --------------
 * MCP ne transmet à un outil que les clés de fournisseur qu'il DÉCLARE, sous
 * `plugin_context.api_keys.<nom>`, et chat.api ne met dans `tool_api_keys` que l'union
 * des `providers` des outils autorisés. Un outil qui ne déclare rien ne reçoit rien.
 *
 * Mesuré le 2026-12-18 sur le registre vivant (v4.4) : `providers` était publié par
 * ZÉRO outil sur 240. Le contrat était accepté depuis azy.daily#791 (MCP et chat.api
 * l'ont codé de leur côté), mais `Build Registry` ne connaissait pas l'étiquette — donc
 * les trois outils BYOT de #639 auraient répondu leur 400 de validation à chaque appel,
 * réparés et toujours inutilisables.
 *
 * Ce que ce test verrouille
 * -------------------------
 *  1. `**Providers:** openai` → `providers: ["openai"]`, liste à virgules comme Surfaces ;
 *  2. ⚠️ étiquette absente → champ ABSENT, jamais `[]` (absent = personne n'a tranché,
 *     `[]` = « aucun fournisseur », une décision ; les confondre fabrique un arbitrage) ;
 *  3. étiquette vide → traitée comme absente (saisie inachevée) ;
 *  4. `**Optional providers:**` → `providers_optional`, pour les clés lues si elles
 *     arrivent, dont l'absence n'exclut jamais l'outil du catalogue ;
 *  5. ⚠️ `**Providers:**` ne doit PAS capturer la ligne `**Optional providers:**` — les
 *     deux étiquettes se ressemblent et un seul `**` les sépare ;
 *  6. le cas réel de `pdf-ocr` : un requis, trois facultatifs ;
 *  7. les noms à tiret bas (`mathpix_app_id`) survivent intacts ;
 *  8. la casse est normalisée, parce que chat.api apparie par NOM ;
 *  9. les discriminants : sans le câblage, aucun des deux champs n'est publié.
 *
 * ⚠️ L'étiquette est `**Optional providers:**` et NON `**Providers (optional):**` que
 * proposait API : une parenthèse dans un libellé de sticky fait rendre `null` en silence
 * (le lecteur s'arrête au premier `*`, et `(` casse l'appariement attendu).
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const FICHIER = path.join(__dirname, '..', '..', 'workflows', 'MCP_-_Tools_-_Registry.json');

let ok = 0;
const echecs = [];

function controle(intitule, obtenu, attendu) {
  const a = JSON.stringify(obtenu);
  const b = JSON.stringify(attendu);
  if (a === b) { ok += 1; console.log(`  ✅ ${intitule.padEnd(62)} ${a}`); }
  else { echecs.push(`${intitule}\n       attendu ${b}\n       obtenu  ${a}`); console.log(`  ❌ ${intitule.padEnd(62)} ${a} ≠ ${b}`); }
}

const source = () => {
  const w = JSON.parse(fs.readFileSync(FICHIER, 'utf8'));
  return w.nodes.find((n) => n.name === 'Build Registry').parameters.jsCode;
};

/** Construit le registre pour UN outil dont la 1re sticky porte `contenuSticky`. */
function entree(contenuSticky, code = source()) {
  const outil = {
    id: 'AbCdEf123',
    name: 'MCP - Outil Témoin',
    active: true,
    nodes: [
      { name: 'Doc', type: 'n8n-nodes-base.stickyNote', parameters: { content: contenuSticky } },
      { name: 'Webhook', type: 'n8n-nodes-base.webhook', parameters: { path: 'outil-temoin' }, webhookId: 'x' },
    ],
  };
  const entrees = [{ json: { data: [outil] } }];
  const ctx = vm.createContext({
    $input: { first: () => entrees[0], all: () => entrees },
    $env: {},
    $: () => ({ first: () => ({ json: { headers: { host: 'llm.local:5678' } } }) }),
    $json: entrees[0].json,
    console: { log: () => {}, warn: () => {}, error: () => {} },
  });
  const r = vm.runInContext(`(function(){ ${code} })()`, ctx);
  return r.json.tools['outil-temoin'];
}

const EN_TETE = '## MCP - Outil Témoin\n\n**Endpoint:** POST /webhook/outil-temoin\n';

console.log('\n══ 1. L\'étiquette est lue, en liste à virgules ══');
{
  const e = entree(`${EN_TETE}\n**Providers:** openai\n`);
  controle('un fournisseur unique', e.providers, ['openai']);
  const d = entree(`${EN_TETE}\n**Providers:** mistral, google\n`);
  controle('deux fournisseurs, ordre préservé', d.providers, ['mistral', 'google']);
  const esp = entree(`${EN_TETE}\n**Providers:**    openai ,  mistral   \n`);
  controle('les espaces superflus sont retirés', esp.providers, ['openai', 'mistral']);
}

console.log('\n══ 2. ⚠️ Absent ≠ liste vide ══');
{
  const sans = entree(`${EN_TETE}\n**Returns:** du texte\n`);
  controle('étiquette absente : la clé N\'EXISTE PAS', 'providers' in sans, false);
  controle('et surtout pas `[]`', sans.providers, undefined);
  const vide = entree(`${EN_TETE}\n**Providers:**\n`);
  controle('étiquette vide : traitée comme absente', 'providers' in vide, false);
  const virgules = entree(`${EN_TETE}\n**Providers:** , ,\n`);
  controle('que des virgules : traitée comme absente', 'providers' in virgules, false);
}

console.log('\n══ 3. Les facultatifs, sous leur propre étiquette ══');
{
  const e = entree(`${EN_TETE}\n**Optional providers:** google, mathpix_app_id\n`);
  controle('providers_optional est publié', e.providers_optional, ['google', 'mathpix_app_id']);
  controle('et `providers` reste absent', 'providers' in e, false);
}

console.log('\n══ 4. ⚠️ Les deux étiquettes ne doivent pas se confondre ══');
{
  // `**Providers:**` exige `**` COLLÉ devant : dans `**Optional providers:**` ce qui
  // précède est « Optional », donc aucune capture. Ce contrôle existe parce que
  // l'inverse serait silencieux : un outil sans clé requise en publierait une.
  const seulFacultatif = entree(`${EN_TETE}\n**Optional providers:** gnews\n`);
  controle('`Providers` ne capture pas la ligne `Optional providers`',
    'providers' in seulFacultatif, false);
  controle('et le facultatif est bien lu', seulFacultatif.providers_optional, ['gnews']);

  // Le cas réel de pdf-ocr, les deux étiquettes dans la même sticky.
  const pdfOcr = entree(`${EN_TETE}\n**Providers:** mistral\n\n**Optional providers:** google, mathpix_app_id, mathpix_app_key\n`);
  controle('pdf-ocr : le requis', pdfOcr.providers, ['mistral']);
  controle('pdf-ocr : les trois facultatifs', pdfOcr.providers_optional,
    ['google', 'mathpix_app_id', 'mathpix_app_key']);
}

console.log('\n══ 5. Forme des noms — chat.api apparie par NOM ══');
{
  const tirets = entree(`${EN_TETE}\n**Providers:** mathpix_app_id, mathpix_app_key, semantic_scholar\n`);
  controle('les tirets bas survivent intacts', tirets.providers,
    ['mathpix_app_id', 'mathpix_app_key', 'semantic_scholar']);
  const casse = entree(`${EN_TETE}\n**Providers:** OpenAI, MISTRAL\n`);
  controle('la casse est normalisée', casse.providers, ['openai', 'mistral']);
  const t = entree(`${EN_TETE}\n**Providers:** openai\n`);
  controle('c\'est bien un tableau de chaînes', Array.isArray(t.providers) && typeof t.providers[0] === 'string', true);
}

console.log('\n══ 6. Ce que le câblage ne doit PAS avoir changé ══');
{
  const e = entree(`${EN_TETE}\n**Providers:** openai\n\n**Surfaces:** chat\n\n**Category:** nlp\n`);
  controle('surfaces toujours lu', e.surfaces, ['chat']);
  controle('category toujours lu', e.category, 'nlp');
  controle('les champs de base sont intacts',
    [e.name, e.endpoint, e.method, e.active],
    ['MCP - Outil Témoin', '/webhook/outil-temoin', 'POST', true]);
}

console.log('\n══ 7. Discriminants — sans le câblage, rien n\'est publié ══');
{
  // On retire les deux lectures du code et on vérifie que les contrôles TOMBENT.
  const sans = source()
    .replace(/const providers = [\s\S]*?;\n/, 'const providers = null;\n')
    .replace(/const providersOptional = [\s\S]*?;\n/, 'const providersOptional = null;\n');
  const e = entree(`${EN_TETE}\n**Providers:** openai\n\n**Optional providers:** google\n`, sans);
  controle('(a) sans lecture, `providers` est absent', 'providers' in e, false);
  controle('(b) sans lecture, `providers_optional` est absent', 'providers_optional' in e, false);
  // Et l'étiquette qu'API proposait, pour montrer POURQUOI elle a été écartée.
  const parentheses = entree(`${EN_TETE}\n**Providers (optional):** google\n`);
  controle('(c) `**Providers (optional):**` ne publie RIEN (piège des parenthèses)',
    'providers_optional' in parentheses, false);
}

console.log('\n' + '='.repeat(60));
if (echecs.length === 0) { console.log(`✅ ${ok}/${ok} contrôles verts`); process.exit(0); }
console.log(`❌ ${echecs.length} échec(s) sur ${ok + echecs.length}\n`);
for (const e of echecs) console.log('   ·', e);
process.exit(1);
