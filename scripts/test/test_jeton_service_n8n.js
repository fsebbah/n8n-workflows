#!/usr/bin/env node
/**
 * Nous cessons d'emprunter l'identité de MCP chez chat.api.
 *
 * Jusqu'ici nos appels authentifiés partaient avec `$env.BACKEND_SERVICE_TOKEN`,
 * un jeton qui n'est pas le nôtre : mesuré le 19/12, `public.service_tokens` ne
 * contenait aucune entrée au nom de `n8n`, et un 404 `unknown_guild` (et non un
 * 401) sur `/api/n8n/tenants/resolve` prouvait que nous passions sous l'identité
 * de `mcp-server`, dont la portée est `*`.
 *
 * api a créé un jeton dédié le 20/12, à poser en `N8N_SERVICE_TOKEN`. Un seul :
 * `apistaging.azy.solutions` est le proxy public de llm2 et les deux adresses
 * servent la même base de staging. Le jeton de production a été révoqué, parce
 * qu'il n'existe qu'une instance n8n — `prod001.local:5678` est fermé, et
 * `n8n_prod001_postgres` est la BASE, pas une instance.
 *
 * ── Pourquoi un repli, et pourquoi il doit disparaître ────────────────────────
 * Le réimport et la pose de la variable n'ont pas d'ordre garanti. Sans repli,
 * la fenêtre entre les deux enverrait un en-tête VIDE — très exactement le mode
 * d'échec mesuré sur `LEARNING - Send Reminder` : variable absente, en-tête
 * vide, 400 côté api, avalé par `onError: continueRegularOutput`, et 429
 * « succès » enregistrés sans qu'un seul rappel soit parti.
 *
 * Le repli est donc temporaire. Ce contrôle l'EXIGE aujourd'hui et devra être
 * inversé dans la PR qui le retire, une fois le jeton vérifié dans les journaux
 * d'api sous l'identité `n8n`. Un repli qui reste est un repli qu'on oublie.
 *
 * ── Ce que ce contrôle ne touche pas, et pourquoi ─────────────────────────────
 * Les 11 `SHOPPING - *` et `MEMBERS - On-Join-Grant-Credits` MENTIONNENT la
 * variable sans la lire (un commentaire, une constante `MISSING_...`). Leur
 * commentaire porte une décision antérieure explicite : « AUCUN repli sur $env.
 * Ce repli ferait MENTIR l'essai, qui réussirait même si rien ne traverse la
 * chaîne. » On ne la défait pas.
 */

const fs = require('fs');
const path = require('path');

const RACINE = path.resolve(__dirname, '..', '..');
const DOSSIER = path.join(RACINE, 'workflows');

// Les 8 émetteurs, et la forme attendue de chacun. Trois familles distinctes :
//  - BYOT d'abord, env en repli      (GUILD : l'appelant peut fournir le sien)
//  - env seulement, en-tête HTTP     (RAG : rappels)
//  - env seulement, construit en JS  (RAG : Rappel Tranche)
const ATTENDUS = [
  ['GUILD_-_Credits_Exhausted_Notification', 'Send DM to User',        'entete', 'byot'],
  ['GUILD_-_Credits_Exhausted_Notification', 'Notify Admin Channel',   'entete', 'byot'],
  ['GUILD_-_Member_Leave_Credits',     'Return Credits to Pool',  'entete', 'byot'],
  ['RAG_-_Ingest_(RFC-099)',           'Callback Progress (10%)', 'entete', 'env'],
  ['RAG_-_Ingest_(RFC-099)',           'Callback Complete',       'entete', 'env'],
  ['RAG_-_Ingest_(RFC-099)',           'Callback Error',          'entete', 'env'],
  ['RAG_-_Ingest_(RFC-099)',           'Callback Refus',          'entete', 'env'],
  ['RAG_-_Ingest_(RFC-099)',           'Rappel Tranche',          'code',   'env'],
];

// Tenu À L'ÉCART de la bascule, volontairement. `DISCORD - DM Resolve` lit
// `$env.SERVICE_TOKEN`, une variable ABSENTE du conteneur, et n'a jamais réussi
// une exécution. Le remettre en service n'est pas une migration de jeton mais une
// RÉPARATION, et elle demande deux changements, pas un : son `Resolve Tenant`
// n'envoie aucun jeton du tout. Autre nature, autre risque, autre décision.
// Ce contrôle l'inscrit ici pour que la section 3 ne le signale pas comme un oubli
// — et pour qu'on ne l'oublie pas pour autant.
const A_PART = [['DISCORD_-_DM_Resolve', 'Resolve DM Personae']];

// Ces fichiers portent la décision « aucun repli sur $env » : ils ne doivent PAS
// se mettre à lire une variable d'environnement.
const SANS_REPLI = [
  'SHOPPING---Cart-Add', 'SHOPPING---Cart-Apply-Coupon', 'SHOPPING---Cart-Checkout',
  'SHOPPING---Cart-Clear', 'SHOPPING---Cart-Get', 'SHOPPING---Cart-Remove-Coupon',
  'SHOPPING---Cart-Remove', 'SHOPPING---Cart-Update', 'SHOPPING---Profile-Address-Add',
  'SHOPPING---Profile-Address-Remove', 'SHOPPING---Profile-Address-Set',
  'SHOPPING---Profile-Address-Update', 'MEMBERS---On-Join-Grant-Credits',
];

const lire = (stem) => JSON.parse(fs.readFileSync(path.join(DOSSIER, `${stem}.json`), 'utf8'));
const noeud = (wf, nom) => (wf.nodes || []).find((n) => n.name === nom);

const echecs = [];
let controles = 0;

// ── 1 · Les 8 émetteurs lisent N8N_SERVICE_TOKEN, avec le repli ────────────────
for (const [stem, nom, forme, famille] of ATTENDUS) {
  let wf;
  try {
    wf = lire(stem);
  } catch (e) {
    echecs.push(`${stem} : fichier illisible (${e.message})`);
    continue;
  }
  const n = noeud(wf, nom);
  if (!n) {
    echecs.push(`${stem} / ${nom} : nœud introuvable`);
    continue;
  }

  let valeur = null;
  if (forme === 'entete') {
    const h = ((n.parameters?.headerParameters?.parameters) || [])
      .find((x) => x.name === 'X-Service-Token');
    if (!h) {
      echecs.push(`${stem} / ${nom} : aucun en-tête X-Service-Token`);
      continue;
    }
    valeur = String(h.value);
  } else {
    const c = n.parameters?.jsCode || '';
    const m = c.match(/'X-Service-Token':\s*([^\n,]+)/);
    if (!m) {
      echecs.push(`${stem} / ${nom} : X-Service-Token absent du Code node`);
      continue;
    }
    valeur = m[1].trim();
  }

  controles += 1;
  if (!valeur.includes('$env.N8N_SERVICE_TOKEN')) {
    echecs.push(`${stem} / ${nom} : ne lit pas $env.N8N_SERVICE_TOKEN — ${valeur.slice(0, 80)}`);
    continue;
  }
  // Le repli doit être là, et APRÈS le nouveau jeton.
  const iNeuf = valeur.indexOf('$env.N8N_SERVICE_TOKEN');
  const iVieux = valeur.indexOf('$env.BACKEND_SERVICE_TOKEN');
  if (iVieux === -1) {
    echecs.push(`${stem} / ${nom} : repli BACKEND_SERVICE_TOKEN absent — une fenêtre à en-tête vide est possible`);
  } else if (iVieux < iNeuf) {
    echecs.push(`${stem} / ${nom} : le repli passe AVANT le nouveau jeton — l'ancien gagnerait`);
  }
  // Pour la famille BYOT, le corps de l'appelant doit rester prioritaire.
  if (famille === 'byot') {
    const iCorps = valeur.indexOf('backend_service_token');
    if (iCorps === -1 || iCorps > iNeuf) {
      echecs.push(`${stem} / ${nom} : le jeton de l'appelant n'est plus prioritaire (BYOT rompu)`);
    }
  }
  if (famille === 'env' && valeur.includes('.body.backend_service_token')) {
    echecs.push(`${stem} / ${nom} : lit le jeton DU CORPS — un appelant choisirait avec quoi on s'authentifie`);
  }
}

// ── 2 · La décision « aucun repli sur $env » n'est pas défaite ─────────────────
for (const stem of SANS_REPLI) {
  let wf;
  try {
    wf = lire(stem);
  } catch (e) {
    continue; // fichier absent : hors sujet, pas un échec
  }
  for (const n of wf.nodes || []) {
    const c = n.parameters?.jsCode || '';
    // la MENTION en commentaire est permise ; la LECTURE ne l'est pas
    const sansCommentaires = c.split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
    controles += 1;
    if (/\$env\.(N8N|BACKEND)_SERVICE_TOKEN/.test(sansCommentaires)) {
      echecs.push(`${stem} / ${n.name} : lit un jeton depuis $env — la décision « aucun repli » est défaite`);
    }
  }
}

// ── 3 · Aucun émetteur oublié ailleurs dans le parc ───────────────────────────
const connus = new Set(
  [...ATTENDUS.map(([s, n]) => `${s}/${n}`), ...A_PART.map(([s, n]) => `${s}/${n}`)]
);
for (const f of fs.readdirSync(DOSSIER).filter((x) => x.endsWith('.json')).sort()) {
  let wf;
  try {
    wf = JSON.parse(fs.readFileSync(path.join(DOSSIER, f), 'utf8'));
  } catch (e) {
    continue;
  }
  const stem = f.replace(/\.json$/, '');
  for (const n of wf.nodes || []) {
    const envoie =
      ((n.parameters?.headerParameters?.parameters) || []).some(
        (h) => h.name === 'X-Service-Token' && /\$env\./.test(String(h.value))
      ) || /'X-Service-Token':\s*[^\n,]*\$env\./.test(n.parameters?.jsCode || '');
    if (envoie && !connus.has(`${stem}/${n.name}`)) {
      echecs.push(`${stem} / ${n.name} : émetteur X-Service-Token NON recensé — la bascule l'oublierait`);
    }
  }
}

console.log('══ Jeton de service n8n dédié ══\n');
console.log(`  ${controles} contrôle(s), ${ATTENDUS.length} émetteur(s) recensé(s)`);

if (echecs.length === 0) {
  console.log('\n✅ les 8 émetteurs lisent N8N_SERVICE_TOKEN avec repli, BYOT préservé,');
  console.log('   décision « aucun repli » intacte, aucun émetteur oublié');
  process.exit(0);
}
console.log(`\n❌ ${echecs.length} échec(s) :\n`);
for (const e of echecs) console.log('   ·', e);
process.exit(1);
