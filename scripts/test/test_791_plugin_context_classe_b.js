#!/usr/bin/env node
/**
 * Les 19 workflows de la classe B lisent leur clé sous `plugin_context.api_keys` —
 * contrat azy.daily#791.
 *
 *     node scripts/test/test_791_plugin_context_classe_b.js
 *
 * Le défaut
 * ---------
 * Ces neuf-là ne lisaient leur clé de fournisseur QU'au premier niveau du corps
 * (`body.openai_api_key`, `body.gnews_api_key`…). Or MCP ne transmet les clés que sous
 * `plugin_context.api_keys.<fournisseur>`, et il RETIRE désormais `api_key` et
 * `openai_api_key` de tout appel pour qu'aucune clé ne passe par les arguments d'outil.
 * Leur chemin était donc coupé dès qu'on les appelait par le MCP — sans erreur
 * explicite : le champ manquait, et l'outil répondait « clé requise ».
 *
 * ⚠️ Pourquoi neuf et pas sept : mon premier comptage ratait l'OPTIONAL CHAINING. Je
 * cherchais `plugin_context.api_keys` sans prévoir `plugin_context?.api_keys`, qui est la
 * forme employée partout (`pdf-ocr` lit bien `body.plugin_context?.api_keys?.mistral`).
 * Un motif trop étroit a donc classé « à plat seulement » des outils déjà conformes, et
 * en a manqué d'autres. Le comptage corrigé donne 43 conformes, 19 à corriger.
 *
 * Périmètre : les 19, sur décision de Franck du 2026-12-18 (« corrige tout »). Neuf sont
 * des outils appelés par MCP, dix sont des chaînes Torah/Books appelées EN DIRECT par
 * chat.api et le plugin.
 *
 * ⚠️ Pour ces dix-là, le repli est une précaution, pas une réparation : le retrait de
 * `api_key`/`openai_api_key` par le MCP ne les coupe pas puisqu'elles ne passent pas par
 * sa boucle d'outils. Ce qu'on évite, c'est le jour où l'une d'elles passerait derrière
 * le MCP : elle perdrait sa clé EN SILENCE — la requête partirait sans le champ, et on
 * lirait un échec de fournisseur, jamais un champ manquant.
 *
 * Ce que ce test verrouille, outil par outil
 * ------------------------------------------
 *  1. une clé présente UNIQUEMENT sous `plugin_context.api_keys.<nom>` est bien lue ;
 *  2. le nom du fournisseur est celui de `tool_api_keys` (`semantic_scholar`, pas
 *     `semantic_scholar_api_key` ; `gnews`, pas `gnews_api_key`) — chat.api apparie par NOM ;
 *  3. le champ à plat reste accepté, pour les appelants directs qui ne passent pas par MCP ;
 *  4. ⚠️ aucun optional chaining dans une EXPRESSION n8n : deux outils lisent leur clé
 *     dans un nœud HTTP et non dans un Code node, et l'expression y est évaluée par le
 *     moteur de n8n, pas par Node. On y écrit `(($json.body.plugin_context || {}).api_keys
 *     || {}).x` — la forme `?.` est licite dans un Code node, pas ici ;
 *  5. les discriminants : l'ancien code ne lit RIEN sous `plugin_context`.
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const RACINE = path.join(__dirname, '..', '..', 'workflows');
const SENTINELLE = 'CLE-VENUE-DU-PLUGIN-CONTEXT';
const SENTINELLE_PLATE = 'CLE-VENUE-DU-CHAMP-A-PLAT';

let ok = 0;
const echecs = [];
function controle(intitule, obtenu, attendu) {
  const a = JSON.stringify(obtenu), b = JSON.stringify(attendu);
  if (a === b) { ok += 1; console.log(`  ✅ ${intitule.padEnd(64)} ${a}`); }
  else { echecs.push(`${intitule}\n       attendu ${b}\n       obtenu  ${a}`);
         console.log(`  ❌ ${intitule.padEnd(64)} ${a} ≠ ${b}`); }
}

/**
 * Les neuf outils. `plat` = le champ du premier niveau tel qu'il existe aujourd'hui ;
 * `provider` = le nom sous `api_keys`, celui de `tool_api_keys`.
 */
const OUTILS = [
  { stem: 'LLM_-_Web_Search',             noeud: 'Validate Input',   chemin: 'web-search',
    cles: [['openai_api_key','openai'],['anthropic_api_key','anthropic'],
           ['google_api_key','google'],['mistral_api_key','mistral']] },
  { stem: 'MCP_-_Academic_Searcher',      noeud: null,               chemin: 'academic-searcher',
    cles: [['semantic_scholar_api_key','semantic_scholar']], expression: 'Semantic Scholar Search' },
  { stem: 'MCP_-_DOCX_Extractor',         noeud: 'Validate Input',   chemin: 'docx-extractor',
    cles: [['openai_api_key','openai']] },
  { stem: 'MCP_-_Mathpix',                noeud: 'Validate Input',   chemin: 'mathpix',
    cles: [['mathpix_app_id','mathpix_app_id'],['mathpix_app_key','mathpix_app_key']] },
  { stem: 'MCP_-_News_Searcher',          noeud: null,               chemin: 'news-searcher',
    cles: [['gnews_api_key','gnews']], expression: 'GNews Search' },
  { stem: 'MCP_Qdrant_-_Save',            noeud: 'Validate Input',   chemin: 'qdrant-save',
    cles: [['openai_api_key','openai']] },
  { stem: 'RAG_-_Ingest_(RFC-099)',       noeud: 'Validate Payload', chemin: 'rag-ingest',
    cles: [['mistral_api_key','mistral'],['assemblyai_api_key','assemblyai']] },
  { stem: 'Recipes_-_Generate',           noeud: 'Validate Input',   chemin: 'recipes-generate',
    cles: [['anthropic_api_key','anthropic'],['openai_api_key','openai']] },
  { stem: 'Document_Translate_Worker',    noeud: 'Validate Input',   chemin: 'document-translate-worker',
    cles: [['openai_api_key','openai']] },
  // ── Les dix chaînes Torah/Books ────────────────────────────────────────────
  { stem: 'Books_Commentary_Worker',      noeud: 'Parse Input',      chemin: 'books-commentary-worker',
    cles: [['openai_api_key','openai']] },
  { stem: 'Books_Translate_Commentaries', noeud: 'Validate Input',   chemin: 'books-translate-commentaries',
    cles: [['openai_api_key','openai']] },
  { stem: 'Books_Translation_Manager',    noeud: 'Validate Input',   chemin: 'books-translate',
    cles: [['openai_api_key','openai']] },
  { stem: 'Books_Translation_Worker',     noeud: 'Parse Input',      chemin: 'books-translation-worker',
    cles: [['openai_api_key','openai']] },
  // ⚠️ Le nœud HTTP d'aval lit `{{ $json.anthropic_api_key }}`, c'est-à-dire la SORTIE de
  // Validate Input : il hérite du repli sans être touché. Rien à changer de ce côté.
  { stem: 'TORAH_-_Translate_Chapter',    noeud: 'Validate Input',   chemin: 'torah-translate-chapter',
    cles: [['anthropic_api_key','anthropic']] },
  { stem: 'Torah_Discord_Translation_Pivot', noeud: 'Validate Input', chemin: 'torah-discord-translate-pivot',
    cles: [['openai_api_key','openai']] },
  { stem: 'Torah_Discord_Translation_v2_(Unified)', noeud: 'Validate Input', chemin: 'torah-discord-translate',
    cles: [['openai_api_key','openai']] },
  { stem: 'Torah_Router',                 noeud: 'Parse Input',      chemin: 'torah-router',
    cles: [['openai_api_key','openai']] },
  // ⚠️ `Torah_Translate_Page_Worker` est du CODE MORT (aucun appelant mesuré) : corrigé
  // par cohérence de classe, pour qu'un réveil éventuel ne réintroduise pas le défaut.
  { stem: 'Torah_Translate_Page_Worker',  noeud: 'Parse Input',      chemin: 'torah-translate-page-worker',
    cles: [['openai_api_key','openai']] },
  { stem: 'Torah_Translate_Worker',       noeud: 'Parse Input',      chemin: 'torah-translate-worker',
    cles: [['openai_api_key','openai']] },
];

const charger = (stem) => JSON.parse(fs.readFileSync(path.join(RACINE, `${stem}.json`), 'utf8'));
const code = (w, nom) => w.nodes.find((n) => n.name === nom).parameters.jsCode;

/** Exécute un Code node avec un corps donné et rend son JSON de sortie, sérialisé. */
function executer(src, body) {
  const entree = [{ json: { body } }];
  const ctx = vm.createContext({
    $input: { first: () => entree[0], all: () => entree, item: entree[0] },
    $json: entree[0].json,
    $env: { OPENAI_API_KEY: '', ANTHROPIC_API_KEY: '' },
    $: () => ({ first: () => entree[0], item: entree[0], all: () => entree }),
    $now: new Date(), $execution: { id: 'test' }, $workflow: { id: 'test' },
    DateTime: Date, console: { log: () => {}, warn: () => {}, error: () => {} },
    Buffer, JSON, Math, Date, String, Number, Object, Array, Boolean, RegExp, Error,
    encodeURIComponent, decodeURIComponent, isNaN, parseInt, parseFloat,
  });
  try {
    const sortie = vm.runInContext(`(function(){ ${src} })()`, ctx);
    // ⚠️ On RETIRE `plugin_context` de la sortie avant de chercher la sentinelle.
    // Sans ça, un nœud qui recopie `plugin_context` tel quel (c'est le cas de
    // `Torah_Router`, via `const pluginContext = body.plugin_context || null`) fait
    // apparaître la clé dans sa sortie SANS l'avoir lue : le contrôle passerait au vert
    // sur un simple écho, et le discriminant tombait à 24/25 — c'est lui qui l'a révélé.
    const sansEcho = (o) => {
      if (Array.isArray(o)) return o.map(sansEcho);
      if (o && typeof o === 'object') {
        const r = {};
        for (const [k, v] of Object.entries(o)) {
          if (k === 'plugin_context' || k === 'pluginContext') continue;
          r[k] = sansEcho(v);
        }
        return r;
      }
      return o;
    };
    return JSON.stringify(sansEcho(sortie));
  }
  catch (e) { return `ERREUR:${e.message}`; }
}

/** Évalue une expression n8n `={{ … }}` hors de n8n, avec $json simulé. */
function evaluerExpression(expr, body) {
  const interieur = /^=\{\{([\s\S]*)\}\}$/.exec(String(expr).trim());
  if (!interieur) return `PAS-UNE-EXPRESSION:${expr}`;
  const ctx = vm.createContext({ $json: { body }, Object, String, JSON });
  try { return vm.runInContext(`(${interieur[1]})`, ctx); }
  catch (e) { return `ERREUR:${e.message}`; }
}

function expressionDe(w, nomNoeud, cle) {
  const p = JSON.stringify(w.nodes.find((n) => n.name === nomNoeud).parameters);
  const m = new RegExp('"(=\\{\\{[^"]*' + cle + '[^"]*\\}\\})"').exec(p);
  return m ? JSON.parse(`"${m[1].replace(/"/g, '\\"')}"`) : null;
}

for (const o of OUTILS) {
  console.log(`\n══ ${o.chemin} ══`);
  const w = charger(o.stem);

  for (const [plat, provider] of o.cles) {
    // 1. la clé n'existe QUE sous plugin_context.api_keys.<provider>
    const corpsMcp = { plugin_context: { api_keys: { [provider]: SENTINELLE } } };
    // 3. et le chemin direct, à plat, doit continuer de marcher
    // Pour une paire, `champsRequis` fournit déjà les deux ; on écrase celle sous test.
    const corpsDirect = { [plat]: SENTINELLE_PLATE };

    if (o.expression) {
      const expr = expressionDe(w, o.expression, plat);
      controle(`${provider} : l'expression existe`, typeof expr === 'string', true);
      controle(`${provider} : lue depuis plugin_context`, evaluerExpression(expr, corpsMcp), SENTINELLE);
      controle(`${provider} : le champ à plat marche encore`, evaluerExpression(expr, corpsDirect), SENTINELLE_PLATE);
      // ⚠️ `?.` n'est PAS évalué par le moteur d'expression de n8n
      controle(`${provider} : aucun optional chaining dans l'expression`,
        /\?\./.test(String(expr)), false);
    } else {
      const src = code(w, o.noeud);
      // ⚠️ pour une paire, on retire du corps la clé à plat sous test : sinon le repli
      // `plugin_context` ne serait jamais atteint et le contrôle passerait à tort.
      const requis = { ...champsRequis(o.chemin, provider) };
      delete requis[plat];
      const viaMcp = executer(src, { ...requis, ...corpsMcp });
      controle(`${provider} : lue depuis plugin_context`, viaMcp.includes(SENTINELLE), true);
      const direct = executer(src, { ...champsRequis(o.chemin, provider), ...corpsDirect });
      controle(`${provider} : le champ à plat marche encore`, direct.includes(SENTINELLE_PLATE), true);
    }
  }
}

/**
 * Les champs métier sans lesquels la validation refuse AVANT d'avoir lu la clé.
 *
 * ⚠️ Relevés en exécutant chaque nœud et en lisant ses `errors`, pas devinés : mon
 * premier jet en oubliait assez pour que quatre outils échouent même au contrôle
 * « le champ à plat marche encore », ce qui aurait fait passer un défaut du HARNAIS
 * pour un défaut du workflow.
 */
function champsRequis(chemin, provider) {
  switch (chemin) {
    case 'web-search':      return { query: 'test', provider: provider === 'openai' ? 'openai'
                                     : provider === 'anthropic' ? 'anthropic'
                                     : provider === 'google' ? 'gemini' : 'mistral' };
    case 'docx-extractor':  return { file_url: 'https://exemple.test/x.docx' };
    // ⚠️ Mathpix est une PAIRE : app_id et app_key sont tous deux exigés. Fournir l'un
    // sans l'autre fait refuser avant la lecture, et le test mesurerait le refus.
    case 'mathpix':         return { image_url: 'https://exemple.test/x.png', operation: 'ocr',
                                     mathpix_app_id: 'paire-id', mathpix_app_key: 'paire-key' };
    case 'qdrant-save':     return { entity_type: 'doc', data: { x: 1 }, qdrant_host: 'h',
                                     qdrant_port: 6333, qdrant_collection: 'c' };
    case 'rag-ingest':      return { source_id: 's', tenant_id: 't', scope_id: 'sc',
                                     mcp_api_url: 'https://exemple.test/mcp', active: true,
                                     file_type: 'pdf', file_url: 'https://exemple.test/x.pdf',
                                     embedding_provider: 'mistral', embedding_model: 'm',
                                     embedding_dims: 1024,
                                     callback_urls: { progress: 'https://exemple.test/p',
                                                      complete: 'https://exemple.test/c',
                                                      error: 'https://exemple.test/e' } };
    case 'recipes-generate':return { query: 'tomate' };
    case 'document-translate-worker': return { document_id: 'd', target_language: 'fr' };
    // Les chaînes Torah/Books — champs relevés en exécutant chaque nœud, jamais devinés.
    case 'books-commentary-worker':
      return { commentaries: [{ ref: '1:1', text: 't', commentator: 'Rashi' }],
               job_id: 'j', callback_url: 'https://exemple.test/c' };
    case 'books-translation-worker':
      return { verses: [{ ref: '1:1', text: 't' }],
               job_id: 'j', callback_url: 'https://exemple.test/c' };
    case 'torah-translate-chapter':      return { source: 'Genesis', chapter: 1 };
    case 'torah-router':                 return { text: 'בראשית' };
    case 'torah-translate-page-worker':  return { segments: [{ id: 's1', text: 't' }], corpus: 'talmud' };
    default:                return {};
  }
}

console.log('\n══ Discriminants : l\'ancien code ne lisait rien sous plugin_context ══');
{
  // On retire la lecture plugin_context de chaque source et on vérifie que ça TOMBE.
  let tombent = 0, total = 0;
  for (const o of OUTILS) {
    const w = charger(o.stem);
    for (const [plat, provider] of o.cles) {
      total += 1;
      const corps = { plugin_context: { api_keys: { [provider]: SENTINELLE } },
                      ...champsRequis(o.chemin, provider) };
      if (o.expression) {
        const expr = String(expressionDe(w, o.expression, plat) || '');
        const ancien = expr.replace(/\s*\|\|\s*\(\(\$json\.body\.plugin_context[^}]*\}\)[^}]*\}\)\.\w+/g, '');
        if (evaluerExpression(ancien, corps) !== SENTINELLE) tombent += 1;
      } else {
        // ⚠️ Deux FORMES à neutraliser, et l'oubli de la seconde a fait passer ce
        // discriminant à 9/15 : le repli direct `|| body.plugin_context?.api_keys?.x`,
        // et la résolution unique `const cles791 = (body.plugin_context || {}).api_keys`
        // employée par web-search et recipes-generate. Un discriminant qui ne neutralise
        // qu'une forme déclare « ça discrimine » pour les outils qu'il n'a pas touchés.
        const ancien = code(w, o.noeud)
          .replace(/\s*\|\|\s*(?:body|\$json\.body)\.plugin_context\?\.api_keys\?\.\w+/g, '')
          .replace(/\(body\.plugin_context \|\| \{\}\)\.api_keys \|\| \{\}/g, '{}');
        if (!executer(ancien, corps).includes(SENTINELLE)) tombent += 1;
      }
    }
  }
  controle('sans la lecture ajoutée, AUCUNE clé n\'est trouvée', [tombent, total], [total, total]);
}

console.log('\n' + '='.repeat(60));
if (echecs.length === 0) { console.log(`✅ ${ok}/${ok} contrôles verts`); process.exit(0); }
console.log(`❌ ${echecs.length} échec(s) sur ${ok + echecs.length}\n`);
for (const e of echecs.slice(0, 20)) console.log('   ·', e);
process.exit(1);
