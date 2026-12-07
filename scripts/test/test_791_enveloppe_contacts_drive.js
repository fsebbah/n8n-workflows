#!/usr/bin/env node
/**
 * azy.daily#791 — invariants de l'enveloppe de Contacts et Drive.
 *
 * Ce qui est mesuré ici, et pourquoi chaque cas existe :
 *
 *  1. SUR SUCCÈS, NI `error` NI `error_code`. C'est la convention de #645 : une
 *     clé absente satisfait la détection par présence comme par valeur, alors
 *     que `error: null` ne satisfaisait qu'un seul style — et c'est exactement
 *     ce qui faisait lire tout succès de Contacts comme une erreur chez MCP.
 *  2. DRIVE GARDE LE TABLEAU. Son nœud dynamique rend un item PAR fichier
 *     (`returnJsonArray`) ; prendre `$input.first()` perdrait tout sauf le
 *     premier. L'ancienne réponse rendait un tableau nu, la nouvelle le range
 *     dans `data`.
 *  3. AUCUNE FUITE PAR `errorDetails`. Le nœud Contacts y range l'objet d'erreur
 *     Google entier, qui peut porter la requête — donc le jeton OAuth. Le test
 *     y glisse un faux jeton et vérifie qu'il ne ressort pas.
 *  4. Les codes d'erreur sont STABLES et les statuts HTTP corrects.
 *
 * Lit `wf.nodes`, jamais le fichier par grep : un export peut porter une
 * seconde copie périmée du câblage dans `activeVersion`.
 */
const fs = require('fs');
const path = require('path');

const RACINE = path.join(__dirname, '..', '..');
const JETON_BIDON = 'ya29.JETON-QUI-NE-DOIT-JAMAIS-SORTIR';

let echecs = 0;
const verifier = (nom, condition, detail) => {
  if (condition) {
    console.log('  ✅ ' + nom);
  } else {
    console.log('  ❌ ' + nom + (detail ? ' — ' + detail : ''));
    echecs += 1;
  }
};

function qualifieur(stem) {
  const wf = JSON.parse(fs.readFileSync(path.join(RACINE, 'workflows', stem + '.json'), 'utf8'));
  const noeud = wf.nodes.find((n) => n.name === 'Qualifier la réponse');
  if (!noeud) { throw new Error('nœud `Qualifier la réponse` absent de ' + stem); }
  const code = noeud.parameters.jsCode;
  return (items) => {
    const entree = {
      all: () => items.map((j) => ({ json: j })),
      first: () => ({ json: items[0] }),
    };
    return new Function('$input', code)(entree);
  };
}

for (const [stem, etiquette] of [
  ['MCP_-_Google_Contacts_Server', 'Contacts'],
  ['MCP_-_Google_Drive_Server', 'Drive'],
]) {
  console.log('\n=== ' + etiquette + ' (' + stem + ')');
  const q = qualifieur(stem);

  // 1 · succès
  const ok = q([{ connections: [{ resourceName: 'people/c1' }] }]);
  verifier('succès : success === true', ok.success === true);
  verifier("succès : AUCUNE clé `error`", !('error' in ok), JSON.stringify(Object.keys(ok)));
  verifier("succès : AUCUNE clé `error_code`", !('error_code' in ok));
  verifier('succès : _trace.http_status === 200', ok._trace && ok._trace.http_status === 200);

  // 2 · paire non routée
  const inconnue = q([{ _route_inconnue: true, _message: 'Paire non routée : resource=null, operation="zzz"' }]);
  verifier('route inconnue : TOOL_ROUTE_UNKNOWN', inconnue.error_code === 'TOOL_ROUTE_UNKNOWN');
  verifier('route inconnue : 400 aux deux endroits',
    inconnue.error.http_status === 400 && inconnue._trace.http_status === 400);
  verifier('route inconnue : success === false', inconnue.success === false);

  // 3 · refus d'autorisation + non-fuite de errorDetails
  const refus = q([{
    error: 'Authorization failed - please check your credentials',
    errorDetails: { request: { headers: { Authorization: 'Bearer ' + JETON_BIDON } } },
  }]);
  verifier('refus Google : GOOGLE_AUTH_REJECTED', refus.error_code === 'GOOGLE_AUTH_REJECTED');
  verifier('refus Google : http 401', refus.error.http_status === 401 && refus._trace.http_status === 401);
  verifier('🔴 aucune fuite du jeton par errorDetails',
    !JSON.stringify(refus).includes(JETON_BIDON), JSON.stringify(refus));

  // 4 · opération inconnue côté nœud (sans statut HTTP) — doit primer sur les codes
  const op = q([{ error: 'Unknown folder operation: zzz' }]);
  verifier('opération inconnue : TOOL_OPERATION_UNKNOWN', op.error_code === 'TOOL_OPERATION_UNKNOWN');
  verifier('opération inconnue : http 501', op.error.http_status === 501);
  const res = q([{ error: 'Unknown resource: zzz' }]);
  verifier('ressource inconnue : TOOL_OPERATION_UNKNOWN et non 502',
    res.error_code === 'TOOL_OPERATION_UNKNOWN', res.error_code);

  // 5 · 404 et 429
  verifier('404 : GOOGLE_NOT_FOUND', q([{ error: 'Request failed with status code 404' }]).error_code === 'GOOGLE_NOT_FOUND');
  verifier('429 : GOOGLE_RATE_LIMITED', q([{ error: 'rate limit exceeded' }]).error_code === 'GOOGLE_RATE_LIMITED');
  verifier('autre : GOOGLE_API_ERROR', q([{ error: 'boom' }]).error_code === 'GOOGLE_API_ERROR');

  // 6 · plusieurs items : Drive doit garder le tableau, Contacts n'en reçoit jamais
  const trois = q([{ id: 'f1' }, { id: 'f2' }, { id: 'f3' }]);
  if (stem.includes('Drive')) {
    verifier('🔴 Drive garde les 3 items dans `data`',
      Array.isArray(trois.data) && trois.data.length === 3,
      JSON.stringify(trois.data));
    const melange = q([{ id: 'f1' }, { error: 'Request failed with status code 404' }]);
    verifier('Drive : un item en erreur qualifie tout l\'appel',
      melange.success === false && melange.error_code === 'GOOGLE_NOT_FOUND');
  } else {
    verifier('Contacts : `data` est l\'objet du premier item',
      trois.data && trois.data.id === 'f1');
  }
}

console.log('');
if (echecs) {
  console.log('❌ ' + echecs + ' invariant(s) en échec');
  process.exit(1);
}
console.log('✅ tous les invariants tiennent');
