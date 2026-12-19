#!/usr/bin/env bash
# Élague les branches LOCALES de plus de N jours — refs locales uniquement, jamais le remote.
#
#   scripts/git_prune_local_branches.sh            # à blanc (défaut) : liste les candidates
#   scripts/git_prune_local_branches.sh --apply    # écrit le manifeste de récupération, puis supprime
#   scripts/git_prune_local_branches.sh --days 14 --apply
#   scripts/git_prune_local_branches.sh --pr       # annote chaque branche de l'état de sa PR (gh)
#
# Règles (routine quotidienne, 2026-06-09) :
# - candidate = branche locale dont le dernier commit (committerdate) a plus de N jours (7 par défaut) ;
# - exclues : develop, main, master, la branche courante, toute branche montée dans un worktree ;
# - --apply écrit D'ABORD docs/daily/<date>-pruned-branches.md (sha | date | origin ? | nom → `git branch <nom> <sha>`),
#   puis `git branch -D` (les squash rendent `-d` inopérant) ; les commits restent récupérables ~90 j par leur sha,
#   et, si la branche existe sur origin, par `git checkout -b <nom> origin/<nom>` ;
# - rien n'est poussé, rien n'est supprimé sur origin.
set -euo pipefail

days=7; apply=0; with_pr=0
while [ $# -gt 0 ]; do
  case "$1" in
    --days) days="$2"; shift 2 ;;
    --apply) apply=1; shift ;;
    --dry-run) apply=0; shift ;;
    --pr) with_pr=1; shift ;;
    -h|--help) sed -n '2,16p' "$0"; exit 0 ;;
    *) echo "argument inconnu : $1" >&2; exit 2 ;;
  esac
done
case "$days" in ''|*[!0-9]*) echo "--days attend un entier" >&2; exit 2 ;; esac

racine=$(git rev-parse --show-toplevel)
cd "$racine"
courante=$(git branch --show-current || true)
seuil=$(( $(date +%s) - days * 86400 ))
declare -A montees=()
while read -r chemin sha ref; do
  b=${ref#[}; b=${b%]}; [ -n "$b" ] && montees["$b"]=1
done < <(git worktree list 2>/dev/null)

candidates=()
while read -r ts sha date nom; do
  [ "$nom" = develop ] || [ "$nom" = main ] || [ "$nom" = master ] && continue
  [ "$nom" = "$courante" ] && continue
  [ -n "${montees[$nom]:-}" ] && continue
  [ "$ts" -lt "$seuil" ] || continue
  candidates+=("$sha $date $nom")
done < <(git for-each-ref --sort=committerdate --format='%(committerdate:unix) %(objectname:short) %(committerdate:short) %(refname:short)' refs/heads)

if [ ${#candidates[@]} -eq 0 ]; then echo "aucune branche locale de plus de $days jours (hors develop/courante/worktrees)"; exit 0; fi

etat_pr() {  # état de la PR de la branche, si gh est là et --pr demandé
  [ $with_pr = 1 ] && command -v gh >/dev/null 2>&1 || { echo "-"; return; }
  gh pr list --head "$1" --state all --json state -q '.[0].state // "aucune"' 2>/dev/null || echo "?"
}

lignes=()
for c in "${candidates[@]}"; do
  set -- $c; sha=$1; date=$2; nom=$3
  if git show-ref --verify --quiet "refs/remotes/origin/$nom"; then origin=oui; else origin=non; fi
  lignes+=("$sha|$date|$origin|$(etat_pr "$nom")|$nom")
done

printf '%-9s %-11s %-7s %-8s %s\n' sha date origin PR branche
for l in "${lignes[@]}"; do IFS='|' read -r sha date origin pr nom <<<"$l"; printf '%-9s %-11s %-7s %-8s %s\n' "$sha" "$date" "$origin" "$pr" "$nom"; done
echo; echo "${#candidates[@]} branche(s) de plus de $days jours (courante : ${courante:-détachée})"

if [ $apply = 0 ]; then echo "à blanc — rien supprimé (ajouter --apply)"; exit 0; fi

mkdir -p docs/daily
manifeste="docs/daily/$(date +%F)-pruned-branches.md"
{
  echo "# Branches locales élaguées — $(date +%F)"
  echo
  echo "Refs locales uniquement, > $days jours, hors develop/courante/worktrees. Récupération : \`git branch <nom> <sha>\` (~90 j) ou, si origin=oui, \`git checkout -b <nom> origin/<nom>\`."
  echo
  echo "| sha | date | origin | PR | nom | récupération |"
  echo "|---|---|---|---|---|---|"
  for l in "${lignes[@]}"; do IFS='|' read -r sha date origin pr nom <<<"$l"; echo "| $sha | $date | $origin | $pr | $nom | \`git branch $nom $sha\` |"; done
} > "$manifeste"
echo "manifeste écrit : $manifeste"
n=0
for l in "${lignes[@]}"; do IFS='|' read -r sha date origin pr nom <<<"$l"; git branch -D "$nom" >/dev/null && n=$((n+1)); done
echo "$n branche(s) supprimée(s) localement — origin intact"
