#!/usr/bin/env node
/**
 * BUDGET DE RAISONNEMENT DE LA VOCALISATION — azy.daily#706.
 *
 * LE DÉFAUT, MESURÉ EN SERVICE LE 2026-11-22 (exécution 1313618)
 *
 * Deux pages de Bavli (Pesachim 22a/22b), 144 appels, ZÉRO caractère rendu.
 * `gpt-5-mini-2025-08-07` dépensait la TOTALITÉ du budget en raisonnement :
 *
 *     finish_reason = 'length'                          71/71
 *     completion_tokens == reasoning_tokens == budget   71/71
 *     data.text vide, success: true, HTTP 200
 *
 * `Vocaliser (LLM)` offrait `max_tokens = min(16000, max(1024, car × 2))` — un
 * budget dimensionné pour le TEXTE, à un modèle qui le dépense en calcul.
 *
 * ⚠️ AUGMENTER LE BUDGET NE CORRIGE RIEN : le raisonnement s'étend pour occuper
 * ce qu'on lui offre. Le levier est l'EFFORT, et ce fichier le verrouille.
 *
 * ⚠️ LA RÉCIDIVE DU 2026-12-19 (exécution 1436364, azy.daily#881)
 *
 * Le même défaut est revenu par la porte du renommage de modèle. L'effort était
 * posé « si le modèle raisonne », déduit d'une liste blanche de noms que
 * `gpt-6-luna` ne satisfait pas : 2048 jetons de budget, 2048 consommés à
 * raisonner, texte VIDE en HTTP 200, les 8 items du lot perdus.
 *
 * ⚠️ CETTE SUITE A LONGTEMPS PROTÉGÉ L'INVERSE. Elle verrouillait « aucun effort
 * pour un modèle non raisonnant » en citant `gpt-4o` ; le 2026-12-18, ce cas a
 * hérité de `gpt-6-luna`, qui RAISONNE. Le contrôle inscrivait donc le défaut.
 * Il a été RETOURNÉ le 2026-12-19 : ne pas le remettre à `null` sans avoir mesuré
 * qu'un modèle OpenAI du catalogue refuse `reasoning_effort`. `gpt-4o` et
 * `gpt-5-mini` étant retirés, la branche « non raisonnant » n'a plus de modèle
 * à servir chez ce fournisseur.
 */
const fs = require('fs');
const path = require('path');

const RACINE = path.resolve(__dirname, '..', '..');
let reussis = 0, echoues = 0;
function ok(nom, condition, detail) {
  if (condition) { reussis++; }
  else { echoues++; console.log(`  ❌ ${nom}` + (detail ? `\n       ${detail}` : '')); }
}
const egal = (nom, a, b) => ok(nom, JSON.stringify(a) === JSON.stringify(b),
  `attendu ${JSON.stringify(b)}, obtenu ${JSON.stringify(a)}`);
const g = (o) => (o && typeof o === 'object') ? o : {};

const wf = JSON.parse(fs.readFileSync(
  path.join(RACINE, 'workflows', 'Torah_Vocalization_Worker.json'), 'utf8'));
// ⚠️ TOLÉRANT À L'ABSENCE : un nœud manquant doit faire ÉCHOUER en nommant le
// contrôle, pas PLANTER — un plantage masque les contrôles suivants.
const noeud = (nom) => wf.nodes.find((x) => x.name === nom) || null;
const executer = (nom, entree, contexte) => {
  const n = noeud(nom);
  if (!n) return [{ json: { _noeud_absent: nom } }];
  const items = Array.isArray(entree) ? entree : [entree];
  return new Function('$input', '$', '$env', n.parameters.jsCode)(
    { first: () => ({ json: items[0] }), all: () => items.map((j) => ({ json: j })) },
    (nom2) => {
      if (!(nom2 in (contexte || {}))) throw new Error(`Referenced node is unexecuted: ${nom2}`);
      const v = contexte[nom2];
      const tab = Array.isArray(v) ? v : [v];
      return { first: () => ({ json: tab[0] }), all: () => tab.map((j) => ({ json: j })) };
    },
    {}
  );
};
const valider = (body, headers) => executer('Validate Input', {},
  { 'Webhook Trigger': { body, headers: headers || {} } })[0].json;

// Le corps envoyé au relais est une EXPRESSION, pas un Code node : on l'évalue
// comme n8n le fait, en retirant les délimiteurs `={{ … }}`.
const corpsAppel = (json) => {
  const n = noeud('Vocaliser (LLM)');
  if (!n) return { _noeud_absent: true };
  const expr = String(n.parameters.jsonBody).replace(/^=\{\{/, '').replace(/\}\}$/, '');
  return JSON.parse(new Function('$json', `return (${expr});`)(json));
};

// ═════════════════════════════════════════════════════════════════════════════
// 1 · LE DÉFAUT A CHANGÉ DE NOM (2026-12-18) — ET LA MARGE VAUT POUR TOUT OPENAI
// ═════════════════════════════════════════════════════════════════════════════
{
  const v = valider({ text: 'שלום', openai_api_key: 'sk-X' });
  ok('entrée valide', v.valid, JSON.stringify(v.errors));
  egal('le défaut reste openai', v.provider, 'openai');
  egal('le défaut est gpt-6-luna', v.model, 'gpt-6-luna');
  // ⚠️ CONTRÔLE RETOURNÉ le 2026-12-19 — il affirmait `null`, ce qui était le défaut.
  egal('⚠️ tout modèle OpenAI reçoit un effort minimal, `gpt-6-luna` compris',
       v.reasoningEffort, 'none');
  egal('et aucun fragment', v.reasoningConfig, null);

  const texte = 'א'.repeat(3000);
  const corps = corpsAppel({ text: texte, provider: 'openai', model: 'gpt-6-luna',
                             providerCle: 'sk-X', reasoningEffort: v.reasoningEffort,
                             reasoningConfig: null });
  // ⚠️ CONTRÔLE RETOURNÉ : il exigeait l'ABSENCE de `reasoning_effort` du corps.
  // C'est cette absence qui laissait le défaut du modèle tout dépenser.
  egal('⚠️ le corps PORTE l\'effort pour `gpt-6-luna`', corps.reasoning_effort, 'none');
  ok('`reasoning_config` reste absent sans fragment demandé', !('reasoning_config' in corps));
  egal('⚠️ `temperature` conservée (le relais la retirerait en mode raisonnement)', corps.temperature, 0.1);
  // ⚠️ LA MARGE NE DÉPEND PLUS DE L'EFFORT, MAIS DU FOURNISSEUR (2026-12-18).
  // Elle était liée à `raisonne`, calculé sur une liste blanche de noms : avec
  // `gpt-6-luna`, elle retombait à 0 et le budget, calibré au caractère près,
  // n'avait plus aucune slack pour les jetons de raisonnement. Corriger le seul
  // nom du paramètre aurait donc changé un 400 bruyant en TRONCATURE SILENCIEUSE
  // — azy.daily#706 revenu en plus discret. Tout modèle OpenAI peut raisonner.
  egal('⚠️ budget + marge de 1024, même sans effort demandé', corps.max_tokens,
       Math.min(16000, Math.max(1024, Math.ceil(texte.length * 2)) + 1024));
  egal('le plafond de 16 000 tient', corpsAppel({ text: 'א'.repeat(20000), provider: 'openai',
       model: 'gpt-6-luna', providerCle: 'k', reasoningEffort: null, reasoningConfig: null }).max_tokens, 16000);
  // L'invite est calibrée sur gpt-4o : la réécrire changerait le rendu des nekudot.
  ok('l\'invite système parle toujours de nekudot', /nekudot/.test(corps.system), corps.system);
  egal('un seul message utilisateur', corps.messages.length, 1);
  ok('et il porte le texte', corps.messages[0].content.endsWith(texte));
}

// ═════════════════════════════════════════════════════════════════════════════
// 2 · TOUT MODÈLE OPENAI REÇOIT 'minimal' ET UNE MARGE — PLUS DE LISTE BLANCHE
// ═════════════════════════════════════════════════════════════════════════════
{
  for (const m of ['gpt-5-mini-2025-08-07', 'gpt-5', 'openai/gpt-5.6', 'o3-mini', 'chatgpt-5']) {
    const v = valider({ text: 'שלום', provider: 'openai', model: m, provider_api_key: 'sk-X' });
    egal(`\`${m}\` → effort minimal`, v.reasoningEffort, 'none');
  }
  // ⚠️ La règle est bornée AU FOURNISSEUR : ailleurs, le relais ne bascule pas, et
  // chez google la réflexion est bornée par `thinkingLevel`, pas par le plafond.
  for (const p of [['anthropic', 'claude-haiku-4-5-20251001'], ['google', 'gemini-3.1-flash-lite'],
                   ['mistral', 'mistral-large-latest']]) {
    egal(`\`${p[0]}\` n'est pas concerné`,
         valider({ text: 'שלום', provider: p[0], model: p[1],
                   provider_api_key: 'k' }).reasoningEffort, null);
  }
  // Un modèle OpenAI que PERSONNE ne connaît encore doit être couvert : c'est tout
  // l'objet du correctif — deviner sur l'identifiant rate ce qui n'existe pas encore.
  egal('un modèle OpenAI inconnu reçoit l\'effort',
       valider({ text: 'שלום', provider: 'openai', model: 'gpt-9-inexistant',
                 provider_api_key: 'k' }).reasoningEffort, 'none');

  const texte = 'א'.repeat(2290);  // la longueur exacte du cas mesuré
  const corps = corpsAppel({ text: texte, provider: 'openai', model: 'gpt-5-mini-2025-08-07',
                             providerCle: 'sk-X', reasoningEffort: 'none', reasoningConfig: null });
  egal('le corps porte l\'effort', corps.reasoning_effort, 'none');
  egal('⚠️ et le budget gagne la marge de raisonnement', corps.max_tokens,
       Math.ceil(texte.length * 2) + 1024);
  ok('⚠️ la marge ne casse pas le plafond',
     corpsAppel({ text: 'א'.repeat(20000), provider: 'openai', model: 'gpt-5',
                  providerCle: 'k', reasoningEffort: 'minimal', reasoningConfig: null }).max_tokens === 16000);
}

// ═════════════════════════════════════════════════════════════════════════════
// 3 · ⚠️ L'APPELANT NE PRIME PLUS SUR L'EFFORT — RENVERSEMENT DU 2026-12-19
// ═════════════════════════════════════════════════════════════════════════════
{
  // La règle inverse tenait tant qu'un effort de l'appelant était anodin. Il ne
  // l'est pas : le plugin envoyait `minimal` (ec9c5fa), `gpt-6-luna` la refuse en
  // 400, et les 8 items du lot sont perdus. Sur CE chemin, tout effort autre que
  // `none` dépense des jetons pris sur le budget du texte.
  egal('⚠️ un effort explicite est IGNORÉ',
       valider({ text: 'ש', provider: 'openai', model: 'gpt-5', provider_api_key: 'k',
                 reasoning_effort: 'low' }).reasoningEffort, 'none');
  egal('⚠️ y compris le `minimal` qui a cassé la production',
       valider({ text: 'ש', provider: 'openai', model: 'gpt-7-futur', provider_api_key: 'k',
                 reasoning_effort: 'minimal' }).reasoningEffort, 'none');
  egal('⚠️ et un `high` ne peut pas s\'inviter',
       valider({ text: 'ש', provider: 'openai', model: 'gpt-6-luna', provider_api_key: 'k',
                 reasoning_effort: 'high' }).reasoningEffort, 'none');
  // ⚠️ `reasoning_config` est un AUTRE champ (fragment opaque du catalogue, lu par
  // Gemini et Mistral) : lui passe toujours tel quel. Ne pas confondre les deux.
  egal('le fragment du catalogue passe tel quel',
       valider({ text: 'ש', provider: 'openai', model: 'gpt-5', provider_api_key: 'k',
                 reasoning_config: { reasoning_effort: 'minimal' } }).reasoningConfig,
       { reasoning_effort: 'minimal' });
  // Un fragment mal formé doit être REFUSÉ, pas deviné : le relais lèverait dessus.
  const mauvais = valider({ text: 'ש', provider: 'openai', model: 'gpt-4o', openai_api_key: 'k',
                            reasoning_config: ['minimal'] });
  egal('⚠️ un fragment non-objet invalide l\'entrée', mauvais.valid, false);
  ok('et le motif est nommé', (mauvais.errors || []).some((e) => /reasoning_config/.test(e)),
     JSON.stringify(mauvais.errors));
  // Le fragment voyage aussi dans le corps.
  const corps = corpsAppel({ text: 'ש', provider: 'openai', model: 'gpt-5', providerCle: 'k',
                             reasoningEffort: null, reasoningConfig: { thinking: { type: 'enabled' } } });
  egal('le corps porte le fragment', corps.reasoning_config, { thinking: { type: 'enabled' } });
  ok('un fragment seul suffit à ouvrir la marge', corps.max_tokens === 1024 + 1024,
     String(corps.max_tokens));
}

// ═════════════════════════════════════════════════════════════════════════════
// 4 · LE PORTAGE JUSQU'À L'APPEL — MODE BATCH
// ═════════════════════════════════════════════════════════════════════════════
// Le lot traverse DEUX nœuds de recopie avant l'appel. Un champ oublié dans l'un
// des deux se voit seulement en service, et seulement sur le chemin batch.
{
  const v = valider({ provider: 'openai', model: 'gpt-5-mini', provider_api_key: 'k',
                      items: [{ text: 'א', commentary_id: 1 }, { text: 'ב', commentary_id: 2 }] });
  egal('mode batch détecté', v.isBatch, true);
  egal('effort calculé une fois pour le lot', v.reasoningEffort, 'none');
  const prepares = executer('Prepare Batch Items', v).map((x) => x.json);
  egal('chaque item du lot porte l\'effort',
       prepares.map((p) => p.reasoningEffort), ['none', 'none']);
  const courant = executer('Process Batch Item', prepares[0])[0].json;
  egal('⚠️ et il survit au nœud de traitement', courant.reasoningEffort, 'none');
  egal('le fragment aussi (ici absent, donc null)', courant.reasoningConfig, null);
}

// ═════════════════════════════════════════════════════════════════════════════
// 5 · LE DIAGNOSTIC — LA CAUSE AVANT LE SYMPTÔME
// ═════════════════════════════════════════════════════════════════════════════
// Rien ne change de COMPORTEMENT ici : dans tous les cas la tranche est rejetée
// et rien n'est sauvegardé. Ce qui change, c'est le message — et c'est lui qui a
// coûté deux diagnostics faux.
{
  const tranche = (data, usage) => ({ statusCode: 200, body: {
    success: true, data: data, meta: { provider: 'openai', model: 'gpt-5-mini', usage: usage || {} } } });

  const avale = executer('Recoller Vocalisation',
    [tranche({ text: '', finish_reason: 'length' },
             { prompt_tokens: 300, completion_tokens: 4580, reasoning_tokens: 4580 })])[0].json;
  egal('la tranche est rejetée', avale.body.success, false);
  ok('⚠️ le message NOMME le budget de raisonnement',
     /budget de raisonnement avalé/.test(avale.body.error.message), avale.body.error.message);
  ok('et il donne les deux nombres qui font la signature',
     /4580 jetons sur 4580/.test(avale.body.error.message), avale.body.error.message);
  ok('⚠️ il ne dit PLUS « réponse vide »',
     !/réponse vide/.test(avale.body.error.message), avale.body.error.message);

  // Tronqué mais non vide : c'est une vraie troncature, pas le budget avalé.
  const tronque = executer('Recoller Vocalisation',
    [tranche({ text: 'שָׁלוֹם', finish_reason: 'length' },
             { completion_tokens: 4580, reasoning_tokens: 0 })])[0].json;
  ok('une troncature reste une troncature',
     /génération interrompue/.test(tronque.body.error.message), tronque.body.error.message);
  ok('et ne se dit pas « budget avalé »',
     !/budget de raisonnement/.test(tronque.body.error.message));

  // Vide SANS troncature : « réponse vide » garde son sens.
  const vide = executer('Recoller Vocalisation',
    [tranche({ text: '   ', finish_reason: 'stop' }, {})])[0].json;
  ok('un vide sans cause reste « réponse vide »',
     /réponse vide/.test(vide.body.error.message), vide.body.error.message);

  // ⚠️ LE PIÈGE MULTI-FOURNISSEURS, acquis d'une PR précédente : les fins normales
  // d'Anthropic et de Gemini ne doivent pas être lues comme des troncatures.
  for (const fin of ['stop', 'end_turn', 'stop_sequence']) {
    const bon = executer('Recoller Vocalisation', [tranche({ text: 'שָׁלוֹם', finish_reason: fin },
      { prompt_tokens: 10, completion_tokens: 20 })])[0].json;
    egal(`\`${fin}\` est une fin normale`, bon.body.success, true);
  }
  // Et le recollage de plusieurs tranches reste intact.
  const deux = executer('Recoller Vocalisation', [
    tranche({ text: 'אָ', finish_reason: 'stop' }, { prompt_tokens: 5, completion_tokens: 7 }),
    tranche({ text: 'בָּ', finish_reason: 'stop' }, { prompt_tokens: 6, completion_tokens: 8 })])[0].json;
  egal('deux tranches se recollent', deux.body.data.text, 'אָ בָּ');
  egal('et les jetons s\'additionnent', deux.body.meta.usage,
       { prompt_tokens: 11, completion_tokens: 15 });
  egal('le nombre de tranches est rendu', deux.body._tranches, 2);
}

// ═════════════════════════════════════════════════════════════════════════════
// 6 · AUCUN CÂBLAGE N'A BOUGÉ
// ═════════════════════════════════════════════════════════════════════════════
// Le correctif est volontairement sans nouveau nœud : la boucle du lot (71 items
// sur le cas mesuré) n'est pas touchée.
{
  const cx = wf.connections;
  egal('Découper → Vocaliser', (g(g(cx['Découper Texte']).main)[0] || []).map((x) => x.node),
       ['Vocaliser (LLM)']);
  egal('Vocaliser → Recoller', (g(g(cx['Vocaliser (LLM)']).main)[0] || []).map((x) => x.node),
       ['Recoller Vocalisation']);
  egal('Recoller → Extract', (g(g(cx['Recoller Vocalisation']).main)[0] || []).map((x) => x.node),
       ['Extract GPT Response']);
  // splitInBatches v3 : sortie 0 = terminé, sortie 1 = corps de boucle. Inverser
  // ces deux-là ne déclencherait JAMAIS le corps (#165).
  egal('⚠️ la boucle garde l\'ordre des sorties de splitInBatches v3',
       [(g(g(cx['Loop Items']).main)[0] || []).map((x) => x.node),
        (g(g(cx['Loop Items']).main)[1] || []).map((x) => x.node)],
       [['Merge Batch Results'], ['Process Batch Item']]);
  egal('le timeout de l\'appel est inchangé', g(g(noeud('Vocaliser (LLM)')).parameters).options.timeout, 240000);
}

// ═════════════════════════════════════════════════════════════════════════════
// 7 · DISCRIMINANT — l'ANCIENNE règle doit reproduire le défaut mesuré
// ═════════════════════════════════════════════════════════════════════════════
// Un contrôle qui passe ne prouve rien tant qu'on n'a pas vu ce qu'il refuse.
// Ici le piège est particulier : les contrôles retournés ci-dessus passaient DÉJÀ
// avant le correctif — avec la valeur inverse. On rejoue donc la règle d'hier sur
// le code d'aujourd'hui et on exige qu'elle RATE `gpt-6-luna`.
{
  const src = String(g(g(noeud('Validate Input')).parameters).jsCode || '');
  const CORRIGEE = "const reasoningEffort = provider === 'openai' ? 'none' : null;";
  ok('\u26a0\ufe0f la règle par fournisseur est bien dans le nœud', src.includes(CORRIGEE),
     'la règle a changé de forme : ce discriminant ne mesure plus rien');

  // Deux défauts se sont succédé ici, et le correctif doit rater les DEUX.
  const INTERMEDIAIRE = "const reasoningEffort = effortAppelant || (provider === 'openai' ? 'minimal' : null);";
  const ANCIENNE = "const MODELE_RAISONNEMENT = /^(?:openai\\/)?(?:chat)?gpt-5|^(?:openai\\/)?o[1-9]/i;\n"
    + "const reasoningEffort = effortAppelant || ((provider === 'openai'"
    + " && MODELE_RAISONNEMENT.test(String(model || '').trim())) ? 'minimal' : null);";
  const hier = src.replace(CORRIGEE, ANCIENNE);
  ok("la variante « règle d'hier » a bien été construite", hier !== src);

  const validerHier = (body) => {
    const faux = { first: () => ({ json: { body, headers: {} } }),
                   all: () => [{ json: { body, headers: {} } }] };
    return new Function('$input', '$', '$env', hier)(
      { first: () => ({ json: {} }), all: () => [{ json: {} }] }, () => faux, {})[0].json;
  };

  egal("\u26a0\ufe0f la règle d'hier renvoie `gpt-6-luna` SANS effort — le défaut mesuré",
       validerHier({ text: 'שלום', openai_api_key: 'sk-X' }).reasoningEffort, null);
  egal("alors qu'elle servait bien `gpt-5`",
       validerHier({ text: 'שלום', provider: 'openai', model: 'gpt-5',
                     provider_api_key: 'k' }).reasoningEffort, 'minimal');
  // ⚠️ Et la règle de #643 — la bonne porte, la mauvaise valeur — rendait le
  // `minimal` qu'OpenAI refuse en 400 sur `gpt-6-luna`.
  const valider643 = (body) => {
    const faux = { first: () => ({ json: { body, headers: {} } }),
                   all: () => [{ json: { body, headers: {} } }] };
    return new Function('$input', '$', '$env', src.replace(CORRIGEE, INTERMEDIAIRE))(
      { first: () => ({ json: {} }), all: () => [{ json: {} }] }, () => faux, {})[0].json;
  };
  egal('⚠️ la règle de #643 rendait la valeur refusée',
       valider643({ text: 'שלום', openai_api_key: 'sk-X' }).reasoningEffort, 'minimal');
  egal('⚠️ et laissait l\'appelant imposer la sienne',
       valider643({ text: 'שלום', openai_api_key: 'sk-X',
                   reasoning_effort: 'high' }).reasoningEffort, 'high');

  egal("et que la règle d'aujourd'hui sert les deux",
       [valider({ text: 'שלום', openai_api_key: 'sk-X' }).reasoningEffort,
        valider({ text: 'שלום', provider: 'openai', model: 'gpt-5',
                  provider_api_key: 'k' }).reasoningEffort],
       ['none', 'none']);
}

console.log(`\n${reussis} contrôles réussis, ${echoues} échoués`);
process.exit(echoues === 0 ? 0 : 1);
