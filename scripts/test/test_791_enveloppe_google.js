#!/usr/bin/env node
/**
 * azy.daily#791 — invariants de l'enveloppe des CINQ serveurs Google.
 *
 * Ce qui est mesuré ici, et pourquoi chaque cas existe :
 *
 *  1. SUR SUCCÈS, NI `error` NI `error_code`. Convention de #645 : une clé
 *     absente satisfait la détection par présence comme par valeur, alors que
 *     `error: null` ne satisfaisait qu'un seul style — et c'est exactement ce
 *     qui faisait lire tout succès de Contacts comme une erreur chez MCP.
 *  2. DRIVE GARDE LE TABLEAU. Son nœud rend un item PAR FICHIER
 *     (`returnJsonArray`) ; `$input.first()` perdrait tout sauf le premier. Les
 *     quatre autres nœuds rendent toujours un item unique.
 *  3. AUCUNE FUITE PAR `errorDetails`. Le nœud Contacts y range l'objet d'erreur
 *     Google entier, qui peut porter la requête — donc le jeton OAuth. Le test y
 *     glisse un faux jeton et vérifie qu'il ne ressort pas. Vaut aussi pour le
 *     chemin non-2xx de MCP, qui passe au modèle les 200 premiers caractères du
 *     corps sans lire notre `error_code`.
 *  4. « Unknown … » DONNE 422, JAMAIS 5xx. MCP rejoue tout 5xx jusqu'à quatre
 *     fois (azy.mcp#782) : un 501 coûtait quatre appels pour une erreur qui ne
 *     change pas. Et le motif doit couvrir les 21 formes de message réellement
 *     levées par les cinq nœuds, dont « Unknown resource » et
 *     « Unknown contact group operation » que l'ancien motif ratait.
 *
 * Lit `wf.nodes`, jamais le fichier par grep : un export peut porter une
 * seconde copie périmée du câblage dans `activeVersion`.
 */
const fs = require('fs');
const path = require('path');

const RACINE = path.join(__dirname, '..', '..');
const JETON_BIDON = 'ya29.JETON-QUI-NE-DOIT-JAMAIS-SORTIR';

// Messages « Unknown … » relevés dans le code des cinq nœuds personnalisés.
const SERVEURS = [
  { stem: 'MCP_-_Gmail_Server_(All-in-One)', etiquette: 'Gmail', tableau: false,
    inconnus: ['Unknown draft operation', 'Unknown label operation', 'Unknown message operation',
               'Unknown settings operation', 'Unknown thread operation'] },
  { stem: 'MCP_-_Google_Calendar_Server', etiquette: 'Agenda', tableau: false,
    inconnus: ['Unknown calendar operation', 'Unknown event operation'] },
  { stem: 'MCP_-_Google_Classroom_Server', etiquette: 'Classroom', tableau: false,
    inconnus: ['Unknown announcement operation', 'Unknown course operation',
               'Unknown courseWork operation', 'Unknown resource', 'Unknown student operation',
               'Unknown studentSubmission operation', 'Unknown teacher operation',
               'Unknown topic operation'] },
  { stem: 'MCP_-_Google_Contacts_Server', etiquette: 'Contacts', tableau: false,
    inconnus: ['Unknown contact group operation', 'Unknown contact operation',
               'Unknown other contact operation'] },
  { stem: 'MCP_-_Google_Drive_Server', etiquette: 'Drive', tableau: true,
    inconnus: ['Unknown file operation', 'Unknown folder operation', 'Unknown resource'] },
];

let echecs = 0;
const verifier = (nom, condition, detail) => {
  if (condition) { console.log('  ✅ ' + nom); }
  else { console.log('  ❌ ' + nom + (detail ? ' — ' + detail : '')); echecs += 1; }
};

function qualifieur(stem) {
  const wf = JSON.parse(fs.readFileSync(path.join(RACINE, 'workflows', stem + '.json'), 'utf8'));
  const noeud = wf.nodes.find((n) => n.name === 'Qualifier la réponse');
  if (!noeud) { throw new Error('nœud `Qualifier la réponse` absent de ' + stem); }
  const code = noeud.parameters.jsCode;
  return (items) => new Function('$input', code)({
    all: () => items.map((j) => ({ json: j })),
    first: () => ({ json: items[0] }),
  });
}

for (const srv of SERVEURS) {
  console.log('\n=== ' + srv.etiquette + ' (' + srv.stem + ')');
  const q = qualifieur(srv.stem);

  // 1 · succès
  const ok = q([{ id: 'x1' }]);
  verifier('succès : success === true', ok.success === true);
  verifier('succès : AUCUNE clé `error`', !('error' in ok), JSON.stringify(Object.keys(ok)));
  verifier('succès : AUCUNE clé `error_code`', !('error_code' in ok));
  verifier('succès : _trace.http_status === 200', ok._trace && ok._trace.http_status === 200);

  // 2 · paire non routée
  const inc = q([{ _route_inconnue: true, _message: 'Paire non routée : resource=null, operation="zzz"' }]);
  verifier('route inconnue : TOOL_ROUTE_UNKNOWN 400',
    inc.error_code === 'TOOL_ROUTE_UNKNOWN' && inc.error.http_status === 400
    && inc._trace.http_status === 400 && inc.success === false);

  // 3 · refus d'autorisation, et non-fuite du jeton par errorDetails
  const refus = q([{
    error: 'Authorization failed - please check your credentials',
    errorDetails: { request: { headers: { Authorization: 'Bearer ' + JETON_BIDON } } },
  }]);
  verifier('refus Google : GOOGLE_AUTH_REJECTED 401',
    refus.error_code === 'GOOGLE_AUTH_REJECTED' && refus.error.http_status === 401);
  verifier('🔴 aucune fuite du jeton par errorDetails',
    !JSON.stringify(refus).includes(JETON_BIDON), JSON.stringify(refus));

  // 4 · les formes « Unknown … » de CE nœud → 422, jamais 5xx
  let tousBons = true;
  for (const m of srv.inconnus) {
    const e = q([{ error: m + ': zzz' }]);
    const bon = e.error_code === 'TOOL_OPERATION_UNKNOWN'
      && e.error.http_status === 422 && e._trace.http_status === 422;
    if (!bon) { tousBons = false; console.log('     ↳ ' + m + ' → ' + e.error_code + ' ' + e.error.http_status); }
  }
  verifier('🔴 ' + srv.inconnus.length + ' formes « Unknown … » → TOOL_OPERATION_UNKNOWN 422', tousBons);
  verifier('aucun 5xx sur « Unknown … » (MCP rejouerait 4 fois)',
    srv.inconnus.every((m) => q([{ error: m + ': zzz' }]).error.http_status < 500));

  // 5 · les autres classes
  verifier('404 : GOOGLE_NOT_FOUND',
    q([{ error: 'Request failed with status code 404' }]).error_code === 'GOOGLE_NOT_FOUND');
  verifier('429 : GOOGLE_RATE_LIMITED',
    q([{ error: 'rate limit exceeded' }]).error_code === 'GOOGLE_RATE_LIMITED');
  verifier('autre : GOOGLE_API_ERROR 502',
    q([{ error: 'boom' }]).error_code === 'GOOGLE_API_ERROR');

  // 6 · forme de `data` selon le nœud
  const trois = q([{ id: 'f1' }, { id: 'f2' }, { id: 'f3' }]);
  if (srv.tableau) {
    verifier('🔴 Drive garde les 3 items dans `data`',
      Array.isArray(trois.data) && trois.data.length === 3, JSON.stringify(trois.data));
    const melange = q([{ id: 'f1' }, { error: 'Request failed with status code 404' }]);
    verifier('Drive : un item en erreur qualifie tout l\'appel',
      melange.success === false && melange.error_code === 'GOOGLE_NOT_FOUND');
  } else {
    verifier('`data` est l\'objet du premier item', trois.data && trois.data.id === 'f1');
  }
}

console.log('');
if (echecs) { console.log('❌ ' + echecs + ' invariant(s) en échec'); process.exit(1); }
console.log('✅ tous les invariants tiennent sur les 5 serveurs');
