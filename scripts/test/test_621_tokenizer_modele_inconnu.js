#!/usr/bin/env node
/**
 * MCP - Tokenizer : un modèle inconnu ne reçoit plus de verdict de budget — azy.daily#621.
 *
 *     node scripts/test/test_621_tokenizer_modele_inconnu.js
 *
 * Le défaut d'origine
 * -------------------
 * `Count Tokens` lisait sa limite de contexte ainsi :
 *
 *     const contextLimit = MODEL_LIMITS[model] || 128000;
 *
 * `MODEL_LIMITS` compte 13 entrées et aucun modèle Ollama ni Mistral récent. Tout modèle
 * hors de cette table retombait donc sur 128 000 jetons, et `fits_context` répondait
 * `true` jusqu'à 512 000 caractères — alors que `mistral-nemo:12b`, seul modèle
 * auto-hébergé actif du catalogue, plafonne à 8 192 jetons, soit ≈ 32 768 caractères sous
 * le propre ratio du nœud. Facteur 15,6. Le seul champ dont le métier est de répondre
 * « est-ce que ça tient » disait oui sur un texte quinze fois trop grand, et l'appelant
 * qui s'y fiait voyait son texte tronqué en HTTP 200.
 *
 * La correction (voie 1 de l'issue, et elle seule) : plus aucun repli. Modèle inconnu ⇒
 * `context_limit`, `fits_context`, `usage_percent` et `remaining_tokens` valent `null`, et
 * `warnings` porte `MODELE_INCONNU`. Un `null` se voit ; un `true` faux, non.
 *
 * Ce que ce test protège
 * ----------------------
 *  1. non-régression : un modèle CONNU (`gpt-4o`, `gpt-4`) rend toujours les quatre champs
 *     de budget renseignés, avec les mêmes valeurs qu'avant la correction ;
 *  2. un modèle INCONNU (`mistral-nemo:12b`, `mistral-small-latest`, `gemma4-12b`) rend
 *     les quatre champs à `null` ET l'avertissement `MODELE_INCONNU` ;
 *  3. `estimated_tokens`, `statistics` et `content_type` restent rendus dans les DEUX cas :
 *     on retire un verdict faux, on ne retire pas la statistique ;
 *  4. le discriminant : on réinjecte l'ancien `|| 128000` dans le source EXTRAIT DU JSON et
 *     on vérifie que le contrôle 2 TOMBE. Un contrôle qui ne discrimine pas ne protège rien ;
 *  5. ce que la correction ne doit PAS avoir changé : les ratios de caractères (1,5 / 3 / 4),
 *     la table MODEL_LIMITS (toujours 13 entrées, volontairement non allongée), l'enveloppe
 *     de réponse, le chemin du webhook, le câblage ;
 *  6. le cas mesuré de l'issue, chiffré : le texte de 512 000 caractères qui « tenait ».
 *
 * Le code est EXTRAIT du JSON du workflow et exécuté dans un bac à sable `vm` — rien n'est
 * recopié ici, sinon le test protégerait sa propre copie.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const RACINE = path.resolve(__dirname, '..', '..');
const WF = JSON.parse(fs.readFileSync(path.join(RACINE, 'workflows', 'MCP_-_Tokenizer.json'), 'utf8'));
const nd = nom => WF.nodes.find(x => x.name === nom) || { parameters: {} };

const echecs = [];
let total = 0;
function controle(libelle, obtenu, attendu) {
  total++;
  const ok = JSON.stringify(obtenu) === JSON.stringify(attendu);
  const vu = JSON.stringify(obtenu);
  console.log(`  ${ok ? '✅' : '❌'} ${libelle.padEnd(74)} ${vu && vu.length > 42 ? vu.slice(0, 42) + '…' : vu}`
    + (ok ? '' : `  (attendu ${JSON.stringify(attendu)})`));
  if (!ok) echecs.push(libelle);
}
async function section(titre, fn) {
  console.log(`\n${titre}`);
  try { await fn(); } catch (e) { total++; echecs.push(titre); console.log(`  ❌ la section a levé : ${e.stack}`); }
}

// ─────────────────────────────────────────────────────────────────── bac à sable n8n
/**
 * Exécute un Code node du workflow. `source` permet d'exécuter une variante du code —
 * c'est par là que passe le discriminant.
 */
async function execCode(nom, item, prev = {}, source = null) {
  const src = source !== null ? source : nd(nom).parameters.jsCode;
  if (typeof src !== 'string') throw new Error(`nœud ${nom} absent ou sans jsCode`);
  const items = [item];
  const fn = vm.runInNewContext(`(async function(){${src}\n})`, {
    $input: { first: () => items[0], all: () => items },
    $: n => ({ first: () => ({ json: prev[n] }) }),
    Buffer, Date, JSON, Math, Number, String, Object, Array, Promise, RegExp, parseFloat, parseInt, console,
  }, { timeout: 10000 });
  const r = await fn.call({ helpers: {} });
  return Array.isArray(r) ? r[0].json || r[0] : r;
}

const valider = corps => execCode('Validate Input', { json: { body: corps } });

/** Chaîne complète Validate Input → Count Tokens, comme le câblage l'exécute. */
async function compter(texte, modele, source = null) {
  const corps = { user_id: 'u', guild_id: 'g', user_request: 'r', text: texte };
  if (modele !== undefined) corps.model = modele;
  const valide = await valider(corps);
  if (valide.valid !== true) throw new Error(`validation refusée : ${JSON.stringify(valide.errors)}`);
  return execCode('Count Tokens', { json: valide }, { 'Validate Input': valide }, source);
}

/** Les quatre champs dont l'issue dit qu'ils doivent disparaître quand le modèle est inconnu. */
const budget = r => [r.data.context_limit, r.data.fits_context, r.data.usage_percent, r.data.remaining_tokens];

// Texte latin sans métacaractère de code : ratio 4 chars/jeton.
const FR = 'Le texte francais sans parenthese ni accolade reste sur le ratio quatre. '.repeat(10);

(async () => {
  console.log('\n═══ MCP - Tokenizer : modèle inconnu ⇒ aucun verdict de budget (#621) ═══');

  await section('1. Non-régression — un modèle CONNU garde ses quatre champs renseignés', async () => {
    const r = await compter(FR, 'gpt-4o');
    controle('gpt-4o : les 4 champs de budget sont renseignés',
      budget(r).every(v => v !== null && v !== undefined), true);
    controle('gpt-4o : context_limit = 128000 (lu dans la table, pas un repli)', r.data.context_limit, 128000);
    controle('gpt-4o : fits_context est un booléen vrai', [typeof r.data.fits_context, r.data.fits_context], ['boolean', true]);
    controle('gpt-4o : usage_percent est un nombre', typeof r.data.usage_percent, 'number');
    controle('gpt-4o : remaining_tokens = limite - jetons',
      r.data.remaining_tokens, 128000 - r.data.estimated_tokens);
    controle('gpt-4o : aucun avertissement', r.data.warnings, []);

    // gpt-4 vaut 8192 dans la table : c'est l'entrée qui prouve que la limite est bien LUE
    // et non recopiée du repli de 128 000 que la correction retire.
    const r4 = await compter(FR, 'gpt-4');
    controle('gpt-4 : context_limit = 8192 (≠ 128000)', r4.data.context_limit, 8192);
    controle('gpt-4 : remaining_tokens = 8192 - jetons', r4.data.remaining_tokens, 8192 - r4.data.estimated_tokens);
    controle('gpt-4 : aucun avertissement', r4.data.warnings, []);

    // 🔴 LE DÉFAUT N'EST PLUS DANS LA TABLE, ET C'EST ASSUMÉ (2026-12-18).
    // `gpt-4o` étant retiré du parc, le repli est passé à `gpt-6-luna` — dont
    // PERSONNE ne nous a donné la fenêtre de contexte. Inventer un nombre serait
    // exactement le défaut que ce fichier combat : `fits_context` rendrait `true`
    // sur une valeur fausse. Le comportement juste est donc l'aveu — `context_limit`
    // nul et un avertissement MODELE_INCONNU — même pour notre propre défaut.
    // ⚠️ Conséquence à connaître : sans `model`, l'outil ne garantit plus aucun
    // budget. Le jour où la fenêtre de `gpt-6-luna` sera connue, l'ajouter à la
    // table rétablira la garantie sans rien changer d'autre.
    const rDefaut = await compter(FR, undefined);
    controle('sans `model` : repli gpt-6-luna, modèle INCONNU, avertissement franc',
      [rDefaut.data.model, rDefaut.data.context_limit, rDefaut.data.warnings],
      ['gpt-6-luna', null, ['MODELE_INCONNU']]);

    // Les 13 entrées de la table doivent toutes rester du côté « connu ».
    const TABLE = ['gpt-4o', 'gpt-4o-mini', 'gpt-4-turbo', 'gpt-4', 'gpt-3.5-turbo',
      'claude-3-opus', 'claude-3-sonnet', 'claude-3-haiku', 'claude-3.5-sonnet',
      'mistral-large', 'mistral-small', 'gemini-1.5-pro', 'gemini-1.5-flash'];
    const tous = [];
    for (const m of TABLE) {
      const x = await compter(FR, m);
      tous.push(budget(x).every(v => v !== null) && x.data.warnings.length === 0 && x.data.context_limit > 0);
    }
    controle('les 13 modèles de la table restent tous « connus »', [TABLE.length, tous.every(Boolean)], [13, true]);
  });

  await section('2. Modèle INCONNU — les quatre champs à null et MODELE_INCONNU', async () => {
    for (const m of ['mistral-nemo:12b', 'mistral-small-latest', 'gemma4-12b']) {
      const r = await compter(FR, m);
      controle(`${m} : les 4 champs de budget valent null`, budget(r), [null, null, null, null]);
      controle(`${m} : warnings = ['MODELE_INCONNU']`, r.data.warnings, ['MODELE_INCONNU']);
      controle(`${m} : le modèle demandé est rendu tel quel`, r.data.model, m);
    }

    // ⚠️ `fits_context` doit valoir littéralement null, pas false : false serait un AUTRE
    // verdict faux (« ça ne tient pas ») là où nous ne savons rien. Comparé par identité
    // car `JSON.stringify(undefined)` vaut « undefined » et passerait pour absent.
    const r = await compter(FR, 'mistral-nemo:12b');
    controle('fits_context est null, ni false ni undefined',
      [r.data.fits_context === null, r.data.fits_context === false, r.data.fits_context === undefined],
      [true, false, false]);
    controle('les 4 clés sont PRÉSENTES (null explicite, pas une clé absente)',
      ['context_limit', 'fits_context', 'usage_percent', 'remaining_tokens'].every(k => k in r.data), true);

    // Le `_trace` est ce que l'on relit dans les exécutions n8n : il doit porter le même
    // verdict null, sinon un diagnostic a posteriori lirait encore 128 000.
    controle('_trace.service_response porte le même null',
      [r._trace.service_response.context_limit, r._trace.service_response.fits_context], [null, null]);
    controle('l\'enveloppe reste un succès', [r.success, r.meta.provider], [true, 'tokenizer']);
    // Mémo d'équipe : sur un succès, NI `error` NI `error_code` — MCP discrimine sur la
    // PRÉSENCE de la clé. Un avertissement ne doit donc pas se déguiser en erreur.
    controle('aucune clé error / error_code sur ce succès',
      ['error', 'error_code'].some(k => k in r || k in r.data), false);

    // Les objets hérités ne doivent pas passer pour des modèles connus : `MODEL_LIMITS` est
    // un littéral, donc `MODEL_LIMITS['toString']` est une FONCTION, pas une limite. Avec un
    // test `in` ou une lecture directe, ce nom aurait été « connu » et aurait produit des
    // NaN. C'est pour cela que le code utilise hasOwnProperty.
    for (const m of ['toString', 'constructor', 'hasOwnProperty']) {
      const h = await compter(FR, m);
      controle(`« ${m} » reste un modèle inconnu (pas d'héritage de prototype)`,
        [budget(h), h.data.warnings], [[null, null, null, null], ['MODELE_INCONNU']]);
    }
  });

  await section('3. La statistique survit — on retire un verdict, pas une mesure', async () => {
    const connu = await compter(FR, 'gpt-4o');
    const inconnu = await compter(FR, 'mistral-nemo:12b');

    controle('estimated_tokens rendu et identique dans les deux cas',
      [typeof connu.data.estimated_tokens, connu.data.estimated_tokens === inconnu.data.estimated_tokens],
      ['number', true]);
    controle('statistics complet sur le modèle inconnu',
      Object.keys(inconnu.data.statistics).sort(),
      ['avg_word_length', 'char_count', 'chars_per_token', 'word_count']);
    controle('statistics identiques entre connu et inconnu',
      JSON.stringify(connu.data.statistics) === JSON.stringify(inconnu.data.statistics), true);
    controle('content_type rendu sur le modèle inconnu',
      Object.keys(inconnu.data.content_type).sort(), ['has_cjk', 'has_code', 'has_emoji']);
    controle('char_count = longueur réelle du texte', inconnu.data.statistics.char_count, FR.length);
    controle('_trace complet (latence, mode, identité de l\'appelant)',
      [inconnu._trace.mode, typeof inconnu._trace.latency_ms, inconnu._trace.user_id], ['success', 'number', 'u']);
    controle('meta.note signale l\'absence de limite connue',
      /null/.test(inconnu.meta.note) && /nknown model/.test(inconnu.meta.note), true);
    controle('meta.note du modèle connu reste la note d\'origine',
      connu.meta.note, 'Token counts are estimates. Actual counts may vary by ~5-10%.');
  });

  await section('4. LE DISCRIMINANT — l\'ancien repli réinjecté doit faire TOMBER le contrôle 2', async () => {
    const src = nd('Count Tokens').parameters.jsCode;
    const CIBLE = "const isKnownModel = Object.prototype.hasOwnProperty.call(MODEL_LIMITS, model);\n"
      + "const contextLimit = isKnownModel ? MODEL_LIMITS[model] : null;\n"
      + "const warnings = isKnownModel ? [] : ['MODELE_INCONNU'];";
    const ANCIEN = "const isKnownModel = true;\n"
      + "const contextLimit = MODEL_LIMITS[model] || 128000;\n"
      + "const warnings = [];";

    // ⚠️ le garde-fou du garde-fou : si le code change de forme et que la cible n'est plus
    // trouvée, l'injection serait un no-op et le discriminant « passerait » en ne prouvant
    // rien. On vérifie donc d'abord que le remplacement a réellement eu lieu.
    controle('la cible du remplacement existe UNE fois dans le source extrait',
      src.split(CIBLE).length - 1, 1);
    const ancien = src.replace(CIBLE, ANCIEN);
    controle('(discriminant) injection faite', [ancien !== src, ancien.includes('MODEL_LIMITS[model] || 128000')], [true, true]);

    const r = await compter(FR, 'mistral-nemo:12b', ancien);
    // Voilà exactement ce que l'issue a mesuré, et ce que le contrôle 2 interdit désormais.
    controle('(discriminant) l\'ancien code rendait context_limit = 128000', r.data.context_limit, 128000);
    controle('(discriminant) l\'ancien code rendait fits_context = true', r.data.fits_context, true);
    controle('(discriminant) l\'ancien code ne posait AUCUN avertissement', r.data.warnings, []);
    controle('(discriminant) le contrôle 2 TOMBE sur l\'ancien code',
      JSON.stringify(budget(r)) === JSON.stringify([null, null, null, null]), false);

    // Et le contrôle 1 (non-régression), lui, ne doit PAS discriminer : l'ancien et le
    // nouveau code doivent rendre la même chose sur un modèle connu. Si ce contrôle tombait,
    // la correction aurait changé le comportement des 13 modèles de la table.
    const avant = await compter(FR, 'gpt-4o', ancien);
    const apres = await compter(FR, 'gpt-4o');
    controle('sur un modèle CONNU, ancien et nouveau code sont identiques',
      JSON.stringify(budget(avant)), JSON.stringify(budget(apres)));

    // Le chiffre de l'issue : 512 000 caractères « tenaient » dans mistral-nemo:12b, dont
    // le contexte réel est 8 192 jetons (≈ 32 768 caractères sous le ratio 4 du nœud).
    const ENORME = 'a '.repeat(256000); // 512 000 caractères
    const gros = await compter(ENORME, 'mistral-nemo:12b', ancien);
    controle('(discriminant, chiffré) 512 000 caractères, ancien code : « ça tient »',
      [gros.data.statistics.char_count, gros.data.estimated_tokens, gros.data.fits_context],
      [512000, 128000, false]);
    // 512 000 / 4 = 128 000 jetons exactement : `< contextLimit` est faux de justesse. On
    // mesure donc aussi juste en dessous, là où l'ancien code répondait franchement oui.
    const presque = await compter('a '.repeat(255000), 'mistral-nemo:12b', ancien);
    controle('(discriminant, chiffré) 510 000 caractères, ancien code : fits_context = true',
      [presque.data.estimated_tokens, presque.data.context_limit, presque.data.fits_context],
      [127500, 128000, true]);
    const presqueNeuf = await compter('a '.repeat(255000), 'mistral-nemo:12b');
    controle('les mêmes 510 000 caractères, code corrigé : aucun verdict, 127 500 jetons annoncés',
      [presqueNeuf.data.estimated_tokens, budget(presqueNeuf), presqueNeuf.data.warnings],
      [127500, [null, null, null, null], ['MODELE_INCONNU']]);
    // 127 500 jetons annoncés contre 8 192 réellement acceptés par mistral-nemo:12b : le
    // nombre reste une estimation grossière, mais il est maintenant le SEUL chiffre rendu,
    // et aucun champ ne le déclare acceptable à notre place.
    controle('l\'estimation dépasse largement les 8 192 jetons réels du modèle',
      presqueNeuf.data.estimated_tokens > 8192 * 15, true);
  });

  await section('5. Ce que la correction ne doit PAS avoir changé', async () => {
    // Les ratios sont HORS périmètre de #621 (voie 2 de l'issue) : aucun tokeniseur de
    // référence n'est installé ici, donc tout autre ratio serait inventé. Ils sont donc
    // mesurés tels quels, pour que leur modification devienne un choix explicite.
    const latin = await compter('du texte simple sans rien de special ', 'gpt-4o');
    controle('ratio texte latin : 4 chars/jeton (inchangé)', latin.data.statistics.chars_per_token, 4);
    const code = await compter('function f(x) { return x; }', 'gpt-4o');
    controle('ratio « code » : 3 chars/jeton (inchangé)', code.data.statistics.chars_per_token, 3);
    const cjk = await compter('これは日本語のテキストです', 'gpt-4o');
    controle('ratio CJK : 1,5 char/jeton (inchangé)', cjk.data.statistics.chars_per_token, 1.5);
    // Défaut secondaire connu de l'issue, délibérément NON corrigé ici : l'hébreu tombe sur
    // le ratio latin. On le mesure pour que personne ne croie #621 l'avoir réglé.
    const heb = await compter('זהו טקסט בעברית ללא סימנים מיוחדים ', 'gpt-4o');
    controle('⚠️ l\'hébreu tombe toujours sur le ratio latin (hors #621)',
      [heb.data.statistics.chars_per_token, heb.data.content_type.has_cjk], [4, false]);

    // La table n'est pas allongée : c'est le piège nommé par l'issue. L'allonger aurait
    // l'air de réparer et le repli aurait continué de mentir au modèle inconnu suivant.
    const src = nd('Count Tokens').parameters.jsCode;
    const table = src.match(/const MODEL_LIMITS = \{([\s\S]*?)\n\};/);
    const entrees = table ? table[1].split('\n').filter(l => l.includes(':')).length : -1;
    controle('MODEL_LIMITS compte toujours 13 entrées (volontairement non allongée)', entrees, 13);

    // L'enveloppe et le câblage.
    const r = await compter(FR, 'gpt-4o');
    controle('clés de premier niveau inchangées', Object.keys(r).sort(),
      ['_trace', 'data', 'guild_id', 'meta', 'success', 'user_id', 'user_request']);
    controle('clés de `data` : les anciennes, plus `warnings`', Object.keys(r.data).sort(),
      ['content_type', 'context_limit', 'estimated_tokens', 'fits_context', 'model',
        'remaining_tokens', 'statistics', 'usage_percent', 'warnings']);
    controle('chemin du webhook inchangé', nd('Webhook').parameters.path, 'tokenizer');
    controle('câblage inchangé : Valid? → Count Tokens → Respond',
      [WF.connections['Valid?'].main[0][0].node, WF.connections['Count Tokens'].main[0][0].node],
      ['Count Tokens', 'Respond']);
    controle('aucune clé activeVersion dans le fichier', 'activeVersion' in WF, false);

    // La validation est en amont et ne connaît pas les modèles : un modèle inconnu doit
    // être ACCEPTÉ (on répond une statistique), jamais refusé en 400.
    const v = await valider({ user_id: 'u', guild_id: 'g', user_request: 'r', text: 'x', model: 'mistral-nemo:12b' });
    controle('un modèle inconnu n\'est PAS refusé par la validation', [v.valid, v.model], [true, 'mistral-nemo:12b']);
  });

  await section('6. La documentation publiée dit la vérité (contrat du stickyNote)', async () => {
    // Le sticky est le contrat lu par le registre : s'il promet un `fits_context` toujours
    // renseigné, l'appelant n'écrira jamais la branche qui traite le null.
    const doc = nd('Documentation').parameters.content;
    controle('le sticky nomme MODELE_INCONNU', doc.includes('MODELE_INCONNU'), true);
    controle('le sticky dit que les 4 champs valent null',
      ['context_limit', 'fits_context', 'usage_percent', 'remaining_tokens', 'null'].every(s => doc.includes(s)), true);
    controle('le sticky annonce la liste des 13 comme EXHAUSTIVE', /EXHAUSTIVE/.test(doc), true);
    controle('le sticky ne dit plus « Modeles supportes » (qui laissait croire à un défaut sûr)',
      doc.includes('**Modeles supportes:**'), false);
    // `output_fields` est relu par le catalogue : les champs qui peuvent valoir null doivent
    // y figurer, sinon personne ne sait qu'ils existent.
    const analyzable = JSON.parse(doc.match(/\*\*Analyzable:\*\*\n```json\n([\s\S]*?)\n```/)[1]);
    controle('output_fields déclare fits_context, remaining_tokens et warnings',
      ['fits_context', 'remaining_tokens', 'warnings'].every(f => analyzable.output_fields.includes(f)), true);
    // ⚠️ mémo d'équipe : jamais de métacaractère dans une étiquette de sticky — un
    // `**Label (x):**` rend `null` en silence côté catalogue. On vérifie qu'aucune étiquette
    // ajoutée n'en porte.
    const etiquettes = [...doc.matchAll(/^\*\*([^*]+):\*\*/gm)].map(m => m[1]);
    controle('aucune étiquette de sticky ne porte de métacaractère de regex',
      etiquettes.filter(e => /[()[\]{}|?*+.\\^$]/.test(e)), []);
  });

  console.log(`\n${echecs.length ? `❌ ${echecs.length}/${total} contrôle(s) en échec\n   - ` + echecs.join('\n   - ')
    : `✅ tous les contrôles passent  (${total}/${total})`}\n`);
  process.exit(echecs.length ? 1 : 0);
})();
