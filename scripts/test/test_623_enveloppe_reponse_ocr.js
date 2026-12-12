#!/usr/bin/env node
/**
 * OCR : enveloppe explicite sur les nœuds de réponse — n8n-workflows#623.
 *
 *     node scripts/test/test_623_enveloppe_reponse_ocr.js
 *
 * Le défaut d'origine
 * -------------------
 * `MCP - PDF OCR` répondait `={{ JSON.stringify($json) }}` sur `Respond (Sync)` ET sur
 * `Respond Error`. Or les nœuds de normalisation posent `_trace` sur l'item pour le
 * diagnostic, et `_trace.service_response` est la réponse BRUTE du fournisseur.
 *
 * Mesure de production du 2026-12-09 (clé volontairement fausse, `timeout_ms: 1`) :
 * 2 779 octets de réponse, dont une pile `AxiosError` complète avec le chemin
 * d'installation de n8n (`/usr/local/lib/node_modules/n8n/…`) et la version d'axios.
 * Aucun secret — la clé fausse n'apparaissait nulle part, ni `Authorization` ni
 * `Bearer`. C'est une divulgation de détail INTERNE, pas une fuite de secret.
 *
 * Le même motif partait vers l'URL de rappel de l'appelant : les trois normalisations
 * asynchrones mettaient `_trace` DANS `callbackBody`, le corps que `Send Callback` poste.
 *
 * Ce que ce test protège
 * ----------------------
 *  1. les quatre nœuds de réponse (deux par workflow) portent une enveloppe NOMMÉE ;
 *  2. sur un succès, la réponse porte exactement `success`, `data`, `meta` — et ni
 *     `_trace`, ni `user_id`, ni `guild_id`, ni `user_request`, ni `file_url` ;
 *  3. sur une erreur, exactement `success` et `error`, sans `_trace` : on rejoue la
 *     mesure du 09/12, pile axios comprise, et on vérifie qu'elle ne sort plus ;
 *  4. le rappel asynchrone ne porte plus `_trace` non plus — mesuré sur le corps que
 *     `Send Callback` poste réellement, pas seulement sur l'item ;
 *  5. `data` et `meta` gardent TOUT leur contenu : on retire une fuite, on ne rabote pas
 *     la charge utile. Comparaison champ par champ avec l'item d'origine ;
 *  6. ⚠️ `_trace` RESTE sur l'item : le diagnostic en base et les contrôles de #363 s'y
 *     appuient. Ce qu'on retire, c'est son passage à l'appelant, pas le champ ;
 *  7. les discriminants : on réinjecte l'ancienne forme et on vérifie que le contrôle
 *     correspondant TOMBE. Un contrôle qui ne discrimine pas ne protège rien ;
 *  8. la non-régression de n8n-workflows#622 (budget, relance bornée, facturation).
 *
 * Ce que MCP lit de notre réponse, vérifié dans son code (`ocr_routes.py`, develop
 * 624920b) : `success` au premier niveau (testé avant tout le reste), `error` au premier
 * niveau (journal), `page_details` et `warnings` au premier niveau en REPLI quand ils
 * manquent de `data`. Jamais `user_id`, `guild_id`, `user_request`, `file_url`, `_trace`.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const RACINE = path.resolve(__dirname, '..', '..');
const lire = f => fs.readFileSync(path.join(RACINE, 'workflows', f), 'utf8');
const BRUT_PDF = lire('MCP_-_PDF_OCR.json');
const PDF = JSON.parse(BRUT_PDF);
const IMG = JSON.parse(lire('MCP_-_Image_OCR.json'));
const nd = (wf, nom) => wf.nodes.find(x => x.name === nom) || { parameters: {} };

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

// ───────────────────────────────────────────────────────────────── bac à sable n8n
/** Exécute un Code node du workflow. `source` permet de réinjecter une variante (discriminants). */
async function execCode(wf, nom, item, prev = {}, helpers = null, source = null) {
  const src = source !== null ? source : nd(wf, nom).parameters.jsCode;
  if (typeof src !== 'string') return { erreur: `nœud ${nom} absent` };
  const items = [item];
  const fn = vm.runInNewContext(`(async function(){${src}\n})`, {
    $input: { first: () => items[0], all: () => items },
    $: n => ({ first: () => ({ json: prev[n] }) }),
    $env: {},
    Buffer,
    Date, JSON, Math, Number, String, Object, Array, Promise, console,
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

/** Ce que l'appelant reçoit vraiment : le corps du nœud de réponse, résolu puis parsé. */
function reponse(wf, nomNoeud, item, responseBody = null) {
  const p = nd(wf, nomNoeud).parameters;
  const corps = resoudre(responseBody !== null ? responseBody : p.responseBody, item);
  return { corps, json: JSON.parse(corps), code: resoudre(p.options.responseCode, item) };
}

/** Ce que `Send Callback` poste réellement, après `Prepare Callback`. */
async function rappelPoste(item) {
  const prep = await execCode(PDF, 'Prepare Callback', { json: item });
  return { prep, json: JSON.parse(resoudre(nd(PDF, 'Send Callback').parameters.jsonBody, prep)) };
}

const INTERDITS = ['_trace', 'user_id', 'guild_id', 'user_request', 'file_url'];
const fuites = o => INTERDITS.filter(k => k in o);

// ───────────────────────────────────────────────────────────────── jeux d'essai
const CLE = 'cle-volontairement-fausse-835';
const BASE = { provider: 'mistral', file_url: 'https://b2.test/doc.pdf', mistral_api_key: CLE,
  user_id: 'u-42', guild_id: 'g-7', user_request: 'ocr ce document' };

const valider = (wf, corps) => execCode(wf, 'Validate Input', { json: { body: corps } });

/** Réponse Mistral d'un document de 2 pages, avec figures, blocs et tables. */
const PAGE = (i) => ({
  index: i,
  markdown: `# Titre de la page ${i + 1}\n\nUn paragraphe de texte assez long pour que la détection de langue ait de quoi travailler, avec des mots-outils français : le, la, les, des, dans, pour, que.`,
  header: `En-tête ${i + 1}`,
  footer: `${i + 1} / 2`,
  dimensions: { width: 720, height: 1018, dpi: 87 },
  images: [{ id: `img-${i}.png`, top_left_x: 10, top_left_y: 20, bottom_right_x: 110, bottom_right_y: 70, image_base64: 'data:image/png;base64,' + 'A'.repeat(400) }],
  blocks: [{ type: 'text', content: 'un paragraphe', top_left_x: 1, top_left_y: 2, bottom_right_x: 3, bottom_right_y: 4 }],
  tables: [{ id: 'tbl-0.html', format: 'html', content: '<table><tr><td>a</td></tr></table>' }],
  hyperlinks: [{ url: 'https://exemple.test' }],
});
const MISTRAL_200 = { statusCode: 200, body: {
  pages: [PAGE(0), PAGE(1)],
  model: 'mistral-ocr-latest',
  usage_info: { pages_processed: 2, doc_size_bytes: 308579 },
} };

/**
 * ⚠️ LA MESURE DU 09/12, REJOUÉE. `timeout_ms: 1` fait rendre à n8n une erreur de
 * TRANSPORT (pas de statusCode), donc `statutHttp363` rend 502 et `reponseFournisseur`
 * vaut false : aucune relance page par page, on tombe droit sur le retour d'erreur.
 */
const PILE_AXIOS = 'AxiosError: timeout of 1ms exceeded\n'
  + '    at createTimeoutError (/usr/local/lib/node_modules/n8n/node_modules/.pnpm/axios@1.18.0/node_modules/axios/dist/node/axios.cjs:3562:14)\n'
  + '    at RedirectableRequest.handleRequestTimeout (/usr/local/lib/node_modules/n8n/node_modules/.pnpm/axios@1.18.0/node_modules/axios/dist/node/axios.cjs:3577:12)\n'
  + '    at Object.dispatchHttpRequest (/usr/local/lib/node_modules/n8n/node_modules/.pnpm/axios@1.18.0/node_modules/axios/dist/node/axios.cjs:4021:11)';
const TRANSPORT_KO = { error: { message: 'timeout of 1ms exceeded', name: 'AxiosError', stack: PILE_AXIOS, code: 'ECONNABORTED' } };

/** prevData minimal pour les normalisations Google / Mathpix, qui ne lisent que ces champs. */
const PREV = { user_id: 'u-42', guild_id: 'g-7', user_request: 'ocr ce document',
  fileUrl: 'https://b2.test/doc.pdf', startTime: Date.now(), callbackUrl: 'https://appelant.test/rappel',
  jobId: 'job-123', avertissementsEntree: [] };

// ═══════════════════════════════════════════════════════════════════════════════
(async () => {
  console.log('OCR — enveloppe explicite sur les nœuds de réponse (n8n-workflows#623)');

  await section('1. Les quatre nœuds de réponse portent une enveloppe NOMMÉE', async () => {
    const ENV = '={{ JSON.stringify($json.success ? { success: true, data: $json.data, meta: $json.meta }'
      + ' : { success: false, error: $json.error }) }}';
    const ENV_ERR = '={{ JSON.stringify({ success: false, error: $json.error }) }}';
    controle('PDF › Respond (Sync) : enveloppe success/data/meta ou success/error',
      nd(PDF, 'Respond (Sync)').parameters.responseBody, ENV);
    controle('PDF › Respond Error : alimenté par Build Error seul, donc erreur seule',
      nd(PDF, 'Respond Error').parameters.responseBody, ENV_ERR);
    controle('Image › Respond : même enveloppe', nd(IMG, 'Respond').parameters.responseBody, ENV);
    controle('Image › Respond Error : même enveloppe d\'erreur',
      nd(IMG, 'Respond Error').parameters.responseBody, ENV_ERR);
    // Le défaut était un motif, pas un nœud : AUCUN nœud de réponse des deux workflows
    // ne doit renvoyer l'item entier.
    const entiers = [];
    for (const [nom, wf] of [['pdf-ocr', PDF], ['image-ocr', IMG]]) {
      for (const n of wf.nodes.filter(x => x.type === 'n8n-nodes-base.respondToWebhook')) {
        if (/JSON\.stringify\(\s*\$json\s*\)/.test(String(n.parameters.responseBody || ''))) entiers.push(`${nom} › ${n.name}`);
      }
    }
    controle('⚠️ plus AUCUN nœud de réponse ne renvoie $json entier', entiers, []);
    // Ce qui NE change pas : le statut, les en-têtes, le 202 du chemin async.
    controle('PDF › Respond (Sync) : statut inchangé',
      nd(PDF, 'Respond (Sync)').parameters.options.responseCode, '={{ $json.success ? 200 : ($json.error?.http_status || 500) }}');
    controle('PDF › Respond 202 : déjà explicite, intouché',
      nd(PDF, 'Respond 202').parameters.responseBody, '={{ JSON.stringify({ success: true, job_id: $json.jobId, status: \'processing\' }) }}');
  });

  await section('2. Succès synchrone : exactement success / data / meta', async () => {
    const v = await valider(PDF, BASE);
    const item = await execCode(PDF, 'Normalize Mistral (Sync)', { json: MISTRAL_200 }, { 'Validate Input': v });
    const r = reponse(PDF, 'Respond (Sync)', item);
    controle('clés de la réponse', Object.keys(r.json), ['success', 'data', 'meta']);
    controle('⚠️ aucun champ interne : _trace, user_id, guild_id, user_request, file_url', fuites(r.json), []);
    controle('statut 200', r.code, 200);
    controle('success toujours au PREMIER niveau (MCP le teste avant tout le reste)', r.json.success, true);
    // ⚠️ L'ITEM, lui, garde tout : le diagnostic en base ne perd rien.
    controle('⚠️ _trace RESTE sur l\'item (diagnostic en base, contrôles #363)',
      [typeof item._trace, item._trace.provider, item._trace.mode, typeof item._trace.service_response], ['object', 'mistral', 'sync', 'object']);
    controle('le contexte reste sur l\'item aussi', [item.user_id, item.guild_id, item.file_url], ['u-42', 'g-7', 'https://b2.test/doc.pdf']);
    console.log(`     item ${JSON.stringify(item).length} octets → réponse ${r.corps.length} octets`);
  });

  await section('3. Erreur synchrone : la mesure du 09/12 rejouée (pile axios)', async () => {
    const v = await valider(PDF, { ...BASE, timeout_ms: 1 });
    const item = await execCode(PDF, 'Normalize Mistral (Sync)', { json: TRANSPORT_KO }, { 'Validate Input': v });
    const r = reponse(PDF, 'Respond (Sync)', item);
    controle('clés de la réponse', Object.keys(r.json), ['success', 'error']);
    controle('⚠️ aucun champ interne', fuites(r.json), []);
    controle('error conservé entier (MCP le journalise)',
      [r.json.error.code, r.json.error.provider, r.json.error.http_status, r.json.error.message], ['OCR_API_ERROR', 'mistral', 502, 'timeout of 1ms exceeded']);
    controle('statut repris de error.http_status', r.code, 502);
    // Le cœur de #623 : ce que l'appelant voyait, et ne voit plus.
    const dedans = s => r.corps.includes(s);
    controle('⚠️ la pile AxiosError ne sort plus',
      ['AxiosError', '/usr/local/lib/node_modules/n8n/', 'axios@1.18.0', 'axios.cjs'].map(dedans), [false, false, false, false]);
    controle('la pile est TOUJOURS dans la trace de l\'item', JSON.stringify(item._trace).includes('/usr/local/lib/node_modules/n8n/'), true);
    // Ce qui ne fuyait PAS, et qui ne doit pas commencer à fuir.
    controle('aucun secret, avant comme après', [r.corps.includes(CLE), /Bearer|Authorization/i.test(r.corps)], [false, false]);
    // ⚠️ La pile de ce test est RACCOURCIE (3 trames) : les octets ne reproduisent donc
    // pas les 2 779 de la mesure du 09/12, seulement le rapport entre les deux formes.
    const avant = JSON.stringify(item).length;
    console.log(`     item ${avant} octets (dont la pile) → réponse ${r.corps.length} octets`);
    controle('la réponse d\'erreur tient en moins de 300 octets', r.corps.length < 300, true);
    controle('…alors que l\'item en fait au moins cinq fois plus', avant > 5 * r.corps.length, true);
  });

  await section('4. Respond Error : l\'erreur de validation', async () => {
    const v = await valider(PDF, { provider: 'mistral', user_id: 'u-42' });
    controle('entrée refusée (ni file_url ni file_data)', v.valid, false);
    const item = await execCode(PDF, 'Build Error', { json: v });
    const r = reponse(PDF, 'Respond Error', item);
    controle('clés de la réponse', Object.keys(r.json), ['success', 'error']);
    controle('⚠️ aucun champ interne', fuites(r.json), []);
    controle('statut 400 inchangé', r.code, 400);
    controle('le message de validation parvient à l\'appelant', typeof r.json.error.message, 'string');
    controle('⚠️ _trace reste sur l\'item de Build Error', typeof item._trace, 'object');
  });

  await section('5. Le rappel asynchrone ne porte plus _trace', async () => {
    const v = await valider(PDF, { ...BASE, callback_url: 'https://appelant.test/rappel' });
    const cas = [
      ['Mistral (succès)', 'Normalize Mistral (Async)', { json: MISTRAL_200 }, { 'Validate Input': v }],
      ['Mistral (erreur)', 'Normalize Mistral (Async)', { json: TRANSPORT_KO }, { 'Validate Input': v }],
      ['Google (succès)', 'Normalize Google (Async)', { json: { statusCode: 200, body: { responses: [{ fullTextAnnotation: { text: 'du texte', pages: [{ width: 720, height: 1018 }] } }] } } }, { 'Validate Input': PREV }],
      ['Google (erreur)', 'Normalize Google (Async)', { json: TRANSPORT_KO }, { 'Validate Input': PREV }],
      ['Mathpix (succès)', 'Normalize Mathpix (Async)', { json: { statusCode: 200, body: { md: 'du $x^2$', num_pages: 1, pdf_id: 'p-1' } } }, { 'Validate Input': PREV }],
      ['Mathpix (erreur)', 'Normalize Mathpix (Async)', { json: TRANSPORT_KO }, { 'Validate Input': PREV }],
    ];
    for (const [libelle, noeud, entree, prev] of cas) {
      const item = await execCode(PDF, noeud, entree, prev);
      controle(`${libelle} : _trace hors de callbackBody, mais sur l'item`,
        ['_trace' in item.callbackBody, typeof item._trace], [false, 'object']);
      // ⚠️ Ce qui compte n'est pas l'item mais le corps RÉELLEMENT posté.
      const { prep, json } = await rappelPoste(item);
      controle(`${libelle} : le corps posté par Send Callback n'a pas de _trace`,
        ['_trace' in json, '_trace' in prep], [false, false]);
      // Le rappel reste corrélable : `job_id` vient de `Validate Input` (un UUID sur le
      // chemin Mistral, `jobId` de PREV ailleurs), `status` dit l'issue.
      controle(`${libelle} : job_id et status conservés dans le rappel`,
        [json.job_id === prev['Validate Input'].jobId, json.status],
        [true, item.callbackBody.success ? 'completed' : 'failed']);
    }
    // Le rappel garde sa charge utile : c'est le seul canal du chemin asynchrone.
    const item = await execCode(PDF, 'Normalize Mistral (Async)', { json: MISTRAL_200 }, { 'Validate Input': v });
    const { json } = await rappelPoste(item);
    controle('le rappel garde data et meta entiers',
      [json.data.page_count, json.data.page_details.length, json.data.text.length > 100, json.meta.usage.pages_processed, json.meta.provider],
      [2, 2, true, 2, 'mistral']);
  });

  await section('6. data et meta gardent TOUT leur contenu', async () => {
    const v = await valider(PDF, BASE);
    const item = await execCode(PDF, 'Normalize Mistral (Sync)', { json: MISTRAL_200 }, { 'Validate Input': v });
    const r = reponse(PDF, 'Respond (Sync)', item);
    controle('data : identique à l\'item, au champ près', JSON.stringify(r.json.data) === JSON.stringify(item.data), true);
    controle('meta : identique à l\'item, au champ près', JSON.stringify(r.json.meta) === JSON.stringify(item.meta), true);
    controle('data : les cinq champs du contrat #363/#488', Object.keys(r.json.data), ['text', 'pages', 'page_count', 'page_details', 'warnings']);
    controle('data.text : les deux pages recollées', [r.json.data.text.includes('page 1'), r.json.data.text.includes('page 2')], [true, true]);
    controle('data.pages : une entrée par page, avec markdown et langues',
      [r.json.data.pages.length, r.json.data.pages[0].page, typeof r.json.data.pages[0].markdown, r.json.data.pages[0].detected_languages[0].languageCode], [2, 1, 'string', 'fr']);
    controle('data.page_count', r.json.data.page_count, 2);
    controle('data.page_details : détail complet, figures et tables comprises',
      [r.json.data.page_details.length, r.json.data.page_details[0].header, r.json.data.page_details[0].page_width,
        r.json.data.page_details[0].images.length, r.json.data.page_details[0].tables[0].id, r.json.data.page_details[0].blocks.length],
      [2, 'En-tête 1', 720, 1, 'tbl-0', 1]);
    controle('data.warnings présent (tableau, même vide)', Array.isArray(r.json.data.warnings), true);
    controle('meta : provider, model, usage', Object.keys(r.json.meta), ['provider', 'model', 'usage']);
    controle('meta.usage : l\'assiette de facturation de chat.api',
      [r.json.meta.provider, r.json.meta.model, r.json.meta.usage.pages_processed, r.json.meta.usage.doc_size_bytes],
      ['mistral', 'mistral-ocr-latest', 2, 308579]);
    // Le repli de MCP (`page_details` / `warnings` au premier niveau) n'était jamais
    // emprunté et ne l'est toujours pas : les champs sont dans `data`.
    controle('MCP lit dans data, son repli au premier niveau reste inutile',
      [r.json.data.page_details !== undefined, r.json.page_details === undefined, r.json.warnings === undefined], [true, true, true]);
  });

  await section('7. Les discriminants : l\'ancienne forme réinjectée doit TOMBER', async () => {
    const ANCIEN = '={{ JSON.stringify($json) }}';
    const v = await valider(PDF, { ...BASE, timeout_ms: 1 });

    // (a) Succès : le contrôle 2 porte sur les clés et sur l'absence des champs internes.
    const ok = await execCode(PDF, 'Normalize Mistral (Sync)', { json: MISTRAL_200 }, { 'Validate Input': v });
    const rOk = reponse(PDF, 'Respond (Sync)', ok, ANCIEN);
    controle('(discriminant) sans enveloppe, les clés ne sont PLUS les trois attendues',
      JSON.stringify(Object.keys(rOk.json)) === JSON.stringify(['success', 'data', 'meta']), false);
    controle('(discriminant) sans enveloppe, les cinq champs internes REVIENNENT',
      fuites(rOk.json), INTERDITS);

    // (b) Erreur : c'est la forme exactement mesurée en production le 09/12.
    const ko = await execCode(PDF, 'Normalize Mistral (Sync)', { json: TRANSPORT_KO }, { 'Validate Input': v });
    const rKo = reponse(PDF, 'Respond (Sync)', ko, ANCIEN);
    controle('(discriminant) sans enveloppe, la pile AxiosError REVIENT dans la réponse',
      [rKo.corps.includes('AxiosError'), rKo.corps.includes('/usr/local/lib/node_modules/n8n/'), rKo.corps.includes('axios@1.18.0')],
      [true, true, true]);
    const avec = reponse(PDF, 'Respond (Sync)', ko).corps.length;
    console.log(`     réponse d'erreur : ${rKo.corps.length} octets sans enveloppe, ${avec} avec`);
    controle('(discriminant) et elle pesait au moins cinq fois plus lourd', rKo.corps.length > 5 * avec, true);

    // (c) Rappel : on remet `_trace` DANS callbackBody, comme avant #623.
    const src = nd(PDF, 'Normalize Mathpix (Async)').parameters.jsCode;
    const rejoue = src.replace(/_trace: buildTrace\(data\),\n(\s*)callbackBody: \{\n(\s*)success: (true|false),/g,
      (m, i1, i2, s) => `callbackBody: {\n${i2}success: ${s},\n${i2}_trace: buildTrace(data),`);
    controle('(discriminant) injection faite', [rejoue !== src, /callbackBody: \{\n\s*success: true,\n\s*_trace:/.test(rejoue)], [true, true]);
    const itemVieux = await execCode(PDF, 'Normalize Mathpix (Async)',
      { json: { statusCode: 200, body: { md: 'x', num_pages: 1 } } }, { 'Validate Input': PREV }, null, rejoue);
    const { json } = await rappelPoste(itemVieux);
    controle('(discriminant) avant #623, le corps posté PORTAIT _trace', '_trace' in json, true);
  });

  await section('8. Non-régression n8n-workflows#622 : budget, relance bornée, facturation', async () => {
    const marqueurs = ['timeoutMs', 'echeanceMs', 'resteGoogle835', 'PAGES_ABANDONNEES', 'DOCUMENT_TRONQUE', 'facturables'];
    controle('les six marqueurs de #622 sont toujours là', marqueurs.filter(m => !BRUT_PDF.includes(m)), []);
    controle('⚠️ `??` sur pages_processed (un `||` referait facturer le document entier)',
      (BRUT_PDF.match(/pages_processed: data\.usage_info\?\.pages_processed \?\? pages\.length/g) || []).length, 2);
    const v = await valider(PDF, BASE);
    controle('budget : défaut 165 s, échéance absolue à +170 s', [v.timeoutMs, v.echeanceMs - v.startTime], [165000, 170000]);
    controle('le délai du nœud Sync reste une expression',
      nd(PDF, 'Mistral OCR (Sync)').parameters.options.timeout, '={{ $json.timeoutMs }}');
    // Les connexions, les noms de nœuds et le chemin du webhook ne bougent pas.
    controle('webhook inchangé', [nd(PDF, 'Webhook').parameters.path, nd(IMG, 'Webhook').parameters.path], ['pdf-ocr', 'image-ocr']);
    controle('27 nœuds et 9 nœuds, aucune clé activeVersion',
      [PDF.nodes.length, IMG.nodes.length, 'activeVersion' in PDF, 'activeVersion' in IMG], [27, 9, false, false]);
    controle('connexions des nœuds de réponse inchangées',
      [JSON.stringify(PDF.connections['Merge (Sync)']), JSON.stringify(PDF.connections['Build Error'])],
      ['{"main":[[{"node":"Respond (Sync)","type":"main","index":0}]]}', '{"main":[[{"node":"Respond Error","type":"main","index":0}]]}']);
  });

  await section('9. MCP - Image OCR : le même défaut, le même correctif', async () => {
    const v = await execCode(IMG, 'Validate Input', { json: { body: {
      image_url: 'https://b2.test/page.png', mistral_api_key: CLE, user_id: 'u-42', guild_id: 'g-7', user_request: 'ocr' } } });
    controle('entrée valide', v.valid, true);
    const item = await execCode(IMG, 'Format Response', { json: { statusCode: 200, body: {
      pages: [PAGE(0)], model: 'mistral-ocr-latest', usage_info: { pages_processed: 1, doc_size_bytes: 1234 } } } }, { 'Validate Input': v });
    const r = reponse(IMG, 'Respond', item);
    controle('succès : clés de la réponse', Object.keys(r.json), ['success', 'data', 'meta']);
    controle('⚠️ aucun champ interne', fuites(r.json), []);
    controle('data et meta intacts',
      [r.json.data.text.length > 100, r.json.data.page_details.length, r.json.data.warnings, r.json.meta.usage.pages_processed, r.json.data.model],
      [true, 1, ['INPUT_IMAGE'], 1, 'mistral-ocr-latest']);
    controle('⚠️ _trace reste sur l\'item', [typeof item._trace, item._trace.mode], ['object', 'ocr']);

    const ko = await execCode(IMG, 'Format Response', { json: TRANSPORT_KO }, { 'Validate Input': v });
    const rKo = reponse(IMG, 'Respond', ko);
    controle('erreur : clés de la réponse', Object.keys(rKo.json), ['success', 'error']);
    controle('⚠️ aucun champ interne', fuites(rKo.json), []);
    controle('error conservé', [rKo.json.error.code, rKo.json.error.http_status], ['OCR_API_ERROR', 502]);

    const vKo = await execCode(IMG, 'Validate Input', { json: { body: { user_id: 'u-42' } } });
    const be = await execCode(IMG, 'Build Error', { json: vKo });
    const rBe = reponse(IMG, 'Respond Error', be);
    controle('validation : clés de la réponse', Object.keys(rBe.json), ['success', 'error']);
    controle('⚠️ aucun champ interne', fuites(rBe.json), []);
    controle('⚠️ _trace reste sur l\'item de Build Error', typeof be._trace, 'object');
    // La documentation du nœud annonçait `_trace` dans la réponse : elle ne doit plus.
    const doc = nd(IMG, 'Documentation').parameters.content;
    controle('la sticky ne documente plus `_trace` dans la réponse', /"_trace"/.test(doc), false);
    controle('…et garde ses étiquettes de registre', [/\*\*Response:\*\*/.test(doc), /\*\*Endpoint:\*\* POST \/webhook\/image-ocr/.test(doc)], [true, true]);
    // Discriminant, ici aussi.
    const rVieux = reponse(IMG, 'Respond', item, '={{ JSON.stringify($json) }}');
    controle('(discriminant) sans enveloppe, les champs internes REVIENNENT', fuites(rVieux.json), INTERDITS.filter(k => k !== 'file_url'));
  });

  console.log(`\n${echecs.length ? `❌ ${echecs.length}/${total} contrôle(s) en échec\n   - ` + echecs.join('\n   - ')
    : `✅ tous les contrôles passent  (${total}/${total})`}\n`);
  process.exit(echecs.length ? 1 : 0);
})();
