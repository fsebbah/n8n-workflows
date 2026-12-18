/**
 * Le nom du parametre de budget OpenAI ne depend plus du NOM du modele.
 *
 * Contexte mesure le 2026-12-18 (jobs torah_vocalization de Pesachim 26a) :
 *   1. `gpt-5-mini` retire par OpenAI  -> 404 model_not_found sur 81/81 items ;
 *   2. remplace par `gpt-6-luna`       -> 400 unsupported_parameter, « 'max_tokens'
 *      is not supported with this model. Use 'max_completion_tokens' instead. »
 *
 * Cause : une liste BLANCHE par nom de modele,
 *   /^(?:openai\/)?(?:chat)?gpt-5|^(?:openai\/)?o[1-9]/i
 * recopiee dans 9 workflows. Tout modele OpenAI dont le nom ne commence pas par
 * `gpt-5` ou `o<chiffre>` tombait dans la branche « modele historique », qui envoie
 * `max_tokens` et `temperature` -- les deux que les modeles recents refusent.
 *
 * Decision de Franck le 2026-12-18 : `gpt-5-mini` ET `gpt-4o` sont retires du parc,
 * remplaces par `gpt-6-luna`. La branche historique n'a donc plus aucun modele a
 * servir : on ne l'inverse pas, on la SUPPRIME. Plus aucune liste a maintenir.
 *
 * ⚠️ Deux drapeaux, pas un. `raisonnement` (lu par OpenAI API / OpenAI Responses API)
 * choisissait le nom du parametre ; `echantillonnage_refuse` (lu par Anthropic API et
 * par le noeud d'avertissement `Signal filtre domaines`, cable sur la reponse) dit a
 * l'appelant que sa temperature a ete retiree. Ils coincidaient par la seule vertu
 * d'une regex recopiee : corriger l'un sans l'autre ferait annoncer a l'appelant le
 * contraire de ce qu'on envoie.
 */
const fs = require('fs');
const path = require('path');

const RACINE = path.join(__dirname, '..', '..', 'workflows');
let reussis = 0;
const echecs = [];

function verifier(libelle, condition, detail) {
  if (condition) { reussis++; return true; }
  echecs.push(detail ? `${libelle} — ${detail}` : libelle);
  return false;
}

function charger(stem) {
  return JSON.parse(fs.readFileSync(path.join(RACINE, `${stem}.json`), 'utf8'));
}
function noeud(wf, nom) {
  const n = (wf.nodes || []).find(x => x.name === nom);
  if (!n) throw new Error(`noeud absent ${nom}`);
  return n;
}
function corpsDe(n) {
  const p = n.parameters || {};
  return String(p.jsonBody || p.jsCode || JSON.stringify(p));
}

// La regex interdite, ecrite sans la nommer telle quelle pour que ce fichier ne
// se detecte pas lui-meme : c'est le motif « gpt-5 OU o<chiffre> en tete ».
const LISTE_BLANCHE = /gpt-5\|\^\(\?:openai|\(gpt-5\|o\[1-9\]\)/;

// ── 1. Les huit constructeurs de corps OpenAI ────────────────────────────────
// Chacun batissait son corps avec la liste blanche. Aucun ne doit plus la porter,
// et chacun doit poser le parametre moderne SANS condition.
const CONSTRUCTEURS = [
  ['LLM_-_Call_Messages',             'OpenAI API',               'max_completion_tokens'],
  ['LLM_-_Call_Messages',             'OpenAI Responses API',     'max_output_tokens'],
  ['LLM_-_Call_Stream',               'OpenAI Stream',            'max_completion_tokens'],
  ['MCP_-_Quiz_Generator',            'OpenAI Generate Quiz',     'max_completion_tokens'],
  ['MCP_-_Syllabus_Generator',        'OpenAI Generate Syllabus', 'max_completion_tokens'],
  ['MCP_-_Text_Generator',            'OpenAI Generate',          'max_completion_tokens'],
  ['MCP_-_Dataset_Generator',         'Reviewer (GPT)',           'max_completion_tokens'],
  ['MCP_-_Tools_Enricher',            'GPT Validate',             'max_completion_tokens'],
  ['Torah_Discord_Translation_Pivot', 'OpenAI Verify',            'max_completion_tokens'],
];

console.log('\n── 1. Les constructeurs de corps OpenAI ne nomment plus aucun modele');
for (const [stem, nom, parametre] of CONSTRUCTEURS) {
  const wf = charger(stem);
  const corps = corpsDe(noeud(wf, nom));
  verifier(`${stem} · ${nom} : plus de liste blanche par nom`,
    !LISTE_BLANCHE.test(corps));
  verifier(`${stem} · ${nom} : pose ${parametre}`,
    corps.includes(parametre));
  // La branche historique posait `max_tokens` DANS LE CORPS envoye a OpenAI.
  // Lire `data.max_tokens` (l'entree) reste licite ; `corps.max_tokens =` ne l'est plus.
  verifier(`${stem} · ${nom} : n'affecte plus max_tokens au corps`,
    !/corps\.max_tokens\s*=/.test(corps),
    'la branche historique subsiste');
  // ⚠️ La temperature n'obeit PAS a la meme regle que le nom du parametre, et mon
  // premier jet l'a confondu : j'avais coupe la temperature pour TOUT OpenAI, ce qui
  // cassait un cas MESURE -- `gpt-4o-mini` + temperature:0.7 -> 200 (azy.daily#411),
  // et ce modele est encore joue par une quinzaine de workflows. Un modele inconnu,
  // lui, refuse (400 sur `gpt-6-luna`). D'ou l'asymetrie : le NOM du parametre ne
  // depend d'aucune liste, la temperature suit `echantillonnage_refuse`.
  if (/corps\.temperature\s*=/.test(corps)) {
    verifier(`${stem} · ${nom} : la temperature est gardee par echantillonnage_refuse`,
      /echantillonnage_refuse/.test(corps),
      'une temperature envoyee sans garde-fou rend 400 sur un modele recent');
  } else {
    verifier(`${stem} · ${nom} : aucune temperature envoyee`, true);
  }
}

// ── 2. L'avertissement reste vrai ────────────────────────────────────────────
// `Signal filtre domaines` est cable Merge -> Signal -> Respond : il PREVIENT
// l'appelant quand sa temperature a ete retiree. Puisqu'elle l'est desormais pour
// tout modele OpenAI, le drapeau doit l'etre aussi, sinon on retire en silence.
console.log('\n── 2. echantillonnage_refuse suit ce qu\'on envoie vraiment');
{
  const wf = charger('LLM_-_Call_Messages');
  const vi = corpsDe(noeud(wf, 'Validate Input'));
  // `gpt-4o-mini` etait le SEUL modele openai mesure comme acceptant la temperature
  // (#411, temperature:0.7 -> 200). Retire par decision du 2026-12-18, il ne reste plus
  // un seul nom vivant a mettre dans la liste blanche : elle rend desormais la meme
  // reponse que son absence. On la supprime plutot que de la repeupler -- y inscrire
  // `gpt-6-luna` serait affirmer une mesure que personne n'a faite.
  verifier('relais : tout modele openai refuse l\'echantillonnage',
    /provider\s*===\s*'openai'\s*\|\|/.test(vi.replace(/\n/g, ' ')),
    'defaut sur : ne pas envoyer une temperature a un modele qu\'on ne connait pas');
  verifier('relais : plus aucune liste blanche d\'echantillonnage a entretenir',
    !/OPENAI_ECHANTILLONNAGE_MESURE\s*=/.test(vi),
    'une liste blanche sans modele vivant est un entretien pour rien');
  verifier('relais : la famille Claude 5 reste couverte',
    /claude-\[a-z\]\+-5/.test(vi),
    'ce drapeau sert aussi a Anthropic API — ne pas le restreindre a openai');
  // Le cablage du noeud d'avertissement doit rester sur le chemin de la reponse.
  const c = wf.connections || {};
  const versSignal = Object.entries(c).some(([, v]) => (v.main || []).some(
    s => (s || []).some(x => x.node === 'Signal filtre domaines')));
  const depuisSignal = ((c['Signal filtre domaines'] || {}).main || []).some(
    s => (s || []).some(x => x.node === 'Respond'));
  verifier('relais : l\'avertissement est toujours sur le chemin de la reponse',
    versSignal && depuisSignal);
}

// ── 3. La marge de budget de la vocalisation ─────────────────────────────────
// azy.daily#706 : le budget est dimensionne sur le TEXTE (2 jetons par caractere) et
// n'a aucune slack pour les jetons de raisonnement. Sans marge, l'echec revient en
// PLUS DISCRET -- texte tronque au lieu de vide -- et `Recoller Vocalisation` rejette.
// La marge etait conditionnee a la meme liste blanche : elle doit valoir pour openai.
console.log('\n── 3. La vocalisation garde sa marge de raisonnement');
{
  const wf = charger('Torah_Vocalization_Worker');
  const corps = corpsDe(noeud(wf, 'Vocaliser (LLM)'));
  verifier('worker : la marge ne depend plus du nom du modele',
    !LISTE_BLANCHE.test(corps));
  verifier('worker : la marge vaut pour openai',
    /provider\s*===\s*'openai'/.test(corps.replace(/\n/g, ' ')),
    'marge = raisonne ? 1024 : 0 laissait gpt-6-luna sans slack');
  verifier('worker : la marge de Google est preservee',
    /MARGE_REFLEXION_GOOGLE/.test(corps));
}

// ── 4. Plus aucun modele retire n'est JOUE dans le parc ──────────────────────
// Decision du 2026-12-18 : `gpt-5-mini` (404 model_not_found) et `gpt-4o` sont
// retires. Un defaut qui nomme un modele mort ne protege plus rien : il masque
// l'oubli du champ derriere une erreur du fournisseur.
//
// ⚠️ « JOUE » et « cite » ne sont PAS la meme chose, et le premier jet de ce
// controle confondait les deux : /gpt-4o/ sur tout le parc rendait 110 occurrences,
// dont la table de prix de `MCP - Cost Calculator` (ou le nom est une DONNEE, pas un
// choix) et surtout `gpt-4o-transcribe` de `AUDIO - Transcription` -- un modele
// AUDIO, d'une autre famille et d'une autre route (/v1/audio/transcriptions), que
// personne n'a retire et qui porte 20 succes en production. Le remplacer aurait
// casse la transcription pour « corriger » un modele de conversation.
//
// L'invariant porte donc sur les positions ou le modele est ENVOYE ou sert de
// DEFAUT. `gpt-4o-mini` a rejoint la liste des retires le 2026-12-18 -- il n'y etait
// pas la veille, et ce test disait alors le contraire : c'est une DECISION, pas une
// propriete du code, et elle doit s'y lire.
//
// ⚠️ Le motif exige le guillemet FERMANT juste apres le nom : `gpt-4o-mini-transcribe`
// (modele AUDIO, route /v1/audio/transcriptions, non retire) n'est donc jamais atteint
// par l'entree `gpt-4o-mini`, et `gpt-4o-mini` ne l'est jamais par l'entree `gpt-4o`.
// C'est ce qui permet d'avoir les trois noms dans la meme liste sans que le plus court
// avale le plus long.
const JOUE = nom => new RegExp(
  "(\\|\\||\\?\\?)\\s*'" + nom + "'"      // || 'x'   ?? 'x'
  + "|=\\s*'" + nom + "'"                      // = 'x'
  + "|model['\"]?\\s*:\\s*['\"]" + nom + "['\"]"  // model: 'x'
);
const PARC = fs.readdirSync(RACINE).filter(f => f.endsWith('.json'));
let joues = 0;
for (const fichier of PARC) {
  const wf = JSON.parse(fs.readFileSync(path.join(RACINE, fichier), 'utf8'));
  for (const n of wf.nodes || []) {
    if (String(n.type || '').endsWith('stickyNote')) continue;
    const brut = JSON.stringify(n.parameters || {}).replace(/\\n/g, '\n');
    for (const ligne of brut.split('\n')) {
      if (ligne.trim().startsWith('//')) continue;       // un commentaire ne joue rien
      if (ligne.includes('transcribe')) continue;        // famille audio, non concernee
      for (const mort of ['gpt-4o', 'gpt-4o-mini', 'gpt-5-mini']) {
        if (JOUE(mort).test(ligne)) {
          joues++;
          echecs.push(`${fichier} · ${n.name} : joue encore ${mort} — ${ligne.trim().slice(0, 90)}`);
        }
      }
    }
  }
}
verifier(`aucun modele retire n'est joue dans le parc (${PARC.length} fichiers)`, joues === 0,
  `${joues} occurrence(s)`);

// ── 5. Les defauts de la chaine de vocalisation ──────────────────────────────
console.log('\n── 5. Les deux defauts de la vocalisation nomment un modele vivant');
for (const stem of ['Torah_Vocalization_(Nekudot)', 'Torah_Vocalization_Worker']) {
  const vi = corpsDe(noeud(charger(stem), 'Validate Input'));
  verifier(`${stem} : le defaut OpenAI est gpt-6-luna`,
    vi.includes('gpt-6-luna'));
}

// ── 6. Le test discrimine-t-il ? ─────────────────────────────────────────────
// Un controle qui passe sur le code corrige ET sur le code fautif ne prouve rien.
// On rejoue ici l'etat d'AVANT sur chaque invariant.
console.log('\n── 6. Les controles discriminent');
{
  const ancienCorps = [
    "const corps = { model: data.model };",
    "if (/^(?:openai\\/)?(?:chat)?gpt-5|^(?:openai\\/)?o[1-9]/i.test(String(corps.model || '').trim())) {",
    "  corps.max_completion_tokens = 4096;",
    "} else {",
    "  corps.max_tokens = 4096;",
    "  corps.temperature = 0.7;",
    "}",
  ].join('\n');
  verifier('(1) la liste blanche d\'hier serait detectee',
    LISTE_BLANCHE.test(ancienCorps));
  verifier('(2) l\'affectation de max_tokens d\'hier serait detectee',
    /corps\.max_tokens\s*=/.test(ancienCorps));
  verifier('(3) la temperature d\'hier serait detectee',
    /corps\.temperature\s*=/.test(ancienCorps));
  const ancienDrapeau = "const echantillonnageRefuse = FAMILLES.some(r => r.test(model));";
  // ⚠️ Ce controle a CHANGE DE CIBLE le 2026-12-18, et il faut le dire : il verrouillait
  // la liste blanche `!OPENAI_ECHANTILLONNAGE_MESURE`, et traitait « couper la temperature
  // pour tout openai » comme le sur-correctif a rejeter. Le retrait de `gpt-4o-mini` a
  // retourne la situation : cette forme-la est devenue la JUSTE, parce que la mesure qui
  // la rendait fausse portait sur un modele qui n'existe plus. Ce qui est detecte
  // desormais, c'est une liste blanche qui nomme un modele RETIRE.
  // Le drapeau d'AVANT #636 ne mentionnait pas openai du tout : la regle d'aujourd'hui
  // doit donc tomber dessus.
  verifier('(4) le drapeau d\'avant #636 serait detecte',
    !/provider\s*===\s*'openai'\s*\|\|/.test(ancienDrapeau));
  // Et celui de #636, qui exemptait la liste blanche, doit tomber lui aussi -- sinon le
  // test ne distinguerait pas « plus de liste » de « liste encore la ».
  const drapeau636 = "const echantillonnageRefuse = (provider === 'openai' && !OPENAI_ECHANTILLONNAGE_MESURE.test(model)) || FAMILLES.some(r => r.test(model));";
  verifier('(4bis) le drapeau de #636 (liste blanche) serait detecte',
    !/provider\s*===\s*'openai'\s*\|\|/.test(drapeau636)
    && /OPENAI_ECHANTILLONNAGE_MESURE\s*=?/.test(drapeau636));
  verifier('(5) un defaut gpt-4o serait detecte',
    /gpt-4o/.test("const model = body.model || 'gpt-4o';"));
}

console.log(`\n${'='.repeat(60)}`);
if (echecs.length === 0) {
  console.log(`✅ ${reussis}/${reussis} controles verts`);
  process.exit(0);
}
console.log(`❌ ${echecs.length} echec(s) sur ${reussis + echecs.length}`);
for (const e of echecs.slice(0, 25)) console.log('   ·', e);
if (echecs.length > 25) console.log(`   … et ${echecs.length - 25} autre(s)`);
process.exit(1);
