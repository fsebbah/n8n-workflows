#!/usr/bin/env node
/**
 * OCR : budget de temps, relance bornée, et assiette de facturation — azy.daily#835.
 *
 *     node scripts/test/test_835_delais_relance_ocr.js
 *
 * Le défaut d'origine
 * -------------------
 * Un OCR qui dépassait 120 s échouait chez l'utilisateur alors que Mistral facturait les
 * pages : le relais MCP abandonnait à 120 s pendant que le nœud n8n attendait 300 s, et la
 * relance page par page n'était bornée par RIEN (aucun `executionTimeout` sur le workflow).
 * Azy payait des pages que personne ne recevait.
 *
 * Deuxième défaut, trouvé en instruisant le premier : `usage_info.pages_processed` valait la
 * taille du DOCUMENT, pages en échec comprises. Sur 10 pages dont 3 échouent, nous
 * annoncions 10 pages traitées pour 7 pages de contenu — et chat.api facture sur ce champ.
 *
 * Ce que ce test protège
 * ----------------------
 *  1. le budget : défaut 165 s, plafond 290 s, échéance absolue = startTime + délai + 5 s ;
 *  2. les deux nœuds HTTP : expression sur Sync, 300 s inchangé sur Async ;
 *  3. l'échéance borne réellement la relance, et AUCUN appel ne peut la dépasser seul ;
 *  4. PAGES_ABANDONNEES (faute de temps) ≠ PAGE_FAILED (refusée deux fois) ;
 *  5. DOCUMENT_TRONQUE quand l'échéance tombe avant d'avoir trouvé la fin du document ;
 *  6. `pages_processed` = somme de ce que MISTRAL déclare pour les pages obtenues ;
 *  7. les discriminants : on réinjecte chaque ancien comportement et on vérifie que le
 *     contrôle correspondant TOMBE. Un contrôle qui ne discrimine pas ne protège rien ;
 *  8. ce que la correction ne doit PAS avoir changé ;
 *  9. `pages_processed` PRÉSENT et numérique sur TOUS les chemins — le relais MCP facture
 *     dessus et, si le champ manque, se replie sur `data.page_count`, c'est-à-dire la
 *     taille du document (ocr_routes.py:162-164). Un champ manquant chez nous ferait
 *     facturer le document entier sans qu'aucune erreur ne le signale ;
 * 10. les AUTRES fournisseurs du même webhook : Mathpix et Google sont appelés par le
 *     relais avec les mêmes 180 s, et le chemin Google faisait trois appels sans aucun
 *     délai — dont un téléchargement de fichier depuis une URL fournie par l'appelant.
 *
 * L'horloge est VIRTUELLE : `Date.now()` est remplacé dans le bac à sable et chaque faux
 * appel l'avance. Les scénarios de dépassement sont donc instantanés et déterministes —
 * un test qui dormirait 170 s ne serait jamais relancé.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const RACINE = path.resolve(__dirname, '..', '..');
const PDF = JSON.parse(fs.readFileSync(path.join(RACINE, 'workflows', 'MCP_-_PDF_OCR.json'), 'utf8'));
const nd = nom => PDF.nodes.find(x => x.name === nom) || { parameters: {} };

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

// ───────────────────────────────────────────────────── horloge virtuelle et bac à sable
function horlogeNeuve(depart = 1_700_000_000_000) {
  return { t: depart, avancer(ms) { this.t += ms; } };
}

/**
 * Exécute un Code node du workflow. `horloge` remplace `Date.now()` : c'est ce qui rend
 * les dépassements d'échéance mesurables sans attendre.
 */
async function execCode(nom, item, prev = {}, helpers = null, horloge = null, source = null) {
  const src = source !== null ? source : nd(nom).parameters.jsCode;
  if (typeof src !== 'string') return { erreur: `nœud ${nom} absent` };
  const items = [item];
  const FauxDate = { now: () => (horloge ? horloge.t : Date.now()) };
  const fn = vm.runInNewContext(`(async function(){${src}\n})`, {
    $input: { first: () => items[0], all: () => items },
    $: n => ({ first: () => ({ json: prev[n] }) }),
    Buffer,
    Date: horloge ? FauxDate : Date,
    JSON, Math, Number, String, Object, Array, Promise, console,
  }, { timeout: 10000 });
  const h = helpers || { httpRequest: async () => { throw new Error('httpRequest inattendu'); } };
  const r = await fn.call({ helpers: h });
  return Array.isArray(r) ? r[0] : r;
}

/** Résout un paramètre comme n8n : expression seulement si elle commence par « = ». */
function resoudre(valeur, json) {
  if (typeof valeur !== 'string' || !valeur.startsWith('=')) return valeur;
  const seul = valeur.match(/^=\{\{([\s\S]*)\}\}$/);
  if (seul) return vm.runInNewContext(`(${seul[1]})`, { $json: json, JSON });
  return valeur;
}

const CLE = 'cle-mistral-de-test';
const BASE = { provider: 'mistral', file_url: 'https://b2.test/doc.pdf', mistral_api_key: CLE,
  user_id: 'u', guild_id: 'g', user_request: 'r' };

const valider = async (corps, horloge = null) =>
  (await execCode('Validate Input', { json: { body: corps } }, {}, null, horloge));

/** Réponse Mistral d'une page, avec le `pages_processed` que Mistral DÉCLARE. */
const pageOk = (i, facture = 1) => ({ statut: 200, corps: {
  pages: [{ index: 0, markdown: `texte de la page ${i + 1}`, images: [], blocks: [], tables: [] }],
  model: 'mistral-ocr-latest',
  usage_info: { pages_processed: facture, doc_size_bytes: 308579 },
} });
const horsLimite = { statut: 200, corps: { pages: [], usage_info: { pages_processed: 0, doc_size_bytes: 0 } } };
const erreur500 = { statut: 500, corps: { message: 'Service unavailable.', code: 3700 } };

/**
 * Faux Mistral qui AVANCE l'horloge de `dureeMs` à chaque appel et retient le `timeout`
 * qu'on lui a donné — c'est ce second point qui prouve qu'un appel ne peut pas, à lui
 * seul, dépasser l'échéance.
 */
function fauxMistral(reponsePour, horloge, dureeMs) {
  const appels = [];
  const essais = {};
  const lotsVus = new Set();
  return {
    appels,
    helpers: {
      httpRequest: async (opt) => {
        const i = opt.body.pages[0];
        const debut = horloge.t;
        essais[i] = (essais[i] || 0) + 1;
        appels.push({ page: i, timeout: opt.timeout, a: debut });
        // ⚠️ La relance émet un LOT de 4 par `Promise.all` : en vrai, le lot coûte la
        // durée d'UN appel, pas la somme des quatre. Un faux qui avance l'horloge à
        // chaque appel ferait passer le temps quatre fois trop vite et le test
        // mesurerait un budget qui n'existe pas. On laisse donc le lot entier s'émettre
        // (tous ses appels voient la même horloge), puis on n'avance qu'une fois.
        await Promise.resolve();
        if (!lotsVus.has(debut)) { lotsVus.add(debut); horloge.t = debut + dureeMs; }
        const r = reponsePour(i, essais[i] - 1);
        return { statusCode: r.statut, body: r.corps };
      },
    },
  };
}

/** Entrée du nœud de normalisation : l'enveloppe d'un 500 sur le document entier. */
const doc500 = { statusCode: 500, body: { message: 'Service unavailable.', code: 3700 } };

(async () => {
  console.log('OCR — budget de temps, relance bornée, facturation (azy.daily#835)');

  await section('1. Le budget calculé par Validate Input', async () => {
    const d = await valider(BASE);
    controle('défaut : 165 s, sous les 180 s du relais MCP', d.timeoutMs, 165000);
    controle('échéance absolue = startTime + délai + 5 s = 170 s', d.echeanceMs - d.startTime, 170000);

    const r = await valider({ ...BASE, timeout_ms: 290000 });
    controle('un appelant interne peut demander 290 s', r.timeoutMs, 290000);
    const trop = await valider({ ...BASE, timeout_ms: 600000 });
    controle('⚠️ PLAFOND : 600 s demandées → 290 s, sous les 300 s du nœud async', trop.timeoutMs, 290000);
    controle('échéance plafonnée elle aussi', trop.echeanceMs - trop.startTime, 295000);

    const petit = await valider({ ...BASE, timeout_ms: 30000 });
    controle('une demande PLUS COURTE est honorée', petit.timeoutMs, 30000);
    for (const [libelle, v] of [['absent', undefined], ['zéro', 0], ['négatif', -1], ['texte', 'vite'], ['nul', null]]) {
      const x = await valider({ ...BASE, timeout_ms: v });
      controle(`valeur ${libelle} → défaut, jamais 0 ni NaN`, x.timeoutMs, 165000);
    }
    const ctx = await valider({ provider: 'mistral', file_url: BASE.file_url, mistral_api_key: CLE,
      context: { timeout_ms: 200000, user_id: 'u', guild_id: 'g', user_request: 'r' } });
    controle('lu aussi dans context (RFC-014)', ctx.timeoutMs, 200000);
  });

  await section('2. Les deux nœuds HTTP', async () => {
    const sync = nd('Mistral OCR (Sync)').parameters.options.timeout;
    controle('Sync : le délai est une EXPRESSION, plus une constante', sync, '={{ $json.timeoutMs }}');
    controle('Sync : l\'expression rend bien 165 s avec le défaut', resoudre(sync, { timeoutMs: 165000 }), 165000);
    controle('Sync : et 290 s pour un appelant interne', resoudre(sync, { timeoutMs: 290000 }), 290000);
    controle('Async : 300 s INCHANGÉ — aucun client synchrone à protéger', nd('Mistral OCR (Async)').parameters.options.timeout, 300000);
    const g = nd('Mistral OCR (Sync)').parameters.options;
    controle('Sync : neverError + fullResponse conservés', [g.response.response.fullResponse, g.response.response.neverError], [true, true]);
  });

  await section('3. L\'échéance borne la relance, et aucun appel ne la dépasse seul', async () => {
    // Budget large : 6 pages, 1 s par appel. Tout passe.
    const h1 = horlogeNeuve();
    const d1 = await valider(BASE, h1);
    const f1 = fauxMistral(i => (i < 6 ? pageOk(i) : horsLimite), h1, 1000);
    const r1 = await execCode('Normalize Mistral (Sync)', { json: doc500 }, { 'Validate Input': d1 }, f1.helpers, h1);
    controle('budget large : 6 pages rendues, aucun avertissement', [r1.data.page_count, r1.data.warnings], [6, []]);
    controle('aucun appel ne reçoit plus que le plafond par page', f1.appels.every(a => a.timeout <= 120000), true);

    // ⚠️ Le cœur du défaut : un appel ne doit JAMAIS pouvoir dépasser l'échéance seul.
    // On place l'horloge à 60 s du départ : il reste 110 s, donc 107 s utiles.
    const h2 = horlogeNeuve();
    const d2 = await valider(BASE, h2);
    h2.avancer(60000);
    const f2 = fauxMistral(i => (i < 2 ? pageOk(i) : horsLimite), h2, 1000);
    await execCode('Normalize Mistral (Sync)', { json: doc500 }, { 'Validate Input': d2 }, f2.helpers, h2);
    controle('délai du 1er appel = ce qu\'il RESTE (107 s), pas le plafond 120 s', f2.appels[0].timeout, 107000);
    controle('tout appel finit avant l\'échéance', f2.appels.every(a => a.a + a.timeout <= d2.echeanceMs), true);
  });

  await section('4. PAGES_ABANDONNEES (faute de temps) ≠ PAGE_FAILED (refusée deux fois)', async () => {
    // Document de 3 pages, la page 2 tombe. Budget large : le second essai a lieu, elle
    // retombe → c'est bien Mistral qui refuse.
    const hA = horlogeNeuve();
    const dA = await valider(BASE, hA);
    const fA = fauxMistral(i => (i === 0 ? pageOk(0) : i === 1 ? erreur500 : i === 2 ? pageOk(2) : horsLimite), hA, 1000);
    const rA = await execCode('Normalize Mistral (Sync)', { json: doc500 }, { 'Validate Input': dA }, fA.helpers, hA);
    controle('refusée deux fois → PAGE_FAILED:2', rA.data.warnings, ['PAGE_FAILED:2']);
    controle('la page 2 est réellement redemandée', fA.appels.filter(a => a.page === 1).length, 2);

    // Même document, mais l'échéance tombe juste après le premier lot : le second essai
    // n'a pas lieu. La page n'est pas « refusée », elle est ABANDONNÉE.
    const hB = horlogeNeuve();
    const dB = await valider(BASE, hB);
    // 162 s écoulées : il reste 8 s, soit 5 s utiles. Le lot les consomme entièrement,
    // donc le second essai n'a plus de budget.
    hB.avancer(162000);
    const fB = fauxMistral(i => (i === 0 ? pageOk(0) : i === 1 ? erreur500 : i === 2 ? pageOk(2) : horsLimite), hB, 5000);
    const rB = await execCode('Normalize Mistral (Sync)', { json: doc500 }, { 'Validate Input': dB }, fB.helpers, hB);
    controle('jamais redemandée → PAGES_ABANDONNEES:2, PAS PAGE_FAILED', rB.data.warnings, ['PAGES_ABANDONNEES:2']);
    controle('un seul essai sur la page 2 : l\'échéance a coupé le second', fB.appels.filter(a => a.page === 1).length, 1);
    controle('les deux pages lisibles sont quand même rendues', rB.data.page_details.map(p => p.markdown !== ''), [true, false, true]);
  });

  await section('5. DOCUMENT_TRONQUE : l\'échéance tombe avant la fin du document', async () => {
    const h = horlogeNeuve();
    const d = await valider(BASE, h);
    // 155 s écoulées, échéance à 170 s : 12 s utiles. Trois lots de 4 pages à 5 s
    // passent (t = 160, 165, 170 s), le quatrième n'a plus de budget. Le document en
    // compte 20 : nous ne verrons jamais sa fin.
    h.avancer(155000);
    const f = fauxMistral(i => (i < 20 ? pageOk(i) : horsLimite), h, 5000);
    const r = await execCode('Normalize Mistral (Sync)', { json: doc500 }, { 'Validate Input': d }, f.helpers, h);
    controle('les 12 pages obtenues sont rendues, pas jetées', r.data.page_count, 12);
    controle('⚠️ DOCUMENT_TRONQUE : on ne sait pas COMBIEN de pages manquent', r.data.warnings, ['DOCUMENT_TRONQUE']);
    controle('aucune page au-delà n\'a été demandée', f.appels.filter(a => a.page >= 12).length, 0);
    controle('aucun numéro inventé pour un nombre inconnu',
      r.data.warnings.filter(w => w.startsWith('PAGES_ABANDONNEES')), []);
  });

  await section('6. pages_processed = ce que MISTRAL déclare pour les pages obtenues', async () => {
    const h = horlogeNeuve();
    const d = await valider(BASE, h);
    const f = fauxMistral(i => (i === 0 ? pageOk(0) : i === 1 ? erreur500 : i === 2 ? pageOk(2) : horsLimite), h, 1000);
    const r = await execCode('Normalize Mistral (Sync)', { json: doc500 }, { 'Validate Input': d }, f.helpers, h);
    controle('2 pages obtenues sur 3 → facturation 2, et NON 3', r.meta.usage.pages_processed, 2);
    controle('page_count garde la taille du document', r.data.page_count, 3);
    controle('la page en échec est signalée', r.data.warnings, ['PAGE_FAILED:2']);

    // Mistral pourrait déclarer autre chose que 1 : c'est SA valeur qu'on somme.
    const h2 = horlogeNeuve();
    const d2 = await valider(BASE, h2);
    const f2 = fauxMistral(i => (i < 2 ? pageOk(i, 3) : horsLimite), h2, 1000);
    const r2 = await execCode('Normalize Mistral (Sync)', { json: doc500 }, { 'Validate Input': d2 }, f2.helpers, h2);
    controle('on SOMME la valeur de Mistral (2 × 3), on ne compte pas nos pages', r2.meta.usage.pages_processed, 6);

    // Usage absent : repli 1 par page rendue. Jamais 0 — ce serait livrer gratuitement.
    const h3 = horlogeNeuve();
    const d3 = await valider(BASE, h3);
    const sansUsage = i => ({ statut: 200, corps: { pages: [{ index: 0, markdown: `p${i}`, images: [], blocks: [], tables: [] }] } });
    const f3 = fauxMistral(i => (i < 2 ? sansUsage(i) : horsLimite), h3, 1000);
    const r3 = await execCode('Normalize Mistral (Sync)', { json: doc500 }, { 'Validate Input': d3 }, f3.helpers, h3);
    controle('usage absent → 1 par page rendue, jamais 0', r3.meta.usage.pages_processed, 2);

    // Le chemin asynchrone porte la même correction.
    const h4 = horlogeNeuve();
    const d4 = await valider({ ...BASE, callback_url: 'https://api.test/rappel' }, h4);
    const f4 = fauxMistral(i => (i === 0 ? pageOk(0) : i === 1 ? erreur500 : i === 2 ? pageOk(2) : horsLimite), h4, 1000);
    const r4 = await execCode('Normalize Mistral (Async)', { json: doc500 }, { 'Validate Input': d4 }, f4.helpers, h4);
    controle('async : même assiette (2) et même taille (3)',
      [r4.callbackBody.meta.usage.pages_processed, r4.callbackBody.data.page_count], [2, 3]);
  });

  await section('7. Les discriminants — chaque ancien comportement réinjecté doit TOMBER', async () => {
    const src = nd('Normalize Mistral (Sync)').parameters.jsCode;

    // (a) l'ancien pages_processed : la taille du document
    const avant = src.replace('usage_info: { pages_processed: facturables, doc_size_bytes: tailleDoc }',
                              'usage_info: { pages_processed: nbPages, doc_size_bytes: tailleDoc }');
    controle('(a) injection faite', avant !== src, true);
    const hA = horlogeNeuve();
    const dA = await valider(BASE, hA);
    const fA = fauxMistral(i => (i === 0 ? pageOk(0) : i === 1 ? erreur500 : i === 2 ? pageOk(2) : horsLimite), hA, 1000);
    const rA = await execCode('Normalize Mistral (Sync)', { json: doc500 }, { 'Validate Input': dA }, fA.helpers, hA, avant);
    controle('(a) l\'ancien comportement facturait bien 3 pages pour 2 rendues', rA.meta.usage.pages_processed, 3);
    controle('(a) donc le contrôle de la section 6 DISCRIMINE', rA.meta.usage.pages_processed !== 2, true);

    // (b) l'ancien délai par appel : une constante de 120 s, qui dépasse l'échéance
    const sansBorne = src.replace('timeout: Math.max(1000, Number(delaiMs) || DELAI_PAGE_MAX_363)', 'timeout: 120000');
    controle('(b) injection faite', sansBorne !== src, true);
    const hB = horlogeNeuve();
    const dB = await valider(BASE, hB);
    hB.avancer(60000);
    const fB = fauxMistral(i => (i < 2 ? pageOk(i) : horsLimite), hB, 1000);
    await execCode('Normalize Mistral (Sync)', { json: doc500 }, { 'Validate Input': dB }, fB.helpers, hB, sansBorne);
    // 60 s écoulées + 120 s de délai = 180 s, soit 10 s au-delà de l'échéance de 170 s.
    controle('(b) l\'ancien délai dépassait l\'échéance de 10 s', fB.appels[0].a + fB.appels[0].timeout - dB.echeanceMs, 10000);
    controle('(b) donc le contrôle de la section 3 DISCRIMINE', fB.appels[0].timeout !== 107000, true);

    // (c) l'absence d'échéance : la relance ne s'arrête plus
    const sansEcheance = src.replace('const delai = budgetPage();\n    if (delai <= 0) { limiteAtteinte = true; break; }\n    const indices = [];',
                                     'const delai = DELAI_PAGE_MAX_363;\n    const indices = [];');
    controle('(c) injection faite', sansEcheance !== src, true);
    const hC = horlogeNeuve();
    const dC = await valider(BASE, hC);
    hC.avancer(155000);
    const fC = fauxMistral(i => (i < 20 ? pageOk(i) : horsLimite), hC, 5000);
    const rC = await execCode('Normalize Mistral (Sync)', { json: doc500 }, { 'Validate Input': dC }, fC.helpers, hC, sansEcheance);
    controle('(c) sans échéance, les 20 pages sont demandées, bien après 170 s', rC.data.page_count, 20);
    controle('(c) et l\'exécution dépasse l\'échéance', hC.t > dC.echeanceMs, true);
    controle('(c) donc le contrôle de la section 5 DISCRIMINE', rC.data.warnings.includes('DOCUMENT_TRONQUE'), false);

    // (d) l'ancienne étiquette : PAGE_FAILED sans vérifier le second essai
    const sansReessai = src.replace("(echecs[i] && reessayees[i] ? 'PAGE_FAILED:' : 'PAGES_ABANDONNEES:')",
                                    "(echecs[i] ? 'PAGE_FAILED:' : 'PAGES_ABANDONNEES:')");
    controle('(d) injection faite', sansReessai !== src, true);
    const hD = horlogeNeuve();
    const dD = await valider(BASE, hD);
    hD.avancer(160000);
    const fD = fauxMistral(i => (i === 0 ? pageOk(0) : i === 1 ? erreur500 : i === 2 ? pageOk(2) : horsLimite), hD, 6000);
    const rD = await execCode('Normalize Mistral (Sync)', { json: doc500 }, { 'Validate Input': dD }, fD.helpers, hD, sansReessai);
    controle('(d) l\'ancienne étiquette accusait Mistral d\'un refus qu\'elle n\'a pas eu', rD.data.warnings, ['PAGE_FAILED:2']);
    controle('(d) donc le contrôle de la section 4 DISCRIMINE', rD.data.warnings[0] !== 'PAGES_ABANDONNEES:2', true);
  });

  await section('8. Ce que la correction ne doit PAS avoir changé', async () => {
    const h = horlogeNeuve();
    const d = await valider(BASE, h);
    // 4 pages de suite en échec au premier essai : panne, pas une page. Abandon conservé.
    const f = fauxMistral(() => erreur500, h, 1000);
    const r = await execCode('Normalize Mistral (Sync)', { json: doc500 }, { 'Validate Input': d }, f.helpers, h);
    controle('panne franche : abandon et erreur d\'origine relayée',
      [r.success, r.error && r.error.http_status, r.error && r.error.code], [false, 500, 'OCR_API_ERROR']);
    controle('aucune page facturée sur un abandon', r.meta === undefined, true);

    const dClef = await valider(BASE, h);
    controle('la clé reste hors de la sortie', JSON.stringify(r).includes(CLE), false);
    controle('le corps Mistral est inchangé par #835',
      Object.keys(dClef.mistralRequest).sort(),
      ['confidence_scores_granularity', 'document', 'extract_footer', 'extract_header', 'include_blocks', 'include_image_base64', 'model']);
    controle('timeoutMs et echeanceMs ne polluent PAS le corps Mistral',
      ['timeoutMs', 'echeanceMs', 'timeout_ms'].filter(k => k in dClef.mistralRequest), []);
  });

  await section('9. `pages_processed` PRÉSENT sur tous les chemins (question de Mcp)', async () => {
    // Pourquoi la présence compte autant que la valeur : le relais MCP facture sur
    // `meta.usage.pages_processed` et, si le champ est ABSENT, se replie sur
    // `data.page_count`, c'est-à-dire la taille du document (ocr_routes.py:162-164,
    // confirmé par Mcp sur develop 624920b). Un champ manquant chez nous ferait donc
    // facturer le document entier, sans qu'aucune erreur ne le signale.
    const present = r => r && r.meta && r.meta.usage
      && Object.prototype.hasOwnProperty.call(r.meta.usage, 'pages_processed')
      && typeof r.meta.usage.pages_processed === 'number';

    // (1) chemin normal, sans relance
    const h1 = horlogeNeuve();
    const d1 = await valider(BASE, h1);
    const normal = { statusCode: 200, body: { pages: [{ index: 0, markdown: 'a', images: [], blocks: [], tables: [] },
                                                      { index: 1, markdown: 'b', images: [], blocks: [], tables: [] }],
                                              model: 'mistral-ocr-latest',
                                              usage_info: { pages_processed: 2, doc_size_bytes: 10 } } };
    const r1 = await execCode('Normalize Mistral (Sync)', { json: normal }, { 'Validate Input': d1 }, null, h1);
    controle('(1) chemin normal : présent et numérique', [present(r1), r1.meta.usage.pages_processed], [true, 2]);

    // (2) relance page par page, toutes les pages obtenues
    const h2 = horlogeNeuve();
    const d2 = await valider(BASE, h2);
    const f2 = fauxMistral(i => (i < 3 ? pageOk(i) : horsLimite), h2, 1000);
    const r2 = await execCode('Normalize Mistral (Sync)', { json: doc500 }, { 'Validate Input': d2 }, f2.helpers, h2);
    controle('(2) relance complète : présent', [present(r2), r2.meta.usage.pages_processed], [true, 3]);

    // (3) relance bornée qui abandonne des pages
    const h3 = horlogeNeuve();
    const d3 = await valider(BASE, h3);
    h3.avancer(162000);
    const f3 = fauxMistral(i => (i === 0 ? pageOk(0) : i === 1 ? erreur500 : i === 2 ? pageOk(2) : horsLimite), h3, 5000);
    const r3 = await execCode('Normalize Mistral (Sync)', { json: doc500 }, { 'Validate Input': d3 }, f3.helpers, h3);
    controle('(3) relance bornée : présent, et la page abandonnée non facturée',
      [present(r3), r3.meta.usage.pages_processed, r3.data.page_count, r3.data.warnings], [true, 2, 3, ['PAGES_ABANDONNEES:2']]);

    // (4) toutes les pages échouent → ABANDON. Il n'y a alors ni `meta` ni `data` : la
    // réponse porte `success: false`. C'est ce qui protège la facturation, à condition
    // que le relais teste `success` AVANT son repli — confirmé dans sa transcription,
    // à reconfirmer dans son code.
    const h4 = horlogeNeuve();
    const d4 = await valider(BASE, h4);
    const f4 = fauxMistral(() => erreur500, h4, 1000);
    const r4 = await execCode('Normalize Mistral (Sync)', { json: doc500 }, { 'Validate Input': d4 }, f4.helpers, h4);
    controle('(4) tout échoue : success false, aucun meta, donc rien à facturer',
      [r4.success, r4.meta === undefined, r4.data === undefined, r4.error.code], [false, true, true, 'OCR_API_ERROR']);

    // (5) ⚠️ `??` et non `||` sur le repli. Ce n'est PAS la correction d'un défaut
    // atteignable : quand `facturables` vaut 0, `pages.length` vaut 0 aussi, donc les
    // deux opérateurs rendent le même 0. C'est une GARDE, et elle porte sur la valeur de
    // MISTRAL : si elle déclarait 0 en rendant des pages, un `||` y substituerait notre
    // propre comptage. On relaie sa vérité, 0 compris.
    const h5 = horlogeNeuve();
    const d5 = await valider(BASE, h5);
    const zeroMistral = { statusCode: 200, body: { pages: [{ index: 0, markdown: 'a', images: [], blocks: [], tables: [] },
                                                           { index: 1, markdown: 'b', images: [], blocks: [], tables: [] }],
                                                   model: 'mistral-ocr-latest',
                                                   usage_info: { pages_processed: 0, doc_size_bytes: 10 } } };
    const r5 = await execCode('Normalize Mistral (Sync)', { json: zeroMistral }, { 'Validate Input': d5 }, null, h5);
    controle('(5) un 0 déclaré par Mistral est relayé, pas remplacé par 2', [present(r5), r5.meta.usage.pages_processed], [true, 0]);

    const avecOu = nd('Normalize Mistral (Sync)').parameters.jsCode
      .replace('pages_processed: data.usage_info?.pages_processed ?? pages.length',
               'pages_processed: data.usage_info?.pages_processed || pages.length');
    const r5b = await execCode('Normalize Mistral (Sync)', { json: zeroMistral }, { 'Validate Input': d5 }, null, h5, avecOu);
    controle('(5) avec `||`, ce 0 devenait 2 : le contrôle DISCRIMINE', r5b.meta.usage.pages_processed, 2);

    // (6) usage_info absent : le repli sur pages.length reste le bon compte, puisque
    // toutes les pages ont été rendues.
    const h6 = horlogeNeuve();
    const d6 = await valider(BASE, h6);
    const sansUsage = { statusCode: 200, body: { pages: [{ index: 0, markdown: 'a', images: [], blocks: [], tables: [] }],
                                                 model: 'mistral-ocr-latest' } };
    const r6 = await execCode('Normalize Mistral (Sync)', { json: sansUsage }, { 'Validate Input': d6 }, null, h6);
    controle('(6) usage_info absent : repli sur le nombre de pages rendues', [present(r6), r6.meta.usage.pages_processed], [true, 1]);

    // (7) le chemin asynchrone porte les mêmes garanties
    const h7 = horlogeNeuve();
    const d7 = await valider({ ...BASE, callback_url: 'https://api.test/rappel' }, h7);
    h7.avancer(162000);
    const f7 = fauxMistral(i => (i === 0 ? pageOk(0) : i === 1 ? erreur500 : i === 2 ? pageOk(2) : horsLimite), h7, 5000);
    const r7 = await execCode('Normalize Mistral (Async)', { json: doc500 }, { 'Validate Input': d7 }, f7.helpers, h7);
    const cb = r7.callbackBody;
    controle('(7) async borné : présent dans le rappel, page abandonnée non facturée',
      [typeof cb.meta.usage.pages_processed, cb.meta.usage.pages_processed, cb.data.warnings], ['number', 2, ['PAGES_ABANDONNEES:2']]);
  });

  await section('10. Les autres fournisseurs du MÊME webhook (Mathpix, Google)', async () => {
    // Mcp a confirmé (develop 624920b) que TOUS les chemins synchrones de `pdf-ocr` sont
    // appelés par le relais avec 180 s : `provider: "mathpix"` depuis /api/ocr/math
    // (branche is_pdf de _build_math_payload) et `provider: "google"` depuis
    // /api/ocr/extract (azy.daily#146). Corriger le seul nœud Mistral aurait donc laissé
    // le défaut en service sur deux fournisseurs qui facturent aussi à la page.
    const ocrTimeout = n => nd(n).parameters.options.timeout;
    controle('Mathpix Sync : même budget que Mistral', ocrTimeout('Mathpix OCR (Sync)'), '={{ $json.timeoutMs }}');
    controle('Mathpix Sync : l\'expression rend 165 s', resoudre(ocrTimeout('Mathpix OCR (Sync)'), { timeoutMs: 165000 }), 165000);
    controle('Mathpix Async : 300 s inchangé, aucun client synchrone', ocrTimeout('Mathpix OCR (Async)'), 300000);

    // Google : les trois appels sont dans un Code node, donc le délai ne peut pas venir
    // d'un paramètre de nœud. On exécute le code et on relève ce que chaque appel reçoit.
    for (const nom of ['Google Vision (Sync)', 'Google Vision (Async)']) {
      const src = nd(nom).parameters.jsCode;
      controle(`${nom} : 3 appels, 3 bornes`,
        [(src.match(/helpers\.httpRequest\(\{/g) || []).length, (src.match(/timeout: resteGoogle835\(\)/g) || []).length], [3, 3]);
    }

    // Mode « http » : téléchargement PUIS annotation. Les deux appels ensemble ne doivent
    // pas pouvoir dépasser l'échéance — c'est tout l'intérêt d'une échéance absolue
    // plutôt que de deux délais indépendants, qui l'auraient doublée.
    const h = horlogeNeuve();
    const d = await valider({ provider: 'google', file_url: 'https://b2.test/doc.pdf',
      google_api_key: 'cle-google', user_id: 'u', guild_id: 'g', user_request: 'r' }, h);
    controle('le budget est calculé quel que soit le fournisseur', [d.timeoutMs, d.googleMode], [165000, 'http']);

    const vus = [];
    const faux = { httpRequest: async (opt) => {
      vus.push({ url: String(opt.url).slice(0, 34), timeout: opt.timeout, a: h.t });
      h.avancer(50000);
      if (opt.encoding === 'arraybuffer') return { statusCode: 200, body: Buffer.from('pdf') };
      return { statusCode: 200, body: { responses: [{ fullTextAnnotation: { text: 'texte', pages: [] } }] } };
    } };
    await execCode('Google Vision (Sync)', { json: d }, {}, faux, h);
    controle('mode http : 2 appels, le téléchargement PUIS l\'annotation', vus.length, 2);
    // échéance = startTime + 165 s + 5 s = 170 s ; marge de réponse 3 s.
    controle('1er appel : tout le budget restant (167 s)', vus[0].timeout, 167000);
    controle('2e appel : ce qu\'il RESTE après le 1er (117 s), pas 167 s à nouveau', vus[1].timeout, 117000);
    controle('⚠️ les deux appels ensemble ne dépassent pas l\'échéance',
      vus.every(v => v.a + v.timeout <= d.echeanceMs), true);

    // Discriminant : sans borne, le second appel aurait eu un délai indéfini.
    const sansBorne = nd('Google Vision (Sync)').parameters.jsCode.replace(/,\n\s*timeout: resteGoogle835\(\)/g, '');
    controle('(discriminant) injection faite', !sansBorne.includes('resteGoogle835()'), true);
    const h2 = horlogeNeuve();
    const d2 = await valider({ provider: 'google', file_url: 'https://b2.test/doc.pdf',
      google_api_key: 'cle-google', user_id: 'u', guild_id: 'g', user_request: 'r' }, h2);
    const vus2 = [];
    const faux2 = { httpRequest: async (opt) => {
      vus2.push({ timeout: opt.timeout });
      h2.avancer(50000);
      if (opt.encoding === 'arraybuffer') return { statusCode: 200, body: Buffer.from('pdf') };
      return { statusCode: 200, body: { responses: [{ fullTextAnnotation: { text: 'texte', pages: [] } }] } };
    } };
    await execCode('Google Vision (Sync)', { json: d2 }, {}, faux2, h2, sansBorne);
    // ⚠️ comparé par identité, pas par JSON : `JSON.stringify([undefined])` rend
    // « [null] », donc un délai valant littéralement null aurait passé le contrôle.
    controle('(discriminant) sans la correction, AUCUN appel n\'avait de délai',
      [vus2.length, vus2.every(v => v.timeout === undefined)], [2, true]);

    // Un appelant d'avant #835 (pas d'echeanceMs dans l'item) ne doit pas tomber sur NaN.
    const h3 = horlogeNeuve();
    const vus3 = [];
    const faux3 = { httpRequest: async (opt) => {
      vus3.push(opt.timeout);
      if (opt.encoding === 'arraybuffer') return { statusCode: 200, body: Buffer.from('pdf') };
      return { statusCode: 200, body: { responses: [{ fullTextAnnotation: { text: 't', pages: [] } }] } };
    } };
    await execCode('Google Vision (Sync)', { json: { googleMode: 'http', fileUrl: 'https://b2.test/d.pdf', googleApiKey: 'k' } }, {}, faux3, h3);
    controle('sans echeanceMs : repli sur 165 s, jamais NaN ni undefined', vus3, [165000, 165000]);
  });

  console.log(`\n${echecs.length ? `❌ ${echecs.length}/${total} contrôle(s) en échec\n   - ` + echecs.join('\n   - ')
    : `✅ tous les contrôles passent  (${total}/${total})`}\n`);
  process.exit(echecs.length ? 1 : 0);
})();
