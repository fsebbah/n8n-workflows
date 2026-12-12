#!/usr/bin/env node
/**
 * OCR : `page_details[]` et `warnings[]` rendus par `pdf-ocr` et `image-ocr` — azy.daily#363.
 *
 *     node scripts/test/test_363_ocr_page_details.js
 *     node --env-file=.env.local scripts/test/test_363_ocr_page_details.js --en-ligne
 *         # 8 appels Mistral réels sur des pages extraites (MISTRAL_API_KEY, pdfseparate, pdfunite) ;
 *         # PDF source dans docs/ (ou OCR_363_DOCS=<dossier>)
 *
 * Ce que le test protège
 * ----------------------
 *  1. structure des deux workflows (ids, noms, connexions, expressions, Code nodes, blocs communs identiques) ;
 *  2. options de requête : extract_header_footer (défaut true), include_blocks, table_format → corps Mistral ;
 *  3. page_details TOUJOURS présent : index, markdown de la page, header, footer, dimensions ;
 *  4. extract_header_footer: false → ancien texte (en-têtes dans le markdown, header/footer null) ;
 *  5. blocks : absents sans include_blocks ; avec, types normalisés, header/footer exclus, bbox convertie ;
 *  6. tables : absentes sans table_format "html" ; avec, lien dans le markdown et tableau dans tables[] ;
 *  7. images jamais rendues ;
 *  8. relance page par page sur un 500 de Mistral, PAGE_FAILED, et `pages_processed` = pages
 *     RÉELLEMENT obtenues (azy.daily#835 — il annonçait la taille du document, pages en échec
 *     comprises, et chat.api facture sur ce champ) ;
 *  9. forme lisible par MCP (lecture de azy.mcp#834 transcrite) : dans `data` ;
 * 10. image-ocr rend la même forme ; 11. chemin Google (réponse construite, non mesuré) ;
 * 12. documentation.
 *
 * Les réponses Mistral sont de VRAIES réponses mesurées le 2026-09-17 (scripts/test/fixtures/ocr_363/).
 * Le test exécute le JavaScript et les expressions extraits du JSON des workflows :
 * c'est le code importé qui est testé, pas une copie.
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { execFileSync } = require('child_process');

const RACINE = path.resolve(__dirname, '..', '..');
const FIX = path.join(__dirname, 'fixtures', 'ocr_363');
function charger(fichier) {
  const brut = fs.readFileSync(path.join(RACINE, 'workflows', fichier), 'utf8');
  return { fichier, brut, w: JSON.parse(brut) };
}
const PDF = charger('MCP_-_PDF_OCR.json');
const IMG = charger('MCP_-_Image_OCR.json');
const nd = (wf, nom) => wf.w.nodes.find(x => x.name === nom) || { parameters: {} };

const echecs = [];
let total = 0;
function controle(libelle, obtenu, attendu) {
  total++;
  const ok = JSON.stringify(obtenu) === JSON.stringify(attendu);
  const vu = JSON.stringify(obtenu);
  console.log(`  ${ok ? '✅' : '❌'} ${libelle.padEnd(78)} ${vu && vu.length > 40 ? vu.slice(0, 40) + '…' : vu}`
    + (ok ? '' : `  (attendu ${JSON.stringify(attendu)})`));
  if (!ok) echecs.push(libelle);
}
async function section(titre, fn) {
  console.log(`\n${titre}`);
  try { await fn(); } catch (e) { total++; echecs.push(titre); console.log(`  ❌ la section a levé : ${e.stack}`); }
}

/** Un Code node dans un bac à sable proche de n8n : ni require, ni process ; `this.helpers` fourni ; `$('nom')` rend `prev[nom]`. */
async function execCode(wf, nom, item, prev = {}, helpers = null) {
  const src = nd(wf, nom).parameters.jsCode;
  if (typeof src !== 'string') return { erreur: `nœud ${nom} absent` };
  const items = [item];
  try {
    const fn = vm.runInNewContext(`(async function(){${src}\n})`, {
      $input: { first: () => items[0], all: () => items },
      $: n => ({ first: () => ({ json: prev[n] }) }),
      // `Buffer` est fourni par le Code node réel de n8n (mesuré) mais PAS par un
      // contexte vm neuf : ce n'est pas un intrinsèque du langage, c'est un global
      // Node. Sans lui, un `Buffer.from(...)` levait une ReferenceError ici et
      // nulle part en production — le test exerçait un autre environnement que le
      // vrai. Trouvé en ajoutant la lecture des octets de signature (azy.daily#488).
      Buffer,
    }, { timeout: 5000 });
    const h = helpers || { httpRequest: async () => { throw new Error('helpers.httpRequest appelé sans être attendu'); } };
    const r = await fn.call({ helpers: h });
    return Array.isArray(r) ? r[0] : r;
  } catch (e) {
    return { erreur: `${nom} a levé ${e.message}` };
  }
}

/** Résout un paramètre comme n8n : expression seulement s'il commence par « = ». */
function resoudre(valeur, json, prev = {}) {
  if (typeof valeur !== 'string' || !valeur.startsWith('=')) return valeur;
  const evaluer = expr => vm.runInNewContext(`(${expr})`, { $json: json, $: n => ({ first: () => ({ json: prev[n] }) }), JSON });
  const seul = valeur.match(/^=\{\{([\s\S]*)\}\}$/);
  if (seul && !seul[1].includes('}}')) return evaluer(seul[1]);
  return valeur.slice(1).replace(/\{\{([\s\S]*?)\}\}/g, (_, expr) => {
    const v = evaluer(expr);
    return typeof v === 'string' ? v : String(JSON.stringify(v));
  });
}

const fixture = nom => JSON.parse(fs.readFileSync(path.join(FIX, nom), 'utf8'));
const M = {
  p2: fixture('mistral_shoftim_p2_entetes.json'),
  p2Sans: fixture('mistral_shoftim_p2_sans_entetes.json'),
  p12Html: fixture('mistral_shoftim_p1-2_entetes_html_blocs.json'),
  p1Tableau: fixture('mistral_shoftim_p1_entetes_tableau_markdown.json'),
  tw3: fixture('mistral_wellsprings_p3_entetes_html_blocs.json'),
  doc500: fixture('mistral_shoftim_p2-3_500.json'),
  pages0: fixture('mistral_shoftim_p2-3_pages0.json'),
  pages1: fixture('mistral_shoftim_p2-3_pages1_500.json'),
  horsLimite: fixture('mistral_shoftim_p2-3_pages5_hors_limite.json'),
};
/** Sortie d'un nœud HTTP Request en fullResponse + neverError. */
const reponse = f => ({ statusCode: f.mesure.statut_http, statusMessage: '', headers: { 'content-type': 'application/json' }, body: JSON.parse(JSON.stringify(f.reponse)) });

const CLE = 'mk-test-363-CLE-SECRETE-0123456789abcdef';
const BASE = {
  provider: 'mistral', model: 'mistral-ocr-latest', mime_type: 'application/pdf', tenant_id: 't1',
  file_url: 'https://f003.backblazeb2.test/file/azy-ocr/t1/doc.pdf?Authorization=SIGNATURE',
  mistral_api_key: CLE,
};
const valider = (wf, body) => execCode(wf, 'Validate Input', { json: { body, headers: {}, query: {} } });

/** Lecture de MCP transcrite de azy.mcp#834 (`_normalize_ocr_response`) : data d'abord, premier niveau sinon. */
function lectureMcp(n8n) {
  if (!n8n || n8n.success === false) return { echec: true };
  const d = n8n.data || {};
  const usage = (n8n.meta || {}).usage || {};
  const pd = d.page_details ?? n8n.page_details;
  const w = d.warnings ?? n8n.warnings;
  return {
    markdown: d.text, pages: usage.pages_processed ?? d.page_count,
    page_details: pd === undefined ? null : pd, warnings: w === undefined ? null : w,
    lu_dans: d.page_details !== undefined ? 'data' : (n8n.page_details !== undefined ? 'premier niveau' : null),
  };
}

/** Faux Mistral pour la relance : `parIndex(i, n)` rend la fixture de l'appel n° n (0, 1…) de la page i. */
function fauxMistral(parIndex) {
  const appels = [];
  const vus = {};
  return {
    appels,
    helpers: {
      httpRequest: async opts => {
        appels.push(JSON.parse(JSON.stringify(opts)));
        const i = opts.body && Array.isArray(opts.body.pages) ? opts.body.pages[0] : null;
        vus[i] = (vus[i] || 0) + 1;
        const f = parIndex(i, vus[i] - 1);
        return { statusCode: f.mesure.statut_http, body: JSON.parse(JSON.stringify(f.reponse)) };
      },
    },
  };
}

async function chaineSync(body, sortieHttp, helpers) {
  const v = await valider(PDF, body);
  const corps = v.valid ? JSON.parse(resoudre(nd(PDF, 'Mistral OCR (Sync)').parameters.jsonBody, v)) : null;
  const sortie = await execCode(PDF, 'Normalize Mistral (Sync)', { json: sortieHttp }, { 'Validate Input': v }, helpers);
  const rep = nd(PDF, 'Respond (Sync)').parameters;
  const json = sortie.erreur ? sortie : JSON.parse(resoudre(rep.responseBody, sortie));
  const code = sortie.erreur ? null : resoudre(rep.options.responseCode, sortie);
  return { v, corps, sortie, json, code, mcp: lectureMcp(json) };
}
const pd = r => (((r || {}).json || {}).data || {}).page_details || [];

// ═══════════════════════════════════════════════════════════════════════════
async function hors_ligne() {
  await section('1. Structure', () => {
    for (const wf of [PDF, IMG]) {
      const W = wf.w;
      controle(`${wf.fichier} : JSON indenté à 2 espaces, UTF-8 non échappé`, [wf.brut.startsWith('{\n  "name"'), /\\u00e9/.test(wf.brut)], [true, false]);
      const noms = new Set(W.nodes.map(n => n.name));
      controle(`${wf.fichier} : noms uniques`, noms.size, W.nodes.length);
      controle(`${wf.fichier} : ids uniques`, new Set(W.nodes.map(n => n.id)).size, W.nodes.length);
      const orphelins = Object.entries(W.connections).flatMap(([src, c]) => [src, ...(c.main || []).flat().map(x => x.node)]).filter(n => !noms.has(n));
      controle(`${wf.fichier} : connexions vers des nœuds existants`, [...new Set(orphelins)], []);
      const nu = s => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '').replace(/'(?:[^'\\]|\\.)*'/g, "''").replace(/`(?:[^`\\]|\\.)*`/g, '``');
      for (const n of W.nodes.filter(x => x.parameters.jsCode)) {
        const src = nu(n.parameters.jsCode);
        controle(`${wf.fichier} › ${n.name} : ni require ni process, compile`,
          [/\brequire\s*\(/.test(src), /\bprocess\s*\./.test(src), (() => { try { new vm.Script(`(async function(){${n.parameters.jsCode}\n})`); return true; } catch (e) { return e.message; } })()],
          [false, false, true]);
      }
      const expressions = [];
      const parcourir = v => { if (typeof v === 'string') expressions.push(v); else if (v && typeof v === 'object') Object.values(v).forEach(parcourir); };
      W.nodes.filter(n => !n.type.endsWith('stickyNote') && !n.parameters.jsCode).forEach(n => parcourir(n.parameters));
      controle(`${wf.fichier} : aucune expression ={{ … }} avec « }} » intérieur`, expressions.filter(v => v.startsWith('={{') && /\}\}[\s\S]*\}\}/.test(v)), []);
      controle(`${wf.fichier} : aucune expression {{ }} sans « = » initial`, expressions.filter(v => !v.startsWith('=') && v.includes('{{')), []);
    }
    const mistralHttp = [[PDF, 'Mistral OCR (Sync)'], [PDF, 'Mistral OCR (Async)'], [IMG, 'Mistral OCR']];
    for (const [wf, nom] of mistralHttp) {
      const n = nd(wf, nom);
      controle(`${nom} : fullResponse + neverError (statut 5xx lisible), onError conservé`,
        [((n.parameters.options || {}).response || {}).response, n.onError], [{ fullResponse: true, neverError: true }, 'continueRegularOutput']);
    }
    const bloc = (src, debut, fin) => { const a = (src || '').indexOf(debut); const b = (src || '').indexOf(fin); return a >= 0 && b > a ? src.slice(a, b) : null; };
    const D = ['// ── azy.daily#363 — détail par page', '// ── fin du bloc commun #363 ──'];
    const R = ['// ── azy.daily#363 — relance page par page', '// ── fin du bloc relance #363 ──'];
    const dS = bloc(nd(PDF, 'Normalize Mistral (Sync)').parameters.jsCode, ...D);
    controle('bloc « détail par page » présent', dS !== null, true);
    // #520 a ajouté detected_languages à pdf-ocr seulement (image-ocr : trop peu de texte pour
    // que la détection soit honnête). Le bloc doit rester identique PARTOUT AILLEURS : on retire
    // cette ligne et ses commentaires avant de comparer, sinon la garde ne protège plus de rien.
    // Normalisation avant comparaison : #520 a ajouté detected_languages à pdf-ocr seulement
    // (image-ocr : trop peu de texte pour que la détection soit honnête). On retire cette ligne
    // et les commentaires, et on neutralise la virgule finale — elle ne diffère que parce que
    // le champ suivant existe d'un côté. Toute VRAIE divergence de code reste détectée.
    const sansLangue = b => (b || '').split('\n')
      .filter(l => !/detected_languages/.test(l) && !/^\s*\/\//.test(l))
      .map(l => l.replace(/,\s*$/, ''))
      .join('\n');
    controle('bloc « détail par page » identique dans les 3 nœuds Mistral (hors détection de langue)',
      [bloc(nd(PDF, 'Normalize Mistral (Async)').parameters.jsCode, ...D), bloc(nd(IMG, 'Format Response').parameters.jsCode, ...D)]
        .map(b => sansLangue(b) === sansLangue(dS)), [true, true]);
    const rS = bloc(nd(PDF, 'Normalize Mistral (Sync)').parameters.jsCode, ...R);
    controle('bloc « relance » présent et identique dans les 2 normalisations PDF',
      [rS !== null, bloc(nd(PDF, 'Normalize Mistral (Async)').parameters.jsCode, ...R) === rS], [true, true]);
  });

  await section('2. Options de requête → corps envoyé à Mistral', async () => {
    const v = await valider(PDF, BASE);
    controle('sans option : extract_header_footer true, include_blocks false, table_format markdown',
      [v.valid, v.extractHeaderFooter, v.includeBlocks, v.tableFormat], [true, true, false, 'markdown']);
    const corps = b => JSON.parse(resoudre(nd(PDF, 'Mistral OCR (Sync)').parameters.jsonBody, b));
    // Les blocs et les scores de confiance sont DEMANDÉS systématiquement, quelle que soit
    // l'option du client (2026-10-01). Avant, `include_blocks` n'était envoyé que sur demande
    // et on recevait les blocs quand même, grâce au défaut `true` de Mistral — un défaut que
    // ses deux pages de doc se contredisent, et dont notre restitution dépendait sans le dire.
    // `confidence_scores_granularity` n'était jamais envoyé : nous exposions un `confidence`
    // à `null` sans jamais l'avoir demandé.
    controle('défaut : en-tête, pied, figures, blocs ET scores demandés ; pas de table_format', corps(v), {
      model: 'mistral-ocr-latest', document: { type: 'document_url', document_url: BASE.file_url },
      include_image_base64: true, extract_header: true, extract_footer: true,
      include_blocks: true, confidence_scores_granularity: 'block',
    });
    controle('include_blocks: false du client ne désactive PLUS la demande à Mistral',
      JSON.parse(resoudre(nd(PDF, 'Mistral OCR (Sync)').parameters.jsonBody,
        await valider(PDF, { ...BASE, include_blocks: false }))).include_blocks, true);
    const avec = async o => valider(PDF, { ...BASE, ...o });
    const corpsSans = corps(await avec({ extract_header_footer: false }));
    controle('extract_header_footer: false → ni extract_header ni extract_footer', ['extract_header', 'extract_footer'].map(k => k in corpsSans), [false, false]);
    controle('extract_header_footer: "false" (champ de formulaire) → false', (await avec({ extract_header_footer: 'false' })).extractHeaderFooter, false);
    controle('include_blocks: true → include_blocks: true', corps(await avec({ include_blocks: true })).include_blocks, true);
    controle('table_format: "html" → table_format: "html"', corps(await avec({ table_format: 'html' })).table_format, 'html');
    controle('table_format: "markdown" → rien envoyé (mesuré : tableau inline par défaut)', 'table_format' in corps(await avec({ table_format: 'markdown' })), false);
    controle('options lues aussi dans context (RFC-014)', (await valider(PDF, { ...BASE, context: { include_blocks: true, table_format: 'html' } })).tableFormat, 'html');
    const tfFaux = await avec({ table_format: 'pdf' });
    controle('table_format inconnu → invalide, message explicite', [tfFaux.valid, /table_format/.test((tfFaux.errors || []).join())], [false, true]);
    const ehfFaux = await avec({ extract_header_footer: 'peut-être' });
    controle('extract_header_footer illisible → invalide', [ehfFaux.valid, /extract_header_footer/.test((ehfFaux.errors || []).join())], [false, true]);
    const err = await execCode(PDF, 'Build Error', { json: tfFaux });
    controle('entrée invalide → VALIDATION_ERROR 400', [err.error && err.error.code, err.error && err.error.http_status], ['VALIDATION_ERROR', 400]);
    const opts = await avec({ include_blocks: true, table_format: 'html' });
    controle('chemin async : même corps (lu dans Validate Input)',
      JSON.parse(resoudre(nd(PDF, 'Mistral OCR (Async)').parameters.jsonBody, { success: true }, { 'Validate Input': opts })), corps(opts));
    const vi = await valider(IMG, { image_url: 'https://img.test/page.png', mistral_api_key: CLE, include_blocks: true });
    controle('image-ocr : image_url + mêmes options par défaut',
      JSON.parse(resoudre(nd(IMG, 'Mistral OCR').parameters.jsonBody, vi)),
      { model: 'mistral-ocr-latest', document: { type: 'image_url', image_url: 'https://img.test/page.png' },
        include_image_base64: true, extract_header: true, extract_footer: true,
        include_blocks: true, confidence_scores_granularity: 'block' });
  });

  await section('3. page_details toujours présent (Shoftim p. 2, options par défaut)', async () => {
    const r = await chaineSync({ ...BASE, extract_header_footer: true }, reponse(M.p2));
    controle('succès 200', [r.json.success, r.code], [true, 200]);
    // azy.daily#458, décision de Franck : « on ne jette rien, on restitue tout ». blocks,
    // tables, hyperlinks et confidence ne dépendent plus d'une option — ils sont toujours là.
    controle('une entrée, clés exactes du contrat (tout est restitué)', pd(r).map(p => Object.keys(p)),
      [['index', 'markdown', 'header', 'footer', 'page_width', 'page_height', 'dpi',
        'images', 'detected_languages', 'blocks', 'tables', 'hyperlinks', 'confidence']]);
    const p = pd(r)[0] || {};
    controle('index 1 (Mistral compte depuis 0)', p.index, 1);
    controle('header et footer extraits', [p.header, p.footer], ['Aliyah 1\nKI TEITZEI ALIYAH 1 · ÉDITION BILINGUE', 'KI TEITZEI ALIYAH 1-ALIYAH 7\n2 / 21']);
    controle('dimensions de Mistral (mesurées : 721 × 1019, dpi 87)', [p.page_width, p.page_height, p.dpi], [721, 1019, 87]);
    controle('markdown de la page = markdown de Mistral, nettoyé', [p.markdown === M.p2.reponse.pages[0].markdown, /2 \/ 21|ÉDITION BILINGUE|^Aliyah 1$/m.test(p.markdown || 'x 2 / 21')], [true, false]);
    controle('data.text (document) nettoyé lui aussi', /2 \/ 21/.test(r.json.data.text), false);
    controle('warnings vide', r.json.data.warnings, []);
    // detected_languages (#519) est vérifié par test_363_langue_par_page.js : on l'écarte ici
    // pour que ce contrôle continue de dire ce qu'il dit — la forme historique n'a pas bougé.
    const pagesSansLangue = (r.json.data.pages || []).map(({ detected_languages, ...reste }) => reste);
    controle('forme existante inchangée : pages[], page_count, usage', [pagesSansLangue, r.json.data.page_count, r.json.meta.usage],
      [[{ page: 1, markdown: M.p2.reponse.pages[0].markdown, has_images: true }], 1, { pages_processed: 1, doc_size_bytes: 308579 }]);
  });

  await section('4. extract_header_footer: false → ancien texte (Shoftim p. 2 sans option)', async () => {
    const r = await chaineSync({ ...BASE, extract_header_footer: false }, reponse(M.p2Sans));
    const p = pd(r)[0] || {};
    controle('header et footer null', [p.header, p.footer], [null, null]);
    controle('titres courants et « 2 / 21 » restent dans le markdown', [/2 \/ 21/.test(p.markdown), /ÉDITION BILINGUE/.test(p.markdown), /2 \/ 21/.test(r.json.data.text)], [true, true, true]);
  });

  await section('5. blocks', async () => {
    const sans = await chaineSync(BASE, reponse(M.p2));
    // Inversé par azy.daily#458 : Mistral rend ces 11 blocs de toute façon, calculés et
    // facturés avec la page. Les taire faute d'option demandée revenait à jeter du payé.
    // Les 11 blocs de Mistral ressortent tous, header et footer compris : leur texte est
    // déjà dans les champs de page, mais leur bbox n'existait nulle part ailleurs.
    controle('les 11 blocs de Mistral sont restitués, header et footer compris',
      [(pd(sans)[0] || {}).blocks.length, M.p2.reponse.pages[0].blocks.length], [11, 11]);
    controle('les blocs header/footer portent leur type et leur position',
      (pd(sans)[0] || {}).blocks.filter(b => ['header', 'footer'].includes(b.block_type))
        .every(b => b.bbox && typeof b.bbox.x === 'number'), true);
    const r = await chaineSync({ ...BASE, include_blocks: true }, reponse(M.p2));
    const b = (pd(r)[0] || {}).blocks || [];
    controle('types normalisés, header et footer INCLUS (azy.daily#458), ordre conservé', b.map(x => x.block_type), ['figure', 'header', 'title', 'header', 'paragraph', 'paragraph', 'paragraph', 'paragraph', 'paragraph', 'footer', 'footer']);
    // Désigné par son type, pas par sa position : l'ordre a changé avec la réintégration
    // des header/footer, et un index en dur aurait rendu ce contrôle fragile.
    controle('bloc titre = exemple du contrat (bbox deux coins → x, y, largeur, hauteur)',
      b.filter(x => x.block_type === 'title')[0],
      // azy.daily#363, 28/09 : `image_id` et la vraie `confidence` sont désormais transmis — deux
    // champs que Mistral rend et que nous jetions. Sans `image_id`, un client ne peut pas savoir
    // QUELLE image de images[] correspond à un bloc `figure` (demande desktop, bloquante).
    { block_type: 'title', text: '# Ki Teitzei', bbox: { x: 305, y: 171, width: 110, height: 26 }, confidence: null, image_id: null, table_html: null });
    // Les indices se décalent : header et footer sont réintégrés (azy.daily#458). On désigne
    // le paragraphe par son type plutôt que par sa position, ce qui ne dépend plus de l'ordre.
    const para = b.filter(x => x.block_type === 'paragraph')[0];
    controle('paragraphe = contenu de Mistral, confidence null',
      [!!para && para.text === M.p2.reponse.pages[0].blocks[4].content, para && para.confidence], [true, null]);
    controle('les blocs header/footer sont là (leur bbox n’existe nulle part ailleurs), clés exactes', [b.some(x => /header|footer/.test(x.block_type)), Object.keys(b[0] || {})], [true, ['block_type', 'text', 'bbox', 'confidence', 'image_id', 'table_html']]);
    const html = await chaineSync({ ...BASE, include_blocks: true, table_format: 'html' }, reponse(M.p12Html));
    const tb = ((pd(html)[0] || {}).blocks || []).find(x => x.block_type === 'table') || {};
    controle('table_format html : bloc table avec table_html = HTML du tableau', [/^<table>/.test(tb.table_html || ''), tb.table_html === M.p12Html.reponse.pages[0].tables[0].content, tb.bbox], [true, true, { x: 143, y: 322, width: 437, height: 245 }]);
    const md = await chaineSync({ ...BASE, include_blocks: true }, reponse(M.p1Tableau));
    const tm = ((pd(md)[0] || {}).blocks || []).find(x => x.block_type === 'table') || {};
    controle('tableau en markdown : table_html null (Mistral ne donne pas de HTML), texte = markdown', [tm.table_html, /^\|/.test(tm.text || '')], [null, true]);
    const tw = await chaineSync({ ...BASE, include_blocks: true, table_format: 'html' }, reponse(M.tw3));
    const bw = (pd(tw)[0] || {}).blocks || [];
    // 11 blocs désormais : les 9 de contenu plus les 2 footers, réintégrés avec leur position.
    // L'ordre de lecture (colonne gauche puis droite) reste vérifié sur les blocs de contenu.
    const contenu = bw.filter(x => !['header', 'footer'].includes(x.block_type));
    controle('Wellsprings p. 3 (deux colonnes) : 11 blocs dont 2 footers, ordre de lecture conservé',
      [bw.length, contenu.map(x => x.block_type).join(), contenu.slice(3).map(x => x.bbox && x.bbox.x)],
      [11, 'figure,title,paragraph,paragraph,paragraph,paragraph,paragraph,paragraph,paragraph', [57, 58, 59, 333, 359, 359]]);
    const inconnu = JSON.parse(JSON.stringify(M.p2));
    inconnu.reponse.pages[0].blocks = [{ type: 'marginalia', content: 'note', top_left_x: 1 }, { type: 'equation', content: '$x$', top_left_x: 10, top_left_y: 20, bottom_right_x: 30, bottom_right_y: 25 }];
    const ri = await chaineSync({ ...BASE, include_blocks: true }, reponse(inconnu));
    controle('type inconnu gardé tel quel ; coins incomplets → bbox null ; equation → formula (bloc construit)',
      ((pd(ri)[0] || {}).blocks || []).map(x => [x.block_type, x.bbox]), [['marginalia', null], ['formula', { x: 10, y: 20, width: 20, height: 5 }]]);
  });

  await section('6. tables', async () => {
    const r = await chaineSync({ ...BASE, table_format: 'html' }, reponse(M.p12Html));
    const [p1, p2] = pd(r);
    controle('table_format html : tables[] de la page 1 (id sans « .html », comme le contrat)', (p1 || {}).tables,
      [{ id: 'tbl-0', format: 'html', content: M.p12Html.reponse.pages[0].tables[0].content }]);
    controle('lien [tbl-0.html](tbl-0.html) dans le markdown, tableau absent du texte', [/\[tbl-0\.html\]\(tbl-0\.html\)/.test((p1 || {}).markdown), /\| Aliyah/.test((p1 || {}).markdown)], [true, false]);
    controle('page 2 sans tableau : tables vide', (p2 || {}).tables, []);
    const sans = await chaineSync(BASE, reponse(M.p12Html));
    controle('sans table_format html : tables restituées quand même (azy.daily#458)', pd(sans).map(p => 'tables' in p), [true, true]);
    const md = await chaineSync(BASE, reponse(M.p1Tableau));
    // Le tableau reste inline dans le markdown ET la liste `tables` est présente : le
    // format demandé décide de la FORME, plus de l'existence de la donnée.
    controle('défaut (markdown) : tableau inline dans le markdown ET liste tables présente',
      [/\|  2 \| Aliyah 1  \|/.test((pd(md)[0] || {}).markdown), 'tables' in (pd(md)[0] || {})], [true, true]);
  });

  await section('7. Figures rendues, jamais transformées (décision PO du 21/09)', async () => {
    const r = await chaineSync({ ...BASE, include_blocks: true, table_format: 'html' }, reponse(M.p12Html));
    // Décision PO : « ce que n8n renvoie, chat.api le rend, toujours ». Le défaut passe à true
    // PARCE QUE /api/ocr/extract refuse include_images (422, extra="forbid") : sans ce défaut,
    // images[] arriverait systématiquement vide chez chat.api — livré et inutile.
    controle('corps : include_image_base64 true par défaut', r.corps.include_image_base64, true);
    controle('page_details : images présent sur chaque page', pd(r).every(p => Array.isArray(p.images)), true);
    controle('les figures de la réponse Mistral ressortent telles quelles',
      pd(r).map(p => p.images), M.p12Html.reponse.pages.map(p => p.images || []));
    const avecFigure = await chaineSync({ ...BASE }, reponse({
      ...M.p2, reponse: { ...M.p2.reponse, pages: [{ ...M.p2.reponse.pages[0],
        images: [{ id: 'img-0.jpeg', top_left_x: 68, top_left_y: 71, bottom_right_x: 930, bottom_right_y: 693,
                   image_base64: 'data:image/jpeg;base64,/9j/4AAQ', image_annotation: null }] }] } }));
    controle('figure relayée VERBATIM, champ par champ', pd(avecFigure)[0].images,
      [{ id: 'img-0.jpeg', top_left_x: 68, top_left_y: 71, bottom_right_x: 930, bottom_right_y: 693,
         image_base64: 'data:image/jpeg;base64,/9j/4AAQ', image_annotation: null }]);

    // azy.front : `OCRTable.id` est obligatoire côté client ET sert de clé (un bloc `table`
    // y renvoie par `table_id`). Témoin positif : une table dont Mistral omet l'id doit
    // recevoir un identifiant de POSITION, jamais ''. Une chaîne vide satisferait le type
    // et ne relierait rien — le défaut serait invisible à un test de conformité.
    const tablesSansId = await chaineSync({ ...BASE }, reponse({
      ...M.p2, reponse: { ...M.p2.reponse, pages: [{ ...M.p2.reponse.pages[0],
        tables: [{ id: 'tbl-0.html', format: 'html', content: '<table><tr><td>a</td></tr></table>' },
                 { format: 'html', content: '<table><tr><td>b</td></tr></table>' }] }] } }));
    controle('table sans id : identifiant de position, jamais une chaîne vide',
      pd(tablesSansId)[0].tables.map(t => t.id), ['tbl-0', 'table-p1-1']);
    // Les scores de confiance arrivent en DICT, pas en nombre : la référence d'API annonce
    // `confidence_scores: dict|null` avec `average_page_confidence_score`. Lire ce champ avec
    // un lecteur de nombre rendait `null` — donc activer `confidence_scores_granularity`
    // n'aurait rien changé, et le champ aurait continué de mentir. Ce contrôle est le témoin.
    const avecScores = await chaineSync({ ...BASE }, reponse({
      ...M.p2, reponse: { ...M.p2.reponse, pages: [{ ...M.p2.reponse.pages[0],
        confidence_scores: { average_page_confidence_score: 0.93, minimum_page_confidence_score: 0.41 },
        blocks: [{ type: 'text', content: 'Un paragraphe',
                   top_left_x: 10, top_left_y: 20, bottom_right_x: 110, bottom_right_y: 60,
                   confidence_scores: { average_block_confidence_score: 0.88 } }] }] } }));
    controle('confidence de PAGE lue depuis le dict', pd(avecScores)[0].confidence, 0.93);
    controle('confidence de BLOC lue depuis le dict',
      pd(avecScores)[0].blocks.map(b => b.confidence), [0.88]);

    const scoreNu = await chaineSync({ ...BASE }, reponse({
      ...M.p2, reponse: { ...M.p2.reponse, pages: [{ ...M.p2.reponse.pages[0],
        confidence_scores: 0.77 }] } }));
    controle('un nombre nu reste accepté (tolérance assumée)', pd(scoreNu)[0].confidence, 0.77);

    const sansScore = await chaineSync({ ...BASE }, reponse(M.p2));
    controle('absent → null, et le champ ne manque jamais',
      [pd(sansScore)[0].confidence, 'confidence' in pd(sansScore)[0]], [null, true]);
  });

  await section('8. Relance page par page (Shoftim p. 2-3 : la p. 3 fait tomber Mistral)', async () => {
    const f = fauxMistral(i => (i === 0 ? M.pages0 : i === 1 ? M.pages1 : M.horsLimite));
    const r = await chaineSync(BASE, reponse(M.doc500), f.helpers);
    controle('document rendu malgré le 500 : succès 200', [r.json.success, r.code], [true, 200]);
    controle('deux pages ; la page en échec est listée, vide', pd(r).map(p => [p.index, p.markdown === '' ? '' : 'texte', p.header, p.page_width]),
      [[1, 'texte', 'Aliyah 1\nKI TEITZEI ALIYAH 1 · ÉDITION BILINGUE', 721], [2, '', null, null]]);
    controle('warnings : PAGE_FAILED:2', r.json.data.warnings, ['PAGE_FAILED:2']);
    // ⚠️ RESSERRÉ, azy.daily#835 — ce contrôle exigeait 2, c'est-à-dire la taille du
    // DOCUMENT, page en échec comprise. Il encodait le défaut : chat.api facture sur ce
    // champ, donc nous facturions une page vide. Il exige désormais la somme des
    // `usage_info.pages_processed` que MISTRAL rend pour les pages obtenues — sa vérité,
    // pas notre comptage. La taille du document reste lisible dans `page_count`.
    controle('pages_processed = pages OBTENUES (1), page_count = taille du document (2)',
      [r.json.meta.usage.pages_processed, r.json.data.page_count], [1, 2]);
    controle('texte du document = la page lue', r.json.data.text.startsWith(M.pages0.reponse.pages[0].markdown), true);
    controle('appels : pages [0] à [3] en parallèle, puis un second essai de [1]', f.appels.map(a => a.body.pages), [[0], [1], [2], [3], [1]]);
    const a0 = f.appels[0] || {};
    controle('chaque appel : mêmes options + pages, POST /v1/ocr, statut lu sans exception',
      [a0.method, a0.url, a0.body && a0.body.extract_header, a0.body && a0.body.document, a0.returnFullResponse, a0.ignoreHttpStatusErrors, a0.json],
      ['POST', 'https://api.mistral.ai/v1/ocr', true, { type: 'document_url', document_url: BASE.file_url }, true, true, true]);
    controle('clé dans l\'en-tête des appels, absente de la réponse', [(a0.headers || {}).Authorization === `Bearer ${CLE}`, JSON.stringify(r.json).includes(CLE)], [true, false]);
    // `lectureMcp().pages` lit `usage.pages_processed` : c'est l'assiette de facturation
    // du relais, donc 1 ici, tandis que le détail porte bien les 2 pages du document.
    controle('MCP facture 1 page, voit le détail des 2 et l\'avertissement', [r.mcp.pages, r.mcp.page_details && r.mcp.page_details.length, r.mcp.warnings], [1, 2, ['PAGE_FAILED:2']]);

    const opts = fauxMistral(i => (i === 0 ? M.pages0 : i === 1 ? M.pages1 : M.horsLimite));
    const ro = await chaineSync({ ...BASE, include_blocks: true, table_format: 'html' }, reponse(M.doc500), opts.helpers);
    controle('relance page par page : tout restitué ; page en échec : blocks et tables vides', pd(ro).map(p => [p.blocks.length, p.tables.length]), [[11, 0], [0, 0]]);

    const passager = fauxMistral((i, n) => (i === 0 ? M.pages0 : i === 1 ? (n === 0 ? M.pages1 : M.pages0) : M.horsLimite));
    const rp = await chaineSync(BASE, reponse(M.doc500), passager.helpers);
    controle('échec passager rattrapé au second essai : aucun avertissement', [rp.json.data.warnings, pd(rp).map(p => p.index)], [[], [1, 2]]);

    const auDela = fauxMistral((i, n) => (i === 0 ? M.pages0 : i === 1 ? M.pages1 : i === 2 ? (n === 0 ? M.pages1 : M.horsLimite) : M.horsLimite));
    const rd = await chaineSync(BASE, reponse(M.doc500), auDela.helpers);
    controle('échec passager au-delà de la fin : pas de page fantôme, 1 page facturée', [pd(rd).length, rd.json.data.warnings, rd.json.meta.usage.pages_processed], [2, ['PAGE_FAILED:2'], 1]);

    const panne = fauxMistral(() => M.pages1);
    const rpa = await chaineSync(BASE, reponse(M.doc500), panne.helpers);
    controle('panne (4 pages de suite en 500) : abandon, erreur 500 d\'origine', [rpa.json.success, rpa.code, rpa.json.error && rpa.json.error.code, rpa.json.error && rpa.json.error.message, panne.appels.length],
      [false, 500, 'OCR_API_ERROR', 'Service unavailable.', 4]);
    controle('panne : MCP voit un échec', rpa.mcp.echec, true);

    const r422 = await chaineSync(BASE, { statusCode: 422, body: { object: 'error', message: 'Invalid document', raw_status_code: 422 } });
    controle('4xx : pas de relance, statut relayé', [r422.json.success, r422.code, r422.sortie.erreur], [false, 422, undefined]);
    const rTr = await chaineSync(BASE, { error: { message: 'timeout of 300000ms exceeded', code: 'ECONNABORTED' } });
    controle('erreur de transport : pas de relance', [rTr.json.success, rTr.sortie.erreur], [false, undefined]);

    const va = await valider(PDF, { ...BASE, callback_url: 'https://api.test/rappel' });
    const fa = fauxMistral(i => (i === 0 ? M.pages0 : i === 1 ? M.pages1 : M.horsLimite));
    const sa = await execCode(PDF, 'Normalize Mistral (Async)', { json: reponse(M.doc500) }, { 'Validate Input': va }, fa.helpers);
    const cb = (sa.callbackBody || {}).data || {};
    controle('chemin async : même relance, même forme dans le rappel',
      [sa.callbackBody && sa.callbackBody.status, (cb.page_details || []).length, cb.warnings, sa.callbackBody && sa.callbackBody.meta.usage.pages_processed], ['completed', 2, ['PAGE_FAILED:2'], 1]);
  });

  await section('9. Forme lisible par MCP (lecture azy.mcp#834 transcrite)', async () => {
    const r = await chaineSync({ ...BASE, include_blocks: true, table_format: 'html' }, reponse(M.p12Html));
    controle('page_details et warnings posés dans data (pas au premier niveau)', [r.mcp.lu_dans, 'page_details' in r.json, 'warnings' in r.json], ['data', false, false]);
    controle('MCP : markdown = data.text, pages = 2, détail relayé tel quel', [r.mcp.markdown === r.json.data.text, r.mcp.pages, JSON.stringify(r.mcp.page_details) === JSON.stringify(r.json.data.page_details), r.mcp.warnings], [true, 2, true, []]);
  });

  await section('11. ⚠️ file_data (base64) atteint vraiment Mistral', async () => {
    // Mesuré le 17/09 : document_url n'acceptait que file_url ; avec file_data seul,
    // Mistral recevait un document vide → 422 « OCR_API_ERROR », panne silencieuse.
    // Mistral exige « data:<mime>;base64,… » (base64 nu → 422, document_base64 inconnu).
    const B64 = 'JVBERi0xLjQKJTEyMwo=';
    const doc = v => v.mistralRequest.document;
    const vNu = await valider(PDF, { file_data: B64, mistral_api_key: 'K' });
    controle('base64 nu → document_url en URI data:', doc(vNu).document_url, `data:application/pdf;base64,${B64}`);
    controle('… et fileData reste NU pour le chemin Google', vNu.fileData, B64);
    const vPrefixe = await valider(PDF, { file_data: `data:image/png;base64,${B64}`, mistral_api_key: 'K' });
    controle('préfixe data: déjà présent → mime conservé, base64 non dupliqué',
      [doc(vPrefixe).document_url, vPrefixe.fileData], [`data:image/png;base64,${B64}`, B64]);
    const vMime = await valider(PDF, { file_data: B64, mime_type: 'image/jpeg', mistral_api_key: 'K' });
    controle('mime_type de l’appelant utilisé', doc(vMime).document_url, `data:image/jpeg;base64,${B64}`);
    const vUrl = await valider(PDF, { file_url: 'https://b2.test/a.pdf', file_data: B64, mistral_api_key: 'K' });
    controle('file_url présent → il l’emporte', doc(vUrl).document_url, 'https://b2.test/a.pdf');
    const vRien = await valider(PDF, { mistral_api_key: 'K' });
    controle('ni file_url ni file_data → erreur de validation', [vRien.valid, vRien.errors.some(e => /file_url ou file_data/.test(e))], [false, true]);
    const vEspaces = await valider(PDF, { file_data: `${B64.slice(0, 8)}\n ${B64.slice(8)}`, mistral_api_key: 'K' });
    controle('sauts de ligne du base64 retirés', doc(vEspaces).document_url, `data:application/pdf;base64,${B64}`);
  });

  await section('11b. ⚠️ Le type du fichier est DÉDUIT des octets, jamais devin\u00e9 (azy.daily#488)', async () => {
    // Avant : `if (!mimeFichier) mimeFichier = 'application/pdf'`. Un PNG envoyé en
    // base64 sans `mime_type` était donc annoncé à Mistral dans une URI
    // `data:application/pdf;base64,…` qui contenait une image. Signalé par desktop en
    // relevant ce qu'elle nous envoie — le desktop passe toujours son mime_type, mais
    // tout autre client qui l'omet était concerné.
    //
    // On lit les octets de signature, et on REFUSE quand on ne reconnaît pas : un 400
    // se lit au premier essai, un fichier mal étiqueté produit un résultat inexplicable.
    const b64De = (...octets) => Buffer.from(Buffer.from(octets)).toString('base64');
    const PDF_B64 = b64De(0x25, 0x50, 0x44, 0x46, 0x2D, 0x31, 0x2E, 0x34);           // %PDF-1.4
    const PNG_B64 = b64De(0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A);
    const JPG_B64 = b64De(0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0x4A, 0x46);
    const RIFF_WAV = b64De(0x52, 0x49, 0x46, 0x46, 1, 2, 3, 4, 0x57, 0x41, 0x56, 0x45); // RIFF…WAVE
    const INCONNU = Buffer.from('coucou, je ne suis rien').toString('base64');
    const doc = v => v.mistralRequest.document;

    const vPdf = await valider(PDF, { file_data: PDF_B64, mistral_api_key: 'K' });
    controle('signature %PDF → application/pdf', doc(vPdf).document_url.startsWith('data:application/pdf;base64,'), true);
    const vPng = await valider(PDF, { file_data: PNG_B64, mistral_api_key: 'K' });
    controle('LE CAS CORRIGÉ : un PNG n\'est plus annoncé comme un PDF',
      doc(vPng).document_url.startsWith('data:image/png;base64,'), true);
    const vJpg = await valider(PDF, { file_data: JPG_B64, mistral_api_key: 'K' });
    controle('signature JPEG reconnue', doc(vJpg).document_url.startsWith('data:image/jpeg;base64,'), true);

    const vInconnu = await valider(PDF, { file_data: INCONNU, mistral_api_key: 'K' });
    controle('contenu non reconnu → REFUS, pas de repli',
      [vInconnu.valid, (vInconnu.errors || []).some(e => /signature de fichier non reconnue/.test(e))], [false, true]);
    // RIFF sert au WAV et à l'AVI autant qu'au WEBP : sans le marqueur, on ne devine pas.
    const vRiff = await valider(PDF, { file_data: RIFF_WAV, mistral_api_key: 'K' });
    controle('RIFF sans marqueur WEBP → refus, jamais « webp » au hasard', vRiff.valid, false);

    const vExplicite = await valider(PDF, { file_data: PNG_B64, mime_type: 'image/tiff', mistral_api_key: 'K' });
    controle('mime_type de l\'appelant l\'emporte sur la déduction',
      doc(vExplicite).document_url.startsWith('data:image/tiff;base64,'), true);
    const vUrlSeule = await valider(PDF, { file_url: 'https://b2.test/a.pdf', mistral_api_key: 'K' });
    controle('file_url seule : rien à déduire, aucune erreur', [vUrlSeule.valid, doc(vUrlSeule).document_url],
      [true, 'https://b2.test/a.pdf']);

    // image-ocr : le repli était PIRE — « image/png » pour tout format inconnu.
    const iPng = await valider(IMG, { image_base64: PNG_B64, mistral_api_key: CLE });
    controle('image-ocr : PNG reconnu', iPng.imageUrl.startsWith('data:image/png;base64,'), true);
    const iPdf = await valider(IMG, { image_base64: PDF_B64, mistral_api_key: CLE });
    controle('image-ocr : un PDF est REFUSÉ explicitement, plus annoncé comme PNG',
      [iPdf.valid, (iPdf.errors || []).some(e => /pdf-ocr/.test(e))], [false, true]);
    const iInconnu = await valider(IMG, { image_base64: INCONNU, mistral_api_key: CLE });
    controle('image-ocr : contenu inconnu → refus', iInconnu.valid, false);
  });

  await section('10. image-ocr rend la même forme', async () => {
    const v = await valider(IMG, { image_url: 'https://img.test/page.png', mistral_api_key: CLE, include_blocks: true, table_format: 'html' });
    const s = await execCode(IMG, 'Format Response', { json: reponse(M.p12Html) }, { 'Validate Input': v });
    const d = s.data || {};
    // ⚠️ Attente changée le 2026-11-06 : `warnings` n'est plus vide sur ce chemin.
    // Ce webhook n'accepte que des images, donc aucune couche texte ne peut exister et
    // `INPUT_IMAGE` y est posé inconditionnellement (azy.daily#488). Ce n'est pas une
    // tolérance ajoutée pour faire passer un test : la valeur attendue est la NOUVELLE
    // valeur exacte, et le contrat de forme (les clés de page_details) est inchangé.
    controle('succès, page_details (index, header/footer, blocks, tables), warnings = INPUT_IMAGE',
      [s.success, (d.page_details || []).map(p => [p.index, p.footer, p.blocks.length, p.tables.length]), d.warnings],
      [true, [[1, 'KI TEITZEI ALIYAH 1-ALIYAH 7\n1 / 21', 6, 1], [2, 'KI TEITZEI ALIYAH 1-ALIYAH 7\n2 / 21', 11, 0]], ['INPUT_IMAGE']]);
    controle('data.pages (Mistral brut) inchangé', JSON.stringify(d.pages) === JSON.stringify(M.p12Html.reponse.pages), true);
    const vd = await valider(IMG, { image_base64: 'iVBORw0KGgo=', mistral_api_key: CLE });
    const sd = await execCode(IMG, 'Format Response', { json: reponse(M.p2) }, { 'Validate Input': vd });
    controle('image-ocr : tout est restitué aussi (azy.daily#458)', Object.keys((sd.data.page_details || [])[0] || {}),
      ['index', 'markdown', 'header', 'footer', 'page_width', 'page_height', 'dpi', 'images',
       'blocks', 'tables', 'hyperlinks', 'confidence']);
    controle('MCP lirait la même forme', lectureMcp(sd).lu_dans, 'data');
    const se = await execCode(IMG, 'Format Response', { json: reponse(M.doc500) }, { 'Validate Input': vd });
    controle('500 sur une image : erreur relayée, pas de relance', [se.success, se.error && se.error.http_status], [false, 500]);
  });

  await section('11. Chemin Google Vision (réponse CONSTRUITE d\'après la doc Vision, non mesurée)', async () => {
    const v = await valider(PDF, { ...BASE, provider: 'google', google_api_key: 'g', file_data: 'iVBORw0KGgo=', include_blocks: true });
    const vision = { statusCode: 200, body: { responses: [{ fullTextAnnotation: { text: 'Bonjour\nle monde', pages: [{ width: 800, height: 600, property: {} }] } }] } };
    const s = await execCode(PDF, 'Normalize Google (Sync)', { json: vision }, { 'Validate Input': v });
    controle('page_details : index, markdown, header/footer null, dimensions Vision, sans blocks',
      [(s.data || {}).page_details, (s.data || {}).warnings],
      [[{ index: 1, markdown: 'Bonjour\nle monde', header: null, footer: null, page_width: 800, page_height: 600, dpi: null,
          // Vision ne rend pas de figures : le champ existe quand même, pour une forme unique
          // entre fournisseurs — un client ne doit pas tester la présence de la clé.
          images: [], detected_languages: [] }], []]);
    const sa = await execCode(PDF, 'Normalize Google (Async)', { json: vision }, { 'Validate Input': v });
    controle('async : même détail', JSON.stringify((((sa.callbackBody || {}).data) || {}).page_details) === JSON.stringify((s.data || {}).page_details), true);
  });

  await section('12. Documentation', () => {
    const doc = nd(PDF, 'Documentation').parameters.content || '';
    controle('pdf-ocr : options, page_details, warnings, PAGE_FAILED documentés',
      ['extract_header_footer', 'include_blocks', 'table_format', 'page_details', 'warnings', 'PAGE_FAILED', '#363'].filter(m => !doc.includes(m)), []);
    const di = nd(IMG, 'Documentation').parameters.content || '';
    controle('image-ocr : options et page_details documentés', ['extract_header_footer', 'include_blocks', 'table_format', 'page_details', '#363'].filter(m => !di.includes(m)), []);
  });
}

// ═══════════════════════════════════════════════════════════════════════════
async function en_ligne() {
  const cle = process.env.MISTRAL_API_KEY;
  if (!cle) { console.log('\n❌ MISTRAL_API_KEY absente'); total++; echecs.push('clé'); return; }
  const docs = process.env.OCR_363_DOCS || path.join(RACINE, 'docs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr363-'));
  const shoftim = path.join(docs, 'Shoftim_Aliyah1-Aliyah7.pdf');
  for (const p of [1, 2, 3]) execFileSync('pdfseparate', ['-f', String(p), '-l', String(p), shoftim, path.join(tmp, 'sh-%d.pdf')]);
  execFileSync('pdfunite', [path.join(tmp, 'sh-1.pdf'), path.join(tmp, 'sh-2.pdf'), path.join(tmp, 'sh12.pdf')]);
  execFileSync('pdfunite', [path.join(tmp, 'sh-2.pdf'), path.join(tmp, 'sh-3.pdf'), path.join(tmp, 'sh23.pdf')]);
  const dataUri = f => 'data:application/pdf;base64,' + fs.readFileSync(path.join(tmp, f)).toString('base64');
  const masquer = s => String(s).split(cle).join('***');
  let appels = 0;
  const helpers = {
    httpRequest: async o => {
      appels++;
      const r = await fetch(o.url, { method: o.method, headers: o.headers, body: JSON.stringify(o.body) });
      const t = await r.text();
      let b; try { b = JSON.parse(t); } catch (e) { b = t; }
      return { statusCode: r.status, body: b };
    },
  };
  /** Le nœud HTTP Request (fullResponse + neverError), puis la normalisation réelle. */
  async function essai(fichier, options) {
    const v = await valider(PDF, { ...BASE, file_url: dataUri(fichier), mistral_api_key: cle, ...options });
    const corps = resoudre(nd(PDF, 'Mistral OCR (Sync)').parameters.jsonBody, v);
    appels++;
    const r = await fetch('https://api.mistral.ai/v1/ocr', { method: 'POST', headers: { Authorization: `Bearer ${cle}`, 'Content-Type': 'application/json' }, body: corps });
    const http = { statusCode: r.status, headers: { 'mistral-correlation-id': r.headers.get('mistral-correlation-id') }, body: JSON.parse(await r.text()) };
    const sortie = await execCode(PDF, 'Normalize Mistral (Sync)', { json: http }, { 'Validate Input': v }, helpers);
    const json = JSON.parse(resoudre(nd(PDF, 'Respond (Sync)').parameters.responseBody, sortie));
    // ⚠️ n8n-workflows#623 — `sortie` (l'item du nœud de normalisation) et `json` (ce que
    // l'appelant reçoit) ne sont PLUS la même chose : `Respond (Sync)` pose une enveloppe
    // explicite et `_trace` n'en fait pas partie. Ce test lisait `json._trace` ; il lit
    // désormais `sortie._trace`, parce que la trace vit sur l'item — c'est là qu'elle doit
    // être vérifiée, et son absence de `json` est précisément ce que #623 a corrigé.
    return { premier_statut: r.status, correlation: http.headers['mistral-correlation-id'], json, sortie };
  }
  const court = d => JSON.stringify(d, (k, v) => (typeof v === 'string' && v.length > 60 ? v.slice(0, 60) + '…' : v));

  console.log('\nEn ligne — Mistral réel, pages extraites');
  const a = await essai('sh-2.pdf', { extract_header_footer: true });
  console.log(`     p. 2 défaut (${a.premier_statut}) : ${masquer(court(a.json.data.page_details))}`);
  const pa = a.json.data.page_details[0];
  controle('en ligne — p. 2 défaut : header/footer extraits, markdown nettoyé', [a.json.success, /2 \/ 21/.test(pa.footer), /2 \/ 21/.test(pa.markdown), 'blocks' in pa], [true, true, false, false]);
  const b = await essai('sh12.pdf', { extract_header_footer: true, include_blocks: true, table_format: 'html' });
  const pb = b.json.data.page_details[0];
  console.log(`     p. 1-2 blocs + html (${b.premier_statut}) : ${masquer(court(pb))}`);
  controle('en ligne — p. 1 : tbl-0 dans tables, lien dans le markdown, bloc table en HTML, pas de header/footer en bloc',
    [pb.tables[0] && pb.tables[0].id, /\[tbl-0\.html\]/.test(pb.markdown), /^<table>/.test((pb.blocks.find(x => x.block_type === 'table') || {}).table_html || ''), pb.blocks.some(x => /header|footer/.test(x.block_type))],
    ['tbl-0', true, true, false]);
  const c = await essai('sh23.pdf', { extract_header_footer: true });
  console.log(`     p. 2-3 (${c.premier_statut}, ${c.correlation}) → relance : warnings ${JSON.stringify(c.json.data.warnings)}, usage ${JSON.stringify(c.json.meta.usage)}, ${JSON.stringify(c.sortie._trace.service_response.relance_page_par_page)}`);
  controle('en ligne — p. 2-3 : 500 puis relance, document rendu, PAGE_FAILED:2, 1 page facturée',
    [c.premier_statut, c.json.success, c.json.data.warnings, c.json.meta.usage.pages_processed, c.json.data.page_details[0].markdown.length > 100],
    [500, true, ['PAGE_FAILED:2'], 1, true]);
  // #623, resserrement : la trace EXISTE sur l'item (sinon le diagnostic en base serait
  // perdu) et elle ne sort PAS dans la réponse. Les deux moitiés comptent : vérifier la
  // seule absence laisserait passer un `_trace` supprimé à la source.
  controle('en ligne — `_trace` sur l\'item, JAMAIS dans la réponse',
    [a, b, c].map(x => [typeof x.sortie._trace, '_trace' in x.json]),
    [['object', false], ['object', false], ['object', false]]);
  controle('en ligne — clé absente des sorties', [a, b, c].some(x => JSON.stringify(x).includes(cle)), false);
  console.log(`     ${appels} appels Mistral`);
  fs.rmSync(tmp, { recursive: true, force: true });
}

(async () => {
  await hors_ligne();
  if (process.argv.includes('--en-ligne')) await en_ligne();
  console.log();
  if (echecs.length) { console.log(`❌ ${echecs.length}/${total} contrôle(s) en échec`); process.exit(1); }
  console.log(`✅ tous les contrôles passent  (${total}/${total})`);
})();
