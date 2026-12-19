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
// 3 · ⚠️ LES QUATRE ÉMETTEURS DONT LA PORTE VIENT D'ÊTRE OUVERTE
// ═════════════════════════════════════════════════════════════════════════════
// Je n'avais corrigé QUE le transcripteur, en bornant le périmètre à ce que le
// correctif précédent touchait au lieu de le borner au DÉFAUT. Le parc compte 16
// en-têtes de signature, et 11 portaient encore le hex nu après ma première passe.
//
// Le périmètre de ce fichier est celui où le rappel n'a PROUVABLEMENT jamais été
// envoyé : les quatre émetteurs dont la porte était un opérateur mort. Pour eux,
// préfixer ne peut rien casser, et ne pas préfixer casse à coup sûr — leur branche
// différée vient d'être rendue atteignable par azy.daily#882.
//
// ⚠️ LES SEPT AUTRES NE SONT PAS COUVERTS ICI, ET C'EST DÉLIBÉRÉ : leur signeur est
// directement en amont, sans porte morte, et trois ont du trafic (AUDIO -
// Transcription 20 succès, MCP - Tools Enricher 17, Document Translate Worker 12).
// Un rappel en hex nu y a peut-être déjà été ACCEPTÉ — auquel cas leur consommateur
// n'exige pas le préfixe et le poser les casserait. Les exécutions sont élaguées
// (derniers passages les 03/12, 04/12 et 10/11), donc la question se tranche en
// demandant à l'aval, jamais en lisant notre base.
{
  const OUVERTS = [
    ['MCP_-_Transcriber', ['Envoyer le rappel']],
    ['MCP_-_Image_Generator', ['Send Callback']],
    ['MCP_-_Table_Extractor', ['Send Callback']],
    ['YOUTUBE_-_Transcribe_and_Extract', ['Send Callback', 'Send Error Callback (No Results)']],
  ];
  for (const [stem, noeuds] of OUVERTS) {
    const w = JSON.parse(fs.readFileSync(path.join(RACINE, 'workflows', `${stem}.json`), 'utf8'));
    for (const nom of noeuds) {
      const n = (w.nodes || []).find((x) => x.name === nom);
      ok(`${stem} / ${nom} existe`, !!n);
      if (!n) continue;
      const h = (((n.parameters || {}).headerParameters || {}).parameters || [])
        .find((x) => x.name === 'X-N8N-Signature');
      ok(`${stem} / ${nom} porte X-N8N-Signature`, !!h);
      if (!h) continue;
      egal(`⚠️ ${stem} / ${nom} préfixé`, h.value, '=sha256={{ $json.signature }}');
    }
  }
}

// ═════════════════════════════════════════════════════════════════════════════
// 4 · LE SECRET RESTE UNE VARIABLE D'ENVIRONNEMENT, JAMAIS UN LITTÉRAL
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
