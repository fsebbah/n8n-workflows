#!/usr/bin/env node
/**
 * Invariants de `DOC - Pièces commerciales`.
 *
 * Ce workflow ne conserve AUCUNE exécution, pas même en échec. Trois conséquences
 * en font un workflow qu'il faut tester sur le DÉPÔT, parce qu'une fois en service
 * il ne laisse presque rien à observer :
 *
 *   1. un défaut de ses réglages de rétention ne se verrait pas — il se traduirait
 *      par des factures persistées en base, silencieusement ;
 *   2. un échec de son nœud `Valider la pièce` ne laisse qu'un message, et ce
 *      message est tronqué par n8n s'il contient un deux-points ;
 *   3. une fuite de contenu dans la trace Redis ne serait découverte qu'en lisant
 *      le stream.
 *
 * ⚠️ LE CONTRÔLE DES DEUX-POINTS EST LE PLUS IMPORTANT DE CE FICHIER.
 * D'une erreur de Code node, n8n ne garde que ce qui suit le DERNIER deux-points,
 * suffixé de « [line N] ». Mesuré le 2026-09-10 sur `DOC - Render PDF` : un refus
 * 400 ressortait en 502 parce que `Normalize Error` ne reconnaissait plus le
 * message amputé. Le piège est d'autant plus vif ici que la liste blanche d'hôtes
 * contient « prod001.local:3100 » — citer un hôte tel quel suffirait à casser le
 * classement de l'erreur.
 *
 *     node scripts/test/test_pieces_commerciales.js
 */
const fs = require('fs');
const path = require('path');

const RACINE = path.resolve(__dirname, '..', '..');
const FICHIER = path.join(RACINE, 'workflows', 'DOC_-_Pieces_commerciales.json');

let reussis = 0, echoues = 0;
function ok(nom, condition, detail) {
  if (condition) { reussis++; console.log(`  ✅ ${nom}`); }
  else { echoues++; console.log(`  ❌ ${nom}${detail ? ` — ${detail}` : ''}`); }
}

const wf = JSON.parse(fs.readFileSync(FICHIER, 'utf8'));
const noeud = (n) => (wf.nodes || []).find((x) => x.name === n);
const code = (n) => ((noeud(n) || {}).parameters || {}).jsCode || '';

console.log('\n1. rétention — les quatre clés à zéro, échecs compris');
const s = wf.settings || {};
ok('saveDataSuccessExecution = none', s.saveDataSuccessExecution === 'none', String(s.saveDataSuccessExecution));
ok('saveDataErrorExecution = none', s.saveDataErrorExecution === 'none', String(s.saveDataErrorExecution));
ok('saveManualExecutions = false', s.saveManualExecutions === false, String(s.saveManualExecutions));
ok('saveExecutionProgress = false', s.saveExecutionProgress === false, String(s.saveExecutionProgress));
// Les quatre clés doivent être PRÉSENTES, pas seulement fausses : une clé absente
// retombe sur le défaut de l'instance, qui conserve. C'est le défaut qu'avait
// `DOC - Render PDF`, où saveDataErrorExecution et saveManualExecutions manquaient.
ok('les quatre clés sont présentes, pas seulement par défaut',
   ['saveDataSuccessExecution', 'saveDataErrorExecution', 'saveManualExecutions',
    'saveExecutionProgress'].every((k) => k in s),
   'une clé absente retombe sur le défaut de l\'instance, qui CONSERVE');
ok('executionTimeout au-delà du délai du nœud HTTP',
   s.executionTimeout === 240, String(s.executionTimeout));

console.log('\n2. aucun deux-points dans un message levé — sinon n8n l\'ampute');
const validation = code('Valider la pièce');
// Chaque `throw new Error(...)` est reconstitué jusqu'à sa parenthèse fermante, puis
// débarrassé de ses commentaires et de ses `http://` légitimes (une URL dans un
// message d'aide n'est pas levée telle quelle — mais on la signale quand même).
const messages = [];
const re = /throw new Error\(([\s\S]*?)\n\s*\);/g;
let m;
while ((m = re.exec(validation)) !== null) messages.push(m[1]);
ok('au moins un refus est levé par le nœud de validation', messages.length >= 4,
   `${messages.length} trouvé(s)`);
messages.forEach((msg, i) => {
  // On ne regarde que le texte des littéraux, pas les expressions.
  const litteraux = (msg.match(/'[^']*'|`[^`]*`|"[^"]*"/g) || []).join(' ');
  const sansSchema = litteraux.replace(/https?:\/\//g, '');
  ok(`refus ${i + 1} — pas de deux-points dans le texte levé`,
     !sansSchema.includes(':'),
     sansSchema.slice(0, 90));
});
ok('la liste blanche n\'est jamais citée brute dans un message',
   !/HOTES_PERMIS\.join/.test(validation) || /HOTES_PERMIS\.map\(citer\)/.test(validation),
   'un hôte porte un deux-points avant son port — il doit passer par `citer`');
ok('une fonction retire les deux-points des valeurs reçues',
   /const citer = /.test(validation) && /replace\(\/:\/g/.test(validation));

console.log('\n3. garde d\'hôte — en dur, et refusant par défaut');
ok('la liste blanche est dans le workflow, pas dans une variable',
   /const HOTES_PERMIS = \[/.test(validation));
ok('elle contient l\'instance en service (prod001, port 3100)',
   /prod001\.local:3100/.test(validation));
ok('elle contient le repli de l\'infra (webs, port 3100)',
   /webs\.local:3100/.test(validation));
ok('host2.local n\'y figure pas', !/host2\.local/.test(validation),
   'host2 n\'héberge plus rien de ce parc');
ok('la garde REFUSE ce qui n\'est pas dans la liste',
   /if \(!HOTES_PERMIS\.includes\(hote\)\)/.test(validation));
ok('le refus est classé GOTENBERG_HOST_REFUSED en 400',
   /hote de rendu non permis/.test(code('Normalize Error')) &&
   /GOTENBERG_HOST_REFUSED/.test(code('Normalize Error')));
// Le motif cherché par Normalize Error doit exister TEL QUEL dans le message levé,
// sinon le classement ne se déclenche jamais et le refus sort en 502.
ok('le motif cherché correspond bien au message levé',
   /hote de rendu non permis/.test(validation),
   'sinon le 400 ressortirait en 502 — un contrôle qui attrape sa documentation');

console.log('\n4. la pièce ne fuit nulle part');
const trace = code('Tracer l\'échec');
// ⚠️ Les commentaires sont retirés AVANT de chercher les noms de champs. Le nœud
// de trace NOMME `html_base64` et `file_base64` dans son en-tête, précisément pour
// dire qu'il ne les publie jamais — un contrôle qui tombe là-dessus attrape sa
// propre documentation, pas un défaut. L'invariant porte sur le CODE exécuté.
const sansCommentaires = (src) => src.replace(/^\s*\/\/.*$/gm, '');
for (const champ of ['html_base64', 'file_base64']) {
  ok(`la trace ne publie pas ${champ}`, !sansCommentaires(trace).includes(champ));
  ok(`Normalize Error ne publie pas ${champ}`,
     !sansCommentaires(code('Normalize Error')).includes(champ));
}
ok('la trace ne publie pas le nom du fichier',
   !/champs\.filename|filename:/.test(trace),
   'un nom de facture nomme un client');
ok('la trace ne publie pas l\'empreinte',
   !/sha256/i.test(sansCommentaires(trace)),
   'elle permettrait de confirmer un document deviné');
ok('la trace publie la TAILLE, qui suffit au diagnostic',
   /octets_base64/.test(trace));
ok('correlation_id n\'est posé que s\'il existe',
   /if \(demande\.correlation_id\)/.test(trace),
   'un repli `|| ""` publierait du vide qui a l\'air présent');
ok('le nœud de validation ne renvoie jamais la pièce dans son message',
   !/\$\{piece\}|\+ piece|citer\(piece\)/.test(validation));

console.log('\n5. relais — les en-têtes du service arrivent à l\'appelant');
const entrees = (((noeud('Respond PDF') || {}).parameters || {}).options || {})
  .responseHeaders || { entries: [] };
const noms = (entrees.entries || []).map((e) => e.name);
for (const attendu of ['Content-Type', 'Content-Disposition', 'X-Render-Route',
                       'X-Render-Sha256', 'X-Render-Octets-Entree',
                       'X-Render-Pdf-Octets', 'X-Render-Duree-Ms',
                       'X-Render-Extension', 'X-Render-Correlation-Id']) {
  ok(`${attendu} est relayé`, noms.includes(attendu));
}
ok('les en-têtes sont lus en MINUSCULES',
   (entrees.entries || []).every((e) => !/\['X-/.test(e.value)),
   'avec fullResponse, n8n met les noms d\'en-têtes en minuscules');

console.log('\n6. le chemin et la forme du relais');
const w = noeud('Webhook (pièces)');
ok('POST /webhook/pieces-commerciales', (w.parameters || {}).path === 'pieces-commerciales'
   && (w.parameters || {}).httpMethod === 'POST');
ok('la réponse est portée par un nœud, pas par le webhook',
   (w.parameters || {}).responseMode === 'responseNode');
const http = noeud('gotenberg.api (pièce)');
ok('le binaire est reçu en fichier, en-têtes conservés',
   http.parameters.options.response.response.responseFormat === 'file'
   && http.parameters.options.response.response.fullResponse === true,
   'sans fullResponse, les en-têtes du service sont JETÉS');
ok('délai du nœud HTTP sous celui de l\'exécution',
   http.parameters.options.timeout === 180000 && s.executionTimeout * 1000 > 180000);
ok('le corps est construit puis sérialisé, jamais interpolé',
   http.parameters.jsonBody === '={{ JSON.stringify($json.corps) }}',
   'un guillemet dans une substitution casserait le JSON');
ok('aucun binaire n\'est construit dans un Code node',
   !/Buffer|FormData|multipart/.test(validation + trace),
   'helpers.httpRequest altère les corps Buffer');

console.log('\n7. le workflow ne s\'active pas tout seul');
ok('le fichier se déclare INACTIF', wf.active === false,
   'un workflow neuf est créé puis activé explicitement, jamais par le réimport');
ok('les deux branches d\'erreur mènent à Normalize Error',
   wf.connections['Valider la pièce'].main[1][0].node === 'Normalize Error' &&
   wf.connections['gotenberg.api (pièce)'].main[1][0].node === 'Normalize Error');
ok('la trace est APRÈS la réponse, donc l\'appelant ne l\'attend pas',
   wf.connections['Respond Error'].main[0][0].node === 'Tracer l\'échec');

console.log(`\n${reussis} contrôles réussis, ${echoues} échoués`);
process.exit(echoues ? 1 : 0);
