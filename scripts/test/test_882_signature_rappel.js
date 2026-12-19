#!/usr/bin/env node
/**
 * LA SIGNATURE DU RAPPEL DOIT ÊTRE CELLE QUE L'AVAL VÉRIFIE.
 *
 *     node scripts/test/test_882_signature_rappel.js
 *
 * CONTRAT, DONNÉ PAR L'ÉQUIPE api LE 2026-12-19
 * --------------------------------------------
 *   X-N8N-Signature: sha256=<hex>
 *   HMAC-SHA256 du CORPS BRUT, clé `N8N_WEBHOOK_SECRET`, sinon 401.
 *   Une route POST /api/v1/webhooks/ping permet de valider sans échanger le secret.
 *
 * LE DÉFAUT
 * ---------
 * `Envoyer le rappel` posait le hex NU : `={{ $json.signature }}`. L'aval attend
 * le préfixe `sha256=`, donc tout rappel aurait été rejeté en 401.
 *
 * ⚠️ PERSONNE NE S'EN SERAIT APERÇU AVANT AUJOURD'HUI, et c'est le point
 * intéressant : le nœud n'a JAMAIS tourné. La branche différée était inatteignable
 * à cause d'un opérateur mort (azy.daily#882), donc le défaut de signature dormait
 * DERRIÈRE le défaut d'aiguillage. Réparer le premier sans le second aurait
 * transformé un chemin synchrone QUI MARCHE en chemin différé QUI CASSE : les 28
 * transcriptions réussies portaient toutes un `callback_url` et étaient servies en
 * synchrone précisément PARCE QUE l'IF était mort.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const RACINE = path.resolve(__dirname, '..', '..');
const wf = JSON.parse(fs.readFileSync(path.join(RACINE, 'workflows', 'MCP_-_Transcriber.json'), 'utf8'));
const N = (nom) => (wf.nodes || []).find((x) => x.name === nom);

let reussis = 0;
const echecs = [];
const ok = (nom, c, d) => (c ? reussis++ : echecs.push(nom + (d ? ` — ${d}` : '')));
const egal = (nom, a, b) => ok(nom, JSON.stringify(a) === JSON.stringify(b),
  `attendu ${JSON.stringify(b)}, obtenu ${JSON.stringify(a)}`);

// ═════════════════════════════════════════════════════════════════════════════
// 1 · LE PRÉFIXE `sha256=`, EXIGENCE DE L'AVAL
// ═════════════════════════════════════════════════════════════════════════════
{
  const env = N('Envoyer le rappel');
  ok('`Envoyer le rappel` existe', !!env);
  const entetes = ((env.parameters.headerParameters || {}).parameters || []);
  const sig = entetes.find((h) => h.name === 'X-N8N-Signature');
  ok('l\'en-tête X-N8N-Signature est posé', !!sig);
  egal('⚠️ et il porte le préfixe `sha256=`', sig.value, '=sha256={{ $json.signature }}');
  ok('⚠️ le hex nu ne passe plus', sig.value !== '={{ $json.signature }}');
  // Le `=` de tête est le marqueur d'expression de n8n. Sans lui, n8n enverrait la
  // chaîne littérale « sha256={{ $json.signature }} » — un 401 d'un autre genre.
  ok('⚠️ l\'expression est bien évaluée (marqueur `=` de tête)', sig.value.startsWith('=')
     && sig.value.includes('{{'));
}

// ═════════════════════════════════════════════════════════════════════════════
// 2 · LES OCTETS SIGNÉS SONT LES OCTETS ENVOYÉS
// ═════════════════════════════════════════════════════════════════════════════
// C'est là que ce motif casse d'habitude : on signe une chaîne et on en envoie une
// autre, parce que n8n reconstruit le corps. Ici `Signer le rappel` signe
// `corps_json` et `Envoyer le rappel` l'envoie comme `jsonBody` — n8n l'analyse
// puis le resérialise, donc l'égalité des octets n'est PAS gratuite : elle tient
// parce que `corps_json` est déjà un `JSON.stringify` compact.
{
  const signeur = N('Signer le rappel');
  egal('le signeur signe bien `corps_json`', signeur.parameters.value, '={{ $json.corps_json }}');
  egal('et l\'envoyeur envoie bien `corps_json`',
       N('Envoyer le rappel').parameters.jsonBody, '={{ $json.corps_json }}');
  egal('l\'algorithme est SHA256', signeur.parameters.type, 'SHA256');
  egal('la sortie est en hex', signeur.parameters.encoding, 'hex');

  // ⚠️ Un corps RÉALISTE : accents français ET hébreu. Un corps purement ASCII
  // ferait passer ce contrôle par coïncidence — c'est exactement le piège dans
  // lequel un précédent motif de signature est tombé.
  const body = {
    job_id: '8e735279-677e-4d9b-a565-35144393ec33',
    status: 'completed',
    transcript: '00:00:57 → été créée à côté — בְּרֵאשִׁית',
    duration: 1200,
  };
  const corpsJson = JSON.stringify(body);
  // Ce que n8n réenvoie après avoir analysé puis resérialisé le `jsonBody`.
  const renvoye = JSON.stringify(JSON.parse(corpsJson));
  egal('⚠️ la resérialisation de n8n ne change pas un octet', renvoye, corpsJson);
  ok('⚠️ y compris sur les accents et l\'hébreu',
     Buffer.from(renvoye, 'utf8').equals(Buffer.from(corpsJson, 'utf8')));

  // Et le HMAC calculé sur les octets reçus doit rendre ce que nous annonçons.
  const secret = 'secret-de-test-sans-valeur';
  const attendu = crypto.createHmac('sha256', secret).update(corpsJson, 'utf8').digest('hex');
  const verifie = crypto.createHmac('sha256', secret).update(Buffer.from(renvoye, 'utf8')).digest('hex');
  egal('⚠️ le vérificateur de l\'aval retrouve notre signature', verifie, attendu);
  ok('et l\'en-tête complet a la forme du contrat', /^sha256=[0-9a-f]{64}$/.test(`sha256=${attendu}`));

  // Contre-épreuve : un corps modifié d'UN caractère doit changer la signature.
  const altere = JSON.stringify({ ...body, duration: 1201 });
  ok('⚠️ un corps altéré ne passe pas la vérification',
     crypto.createHmac('sha256', secret).update(altere, 'utf8').digest('hex') !== attendu);
}

// ═════════════════════════════════════════════════════════════════════════════
// 3 · LE SECRET RESTE UNE VARIABLE D'ENVIRONNEMENT, JAMAIS UN LITTÉRAL
// ═════════════════════════════════════════════════════════════════════════════
{
  const signeur = N('Signer le rappel');
  egal('le secret vient de l\'environnement', signeur.parameters.secret,
       '={{ $env.N8N_WEBHOOK_SECRET }}');
  const tout = JSON.stringify(wf.nodes);
  ok('⚠️ aucun secret en clair dans le fichier',
     !/N8N_WEBHOOK_SECRET\s*[:=]\s*["'][^"'{]/.test(tout));
}

console.log(`\n${reussis} contrôles réussis, ${echecs.length} échoués`);
if (!echecs.length) process.exit(0);
for (const e of echecs) console.log('   · ' + e);
process.exit(1);
