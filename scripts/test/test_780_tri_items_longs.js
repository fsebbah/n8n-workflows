#!/usr/bin/env node
/**
 * azy.daily#780 — TRIER les items trop longs au lieu de refuser le lot entier.
 *
 * MESURE QUI A MOTIVÉ LE CORRECTIF (pilote Berakhot, 2026-12-02)
 *   54 dispatches, 54 passés par le lot, 51 lots créés, 51 rappels revenus, zéro
 *   erreur. Et TROIS dispatches terminés en ~120 ms sur `Respond Validation Error`
 *   (exécutions 1364905, 1365228, 1365485) : HTTP 400, motif
 *       « items[98].text fait 11972 caracteres, au-dela du plafond de 8000 … »
 *       « items[118].text fait 9400 caracteres, au-dela du plafond de 8000 … »
 *   Deux items sur ~119 faisaient tomber les 119. Et n8n enregistrait ces
 *   exécutions en `success`, parce que le workflow a réussi à REFUSER.
 *
 * ⚠️ LE PLAFOND DE 8 000 N'EST PAS EN CAUSE, ET NE CHANGE PAS. Au-delà, le budget
 *   de jetons dépasse 16 000 et la réponse serait TRONQUÉE : des nekudot manquantes
 *   en fin de texte, SANS erreur. Le lot ne sait pas découper ; le chemin synchrone,
 *   lui, découpe en tranches de 2 500.
 *
 * ⚠️ LE CONTRÔLE LE PLUS IMPORTANT DE CE FICHIER est celui de la DÉRIVE : la valeur
 *   8 000 vit maintenant à DEUX endroits — dans `Décider du Chemin` de la façade,
 *   qui TRIE, et dans `Validate Input` du dispatcher, qui REFUSE un appel direct.
 *   Si les deux divergent, le tri laisse passer ce que le dispatcher refuse et on
 *   retombe exactement sur le défaut de #780, en silence. Le reste de la suite
 *   vérifie le comportement ; cette section-là vérifie qu'il restera vrai.
 */
const fs = require('fs');
const path = require('path');

const RACINE = path.resolve(__dirname, '..', '..');
let reussis = 0, echoues = 0;
function ok(nom, condition, detail) {
  if (condition) { reussis++; }
  else { echoues++; console.log(`  ❌ ${nom}` + (detail ? `\n       ${detail}` : '')); }
}
const egal = (nom, a, b) => ok(nom, JSON.stringify(a) === JSON.stringify(b),
  `attendu ${JSON.stringify(b)}, obtenu ${JSON.stringify(a)}`);
const g = (o) => (o && typeof o === 'object') ? o : {};

const charger = (f) => JSON.parse(fs.readFileSync(path.join(RACINE, 'workflows', f), 'utf8'));
const FACADE   = charger('Torah_Vocalization_(Nekudot).json');
const DISPATCH = charger('Torah_Vocalization_Batch_Dispatcher.json');

// ⚠️ Tolérant à l'absence : un nœud manquant doit FAIRE ÉCHOUER en nommant le
// contrôle, pas planter — un plantage masque tous les contrôles suivants.
const noeud = (wf, nom) => wf.nodes.find((x) => x.name === nom) || null;
const executer = (wf, nom, entree, contexte, env) => {
  const n = noeud(wf, nom);
  if (!n) return [{ json: { _noeud_absent: nom } }];
  const items = Array.isArray(entree) ? entree : [entree];
  const sortie = new Function('$input', '$', '$env', n.parameters.jsCode)(
    { first: () => ({ json: items[0] }), all: () => items.map((j) => ({ json: j })) },
    (n2) => {
      if (!(n2 in (contexte || {}))) throw new Error(`Referenced node is unexecuted: ${n2}`);
      const v = contexte[n2];
      const tab = Array.isArray(v) ? v : [v];
      return { first: () => ({ json: tab[0] }), all: () => tab.map((j) => ({ json: j })) };
    },
    env || {}
  );
  return Array.isArray(sortie) ? sortie : [{ json: sortie }];
};

// ═════════════════════════════════════════════════════════════════════════════
// 1 · ⚠️ LA DÉRIVE DU PLAFOND — le contrôle qui protège tous les autres
// ═════════════════════════════════════════════════════════════════════════════
{
  const lire = (wf, nomNoeud, nomConstante) => {
    const n = noeud(wf, nomNoeud);
    if (!n) return null;
    const m = (n.parameters.jsCode || '').match(
      new RegExp('const\\s+' + nomConstante + '\\s*=\\s*(\\d+)\\s*;'));
    return m ? Number(m[1]) : null;
  };
  const triage = lire(FACADE, 'Décider du Chemin', 'PLAFOND_CAR_PAR_ITEM');
  const refus  = lire(DISPATCH, 'Validate Input', 'MAX_CAR_PAR_ITEM');

  egal('la façade TRIE sur 8 000 caractères', triage, 8000);
  egal('le dispatcher REFUSE sur 8 000 caractères', refus, 8000);
  ok('⚠️⚠️ les deux plafonds sont ÉGAUX — sinon le tri laisse passer ce que le dispatcher refuse',
     triage !== null && triage === refus,
     `tri=${triage}, refus=${refus} — toute divergence rouvre azy.daily#780 en silence`);

  // Et le seuil de bascule en lot n'a pas bougé : le correctif ne touche pas au
  // contrat que l'équipe plugin a déjà intégré (>= 10, azy.daily#481).
  const seuil = lire(FACADE, 'Décider du Chemin', 'SEUIL_LOT');
  egal('le seuil de bascule reste 10', seuil, 10);
  egal('et le dispatcher annonce le même', lire(DISPATCH, 'Validate Input', 'SEUIL_LOT'), 10);
}

// ═════════════════════════════════════════════════════════════════════════════
// 2 · LE CAS EXACT DE #780 — 119 items, 2 au-delà du plafond
// ═════════════════════════════════════════════════════════════════════════════
{
  const heb = (n) => 'א'.repeat(n);
  const items = Array.from({ length: 119 }, (_, i) => ({
    commentary_id: 'c' + i,
    // Les deux tailles MESURÉES dans les trois refus du 02/12.
    text: i === 98 ? heb(11972) : i === 118 ? heb(9400) : heb(600)
  }));
  const valide = { itemCount: 119, provider: 'anthropic', projectId: 'torah-fun', items };
  const d = executer(FACADE, 'Décider du Chemin',
    { job_id: 'job-principal' }, { 'Validate Input': valide })[0].json;

  egal('⚠️ 117 vocalisables ne tombent plus avec 2 items trop longs', d.lot_possible, true);
  egal('le chemin dit que les DEUX partent', d.chemin, 'batch+sync');
  egal('117 items au lot', d.total_lot, 117);
  egal('2 items au synchrone', d.total_synchrone, 2);
  egal('et le total reste celui de la page', d.total, 119);
  egal('le plafond est rendu, pas seulement appliqué', d.plafond_car_par_item, 8000);
  egal('la relance synchrone est demandée', d.relance_synchrone, true);

  // ⚠️ Les deux listes doivent PARTITIONNER la page : un item envoyé deux fois
  // serait vocalisé deux fois et facturé deux fois ; un item oublié est #780.
  egal('les items triés sont exactement les deux mesurés',
       d.items_longs.map((x) => x.commentary_id), ['c98', 'c118']);
  egal('aucun recouvrement entre les deux listes',
       d.items_courts.filter((x) => d.items_longs.some((y) => y.commentary_id === x.commentary_id)).length, 0);
  egal('et aucun item perdu', d.items_courts.length + d.items_longs.length, 119);

  // La borne : 8 000 EXACTEMENT passe au lot — le refus du dispatcher est `>`,
  // le tri doit être `<=`, sinon un item de 8 000 part au lot ET serait refusé.
  const borne = Array.from({ length: 11 }, (_, i) => ({ commentary_id: 'b' + i, text: heb(8000) }));
  const db = executer(FACADE, 'Décider du Chemin', { job_id: 'j' },
    { 'Validate Input': { itemCount: 11, provider: 'anthropic', projectId: 'p', items: borne } })[0].json;
  egal('⚠️ 8 000 caractères EXACTEMENT partent au lot', [db.chemin, db.total_lot], ['batch', 11]);
  const db1 = executer(FACADE, 'Décider du Chemin', { job_id: 'j' },
    { 'Validate Input': { itemCount: 11, provider: 'anthropic', projectId: 'p',
      items: borne.map((x, i) => i === 0 ? { commentary_id: 'b0', text: heb(8001) } : x) } })[0].json;
  egal('8 001 caractères partent au synchrone', [db1.total_lot, db1.total_synchrone], [10, 1]);
}

// ═════════════════════════════════════════════════════════════════════════════
// 3 · SOUS LE SEUIL APRÈS TRI — on ne fend plus rien en deux
// ═════════════════════════════════════════════════════════════════════════════
// Une page de 12 items dont 5 trop longs n'enverrait que 7 items au lot : sous le
// seuil, le lot ne vaut pas sa complexité. Tout part au synchrone, qui sait tout
// traiter — et SURTOUT il doit recevoir les 12, pas les 5.
{
  const heb = (n) => 'א'.repeat(n);
  const items = Array.from({ length: 12 }, (_, i) => ({
    commentary_id: 'c' + i, text: i < 5 ? heb(9000) : heb(300) }));
  const d = executer(FACADE, 'Décider du Chemin', { job_id: 'j' },
    { 'Validate Input': { itemCount: 12, provider: 'anthropic', projectId: 'p', items } })[0].json;

  egal('7 items sous le plafond sur 12 → tout au synchrone', d.chemin, 'sync');
  egal('⚠️ le synchrone reçoit les 12, pas les 5', d.total_synchrone, 12);
  egal('rien ne part au lot', d.total_lot, 0);
  egal('et aucune relance séparée', d.relance_synchrone, false);
  ok('le motif nomme le tri, pas seulement le seuil',
     /sous le plafond/.test(d.motif), d.motif);

  // Non-régression : un fournisseur non anthropic reste synchrone, et le tri ne
  // doit pas y créer de seconde branche.
  const oa = executer(FACADE, 'Décider du Chemin', { job_id: 'j' },
    { 'Validate Input': { itemCount: 20, provider: 'openai', projectId: 'p',
      items: Array.from({ length: 20 }, (_, i) => ({ commentary_id: 'x' + i, text: heb(300) })) } })[0].json;
  egal('openai → synchrone, sans relance', [oa.chemin, oa.relance_synchrone, oa.total_synchrone],
       ['sync', false, 20]);
}

// ═════════════════════════════════════════════════════════════════════════════
// 4 · CE QUI PART RÉELLEMENT SUR LE FIL
// ═════════════════════════════════════════════════════════════════════════════
// Trier dans le Code node ne sert à rien si le nœud HTTP envoie toujours la liste
// entière : c'est l'expression qui décide.
{
  const lot = g(noeud(FACADE, 'Lancer le Lot (async)')).parameters || {};
  ok('⚠️ le lot reçoit items_courts', /items:\s*\$json\.items_courts/.test(lot.jsonBody || ''),
     String(lot.jsonBody).slice(0, 200));
  ok('et plus la liste entière',
     !/items:\s*\$\('Validate Input'\)\.first\(\)\.json\.items\b/.test(lot.jsonBody || ''));

  const wl = g(noeud(FACADE, 'Launch Worker (longs)')).parameters || {};
  ok('la relance reçoit items_longs',
     /items:\s*\$\('Décider du Chemin'\)\.first\(\)\.json\.items_longs/.test(wl.jsonBody || ''),
     String(wl.jsonBody).slice(0, 200));
  ok('⚠️ et son job_id est celui du SECOND job, pas du premier',
     /job_id:\s*\$json\.job_id/.test(wl.jsonBody || ''),
     'partager le job du lot ferait écrire `completed` par le rappel pendant que le synchrone tourne');
  ok('la relance vise bien le worker synchrone',
     /\/webhook\/torah-vocalization-worker/.test(wl.url || ''), String(wl.url));
  egal('elle est lancée sans attendre', g(wl.options).timeout, 5000);
  ok('et une panne du worker ne fait pas échouer l\'exécution',
     g(noeud(FACADE, 'Launch Worker (longs)')).onError === 'continueRegularOutput');

  // La clé du fournisseur voyage en BYOT, comme sur l'autre branche : aucun repli
  // d'environnement ne doit apparaître ici.
  ok('BYOT préservé sur la relance', /provider_api_key:\s*\$\('Validate Input'\)/.test(wl.jsonBody || ''));
  ok('aucun repli $env sur la clé', !/\$env\.[A-Z_]*API_KEY/.test(wl.jsonBody || ''));
}

// ═════════════════════════════════════════════════════════════════════════════
// 5 · LE CÂBLAGE — la réponse part AVANT la relance
// ═════════════════════════════════════════════════════════════════════════════
// ⚠️ `Respond Created` est en AMONT de la relance, et c'est voulu : la création du
// second job et son lancement ne doivent jamais retenir le 200 de l'appelant.
{
  const cx = FACADE.connections;
  const sortie = (n, i) => (g(g(cx[n]).main)[i] || []).map((x) => x.node);

  egal('les deux branches répondent toujours',
       [sortie('Lancer le Lot (async)', 0), sortie('Launch Worker (async)', 0)],
       [['Respond Created'], ['Respond Created']]);
  egal('⚠️ la relance vient APRÈS la réponse', sortie('Respond Created', 0), ['Des items longs ?']);
  egal('vrai → second job', sortie('Des items longs ?', 0), ['Create Job (longs)']);
  egal('faux → rien, et surtout pas une seconde réponse', sortie('Des items longs ?', 1), []);
  egal('le second job est résolu avant d\'être utilisé',
       sortie('Create Job (longs)', 0), ['Résoudre Job Longs']);
  egal('puis le worker est lancé', sortie('Résoudre Job Longs', 0), ['Launch Worker (longs)']);

  // L'IF doit lire `relance_synchrone`, qui est faux sur toute la branche
  // synchrone : sinon la page entière serait vocalisée DEUX fois.
  const cond = JSON.stringify(g(noeud(FACADE, 'Des items longs ?')).parameters);
  ok('⚠️ la condition lit relance_synchrone', /relance_synchrone/.test(cond), cond.slice(0, 200));

  // Le second job porte le premier en référence : sans ça, deux jobs sans lien
  // pour une seule page.
  const cj = g(noeud(FACADE, 'Create Job (longs)')).parameters || {};
  ok('le second job référence le premier', /parent_job_id/.test(cj.jsonBody || ''),
     String(cj.jsonBody).slice(0, 240));
  ok('et il est nommé pour être reconnaissable', /sync_items_longs/.test(cj.jsonBody || ''));
  ok('X-Project-ID est posé', /X-Project-ID/.test(JSON.stringify(cj.headerParameters || {})));
}

// ═════════════════════════════════════════════════════════════════════════════
// 6 · RÉSOUDRE JOB LONGS — un job absent doit LEVER, pas filer
// ═════════════════════════════════════════════════════════════════════════════
{
  const ctx = { 'Décider du Chemin': { total_synchrone: 2, job_id: 'job-principal' } };
  const r1 = executer(FACADE, 'Résoudre Job Longs', { job_id: 'job-longs' }, ctx)[0].json;
  egal('la forme job_id est lue', r1.job_id, 'job-longs');
  const r2 = executer(FACADE, 'Résoudre Job Longs', { id: 'job-longs-2' }, ctx)[0].json;
  egal('la forme id aussi', r2.job_id, 'job-longs-2');
  egal('et le nombre d\'items est reporté', r2.total_synchrone, 2);

  let leve = false, message = '';
  try { executer(FACADE, 'Résoudre Job Longs', {}, ctx); }
  catch (e) { leve = true; message = e.message; }
  ok('⚠️ sans job créé, on LÈVE au lieu de patcher /jobs/undefined', leve, message);
  ok('et le message dit combien d\'items ne seront pas vocalisés',
     /2 item/.test(message), message);
}

// ═════════════════════════════════════════════════════════════════════════════
// 7 · LA RÉPONSE 200 — clés AJOUTÉES, aucune retirée
// ═════════════════════════════════════════════════════════════════════════════
// L'équipe plugin lit `job_id` et `total` : les retirer casserait son dispatch.
{
  const corps = String(g(g(noeud(FACADE, 'Respond Created')).parameters).responseBody || '');
  ['success: true', 'job_id:', "status: 'pending'", 'total:'].forEach((cle) =>
    ok(`la réponse garde ${cle}`, corps.includes(cle), corps.slice(0, 200)));
  ['chemin:', 'total_lot:', 'total_synchrone:'].forEach((cle) =>
    ok(`et annonce ${cle}`, corps.includes(cle), corps.slice(0, 260)));
  // ⚠️ Sur succès, ni `error` ni `error_code` : MCP discrimine sur la PRÉSENCE.
  ok('aucune clé d\'erreur sur le succès', !/error/.test(corps), corps.slice(0, 260));
}

// ═════════════════════════════════════════════════════════════════════════════
// 8 · LE DISPATCHER — la ceinture reste, et ne laisse plus de job `pending`
// ═════════════════════════════════════════════════════════════════════════════
{
  const heb = (n) => 'א'.repeat(n);
  const corps = { body: { items: [{ commentary_id: 'c1', text: heb(11972) }],
    api_key: 'k', project_id: 'p', provider: 'anthropic', model: 'claude-haiku-5-5',
    job_id: 'job-confie' } };
  const v = executer(DISPATCH, 'Validate Input', corps, {})[0].json;

  ok('⚠️ un appel DIRECT avec un item trop long est toujours refusé', v.valid === false);
  ok('et le motif nomme le plafond et le chemin de repli',
     v.errors.some((e) => /8000/.test(e) && /synchrone/.test(e)), JSON.stringify(v.errors));
  egal('le job confié traverse la validation', v.job_id, 'job-confie');

  const cx = DISPATCH.connections;
  const sortie = (n, i) => (g(g(cx[n]).main)[i] || []).map((x) => x.node);
  egal('le refus passe par la question du job', sortie('Build Validation Error', 0), ['Job confié ?']);
  // ⚠️ DEUX PATCH, et ce n'est pas un oubli de factorisation : torah.api REFUSE la
  // transition directe `pending → failed` avec un 400 INVALID_STATE_TRANSITION
  // (RFC-017). Les transitions ouvertes sont `pending → {processing, cancelled}` et
  // `processing → {completed, cancelled, failed}`. Sans le premier PATCH, le job
  // resterait `pending` — exactement le défaut qu'on corrige, en croyant l'avoir
  // corrigé. Signalé par l'équipe api le 2026-12-04.
  egal('job confié → on l\'ouvre d\'abord', sortie('Job confié ?', 0), ['Ouvrir Job (refus)']);
  egal('pas de job → on répond directement', sortie('Job confié ?', 1), ['Respond Validation Error']);
  egal('⚠️ puis on le clôt en failed', sortie('Ouvrir Job (refus)', 0), ['Marquer Job Refusé']);
  egal('et après l\'avoir marqué, on répond', sortie('Marquer Job Refusé', 0), ['Respond Validation Error']);

  const oj = g(noeud(DISPATCH, 'Ouvrir Job (refus)')).parameters || {};
  ok('l\'ouverture est bien un passage en processing', /status: 'processing'/.test(oj.jsonBody || ''),
     String(oj.jsonBody).slice(0, 160));
  ok('⚠️ et on ne passe PAS par cancelled — personne n\'a annulé, l\'entrée a été refusée',
     !/cancelled/.test(oj.jsonBody || '') && !/cancelled/.test(String(g(noeud(DISPATCH, 'Marquer Job Refusé')).parameters.jsonBody || '')));
  ok('une panne de l\'ouverture ne retient pas la suite',
     g(noeud(DISPATCH, 'Ouvrir Job (refus)')).onError === 'continueRegularOutput');
  ok('elle vise le même job que la clôture',
     /\$\('Validate Input'\)\.first\(\)\.json\.job_id/.test(oj.url || ''), String(oj.url));

  const mj = g(noeud(DISPATCH, 'Marquer Job Refusé')).parameters || {};
  egal('le job est marqué failed', /status: 'failed'/.test(mj.jsonBody || ''), true);
  ok('avec un code reconnaissable', /BATCH_INPUT_REJECTED/.test(mj.jsonBody || ''),
     String(mj.jsonBody).slice(0, 200));
  ok('et sans deux-points dans le message — n8n ne garde que ce qui suit le dernier',
     !/message: '[^']*:/.test(mj.jsonBody || ''), String(mj.jsonBody).slice(0, 240));
  ok('⚠️ un PATCH en panne ne retient pas la réponse 400',
     g(noeud(DISPATCH, 'Marquer Job Refusé')).onError === 'continueRegularOutput');
  ok('le PATCH lit le job_id de Validate Input, le seul nœud exécuté sur cette branche',
     /\$\('Validate Input'\)\.first\(\)\.json\.job_id/.test(mj.url || ''), String(mj.url));

  // ⚠️ Un nœud inséré déplace la source de tout ce qui le suit : après le PATCH,
  // `$json` porte la réponse du PATCH, plus l'erreur de validation.
  const rve = String(g(g(noeud(DISPATCH, 'Respond Validation Error')).parameters).responseBody || '');
  ok('⚠️ la réponse 400 ne lit plus $json mais Build Validation Error',
     /\$\('Build Validation Error'\)/.test(rve) && !/JSON\.stringify\(\$json\)/.test(rve), rve);
  egal('et elle reste un 400',
       g(g(g(noeud(DISPATCH, 'Respond Validation Error')).parameters).options).responseCode, 400);
}

console.log(`\n${reussis} contrôles réussis, ${echoues} échoués`);
process.exit(echoues === 0 ? 0 : 1);
