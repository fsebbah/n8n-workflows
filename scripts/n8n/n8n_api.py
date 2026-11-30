#!/usr/bin/env python3
"""
n8n API Helper Script
Usage: python3 n8n_api.py <action> [params]
"""

import os
import sys
import json
import requests
from pathlib import Path
from datetime import datetime

# PostgreSQL support (optional, for webhook path search)
try:
    import psycopg2
    PSYCOPG2_AVAILABLE = True
except ImportError:
    PSYCOPG2_AVAILABLE = False

# Load configuration from .env.local
def load_env():
    env_file = Path(__file__).parent.parent.parent / ".env.local"
    config = {}
    if env_file.exists():
        with open(env_file) as f:
            for line in f:
                line = line.strip()
                if line and not line.startswith('#') and '=' in line:
                    key, value = line.split('=', 1)
                    config[key] = value
    return config

config = load_env()

# ⚠️ pi6.local est décommissionnée : elle RÉSOUT encore mais ses ports sont fermés, donc un repli dessus donne un refus de connexion qui se lit comme une panne du service en face. n8n tourne sur llm.local:5678, et nulle part ailleurs.
N8N_API_URL = config.get('N8N_API_URL', 'http://llm.local:5678/api/v1')
N8N_WEBHOOK_BASE_URL = config.get('N8N_WEBHOOK_BASE_URL', 'http://llm.local:5678/webhook')
N8N_API_KEY = config.get('N8N_API_KEY', '')

def apply_host_override():
    """Apply --host and --api-key overrides if provided in command line arguments"""
    global N8N_API_URL, N8N_WEBHOOK_BASE_URL, N8N_API_KEY, HEADERS

    # Process --host
    i = 0
    while i < len(sys.argv):
        if sys.argv[i] == '--host' and i + 1 < len(sys.argv):
            host = sys.argv[i + 1]
            sys.argv.pop(i)
            sys.argv.pop(i)
            if not host.startswith('http'):
                host = f'http://{host}'
            if ':' not in host.split('//')[-1]:
                host = f'{host}:5678'
            N8N_API_URL = f'{host}/api/v1'
            N8N_WEBHOOK_BASE_URL = f'{host}/webhook'
            print(f"[INFO] Using host: {host}")
        elif sys.argv[i] == '--api-key' and i + 1 < len(sys.argv):
            N8N_API_KEY = sys.argv[i + 1]
            sys.argv.pop(i)
            sys.argv.pop(i)
            print(f"[INFO] Using custom API key: {N8N_API_KEY[:20]}...")
        else:
            i += 1

    # Note: HEADERS will be created after this function with the updated N8N_API_KEY

# Apply host override before anything else
apply_host_override()

# PostgreSQL configuration for n8n database
DB_CONFIG = {
    'host': config.get('DB_POSTGRESDB_HOST', 'databases.local'),
    'port': int(config.get('DB_POSTGRESDB_PORT', '5435')),
    'database': config.get('DB_POSTGRESDB_DATABASE', 'n8n'),
    'user': config.get('DB_POSTGRESDB_USER', 'n8n'),
    'password': config.get('DB_POSTGRESDB_PASSWORD', 'n8npass')
}

if not N8N_API_KEY or N8N_API_KEY == 'your-n8n-api-key-here':
    print("Error: N8N_API_KEY not configured in .env.local")
    sys.exit(1)

HEADERS = {
    'X-N8N-API-KEY': N8N_API_KEY,
    'Content-Type': 'application/json'
}

def api_request(method, endpoint, data=None, debug=False):
    """Make API request to n8n"""
    url = f"{N8N_API_URL}{endpoint}"
    try:
        if debug:
            print(f"[DEBUG] {method} {url}")

        if method == 'GET':
            response = requests.get(url, headers=HEADERS)
        elif method == 'POST':
            response = requests.post(url, headers=HEADERS, json=data)
        elif method == 'PUT':
            response = requests.put(url, headers=HEADERS, json=data)
        elif method == 'DELETE':
            response = requests.delete(url, headers=HEADERS)
        else:
            print(f"Unknown method: {method}")
            return None

        if debug:
            print(f"[DEBUG] Status: {response.status_code}")
            print(f"[DEBUG] Response: {response.text[:500] if response.text else 'empty'}")

        # Return response even for error status codes
        return response
    except requests.exceptions.RequestException as e:
        print(f"Request error: {e}")
        return None

def list_workflows_from_db():
    """List all workflows from PostgreSQL database"""
    conn = get_db_connection()
    if not conn:
        return []

    try:
        cursor = conn.cursor()
        query = """
            SELECT id, name, active, nodes
            FROM workflow_entity
            ORDER BY "updatedAt" DESC
        """
        cursor.execute(query)
        rows = cursor.fetchall()

        workflows = []
        for row in rows:
            workflow_id, name, active, nodes = row
            workflows.append({
                'id': workflow_id,
                'name': name,
                'active': active,
                'nodes': nodes
            })

        cursor.close()
        conn.close()
        return workflows
    except Exception as e:
        print(f"❌ Database query error: {e}")
        if conn:
            conn.close()
        return []

def iter_all_workflows(limit=250):
    """Yield EVERY workflow, following the API cursor.

    L'API n8n plafonne à 250 par page (`limit=500` → 400) et rend un
    `nextCursor`. Un GET unique n'en voit qu'une page : c'est exactement le
    défaut de n8n-workflows#543, où le registre publiait 218 outils au lieu
    de 226 sans aucune erreur. La boucle vivait ici dans la seule
    `find_workflow_by_name` (#386) ; elle est extraite pour que tout appelant
    en bénéficie au lieu de la réécrire.

    Lève RuntimeError sur échec d'API : un appelant ne doit pas pouvoir
    confondre « aucun workflow » et « l'API n'a pas répondu ».
    """
    cursor = None
    while True:
        endpoint = f'/workflows?limit={limit}' + (f'&cursor={cursor}' if cursor else '')
        response = api_request('GET', endpoint)
        if not response or response.status_code != 200:
            raise RuntimeError(
                f"API n8n : {response.status_code if response else 'aucune réponse'}")
        data = response.json()
        for w in data.get('data', []):
            yield w
        cursor = data.get('nextCursor')
        if not cursor:
            return


def list_workflows():
    """List all workflows (tries API first, falls back to DB)"""
    try:
        total = 0
        for w in iter_all_workflows():
            status = '✅' if w['active'] else '❌'
            print(f"{status} {w['id']}: {w['name']}")
            total += 1
        print(f"\n{total} workflows (liste entière, curseur suivi)")
        return
    except RuntimeError as erreur:
        print(f"API unavailable ({erreur}), falling back to PostgreSQL...")

    workflows = list_workflows_from_db()
    if workflows:
        for w in workflows:
            status = '✅' if w['active'] else '❌'
            print(f"{status} {w['id']}: {w['name']}")
    else:
        print("Error: No workflows found")

def get_workflow(workflow_id):
    """Get workflow details"""
    response = api_request('GET', f'/workflows/{workflow_id}')
    if response and response.status_code == 200:
        d = response.json()
        print(f"ID: {d.get('id')}")
        print(f"Name: {d.get('name')}")
        print(f"Active: {d.get('active')}")
        print(f"Nodes: {len(d.get('nodes', []))}")
        return d
    else:
        print(f"Error: {response.status_code if response else 'No response'}")
        if response:
            print(response.text)
        return None

def activate_workflow(workflow_id):
    """Activate a workflow"""
    print(f"Activating workflow {workflow_id}...")

    # Debug: print full request details
    url = f"{N8N_API_URL}/workflows/{workflow_id}/activate"
    print(f"URL: {url}")
    print(f"Headers: X-N8N-API-KEY: {N8N_API_KEY[:30]}...")

    # L'API activate nécessite un body JSON (même vide)
    response = api_request('POST', f'/workflows/{workflow_id}/activate', data={}, debug=True)

    if response is not None:
        print(f"Response status: {response.status_code}")
        print(f"Response body: {response.text}")
        if response.status_code == 400:
            print("⚠️  Status 400 peut indiquer un problème avec le workflow (nodes invalides, etc.)")
    else:
        print("No response received from API")

    # Check if activated
    check = api_request('GET', f'/workflows/{workflow_id}')
    if check and check.status_code == 200:
        d = check.json()
        if d.get('active'):
            print(f"✅ Workflow '{d.get('name')}' is now ACTIVE")
        else:
            print(f"❌ Failed to activate workflow - Status: {d.get('active')}")

def deactivate_workflow(workflow_id):
    """Deactivate a workflow"""
    print(f"Deactivating workflow {workflow_id}...")
    response = api_request('POST', f'/workflows/{workflow_id}/deactivate')

    if response:
        print(f"Response: {response.text}")

def test_webhook(path, data=None):
    """Test a webhook endpoint"""
    url = f"{N8N_WEBHOOK_BASE_URL}/{path}"
    if data is None:
        data = {
            "message": "Test from n8n_api.py",
            "access_token": "test_token",
            "user_id": "user_123"
        }

    print(f"Testing webhook: {url}")
    try:
        response = requests.post(url, headers={'Content-Type': 'application/json'}, json=data)
        print(f"Status: {response.status_code}")
        try:
            print(json.dumps(response.json(), indent=2))
        except:
            print(response.text)
    except Exception as e:
        print(f"Error: {e}")

# Settings acceptés par le schéma d'ÉCRITURE de l'API n8n (PUT/POST).
# L'API GET (export) renvoie des champs en plus (availableInMCP, binaryMode, ...)
# que l'API d'écriture REFUSE : "settings must NOT have additional properties".
# Sans ce filtrage, le PUT échoue en 400 → fallback delete+import → perte du workflow.
VALID_WORKFLOW_SETTINGS = {
    'executionOrder', 'saveManualExecutions', 'saveExecutionProgress',
    'saveDataErrorExecution', 'saveDataSuccessExecution', 'executionTimeout',
    'errorWorkflow', 'timezone', 'callerPolicy', 'callerIds',
}


def _sanitize_settings(workflow_data):
    """Retire les clés de settings non acceptées par l'API d'écriture n8n (in-place)."""
    settings = workflow_data.get('settings')
    if isinstance(settings, dict):
        removed = [k for k in settings if k not in VALID_WORKFLOW_SETTINGS]
        for k in removed:
            settings.pop(k, None)
        if removed:
            print(f"   ⚙️  settings non-API retirés: {', '.join(removed)}")
    return workflow_data


def import_workflow(json_file, debug=False):
    """Import workflow from JSON file"""
    if not os.path.exists(json_file):
        print(f"Error: File not found: {json_file}")
        return None

    with open(json_file) as f:
        workflow_data = json.load(f)

    # Remove properties not accepted by n8n API
    # See docs/n8n/WORKFLOW_BEST_PRACTICES.md for details
    properties_to_remove = [
        'id', 'active', 'versionId', 'createdAt', 'updatedAt',
        'meta', 'tags', 'triggerCount', 'staticData', 'isArchived',
        'activeVersionId', 'versionCounter', 'description', 'pinData',
        'activeVersion', 'shared'  # shared contains read-only project.id
    ]
    for prop in properties_to_remove:
        workflow_data.pop(prop, None)
    _sanitize_settings(workflow_data)

    print(f"Importing workflow: {workflow_data.get('name', 'Unknown')}")
    response = api_request('POST', '/workflows', workflow_data, debug=debug)
    if response and response.status_code in [200, 201]:
        d = response.json()
        print(f"✅ Imported workflow: {d.get('name')} (ID: {d.get('id')})")
        return d.get('id')
    else:
        print(f"❌ Import failed: {response.status_code if response else 'No response'}")
        if response:
            print(f"Response: {response.text}")
        return None

def search_workflows(pattern):
    """Search workflows by name"""
    response = api_request('GET', '/workflows')
    if response and response.status_code == 200:
        data = response.json()
        found = 0
        for w in data.get('data', []):
            if pattern.lower() in w['name'].lower():
                status = '✅' if w['active'] else '❌'
                print(f"{status} {w['id']}: {w['name']}")
                found += 1
        if found == 0:
            print('No workflows found matching pattern')
    else:
        print(f"Error: {response.status_code if response else 'No response'}")

def export_workflow(workflow_id, output_file=None):
    """Export workflow to JSON file or stdout"""
    response = api_request('GET', f'/workflows/{workflow_id}')
    if response and response.status_code == 200:
        data = response.json()
        if output_file:
            with open(output_file, 'w') as f:
                json.dump(data, f, indent=2)
            print(f"✅ Exported workflow to {output_file}")
        else:
            print(json.dumps(data, indent=2))
        return data
    else:
        print(f"Error: {response.status_code if response else 'No response'}")
        if response:
            print(response.text)
        return None

def delete_workflow(workflow_id):
    """Delete a workflow"""
    # First get workflow info
    response = api_request('GET', f'/workflows/{workflow_id}')
    if not response or response.status_code != 200:
        print(f"Error: Workflow {workflow_id} not found")
        return False

    name = response.json().get('name', 'Unknown')

    # Delete the workflow
    response = api_request('DELETE', f'/workflows/{workflow_id}')
    if response and response.status_code in [200, 204]:
        print(f"✅ Deleted workflow: {name} (ID: {workflow_id})")
        return True
    else:
        print(f"❌ Delete failed: {response.text if response else 'No response'}")
        return False

def update_workflow(workflow_id, json_file, activate_after=True):
    """
    Update workflow from JSON file (preserves workflow ID and webhook registration).

    This is the PREFERRED method for updating workflows as it:
    - Preserves the workflow ID
    - Keeps webhook registrations intact (no "Active version not found" errors)
    - No need to restart n8n server

    Args:
        workflow_id: ID of the workflow to update
        json_file: Path to the JSON file with new workflow definition
        activate_after: If True, reactivate the workflow after update

    Returns:
        The new workflow ID (same as input) or None if failed
    """
    if not os.path.exists(json_file):
        print(f"Error: File not found: {json_file}")
        return None

    with open(json_file) as f:
        workflow_data = json.load(f)

    # ── azy.daily#646 — NE PAS RÉACTIVER CE QUE LE FICHIER DIT INACTIF ──────────
    #
    # `activate_after` valait True inconditionnellement, et `batch_reimport` le passe
    # toujours à True. Un réimport tentait donc d'activer un workflow même quand son
    # fichier le déclare inactif — et l'échec d'activation est NORMAL dans ce cas.
    #
    # Vécu le 2026-11-10 sur `Torah Translation Orchestrator` : son fichier porte
    # `active: true` et le webhook `POST /webhook/torah-translate-batch`, mais ce chemin
    # a été RÉATTRIBUÉ à `Torah Batch Dispatcher` (PR #409), qui est actif. n8n refuse —
    # à juste titre — d'activer un second workflow sur la même paire (méthode, chemin).
    # Le réimport semblait donc échouer alors qu'il faisait exactement ce qu'il devait.
    #
    # ⚠️ LE DÉFAUT PAR DÉFAUT EST `True`, ET C'EST VITAL. 13 fichiers du dépôt n'ont
    # AUCUNE clé `active` — dont `Torah Batch Dispatcher`, qui est actif en production.
    # Mettre False par défaut les désactiverait au prochain réimport. On n'honore donc
    # qu'un `active: false` EXPLICITE. Mesuré : 3 fichiers seulement, les trois
    # `BETA - *`, et aucun n'est actif sur l'instance.
    if workflow_data.get('active') is False and activate_after:
        print("   ⏸️  le fichier déclare `active: false` — pas de réactivation")
        activate_after = False

    # Remove properties that shouldn't be in PUT request
    # NOTE: 'active' is READ-ONLY on PUT - must use /activate endpoint instead
    properties_to_remove = [
        'id', 'active', 'versionId', 'createdAt', 'updatedAt',
        'meta', 'tags', 'triggerCount', 'staticData', 'isArchived',
        'activeVersionId', 'versionCounter', 'description', 'pinData',
        'activeVersion', 'shared'
    ]
    for prop in properties_to_remove:
        workflow_data.pop(prop, None)
    _sanitize_settings(workflow_data)

    response = api_request('PUT', f'/workflows/{workflow_id}', workflow_data, debug=True)

    # n8n API returns 200 for successful updates
    if response and response.status_code in [200, 201]:
        try:
            d = response.json()
            print(f"✅ Updated workflow: {d.get('name')} (ID: {d.get('id')})")
        except Exception as e:
            print(f"✅ Updated workflow (response parse warning: {e})")
            d = {'id': workflow_id}

        # Reactivate to ensure webhook is properly registered
        if activate_after:
            print(f"   Reactivating to ensure webhook registration...")
            # Deactivate first
            api_request('POST', f'/workflows/{workflow_id}/deactivate', data={})
            # Then activate
            act_response = api_request('POST', f'/workflows/{workflow_id}/activate', data={})
            if act_response and act_response.status_code == 200:
                print(f"   ✅ Webhook re-registered successfully")
            else:
                print(f"   ⚠️  Reactivation may have failed: {act_response.text if act_response else 'No response'}")

        return d.get('id', workflow_id)
    else:
        if response is not None:
            print(f"❌ Update failed (HTTP {response.status_code}): {response.text[:500] if response.text else 'Empty body'}")
        else:
            print(f"❌ Update failed: No response from server")
        return None

def find_workflow_by_name(name):
    """Find workflow ID by exact name, preferring the ACTIVE copy.

    Paginates through ALL workflows: the API returns max 100 per page.
    A single GET only sees the first page — with 300+ workflows in the
    shared DB, that silently missed existing workflows and batch-reimport
    created duplicates (webhook 409 conflicts).

    ⚠️ POURQUOI « LE PREMIER HOMONYME » ÉTAIT DANGEREUX (azy.daily#645, 2026-11-09)
    `MCP - Gmail Server (All-in-One)` existe en 10 exemplaires, et le premier rendu
    par l'API — `8cGBUYcClPGznpXk` — est INACTIF ; celui qui sert est
    `Jz4ji4p0QStwstN0`. Un essai à blanc l'a montré : le réimport annonçait
    « Would UPDATE 8cGBUYcClPGznpXk » PUIS « Would activate workflow ». Il aurait
    donc écrit dans un exemplaire mort et l'aurait activé, mettant DEUX workflows
    actifs sur le chemin `mcp-gmail`. La correction partait dans le vide, et le
    chemin en service risquait le conflit.

    On rend donc l'exemplaire ACTIF quand il est unique, et on refuse de deviner
    sinon — un `None` fait échouer proprement le réimport plutôt que d'écrire au
    hasard. Mesuré sur les 269 fichiers du dépôt : seuls 2 noms portent des
    homonymes (`MCP - Gmail Server (All-in-One)`, `MCP - Mathpix`) et tous deux
    ont exactement un actif, donc ce choix ne casse aucun réimport existant.
    """
    # ⚠️⚠️ ON NE RATTRAPE PLUS L'ÉCHEC D'API — TROIS ÉTATS, PAS DEUX.
    #
    # Une recherche peut rendre « trouvé », « absent », ou « indéterminé ». Les
    # deux premiers sont des faits ; le troisième est une ignorance, et seule
    # l'ignorance interdit d'agir. Un `None` les mélangeait, et l'appelant lisait
    # l'ignorance comme un fait.
    #
    # Vécu le 2026-11-30 sur un réimport de `RAG - Ingest (RFC-099)` : une panne
    # réseau de quelques secondes s'est muée en « No existing workflow found »,
    # puis en chemin DESTRUCTIF — désactivation, puis création avec un nouvel
    # identifiant. Le workflow a survécu PAR CHANCE, l'import ayant échoué juste
    # après la désactivation. Si n8n était revenu entre les deux, on aurait eu un
    # workflow désactivé, ou un doublon avec un conflit de webhook.
    #
    # Le garde-fou existait déjà un étage plus bas, et ce `except` l'annulait.
    # `iter_all_workflows` le dit dans son propre docstring :
    #   « un appelant ne doit pas pouvoir confondre « aucun workflow » et
    #     « l'API n'a pas répondu » ».
    #
    # Les appelants DOIVENT donc rattraper `RuntimeError` et s'arrêter sans écrire.
    homonymes = [w for w in iter_all_workflows(limit=250) if w['name'] == name]

    if not homonymes:
        return None

    # ── azy.daily#646 — NE JAMAIS ÉCRIRE DANS UN WORKFLOW ARCHIVÉ ───────────────
    #
    # Archiver dans l'UI n8n est le geste par lequel on RETIRE un workflow du service
    # sans le détruire. Y écrire ensuite est forcément une erreur : soit on ressuscite
    # ce qu'on vient de ranger, soit on corrige quelque chose qui ne sert plus.
    #
    # Vécu le 2026-11-10 : Franck archive `Torah Translation Orchestrator` (inactif
    # depuis le 22/07, son chemin ayant été réattribué à `Torah Batch Dispatcher` par
    # la PR #409), et cette fonction le retourne encore — donc un réimport de la liste
    # qui le contient aurait écrit dedans sans rien signaler.
    #
    # ⚠️ Le cas n'est pas théorique au-delà de celui-là : 12 workflows sont archivés
    # sur llm, dont plusieurs copies de `MCP - Gmail Server (All-in-One)`. Si sa copie
    # active n'avait pas existé, la sélection par homonyme aurait pu viser une archive.
    # C'est la même famille de défaut que « le premier homonyme », un cran plus loin.
    vivants = [w for w in homonymes if not w.get('isArchived')]
    archives = [w for w in homonymes if w.get('isArchived')]
    if archives and not vivants:
        print(f"   ❌ {name!r} n'existe plus qu'ARCHIVÉ sur l'instance "
              f"({', '.join(w['id'] for w in archives)}).")
        print("      Refus d'écrire dans une archive. Deux issues :")
        print("      • retirer le fichier du dépôt et de sa liste de réimport ;")
        print("      • ou le désarchiver dans l'UI n8n si c'est une erreur.")
        return None
    if archives:
        print(f"   ⚠️  {len(archives)} exemplaire(s) archivé(s) de {name!r} ignoré(s) : "
              f"{', '.join(w['id'] for w in archives)}")
    homonymes = vivants

    if len(homonymes) == 1:
        return homonymes[0]

    actifs = [w for w in homonymes if w.get('active')]
    if len(actifs) == 1:
        ignores = [w['id'] for w in homonymes if w['id'] != actifs[0]['id']]
        print(f"   ⚠️  {len(homonymes)} exemplaires portent le nom {name!r}.")
        print(f"      Mise à jour de l'ACTIF : {actifs[0]['id']}")
        print(f"      Exemplaires inactifs ignorés : {', '.join(ignores)}")
        return actifs[0]

    quoi = "aucun n'est actif" if not actifs else f"{len(actifs)} sont actifs"
    print(f"   ❌ {len(homonymes)} exemplaires portent le nom {name!r} et {quoi} :")
    for w in homonymes:
        print(f"      {w['id']}  actif={w.get('active')}")
    print("      Refus de deviner. Viser un exemplaire précis :")
    print(f"      python3 scripts/n8n/n8n_api.py update <id> workflows/<fichier>.json")
    return None


def get_db_connection():
    """Get PostgreSQL connection to n8n database"""
    if not PSYCOPG2_AVAILABLE:
        print("❌ psycopg2 not installed. Run: pip install psycopg2-binary")
        return None
    try:
        conn = psycopg2.connect(**DB_CONFIG)
        return conn
    except Exception as e:
        print(f"❌ Database connection error: {e}")
        return None


def find_workflows_by_webhook_path(webhook_path):
    """
    Find workflows by webhook path using PostgreSQL database.

    Searches the n8n database for workflows containing webhook nodes
    with the specified path.

    Args:
        webhook_path: The webhook path to search for (e.g., "server-sync")

    Returns:
        List of workflow dicts with id, name, active status, and webhook info
    """
    conn = get_db_connection()
    if not conn:
        return []

    try:
        cursor = conn.cursor()

        # Query to find workflows with matching webhook path in nodes JSON
        # Searches for webhook nodes where parameters.path matches
        # Note: n8n uses json type (not jsonb), so we use json_array_elements
        query = """
            SELECT
                id,
                name,
                active,
                nodes
            FROM workflow_entity
            WHERE EXISTS (
                SELECT 1 FROM json_array_elements(nodes) AS node
                WHERE node->>'type' LIKE '%%webhook%%'
                AND (
                    node->'parameters'->>'path' = %s
                    OR node->>'webhookId' = %s
                )
            )
            ORDER BY "updatedAt" DESC
        """

        cursor.execute(query, (webhook_path, webhook_path))
        rows = cursor.fetchall()

        results = []
        for row in rows:
            workflow_id, name, active, nodes = row

            # Extract webhook info from nodes
            webhook_info = []
            if nodes:
                for node in nodes:
                    if 'webhook' in node.get('type', '').lower():
                        params = node.get('parameters', {})
                        webhook_info.append({
                            'node_name': node.get('name'),
                            'path': params.get('path'),
                            'webhookId': node.get('webhookId'),
                            'httpMethod': params.get('httpMethod', 'GET')
                        })

            results.append({
                'id': workflow_id,
                'name': name,
                'active': active,
                'webhooks': webhook_info
            })

        cursor.close()
        conn.close()

        return results

    except Exception as e:
        print(f"❌ Database query error: {e}")
        if conn:
            conn.close()
        return []


def list_workflows_by_webhook_path(webhook_path):
    """List workflows matching a webhook path"""
    workflows = find_workflows_by_webhook_path(webhook_path)

    if not workflows:
        print(f"No workflows found with webhook path: {webhook_path}")
        return

    print(f"\nFound {len(workflows)} workflow(s) with webhook path '{webhook_path}':\n")
    for w in workflows:
        status = '✅' if w['active'] else '❌'
        print(f"{status} {w['id']}: {w['name']}")
        for wh in w.get('webhooks', []):
            print(f"   └─ {wh.get('httpMethod', 'GET')} /{wh.get('path')} (webhookId: {wh.get('webhookId')})")

def infer_description_from_name(name, method="POST"):
    """Infer a description from workflow name when no documentation available"""
    name_clean = name.replace('_', ' ').replace('-', ' ')
    name_lower = name.lower()

    # Pattern matching for common operations
    if 'debit' in name_lower:
        return "Débite des crédits du compte utilisateur"
    elif 'credit' in name_lower and 'get' not in name_lower:
        return "Crédite le compte utilisateur"
    elif 'billing' in name_lower and 'portal' in name_lower:
        return "Accès au portail de facturation"
    elif 'billing' in name_lower:
        return "Gestion de la facturation"
    elif 'subscriber' in name_lower or 'subscription' in name_lower:
        return "Récupère les informations d'abonnement"
    elif 'transaction' in name_lower:
        return "Récupère l'historique des transactions"
    elif 'balance' in name_lower:
        return "Récupère le solde du compte"
    elif 'plans' in name_lower or 'pricing' in name_lower:
        return "Liste les offres et tarifs disponibles"
    elif 'get' in name_lower:
        entity = name_clean.split('Get')[-1].strip() if 'Get' in name_clean else name_clean
        entity = entity.lower().replace('discord', '').replace('mcp', '').strip()
        return f"Récupère les informations : {entity}" if entity else "Récupère des données"
    elif 'create' in name_lower:
        entity = name_clean.split('Create')[-1].strip() if 'Create' in name_clean else name_clean
        entity = entity.lower().replace('discord', '').replace('mcp', '').strip()
        return f"Crée un(e) {entity}" if entity else "Crée une ressource"
    elif 'update' in name_lower:
        entity = name_clean.split('Update')[-1].strip() if 'Update' in name_clean else name_clean
        entity = entity.lower().replace('discord', '').replace('mcp', '').strip()
        return f"Met à jour {entity}" if entity else "Met à jour une ressource"
    elif 'delete' in name_lower:
        entity = name_clean.split('Delete')[-1].strip() if 'Delete' in name_clean else name_clean
        entity = entity.lower().replace('discord', '').replace('mcp', '').strip()
        return f"Supprime {entity}" if entity else "Supprime une ressource"
    elif 'list' in name_lower:
        entity = name_clean.split('List')[-1].strip() if 'List' in name_clean else name_clean
        entity = entity.lower().replace('discord', '').replace('mcp', '').strip()
        return f"Liste {entity}" if entity else "Liste des ressources"
    elif 'resolve' in name_lower:
        return "Résolution et routage de requête"
    elif 'sync' in name_lower:
        return "Synchronisation de données"
    elif 'verify' in name_lower or 'validate' in name_lower:
        return "Vérification et validation"
    elif 'notification' in name_lower or 'notify' in name_lower:
        return "Envoi de notifications"
    elif 'search' in name_lower:
        return "Recherche d'informations"
    elif 'analyze' in name_lower or 'analysis' in name_lower:
        return "Analyse de données"
    elif 'generate' in name_lower:
        return "Génération de contenu"
    elif 'transcribe' in name_lower or 'transcript' in name_lower:
        return "Transcription audio/vidéo"
    elif 'translate' in name_lower:
        return "Traduction de texte"
    elif 'extract' in name_lower:
        return "Extraction de données"
    elif 'process' in name_lower:
        return "Traitement de données"
    elif 'registry' in name_lower:
        return "Liste des webhooks disponibles avec métadonnées"
    else:
        # Fallback: use the workflow name as-is
        return f"Workflow: {name_clean}"

def categorize_webhook(name, path, sticky_content=""):
    """Categorize a webhook based on its name and content"""
    name_lower = name.lower()
    path_lower = path.lower() if path else ""

    # Priority categories based on name patterns
    if 'torah' in name_lower or 'torah' in path_lower:
        return None  # Excluded
    elif 'mcp' in name_lower or 'mcp' in path_lower:
        return 'MCP Tools'
    elif 'claude' in name_lower:
        return 'Claude / LLM'
    elif 'discord' in name_lower:
        return 'Discord'
    elif 'guild' in name_lower:
        return 'Discord'
    elif 'youtube' in name_lower or 'yt' in name_lower:
        return 'YouTube'
    elif 'gmail' in name_lower or 'email' in name_lower or 'mail' in name_lower:
        return 'Email / Gmail'
    elif 'drive' in name_lower or 'google' in name_lower:
        return 'Google Drive / Docs'
    elif 'calendar' in name_lower:
        return 'Calendar'
    elif 'notion' in name_lower:
        return 'Notion'
    elif 'airtable' in name_lower or 'baserow' in name_lower:
        return 'Database'
    elif 'pdf' in name_lower or 'document' in name_lower:
        return 'Document Processing'
    elif 'image' in name_lower or 'video' in name_lower or 'audio' in name_lower:
        return 'Media Processing'
    elif 'telegram' in name_lower or 'whatsapp' in name_lower:
        return 'Messaging'
    elif 'webhook' in name_lower or 'test' in name_lower:
        return 'Testing / Utilities'
    else:
        return 'Other'

def export_webhooks_registry(output_file='docs/webhooks-registry.json', format_type='detailed'):
    """
    Export all active webhooks to a JSON registry file.

    Args:
        output_file: Path to output JSON file
        format_type: 'detailed' (full docs) or 'simple' (path + title only)
    """
    print("Exporting webhooks registry from PostgreSQL...")

    workflows = list_workflows_from_db()
    if not workflows:
        print("❌ No workflows found in database")
        return False

    print(f"Found {len(workflows)} total workflows")

    # Extract webhooks from active workflows
    registry = {}
    excluded_count = 0

    for w in workflows:
        if not w['active']:
            continue

        name = w['name']

        # Skip Torah workflows
        if 'torah' in name.lower():
            excluded_count += 1
            continue

        # Find webhook nodes
        nodes = w.get('nodes', [])
        if not nodes:
            continue

        for node in nodes:
            if 'webhook' not in node.get('type', '').lower():
                continue

            params = node.get('parameters', {})
            webhook_path = params.get('path') or node.get('webhookId')

            if not webhook_path:
                continue

            # Extract sticky note documentation
            sticky_node = next((n for n in nodes if n.get('type') == 'n8n-nodes-base.stickyNote'), None)
            sticky_content = sticky_node.get('parameters', {}).get('content', '') if sticky_node else ''

            # Extract rich metadata from sticky note
            import re

            description = ""
            input_schema = None
            endpoint_line = ""

            if sticky_content:
                # Extract endpoint line
                endpoint_match = re.search(r'\*\*Endpoint:\*\*\s*([^\n]+)', sticky_content, re.IGNORECASE)
                if endpoint_match:
                    endpoint_line = endpoint_match.group(1).strip()

                # Extract description (multi-line, jusqu'au prochain ##)
                desc_match = re.search(r'\*\*Description[:\s]*\*\*\s*\n?([^\n#]+(?:\n[^\n#]+)*)', sticky_content, re.IGNORECASE | re.MULTILINE)
                if desc_match:
                    description = desc_match.group(1).strip()
                    # Clean up extra whitespace
                    description = ' '.join(description.split())

                # Extract InputSchema
                schema_match = re.search(r'\*\*InputSchema:\*\*\s*```json\s*({[\s\S]*?})\s*```', sticky_content, re.IGNORECASE)
                if schema_match:
                    try:
                        input_schema = json.loads(schema_match.group(1))
                    except:
                        pass

            # Build better description
            if description and description != name and description != endpoint_line:
                # Keep extracted description (it's meaningful)
                pass
            elif input_schema and 'properties' in input_schema:
                # Generate description from InputSchema properties
                props = input_schema.get('properties', {})
                if props:
                    props_desc = ', '.join(list(props.keys())[:5])  # First 5 params
                    description = f"Paramètres: {props_desc}"
                else:
                    # Infer from name
                    description = infer_description_from_name(name, params.get('httpMethod', 'POST'))
            else:
                # Infer from name as fallback
                description = infer_description_from_name(name, params.get('httpMethod', 'POST'))

            # Add required parameters info if available (but not if already in description)
            if input_schema and 'required' in input_schema and input_schema['required']:
                required_params = ', '.join(input_schema['required'][:5])  # Max 5
                if 'Requis:' not in description:
                    description = f"{description} | Requis: {required_params}"

            # Categorize
            category = categorize_webhook(name, webhook_path, sticky_content)
            if category is None:  # Excluded
                excluded_count += 1
                continue

            webhook_entry = {
                'name': name,
                'path': webhook_path,
                'full_url': f"{N8N_WEBHOOK_BASE_URL}/{webhook_path}",
                'method': params.get('httpMethod', 'POST'),
                'category': category,
                'description': description,
                'workflow_id': w['id']
            }

            # Add InputSchema if available
            if input_schema:
                webhook_entry['input_schema'] = input_schema

            # Add detailed documentation if requested
            if format_type == 'detailed' and sticky_content:
                webhook_entry['documentation'] = sticky_content

            # Use path as key to avoid duplicates
            registry[webhook_path] = webhook_entry

    # Organize by category
    categorized = {}
    for path, entry in registry.items():
        cat = entry['category']
        if cat not in categorized:
            categorized[cat] = []
        categorized[cat].append(entry)

    # Sort categories and webhooks within categories
    sorted_registry = {}
    for cat in sorted(categorized.keys()):
        sorted_registry[cat] = sorted(categorized[cat], key=lambda x: x['name'])

    # Build final output
    output = {
        'version': '1.0',
        'generated_at': datetime.now().isoformat(),
        'total_webhooks': len(registry),
        'excluded_torah': excluded_count,
        'categories': sorted_registry
    }

    # Write to file
    output_path = Path(output_file)
    output_path.parent.mkdir(parents=True, exist_ok=True)

    with open(output_path, 'w', encoding='utf-8') as f:
        json.dump(output, f, indent=2, ensure_ascii=False)

    print(f"\n✅ Exported {len(registry)} webhooks to {output_file}")
    print(f"   Excluded {excluded_count} Torah workflows")
    print(f"   Categories: {len(sorted_registry)}")
    for cat, webhooks in sorted_registry.items():
        print(f"      - {cat}: {len(webhooks)} webhooks")

    return True

def batch_reimport(list_file, workflows_dir=None, dry_run=False, delete_old=True, log_file=None):
    """
    Batch reimport workflows from a list file.

    List file format (one per line):
      GUILD_-_Server_Sync
      GUILD_-_Student_Verify
      # Comments are ignored

    For each workflow:
      1. Find existing workflow by name
      2. Deactivate it
      3. Delete it (if --delete flag)
      4. Import new version from JSON file
      5. Activate it

    Args:
        list_file: Path to file containing workflow names (one per line)
        workflows_dir: Directory containing workflow JSON files
        dry_run: If True, don't actually make changes
        delete_old: If True, delete existing workflows before import
        log_file: Path to log file (auto-generated if None)
    """
    from datetime import datetime

    if workflows_dir is None:
        workflows_dir = Path(__file__).parent.parent.parent / "workflows"
    else:
        workflows_dir = Path(workflows_dir)

    if not os.path.exists(list_file):
        print(f"Error: List file not found: {list_file}")
        return

    # Setup logging
    if log_file is None:
        log_dir = Path(__file__).parent / "logs"
        log_dir.mkdir(exist_ok=True)
        timestamp = datetime.now().strftime("%Y%m%d_%H%M%S")
        log_file = log_dir / f"batch_reimport_{timestamp}.log"

    log_messages = []
    def log(msg):
        print(msg)
        log_messages.append(f"{datetime.now().isoformat()} | {msg}")

    # Read workflow names from list file
    workflow_names = []
    with open(list_file) as f:
        for line in f:
            line = line.strip()
            if line and not line.startswith('#'):
                workflow_names.append(line)

    log(f"=" * 60)
    log(f"BATCH REIMPORT STARTED")
    log(f"=" * 60)
    log(f"List file: {list_file}")
    log(f"Workflows directory: {workflows_dir}")
    log(f"Found {len(workflow_names)} workflows to reimport")
    log(f"Dry run: {dry_run}")
    log(f"Delete old: {delete_old}")
    log(f"Log file: {log_file}")
    log("")

    results = {
        'success': [],
        'failed': [],
        'skipped': []
    }

    for name in workflow_names:
        log(f"\n{'='*60}")
        log(f"Processing: {name}")
        log(f"{'='*60}")

        # Find JSON file
        json_file = workflows_dir / f"{name}.json"
        if not json_file.exists():
            log(f"  ⚠️  JSON file not found: {json_file}")
            results['skipped'].append((name, "JSON file not found"))
            continue

        # Find existing workflow by reading name from JSON
        with open(json_file) as f:
            json_data = json.load(f)
            workflow_name = json_data.get('name', name)

        # ⚠️ Une API muette n'est PAS un workflow absent : on s'arrête sans
        # écrire. Continuer la boucle serait vain — les workflows suivants
        # échoueraient de la même façon — et dangereux, puisque « absent »
        # déclenche la création.
        try:
            existing = find_workflow_by_name(workflow_name)
        except RuntimeError as e:
            log(f"  ❌ Recherche INDÉTERMINÉE pour '{workflow_name}' — {e}")
            log("     L'API n8n n'a pas répondu. On ne peut pas distinguer "
                "« absent » de « injoignable ».")
            log("     ARRÊT sans aucune écriture. Relancer quand l'API répond.")
            results['failed'].append((name, f"API indéterminée — {e}"))
            break

        # Anti-duplicate guard: reimport means REPLACE an existing workflow.
        # If the name lookup finds nothing, importing anyway would create a
        # duplicate whose webhook paths conflict (409) with the real one.
        if not existing:
            log(f"  ❌ No existing workflow named '{workflow_name}' — refusing to create "
                f"(use import-workflow for a genuinely new workflow)")
            results['skipped'].append((name, "not found — refused to create"))
            continue

        if dry_run:
            log(f"  [DRY RUN] Would deactivate: {existing['name']} (ID: {existing['id']})")
            if delete_old:
                log(f"  [DRY RUN] Would delete: {existing['id']}")
            log(f"  [DRY RUN] Would import: {json_file}")
            log(f"  [DRY RUN] Would activate new workflow")
            results['success'].append((name, "DRY RUN"))
            continue

        try:
            # Step 1: Deactivate existing workflow
            log(f"  1. Found existing: {existing['name']} (ID: {existing['id']}, active: {existing.get('active')})")
            if existing.get('active'):
                log(f"     Deactivating...")
                api_request('POST', f"/workflows/{existing['id']}/deactivate")

            # Step 2: Delete existing workflow (if --delete flag)
            if delete_old:
                log(f"  2. Deleting: {existing['id']}")
                resp = api_request('DELETE', f"/workflows/{existing['id']}")
                if resp and resp.status_code in [200, 204]:
                    log(f"     Deleted successfully")
                else:
                    log(f"     Delete failed: {resp.text if resp else 'No response'}")
            else:
                log(f"  2. Skipping delete (--no-delete flag)")

            # Step 3: Import new workflow
            log(f"  3. Importing: {json_file.name}")
            new_id = import_workflow(str(json_file), debug=False)

            if not new_id:
                log(f"  ❌ Import failed")
                results['failed'].append((name, "Import failed"))
                continue

            # Step 4: Activate new workflow
            log(f"  4. Activating: {new_id}")
            response = api_request('POST', f'/workflows/{new_id}/activate', data={})

            if response and response.status_code == 200:
                log(f"  ✅ Successfully reimported and activated: {name} -> {new_id}")
                results['success'].append((name, new_id))
            else:
                error_msg = response.text if response else 'No response'
                log(f"  ⚠️  Imported but activation failed: {error_msg}")
                results['success'].append((name, f"{new_id} (inactive)"))

        except Exception as e:
            log(f"  ❌ Error: {e}")
            results['failed'].append((name, str(e)))

    # Print summary
    log(f"\n{'='*60}")
    log("SUMMARY")
    log(f"{'='*60}")
    log(f"✅ Success: {len(results['success'])}")
    for name, info in results['success']:
        log(f"   - {name}: {info}")

    if results['failed']:
        log(f"\n❌ Failed: {len(results['failed'])}")
        for name, error in results['failed']:
            log(f"   - {name}: {error}")

    if results['skipped']:
        log(f"\n⚠️  Skipped: {len(results['skipped'])}")
        for name, reason in results['skipped']:
            log(f"   - {name}: {reason}")

    # Write log file
    with open(log_file, 'w') as f:
        f.write('\n'.join(log_messages))
    print(f"\n📝 Log saved to: {log_file}")

def batch_reimport_single(workflow_name, workflows_dir=None, dry_run=False, delete_old=True, use_webhook_path=False, force_new=False):
    """
    Reimport a single workflow by name or webhook path.

    IMPORTANT: By default, this function uses PUT (update in place) when a workflow
    with the same name exists. This preserves the workflow ID and avoids
    "Active version not found" webhook errors. Use --force-new to use the old
    delete + import behavior.

    Args:
        workflow_name: Name of the workflow file (e.g., GUILD_-_Server_Sync)
        workflows_dir: Directory containing workflow JSON files
        dry_run: If True, don't actually make changes
        delete_old: If True, delete duplicate workflows after update (keeps primary)
        use_webhook_path: If True, search by webhook path instead of workflow name
        force_new: If True, use delete + import instead of update (old behavior)
    """
    from datetime import datetime

    if workflows_dir is None:
        workflows_dir = Path(__file__).parent.parent.parent / "workflows"
    else:
        workflows_dir = Path(workflows_dir)

    # Find JSON file
    json_file = workflows_dir / f"{workflow_name}.json"
    if not json_file.exists():
        print(f"❌ JSON file not found: {json_file}")
        return False

    # Read workflow data from JSON
    with open(json_file) as f:
        json_data = json.load(f)
        display_name = json_data.get('name', workflow_name)

    # Extract webhook path from the workflow JSON
    webhook_path = None
    for node in json_data.get('nodes', []):
        if 'webhook' in node.get('type', '').lower():
            webhook_path = node.get('parameters', {}).get('path')
            if not webhook_path:
                webhook_path = node.get('webhookId')
            if webhook_path:
                break

    print(f"{'='*60}")
    print(f"Reimporting: {display_name}")
    print(f"{'='*60}")
    print(f"File: {json_file}")
    print(f"Webhook path: {webhook_path or 'N/A'}")
    print(f"Dry run: {dry_run}")
    print(f"Mode: {'DELETE + IMPORT (force-new)' if force_new else 'UPDATE IN PLACE (recommended)'}")
    print("")

    # Find existing workflows - prefer webhook path search if available
    existing_workflows = []

    if webhook_path and PSYCOPG2_AVAILABLE:
        print(f"🔍 Searching for existing workflows by webhook path: {webhook_path}")
        existing_workflows = find_workflows_by_webhook_path(webhook_path)
        if existing_workflows:
            print(f"   Found {len(existing_workflows)} workflow(s) via webhook path search")
            for w in existing_workflows:
                status = '✅' if w['active'] else '❌'
                print(f"   {status} {w['id']}: {w['name']}")
        else:
            print(f"   No workflows found with webhook path: {webhook_path}")
    else:
        # Fallback to name search
        print(f"🔍 Searching for existing workflow by name: {display_name}")
        # ⚠️ Même règle : une API muette interdit d'agir. C'est ICI que le défaut
        # du 2026-11-30 s'est manifesté — « No existing workflow found » suivi de
        # « Using DELETE + IMPORT mode », sur un workflow qui existait.
        try:
            existing = find_workflow_by_name(display_name)
        except RuntimeError as e:
            print(f"   ❌ Recherche INDÉTERMINÉE — {e}")
            print("      L'API n8n n'a pas répondu. On ne peut pas distinguer "
                  "« absent » de « injoignable »,")
            print("      et « absent » déclencherait une création destructive.")
            print("      ARRÊT sans aucune écriture. Relancer quand l'API répond.")
            return False
        if existing:
            existing_workflows = [{
                'id': existing['id'],
                'name': existing['name'],
                'active': existing.get('active', False)
            }]
            print(f"   Found: {existing['id']}: {existing['name']}")
        else:
            print(f"   No existing workflow found")

    # GARDE-FOU : ne traiter comme primaire/doublon QUE les workflows de MÊME NOM.
    # Un match par webhook path OU webhookId sur un workflow d'AUTRE nom est un faux
    # positif (collision de webhookId) — il ne doit jamais être écrasé ni supprimé.
    if existing_workflows:
        same_name = [w for w in existing_workflows if w['name'] == display_name]
        others = [w for w in existing_workflows if w['name'] != display_name]
        if others:
            print("   ⚠️  Ignoré (nom différent, collision webhookId — NON touché) : "
                  + ", ".join(f"{w['name']} ({w['id']})" for w in others))
        existing_workflows = same_name

    if dry_run:
        if existing_workflows and not force_new:
            print(f"[DRY RUN] Would UPDATE workflow: {existing_workflows[0]['id']} (preserves ID, no webhook issues)")
        else:
            for w in existing_workflows:
                print(f"[DRY RUN] Would deactivate: {w['name']} (ID: {w['id']})")
            print(f"[DRY RUN] Would import: {json_file.name}")
        # ⚠️ LE DRY-RUN DOIT PRÉDIRE LE VRAI, SINON IL NE SERT À RIEN.
        # Il annonçait « Would activate workflow » inconditionnellement, alors que
        # `update_workflow` n'active plus un workflow dont le fichier porte
        # `active: false` (#646). Franck a lu « Would activate » sur
        # `Torah Translation Orchestrator`, puis constaté qu'il restait inactif : le
        # réimport avait raison, c'est l'ESSAI À BLANC qui mentait. Un dry-run qui
        # annonce autre chose que ce qui va se passer est pire qu'absent — on cesse de
        # le croire, ou on croit un défaut qui n'existe pas.
        try:
            with open(json_file) as _f:
                _inactif = json.load(_f).get('active') is False
        except Exception:
            _inactif = False
        if _inactif:
            print(f"[DRY RUN] Would NOT activate — le fichier déclare `active: false`")
        else:
            print(f"[DRY RUN] Would activate workflow")
        if delete_old and len(existing_workflows) > 1:
            print(f"[DRY RUN] Would prompt to delete {len(existing_workflows) - 1} duplicate workflow(s)")
        return True

    try:
        # ========================================
        # PREFERRED: Update in place (preserves ID)
        # ========================================
        if existing_workflows and not force_new:
            primary_workflow = existing_workflows[0]
            print(f"\n1. Using UPDATE IN PLACE (preserves workflow ID, avoids webhook issues)")
            print(f"   Target: {primary_workflow['id']} ({primary_workflow['name']})")

            # Deactivate first
            if primary_workflow.get('active'):
                print(f"   Deactivating for update...")
                api_request('POST', f"/workflows/{primary_workflow['id']}/deactivate", data={})

            # Update the workflow
            print(f"\n2. Updating workflow with new definition...")
            new_id = update_workflow(primary_workflow['id'], str(json_file), activate_after=True)

            if not new_id:
                print(f"❌ Update failed, falling back to import...")
                # Fall through to import logic
            else:
                # Success! Handle duplicates if any
                if delete_old and len(existing_workflows) > 1:
                    duplicates = existing_workflows[1:]
                    print(f"\n3. Found {len(duplicates)} duplicate workflow(s) to clean up")
                    for w in duplicates:
                        print(f"   Deactivating and deleting: {w['id']} ({w['name']})")
                        api_request('POST', f"/workflows/{w['id']}/deactivate", data={})
                        resp = api_request('DELETE', f"/workflows/{w['id']}")
                        if resp and resp.status_code in [200, 204]:
                            print(f"   ✅ Deleted duplicate: {w['id']}")
                        else:
                            print(f"   ⚠️  Delete failed: {resp.text if resp else 'No response'}")

                print(f"\n{'='*60}")
                print(f"✅ Successfully updated: {display_name}")
                print(f"   Workflow ID: {new_id} (preserved)")
                print(f"   Webhook should work immediately (no restart needed)")
                print(f"{'='*60}")
                return True

        # ========================================
        # FALLBACK: Delete + Import (creates new ID)
        # ========================================
        print(f"\n1. Using DELETE + IMPORT mode (creates new workflow ID)")

        # Deactivate ALL existing workflows
        print(f"   Deactivating existing workflows...")
        for w in existing_workflows:
            if w.get('active'):
                print(f"   Deactivating: {w['id']} ({w['name']})")
                api_request('POST', f"/workflows/{w['id']}/deactivate", data={})
            else:
                print(f"   Already inactive: {w['id']} ({w['name']})")

        # Delete existing if delete_old is True
        if delete_old and existing_workflows:
            print(f"\n   Deleting existing workflows...")
            for w in existing_workflows:
                resp = api_request('DELETE', f"/workflows/{w['id']}")
                if resp and resp.status_code in [200, 204]:
                    print(f"   ✅ Deleted: {w['id']} ({w['name']})")
                else:
                    print(f"   ⚠️  Delete failed: {resp.text if resp else 'No response'}")

        # Import new workflow
        print(f"\n2. Importing: {json_file.name}")
        new_id = import_workflow(str(json_file), debug=False)

        if not new_id:
            print(f"❌ Import failed")
            return False

        # Activate new workflow
        print(f"\n3. Activating: {new_id}")
        response = api_request('POST', f'/workflows/{new_id}/activate', data={})

        if response and response.status_code == 200:
            print(f"   ✅ Workflow {new_id} is now ACTIVE")
        else:
            error_msg = response.text if response else 'No response'
            print(f"   ⚠️  Activation failed: {error_msg}")

        print(f"\n{'='*60}")
        print(f"✅ Successfully reimported: {display_name}")
        print(f"   New workflow ID: {new_id}")
        print(f"   ⚠️  NOTE: If webhook shows 'Active version not found',")
        print(f"      restart n8n or wait a few seconds for cache to refresh.")
        print(f"{'='*60}")
        return True

    except Exception as e:
        print(f"❌ Error: {e}")
        import traceback
        traceback.print_exc()
        return False


def show_help():
    """Show help message"""
    print("n8n API Helper Script")
    print("")
    print("Usage: python3 n8n_api.py [--host <host>] [--api-key <key>] <action> [params]")
    print("")
    print("Global options:")
    # host2.local retiré du 2026-11-10 : son instance n8n n'existe plus (port 5678
    # fermé, décision du 2026-07-09). La proposer en exemple menait vers un hôte mort.
    print("  --host <host>           Override n8n host (e.g., llm.local, http://llm.local:5678)")
    print("                          Default: from .env.local or llm.local:5678")
    print("  --api-key <key>         Override API key (required when using different host)")
    print("                          Each n8n instance has its own API key")
    print("")
    print("Actions:")
    print("  list                    List all workflows")
    print("  get <id>                Get workflow details")
    print("  export <id> [file]      Export workflow to JSON (stdout or file)")
    print("  activate <id>           Activate a workflow")
    print("  deactivate <id>         Deactivate a workflow")
    print("  import <file>           Import workflow from JSON file")
    print("  update <id> <file>      Update workflow from JSON file")
    print("  delete <id>             Delete a workflow")
    print("  search <pattern>        Search workflows by name")
    print("  test-webhook <path>     Test a webhook endpoint")
    print("")
    print("  find-by-webhook <path>  Find workflows by webhook path (PostgreSQL)")
    print("                          Searches n8n database for workflows with matching webhook")
    print("")
    print("  export-webhooks-registry [output_file] [--simple]")
    print("                          Export all active webhooks to JSON registry")
    print("                          Default: docs/webhooks-registry.json")
    print("                          --simple: Export only path + title (no documentation)")
    print("                          Excludes Torah workflows")
    print("")
    print("  batch-reimport <list_file_or_workflow> [--dry-run] [--no-delete]")
    print("                          Reimport workflow(s) from list file or single workflow")
    print("                          - List file: one workflow name per line")
    print("                          - Single workflow: e.g., GUILD_-_Server_Sync")
    print("                          --dry-run: preview without changes")
    print("                          --no-delete: keep old workflows (default: delete)")
    print("                          ")
    print("                          Uses PostgreSQL to find existing workflows by webhook path")
    print("                          (handles duplicates). Interactive deletion confirmation:")
    print("                            a = delete all old workflows")
    print("                            y = confirm each one by one")
    print("                            n = skip deletion")
    print("                          Logs saved to scripts/n8n/logs/")
    print("")
    print("Configuration:")
    print(f"  N8N_API_URL: {N8N_API_URL}")
    print(f"  N8N_WEBHOOK_BASE_URL: {N8N_WEBHOOK_BASE_URL}")
    print(f"  N8N_API_KEY: {N8N_API_KEY[:20]}...")
    print(f"  DB_HOST: {DB_CONFIG['host']}:{DB_CONFIG['port']}")
    print(f"  DB_NAME: {DB_CONFIG['database']}")
    print(f"  psycopg2: {'✅ Available' if PSYCOPG2_AVAILABLE else '❌ Not installed (pip install psycopg2-binary)'}")

def main():
    if len(sys.argv) < 2:
        show_help()
        return

    action = sys.argv[1]

    if action == 'list':
        list_workflows()
    elif action == 'get':
        if len(sys.argv) < 3:
            print("Usage: python3 n8n_api.py get <workflow_id>")
            return
        get_workflow(sys.argv[2])
    elif action == 'activate':
        if len(sys.argv) < 3:
            print("Usage: python3 n8n_api.py activate <workflow_id>")
            return
        activate_workflow(sys.argv[2])
    elif action == 'deactivate':
        if len(sys.argv) < 3:
            print("Usage: python3 n8n_api.py deactivate <workflow_id>")
            return
        deactivate_workflow(sys.argv[2])
    elif action == 'import':
        if len(sys.argv) < 3:
            print("Usage: python3 n8n_api.py import <json_file>")
            return
        import_workflow(sys.argv[2])
    elif action == 'search':
        if len(sys.argv) < 3:
            print("Usage: python3 n8n_api.py search <pattern>")
            return
        search_workflows(sys.argv[2])
    elif action == 'test-webhook':
        if len(sys.argv) < 3:
            print("Usage: python3 n8n_api.py test-webhook <path>")
            return
        test_webhook(sys.argv[2])
    elif action == 'export':
        if len(sys.argv) < 3:
            print("Usage: python3 n8n_api.py export <workflow_id> [output_file]")
            return
        output_file = sys.argv[3] if len(sys.argv) > 3 else None
        export_workflow(sys.argv[2], output_file)
    elif action == 'delete':
        if len(sys.argv) < 3:
            print("Usage: python3 n8n_api.py delete <workflow_id>")
            return
        delete_workflow(sys.argv[2])
    elif action == 'update':
        if len(sys.argv) < 4:
            print("Usage: python3 n8n_api.py update <workflow_id> <json_file>")
            return
        update_workflow(sys.argv[2], sys.argv[3])
    elif action == 'find-by-webhook':
        if len(sys.argv) < 3:
            print("Usage: python3 n8n_api.py find-by-webhook <webhook_path>")
            print("")
            print("Search n8n PostgreSQL database for workflows with matching webhook path.")
            print("Example: python3 n8n_api.py find-by-webhook server-sync")
            return
        list_workflows_by_webhook_path(sys.argv[2])
    elif action == 'export-webhooks-registry':
        # Parse options
        format_type = 'simple' if '--simple' in sys.argv else 'detailed'
        # Get output file (skip options starting with --)
        output_file = 'docs/webhooks-registry.json'
        for arg in sys.argv[2:]:
            if not arg.startswith('--'):
                output_file = arg
                break
        export_webhooks_registry(output_file, format_type)
    elif action == 'batch-reimport':
        if len(sys.argv) < 3:
            print("Usage: python3 n8n_api.py batch-reimport <list_file_or_workflow> [options]")
            print("")
            print("Arguments:")
            print("  <list_file>   File containing workflow names (one per line)")
            print("  <workflow>    Single workflow name (e.g., GUILD_-_Server_Sync)")
            print("")
            print("Options:")
            print("  --dry-run    Show what would be done without making changes")
            print("  --no-delete  Don't delete duplicate workflows")
            print("  --force-new  Force DELETE + IMPORT instead of UPDATE (creates new ID)")
            print("")
            print("Default behavior (recommended):")
            print("  - If workflow exists: UPDATE IN PLACE (preserves ID, no webhook issues)")
            print("  - If workflow doesn't exist: IMPORT new workflow")
            print("  - Duplicates are automatically cleaned up")
            print("")
            print("Use --force-new only if you need a fresh workflow ID.")
            print("")
            print("Note: Uses PostgreSQL to find workflows by webhook path (handles duplicates)")
            return
        dry_run = '--dry-run' in sys.argv
        delete_old = '--no-delete' not in sys.argv
        force_new = '--force-new' in sys.argv
        target = sys.argv[2]

        # Check if it's a file or a workflow name
        if os.path.exists(target):
            # It's a list file — boucle en interne, chaque entrée via UPDATE en
            # place (PUT, préserve l'ID), même logique que le mode stem unique.
            # (--force-new bascule chaque entrée en delete+import ; l'ancien
            #  batch_reimport() destructif reste dispo mais n'est plus le défaut.)
            with open(target) as fh:
                stems = [ln.strip() for ln in fh
                         if ln.strip() and not ln.strip().startswith('#')]

            # ── Garde-fou : un fichier-liste n'est pas n'importe quel fichier ─────
            #
            # Le 2026-11-06, le script d'orchestration `reimport_dette_20261106.sh`
            # a été passé ici à la place de sa liste `reimport-dette-20261106.txt`
            # (deux noms trop proches, ma faute). Résultat : 192 lignes de bash
            # interprétées comme des noms de workflow, « LISTE — 0/192 OK ».
            #
            # Aucun dégât cette fois, parce que chaque entrée a échoué au stade
            # « JSON file not found », avant tout appel à l'API. Mais c'est de la
            # chance : un fichier dont la MOITIÉ des lignes se résout aurait été
            # traité à moitié, et `batch_reimport_single` fait PUT puis, en cas
            # d'échec, DELETE + IMPORT. Un réimport partiel, décidé par le hasard
            # d'un nom de fichier, n'est pas une opération acceptable.
            #
            # On résout donc TOUT avant de toucher à quoi que ce soit, et on
            # abandonne si une seule entrée manque : tout ou rien.
            suffixe = os.path.splitext(target)[1].lower()
            if suffixe in ('.sh', '.py', '.js', '.yaml', '.yml', '.json'):
                print(f"Erreur : « {target} » a l'extension {suffixe} — ce n'est pas un "
                      f"fichier-liste.")
                print("Un fichier-liste contient un nom de workflow par ligne "
                      "(le STEM du fichier, avec des underscores).")

                # Suggestion. ⚠️ Ne PAS se contenter du voisin de même nom : le
                # 2026-11-06 le script a justement été renommé pour ne plus
                # ressembler à sa liste, ce qui a fait disparaître la suggestion
                # au moment précis où elle servait. On propose donc les listes
                # réellement présentes à côté.
                voisin = os.path.splitext(target)[0] + '.txt'
                if os.path.exists(voisin):
                    print(f"\nVouliez-vous dire : {voisin} ?")
                else:
                    dossier = os.path.dirname(target) or '.'
                    listes = sorted(f for f in os.listdir(dossier)
                                    if f.endswith('.txt'))
                    if listes:
                        print(f"\nFichiers-listes présents dans {dossier}/ :")
                        for f in listes[-8:]:
                            print(f"   {os.path.join(dossier, f)}")

                # Et si le fichier passé est un script exécutable, c'est
                # probablement LUI qu'il fallait lancer, pas le passer ici.
                if suffixe == '.sh' and os.access(target, os.X_OK):
                    print(f"\nSi « {os.path.basename(target)} » est le script "
                          f"d'orchestration du lot, lancez-le directement :")
                    print(f"   {target}")
                sys.exit(1)

            # Même résolution que batch_reimport_single / batch_reimport.
            dossier_wf = Path(__file__).parent.parent.parent / "workflows"
            manquants = [st for st in stems if not (dossier_wf / f"{st}.json").exists()]
            if manquants:
                print(f"Erreur : {len(manquants)} entrée(s) sur {len(stems)} ne "
                      f"correspondent à aucun fichier de workflows/ — rien n'a été "
                      f"importé.")
                for st in manquants[:10]:
                    print(f"   • {st!r}")
                if len(manquants) > 10:
                    print(f"   … et {len(manquants) - 10} autre(s)")
                print("\nUn fichier-liste attend le STEM du nom de fichier, un par ligne :")
                print("   MCP_-_PDF_OCR          ✅")
                print("   MCP - PDF OCR          ❌  (nom d'affichage, pas le stem)")
                print("   workflows/X.json       ❌  (chemin, pas le stem)")
                sys.exit(1)

            mode = 'DELETE + IMPORT (force-new)' if force_new else 'UPDATE IN PLACE'
            print(f"[INFO] Liste: {len(stems)} workflow(s) — mode {mode}")
            print(f"[INFO] Les {len(stems)} fichiers existent tous dans workflows/\n")
            ok, failed = [], []
            for stem in stems:
                res = batch_reimport_single(stem, dry_run=dry_run,
                                            delete_old=delete_old, force_new=force_new)
                (ok if res else failed).append(stem)
            print(f"\n{'='*60}")
            print(f"LISTE — {len(ok)}/{len(stems)} OK"
                  + (f", {len(failed)} échec(s): {failed}" if failed else ""))
        else:
            # It's a single workflow name
            batch_reimport_single(target, dry_run=dry_run, delete_old=delete_old, force_new=force_new)
    else:
        show_help()

if __name__ == '__main__':
    main()
