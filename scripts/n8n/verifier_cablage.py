#!/usr/bin/env python3
"""Contrôle de cohérence du câblage d'un workflow n8n exporté, avant tout réimport.

Trois défauts qu'un œil ne voit pas sur un JSON de 2 000 lignes, et que n8n
n'annonce qu'à l'exécution :

  1. une connexion qui NOMME un nœud inexistant — n8n importe sans broncher et
     la branche ne se déclenche jamais ;
  2. un nœud ORPHELIN, jamais atteint depuis un déclencheur : du code en place,
     mais mort, exactement le défaut d'azy.daily#642 (`Parse Input` construisait
     trois erreurs qu'aucune connexion ne lisait) ;
  3. une référence `$('Nœud')` vers un nœud absent, qui lève
     « Referenced node is unexecuted » ou « node doesn't exist » en service.

⚠️ Lit `wf['nodes']`, JAMAIS le fichier par grep : un export porte une seconde
copie périmée du câblage dans `activeVersion` (250 workflows sur 269).
"""
import json, re, sys


def sans_commentaires_de_tete(code):
    """Retire les commentaires de DOCUMENTATION d'un `jsCode`, et eux seuls.

    Écarte une ligne dont le premier caractère non blanc est `//`, et les lignes
    d'un bloc `/* … */` dont le `/*` ouvre une ligne. Tout le reste est conservé
    tel quel : un `//` ou un `/*` en milieu de ligne peut vivre dans une chaîne
    (`'http://…'`) ou dans un littéral d'expression régulière, et un analyseur
    approximatif y avalerait du code. On préfère un faux positif résiduel à une
    référence morte passée sous silence.
    """
    sortie, dans_bloc = [], False
    for ligne in code.split('\n'):
        nu = ligne.lstrip()
        if dans_bloc:
            if '*/' in ligne:
                dans_bloc = False
            continue
        if nu.startswith('/*'):
            if '*/' not in nu[2:]:
                dans_bloc = True
            continue
        if nu.startswith('//'):
            continue
        sortie.append(ligne)
    return '\n'.join(sortie)


def controler(chemin):
    wf = json.load(open(chemin))
    noms = {n['name'] for n in wf['nodes']}
    cx = wf.get('connections', {})
    soucis = []

    for source, sorties in cx.items():
        if source not in noms:
            soucis.append(f"connexion depuis un nœud inexistant — {source!r}")
        for branche in sorties.get('main', []) or []:
            for lien in (branche or []):
                if lien['node'] not in noms:
                    soucis.append(f"{source!r} pointe vers un nœud inexistant — {lien['node']!r}")

    # Atteignabilité depuis les déclencheurs (webhook, cron, manuel, sticky exclus).
    # ⚠️ TYPES EXACTS, pas une sous-chaîne. `respondToWebhook` CONTIENT « webhook » :
    # le détecter comme déclencheur ferait des nœuds de réponse des racines, et un
    # nœud mort rattaché à une branche de réponse passerait pour atteignable. Un
    # contrôle qui réussit toujours est pire que pas de contrôle.
    DECLENCHEURS = {'n8n-nodes-base.webhook', 'n8n-nodes-base.scheduleTrigger',
                    'n8n-nodes-base.cron', 'n8n-nodes-base.manualTrigger',
                    'n8n-nodes-base.executeWorkflowTrigger', 'n8n-nodes-base.formTrigger',
                    'n8n-nodes-base.emailReadImap', 'n8n-nodes-base.errorTrigger'}
    depart = [n['name'] for n in wf['nodes'] if n['type'] in DECLENCHEURS]
    vus, pile = set(depart), list(depart)
    while pile:
        cour = pile.pop()
        for branche in cx.get(cour, {}).get('main', []) or []:
            for lien in (branche or []):
                if lien['node'] not in vus:
                    vus.add(lien['node']); pile.append(lien['node'])
    for n in wf['nodes']:
        if n['type'].endswith('stickyNote'):
            continue
        if n['name'] not in vus:
            soucis.append(f"nœud ORPHELIN, jamais atteint — {n['name']!r}")

    # Références $('…') vers des nœuds absents.
    #
    # ⚠️ LES COMMENTAIRES SONT ÉCARTÉS, et c'est un correctif, pas un confort.
    # Le contrôle lisait le `jsCode` entier, donc la DOCUMENTATION comptait comme
    # du code : un commentaire qui explique « `$('Tag Content').item` ne marche
    # plus ici » ou qui écrit `$('X')` en exemple générique faisait échouer le
    # contrôle, sur un workflow parfaitement câblé. C'est la cinquième fois ce
    # mois-ci qu'un contrôle « cette chaîne ne doit apparaître nulle part »
    # attrape sa propre explication ; un contrôle qui crie sur du texte entraîne
    # à l'ignorer, et c'est ainsi qu'on finit par ne plus le lancer.
    #
    # LA RÈGLE EST VOLONTAIREMENT CONSERVATRICE : on n'écarte que les lignes dont
    # le premier caractère non blanc est `//`, et les blocs `/* … */` dont le
    # `/*` ouvre une ligne. Aucun code n'est donc jamais retiré — pas même un
    # commentaire en fin de ligne, qu'on préfère garder au prix d'un faux positif
    # plutôt que de risquer d'avaler une vraie référence. Un faux positif fait
    # perdre une minute ; un faux négatif laisse partir une branche morte.
    for n in wf['nodes']:
        params = dict(n.get('parameters', {}) or {})
        if isinstance(params.get('jsCode'), str):
            params['jsCode'] = sans_commentaires_de_tete(params['jsCode'])
        for ref in set(re.findall(r"\$\(\s*'([^']+)'\s*\)", json.dumps(params, ensure_ascii=False))):
            if ref not in noms:
                soucis.append(f"{n['name']!r} référence $('{ref}') qui n'existe pas")

    etat = '❌' if soucis else '✅'
    print(f"{etat} {chemin}  ({len(wf['nodes'])} nœuds, {len(depart)} déclencheur(s))")
    for s in soucis:
        print(f"     {s}")
    return not soucis

if __name__ == '__main__':
    # ⚠️ `all(générateur)` COURT-CIRCUITE : sur `workflows/*.json`, le contrôle
    # s'arrêtait au PREMIER fichier fautif et ne regardait pas les suivants.
    # On rendait donc « 1 problème » là où il y en avait peut-être vingt, et un
    # appel sur tout le dépôt ne valait que jusqu'au premier échec. La liste
    # force l'évaluation complète.
    verdicts = [controler(c) for c in sys.argv[1:]]
    print(f"\n{sum(verdicts)}/{len(verdicts)} workflow(s) sans défaut de câblage")
    sys.exit(0 if all(verdicts) else 1)
