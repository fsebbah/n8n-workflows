#!/usr/bin/env node
// Garde-fou : la validation d'un déploiement n8n doit sonder la DISPONIBILITÉ
// (/healthz/readiness), jamais la seule VIVACITÉ (/healthz).
//
// Pourquoi ce test existe — incident du 2026-12-02 (azy.daily#775). Pendant
// 62 minutes (10:55:17Z → 11:57:45Z) les ~218 webhooks du parc rendaient tous
// 503 « Database is not ready! », et pourtant :
//
//     GET /healthz            → 200  {"status":"ok"}      ← MENSONGER
//     GET /healthz/readiness  → 503  {"status":"error"}   ← la vérité
//     docker ps               → Up 44 hours (healthy)     ← mensonger aussi
//
// `/healthz` est une sonde de vivacité : elle ne touche pas la base. Donc
// `deploy.sh` affichait « ✅ n8n up » et rendait 0 sur une instance hors
// service, et le healthcheck du conteneur affichait « healthy ». Les deux
// sondes ont été corrigées ; ce test empêche la rechute, parce que revenir à
// `/healthz` ne casse RIEN DE VISIBLE — c'est précisément ce qui rend la
// régression probable.
const fs = require('fs');
const path = require('path');

const RACINE = path.resolve(__dirname, '..', '..');
let reussis = 0;
const echecs = [];

function verifier(nom, condition) {
  if (condition) { reussis++; } else { echecs.push(nom); }
}

const CIBLES = [
  { fichier: 'docker/deploy.sh',          libelle: 'deploy.sh' },
  { fichier: 'docker/docker-compose.yml', libelle: 'healthcheck du conteneur' },
];

for (const { fichier, libelle } of CIBLES) {
  const chemin = path.join(RACINE, fichier);

  // ⚠️ Ne pas « continue » en silence si le fichier manque : un contrôle qui
  //    saute son sujet passe au vert sans rien mesurer. C'est le défaut relevé
  //    dans test_rag_rappels_authentifies, et il ne se reproduit pas ici.
  verifier(`${libelle} — le fichier existe`, fs.existsSync(chemin));
  if (!fs.existsSync(chemin)) { continue; }

  const src = fs.readFileSync(chemin, 'utf8');

  // Les lignes de commentaire citent l'ancienne sonde pour expliquer le piège :
  // on ne mesure donc QUE le code, sinon le contrôle attrape sa documentation.
  const codeSeul = src
    .split('\n')
    .filter((l) => !/^\s*#/.test(l))
    .join('\n');

  verifier(`${libelle} — sonde /healthz/readiness`,
    codeSeul.includes('/healthz/readiness'));

  // Le cœur du test : plus aucun /healthz NU dans le code. L'expression exige
  // que /healthz ne soit pas suivi de « /readiness ».
  const healthzNu = (codeSeul.match(/\/healthz(?!\/readiness)/g) || []);

  // deploy.sh rapporte LES DEUX sondes dans son message d'échec — leur
  // divergence nomme la panne. Ces occurrences de diagnostic sont légitimes ;
  // ce qui est interdit, c'est /healthz nu dans la CONDITION de validation.
  const condition = codeSeul
    .split('\n')
    .filter((l) => /\bif\b|healthcheck|test:/.test(l) || /grep -q/.test(l))
    .join('\n');

  verifier(`${libelle} — aucun /healthz nu dans la condition de validation`,
    !/\/healthz(?!\/readiness)/.test(condition));

  if (fichier === 'docker/deploy.sh') {
    // Motif ancré : `grep -q ok` matchait n'importe quel « ok » dans la
    // réponse, y compris dans un corps d'erreur. On exige la paire exacte.
    verifier('deploy.sh — motif ancré sur "status":"ok"',
      codeSeul.includes('"status":"ok"'));
    verifier('deploy.sh — plus de `grep -q ok` nu',
      !/grep -q ok\b/.test(codeSeul));
    verifier('deploy.sh — les deux sondes sont rapportées en cas d\'échec',
      healthzNu.length > 0);
  }

  if (fichier === 'docker/docker-compose.yml') {
    verifier('docker-compose.yml — le healthcheck pointe readiness',
      /test:\s*\[.*\/healthz\/readiness/.test(codeSeul));
  }
}

console.log(`${reussis} réussis, ${echecs.length} échec(s)`);
if (echecs.length) {
  echecs.forEach((e) => console.log(`  ❌ ${e}`));
  process.exit(1);
}
