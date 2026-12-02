#!/bin/bash
# Déploiement n8n (Docker) — usage : ./deploy.sh [--pull]
#   --pull : récupère la nouvelle image épinglée avant relance (upgrade)
# Recharge TOUJOURS .env.local (interpolation compose + env conteneur) via
# down && --env-file up -d --force-recreate — la commande de référence du projet.
set -euo pipefail
cd "$(dirname "$0")"

[ -f .env.local ] || { echo "❌ .env.local manquant dans $(pwd)"; exit 1; }

# Garde-fou : refuser une image non épinglée (latest = dérive de version
# + migration sauvage du schéma partagé — incident du 2026-07-07)
if grep -qE "image:.*n8n:(latest|\s*$)" docker-compose.yml; then
  echo "❌ image non épinglée (latest) dans docker-compose.yml — épingler une version (ex: 2.29.7)"; exit 1
fi

if [ "${1:-}" = "--pull" ]; then
  echo "→ pull de l'image épinglée…"
  docker compose --env-file .env.local pull
fi

echo "→ down…"
docker compose --env-file .env.local down

echo "→ up -d --force-recreate (env rechargé)…"
docker compose --env-file .env.local up -d --force-recreate

# ⚠️⚠️ LA PORTE DE VALIDATION SONDE /healthz/readiness, PAS /healthz.
#
#   `/healthz` est une sonde de VIVACITÉ : elle dit que le processus Node
#   répond, et elle NE TOUCHE PAS LA BASE. `/healthz/readiness` est la sonde
#   de DISPONIBILITÉ : elle échoue si la base n'est pas joignable.
#
#   Mesuré pendant l'incident du 2026-12-02 (azy.daily#775), alors que les
#   ~218 webhooks du parc rendaient tous 503 « Database is not ready! » :
#
#       GET /healthz             → 200  {"status":"ok"}      ← MENSONGER
#       GET /healthz/readiness   → 503  {"status":"error"}   ← la vérité
#       docker ps                → Up 44 hours (healthy)     ← mensonger aussi
#
#   Avec l'ancienne sonde, ce script affichait « ✅ n8n up » et rendait 0 sur
#   une instance totalement hors service. Un déploiement était donc déclaré
#   réussi alors que rien ne passait. Même famille de piège que
#   `status: success` qui ne dit pas qu'une réponse utile est partie.
#
#   Le healthcheck du conteneur (docker-compose.yml) a le même angle mort et
#   c'est pourquoi `docker ps` affichait « healthy » : il est corrigé avec.
#
# ⚠️ ET LE MOTIF EST ANCRÉ : `grep -q ok` matchait n'importe quel « ok » dans
#   la réponse. On exige la paire exacte, sinon un corps d'erreur contenant
#   le mot peut rouvrir le trou sans qu'une ligne ne change ici.
echo "→ attente healthz/readiness (la base doit répondre, pas seulement le processus)…"
for i in $(seq 1 60); do
  if curl -s -m 3 http://localhost:5678/healthz/readiness 2>/dev/null | grep -q '"status":"ok"'; then
    echo "✅ n8n up ET base joignable — $(docker exec n8n n8n --version 2>/dev/null)"
    exit 0
  fi
  sleep 5
done
# Les DEUX sondes sont rapportées : leur divergence nomme la panne.
#   vivacité OK + disponibilité KO → le processus tourne, la BASE ne répond pas
#   les deux KO                    → n8n n'est pas démarré
echo "⚠️ readiness KO après 5 min."
echo "   /healthz           : $(curl -s -m 3 http://localhost:5678/healthz 2>/dev/null || echo '(aucune réponse)')"
echo "   /healthz/readiness : $(curl -s -m 3 http://localhost:5678/healthz/readiness 2>/dev/null || echo '(aucune réponse)')"
echo "   → si la vivacité répond et la disponibilité non, c'est la base (prod001:5435), pas n8n."
docker compose --env-file .env.local logs n8n --tail 30
exit 1
