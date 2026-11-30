#!/usr/bin/env python3
"""`find_workflow_by_name` confondait « absent » et « l'API n'a pas répondu ».

⚠️ CE DÉFAUT S'EST DÉCLENCHÉ POUR DE VRAI le 2026-11-30, sur un réimport de
`RAG - Ingest (RFC-099)` lancé par Franck. Sortie réelle :

    🔍 Searching for existing workflow by name: RAG - Ingest (RFC-099)
       No existing workflow found              ← FAUX : il existait, mesuré
    1. Using DELETE + IMPORT mode (creates new workflow ID)
       Deactivating existing workflows...
    2. Importing: RAG_-_Ingest_(RFC-099).json
    ❌ Import failed: No response

Une panne réseau de quelques secondes s'est donc muée en « le workflow n'existe
pas », puis en chemin DESTRUCTIF : désactivation, puis création avec un nouvel
identifiant. Le workflow a survécu PAR CHANCE, parce que l'import a échoué juste
après la désactivation. Si n8n était revenu entre les deux, on aurait eu soit un
workflow désactivé, soit un doublon avec un nouvel ID et un conflit de webhook
sur `/webhook/rag-ingest`.

LA CAUSE, et elle est écrite noir sur blanc dans le code :

    def find_workflow_by_name(name):
        try:
            homonymes = [w for w in iter_all_workflows(limit=250) if w['name'] == name]
        except RuntimeError:
            return None          # ← ICI

alors que le docstring de `iter_all_workflows` dit exactement pourquoi il lève :

    « Lève RuntimeError sur échec d'API : un appelant ne doit pas pouvoir
      confondre « aucun workflow » et « l'API n'a pas répondu ». »

Le garde-fou existait à l'étage du dessous et était annulé à l'étage du dessus.

⚠️ TROIS ÉTATS, PAS DEUX. Une recherche peut rendre « trouvé », « absent » ou
« indéterminé ». Les deux premiers sont des faits, le troisième est une ignorance
— et seule l'ignorance interdit d'agir. Un `None` les mélangeait.

Ces contrôles n'appellent pas l'API : `iter_all_workflows` est remplacé par un
jeu de données ou par une panne simulée, ce qui permet d'éprouver la panne sans
l'attendre.
"""
import io
import os
import sys
import contextlib
import importlib.util

RACINE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
spec = importlib.util.spec_from_file_location(
    "n8n_api", os.path.join(RACINE, "n8n", "n8n_api.py"))
n8n_api = importlib.util.module_from_spec(spec)
spec.loader.exec_module(n8n_api)

reussis, echoues = 0, 0


def controle(nom, condition, detail=""):
    global reussis, echoues
    if condition:
        reussis += 1
    else:
        echoues += 1
        print(f"  ❌ {nom}" + (f"\n       {detail}" if detail else ""))


def avec_jeu(workflows):
    """Remplace `iter_all_workflows` par un jeu de données."""
    n8n_api.iter_all_workflows = lambda limit=250: iter(workflows)


def avec_panne(exception=None):
    """Remplace `iter_all_workflows` par une panne d'API."""
    def tombe(limit=250):
        raise (exception or RuntimeError("API n8n : aucune réponse"))
        yield  # pragma: no cover — fait de `tombe` un générateur
    n8n_api.iter_all_workflows = tombe


def appeler(nom):
    """Appelle la fonction en capturant sa sortie, et rend (resultat, leve)."""
    tampon = io.StringIO()
    try:
        with contextlib.redirect_stdout(tampon):
            r = n8n_api.find_workflow_by_name(nom)
        return r, None, tampon.getvalue()
    except Exception as e:
        return None, e, tampon.getvalue()


W = lambda i, nom, actif=True, arch=False: {
    'id': i, 'name': nom, 'active': actif, 'isArchived': arch}


print("\n1. ⚠️ LE DÉFAUT — une API muette ne doit PAS se lire « absent »")
avec_panne()
r, leve, _ = appeler('RAG - Ingest (RFC-099)')
controle("l'échec d'API est PROPAGÉ, pas avalé", leve is not None,
         f"a rendu {r!r} au lieu de lever")
controle("et c'est bien une RuntimeError", isinstance(leve, RuntimeError),
         f"type = {type(leve).__name__ if leve else None}")
controle("⚠️ il ne rend SURTOUT pas None", not (leve is None and r is None),
         "un None ici déclenche le chemin DELETE + IMPORT")
if leve:
    controle("le message nomme l'API", 'API' in str(leve) or 'api' in str(leve),
             f"message = {leve}")

print("\n2. ⚠️ « ABSENT » RESTE « ABSENT » — c'est un fait, pas une ignorance")
avec_jeu([W('a1', 'Un Autre'), W('a2', 'Encore Un Autre')])
r, leve, _ = appeler('RAG - Ingest (RFC-099)')
controle("un nom réellement absent rend None", r is None and leve is None,
         f"r={r!r} leve={leve!r}")

print("\n3. NON-RÉGRESSION — les comportements acquis sont intacts")
avec_jeu([W('b1', 'Cible')])
r, leve, _ = appeler('Cible')
controle("exemplaire unique : rendu", leve is None and r and r['id'] == 'b1',
         f"r={r!r} leve={leve!r}")

# azy.daily#645 : viser l'ACTIF quand il est unique parmi les homonymes.
avec_jeu([W('c1', 'Cible', actif=False), W('c2', 'Cible', actif=True)])
r, leve, _ = appeler('Cible')
controle("homonymes, un seul actif : l'ACTIF est visé",
         leve is None and r and r['id'] == 'c2', f"r={r!r}")

avec_jeu([W('d1', 'Cible', actif=True), W('d2', 'Cible', actif=True)])
r, leve, sortie = appeler('Cible')
controle("deux actifs : refus de deviner", r is None and leve is None, f"r={r!r}")
controle("  └ et le refus est expliqué", 'Refus de deviner' in sortie,
         f"sortie = {sortie[:120]!r}")

# azy.daily#646 : ne jamais écrire dans une archive.
avec_jeu([W('e1', 'Cible', actif=False, arch=True)])
r, leve, sortie = appeler('Cible')
controle("archivé seul : refus d'écrire", r is None and leve is None, f"r={r!r}")
controle("  └ et le refus le dit", 'ARCHIV' in sortie.upper(),
         f"sortie = {sortie[:120]!r}")

avec_jeu([W('f1', 'Cible', actif=False, arch=True), W('f2', 'Cible', actif=True)])
r, leve, _ = appeler('Cible')
controle("archivé + vivant : le VIVANT est visé",
         leve is None and r and r['id'] == 'f2', f"r={r!r}")

print("\n4. ⚠️ L'APPELANT REFUSE D'AGIR SUR UNE RECHERCHE INDÉTERMINÉE")
# C'est le contrôle qui protège réellement : propager ne sert à rien si
# l'appelant ne s'arrête pas. `batch_reimport_single` doit rendre False SANS
# avoir tenté la moindre écriture.
ecritures = []
vrai_api_request = n8n_api.api_request


def api_espionne(method, endpoint, data=None, debug=False):
    if method in ('POST', 'PUT', 'DELETE'):
        ecritures.append(f"{method} {endpoint}")
    return None


n8n_api.api_request = api_espionne
avec_panne()
tampon = io.StringIO()
try:
    with contextlib.redirect_stdout(tampon):
        resultat = n8n_api.batch_reimport_single('RAG_-_Ingest_(RFC-099)')
    leve2 = None
except Exception as e:
    resultat, leve2 = None, e
sortie = tampon.getvalue()
n8n_api.api_request = vrai_api_request

controle("il s'arrête proprement (False), sans lever",
         resultat is False and leve2 is None,
         f"resultat={resultat!r} leve={leve2!r}")
controle("⚠️⚠️ AUCUNE écriture tentée (ni désactivation, ni import, ni delete)",
         ecritures == [], f"écritures = {ecritures}")
controle("  └ et il n'annonce PAS « No existing workflow found »",
         'No existing workflow found' not in sortie,
         "ce message est précisément le mensonge qu'on corrige")
controle("  └ il nomme la cause réelle",
         any(m in sortie.upper() for m in ('INDÉTERMIN', 'INDETERMIN', 'API')),
         f"sortie = {sortie[-300:]!r}")
controle("  └ et il ne parle pas de DELETE + IMPORT",
         'DELETE + IMPORT' not in sortie, f"sortie = {sortie[-300:]!r}")

print(f"\n{reussis} contrôles réussis, {echoues} échoués")
sys.exit(0 if echoues == 0 else 1)
