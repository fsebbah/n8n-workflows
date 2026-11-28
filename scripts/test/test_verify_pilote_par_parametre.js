#!/usr/bin/env node
/**
 * `verify` pilote la relecture, de bout en bout. azy.daily#669
 *
 *     node scripts/test/test_verify_pilote_par_parametre.js
 *
 * Le test exécute le JavaScript extrait du JSON des workflows : c'est le code qui part
 * en production, pas une copie.
 *
 * CE QU'IL VERROUILLE
 *  §1 le drapeau TRAVERSE les trois étages du chemin page :
 *       Torah Translate Page (Validate Input → Prepare Worker Payload)
 *     → Torah Router (Parse Input)
 *     → Torah Translate Simple (Parse Input)
 *     Chaque étage relaie par un étalement (`...(data.relecture || {})`), donc le mot
 *     « verify » n'apparaît nulle part dans le code intermédiaire. Un grep ne le voit
 *     pas — c'est ce qui m'a fait conclure à tort que la façade le JETAIT. Seul le
 *     rejeu du code le prouve, et c'est la raison d'être de ce test.
 *  §2 le DÉFAUT : sans `verify`, AUCUNE relecture. Avant ce correctif, l'absence du
 *     champ déclenchait une relecture (`body.verify !== false`), donc un second appel
 *     LLM facturé que personne n'avait demandé.
 *  §3 `verify: true` déclenche bien la relecture — la capacité est conservée, elle
 *     devient seulement explicite.
 *  §4 `verify: false` et l'absence du champ donnent le même résultat, mais des MOTIFS
 *     distincts : on doit pouvoir distinguer « refusée » de « pas demandée ».
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const RACINE = path.resolve(__dirname, '..', '..');
const lire = (f) => JSON.parse(fs.readFileSync(path.join(RACINE, 'workflows', f), 'utf8'));
const FACADE = lire('Torah_Translate_Page.json');
const ROUTER = lire('Torah_Router.json');
const SIMPLE = lire('Torah_Translate_Simple.json');

const code = (wf, nom) => {
  const n = wf.nodes.find((x) => x.name === nom);
  if (!n) throw new Error(`nœud « ${nom} » absent de ${wf.name}`);
  return n.parameters.jsCode;
};

const echecs = [];
function controle(libelle, obtenu, attendu) {
  const ok = JSON.stringify(obtenu) === JSON.stringify(attendu);
  console.log(`  ${ok ? '✅' : '❌'} ${libelle.padEnd(58)} ${JSON.stringify(obtenu)}`
              + (ok ? '' : `  (attendu ${JSON.stringify(attendu)})`));
  if (!ok) echecs.push(libelle);
}

function executer(src, entree, refs = {}) {
  const env = (v) => (Array.isArray(v) ? v : [v])
    .map((x) => (x && x.json !== undefined ? x : { json: x }));
  const items = env(entree);
  const ctx = {
    $input: { all: () => items, first: () => items[0] },
    $: (n) => {
      if (!(n in refs)) throw new Error(`nœud « ${n} » non fourni`);
      const v = env(refs[n]);
      return { all: () => v, first: () => v[0] };
    },
    $env: { N8N_WEBHOOK_URL: 'http://x', TORAH_API_URL: 'http://api' },
    console, JSON, Object, Array, String, Number, Math, parseInt, isNaN, RegExp, Date,
  };
  return env(vm.runInNewContext(`(function(){${src}})()`, ctx));
}

/** Rejoue la façade ENTIÈRE → Router → Simple et rend les états intermédiaires.
 *
 * ⚠️ Il faut rejouer `Extract Segments` et `Extract Job ID`, et pas sauter de
 * `Validate Input` à `Prepare Worker Payload` : c'est précisément entre les deux que
 * les champs de l'appelant se perdaient. Un test qui court-circuite ces étages
 * valide un chemin qui n'existe pas. */
function chaine(corpsAppelant) {
  const hook = { body: corpsAppelant, headers: { 'x-project-id': 'torah' } };

  const val = executer(code(FACADE, 'Validate Input'), hook)[0].json;

  // Réponse de `Fetch Page Segments` (torah.api), forme v2.
  const reponseApi = {
    statusCode: 200,
    body: { id: 'txt-1', reference: 'Berakhot 2a',
            segments: [{ segment_id: 'seg-1', text: 'בְּרֵאשִׁית',
                         reference_translation: { translated_text: 'In the beginning' } }] },
  };
  const seg = executer(code(FACADE, 'Extract Segments'), reponseApi,
    { 'Validate Input': val })[0].json;

  // Réponse de `Create Job (API)`.
  const job = executer(code(FACADE, 'Extract Job ID'),
    { statusCode: 200, body: { job_id: 'job-1' } },
    { 'Extract Segments': seg })[0].json;

  const prep = executer(code(FACADE, 'Prepare Worker Payload'), job)[0].json;
  const rp = prep.routerPayload;

  // Le Router reçoit le routerPayload comme corps de son webhook.
  const rpd = executer(code(ROUTER, 'Parse Input'), { body: rp, headers: {} })[0].json;

  // `Call Translate Worker` étale $json.relecture dans le corps envoyé à
  // /webhook/torah-translate ; on reproduit cet étalement, puis Simple parse.
  const corpsSimple = Object.assign(
    { text: 'בְּרֵאשִׁית', api_key: 'sk-ant-x', provider: rpd.provider || 'anthropic',
      target_language: 'fr' },
    rpd.relecture || {});
  const sp = executer(code(SIMPLE, 'Parse Input'), { body: corpsSimple, headers: {} })[0].json;

  return { val, rp, rpd, sp: sp };
}

const BASE = {
  traite: 'Berakhot', page: '2a', project_id: 'torah', job_type: 'torah_page',
  api_key: 'sk-ant-x', provider: 'anthropic', target_language: 'fr',
  segments: [{ text: 'בְּרֵאשִׁית', segment_id: 'seg-1' }],
};

console.log('\n§1 le drapeau traverse les trois étages (verify: true)');
{
  const { val, rp, rpd } = chaine(Object.assign({}, BASE, {
    verify: true, model: 'claude-sonnet-4-6', correlation_id: 'corr-1',
    plugin_context: { api_keys: { anthropic: 'sk-ant-x' } },
  }));
  controle('façade : relecture.verify retenu', val.relecture.verify, true);
  controle('façade → routerPayload.verify', rp.verify, true);
  controle('Router : relecture.verify relayé', rpd.relecture.verify, true);

  // ── Les quatre compagnons de route, perdus au même endroit et pour la même
  // raison. Trois correctifs passés (#476 correlation_id, #642 provider/model)
  // ont été posés sur `Prepare Worker Payload`, là où la donnée n'arrivait plus.
  controle('routerPayload.provider', rp.provider, 'anthropic');
  controle('routerPayload.model', rp.model, 'claude-sonnet-4-6');
  controle('routerPayload.correlation_id', rp.correlation_id, 'corr-1');
  controle('routerPayload.plugin_context transmis', !!rp.plugin_context, true);
}

console.log('\n§2 DÉFAUT — sans `verify`, aucune relecture');
{
  const { val, rp, sp } = chaine(Object.assign({}, BASE));
  controle('façade : relecture vide', val.relecture, {});
  controle('routerPayload sans verify', rp.verify, undefined);
  controle('Simple : relecture INACTIVE', sp.verifyActive, false);
  controle('motif = pas demandée', sp.verifySautee, 'non_demandee');
}

console.log('\n§3 `verify: true` déclenche la relecture — la capacité est conservée');
{
  const { sp } = chaine(Object.assign({}, BASE, { verify: true }));
  controle('Simple : relecture ACTIVE', sp.verifyActive, true);
  controle('aucun motif de saut', sp.verifySautee, null);
}

console.log('\n§4 `verify: false` — même effet, motif DISTINCT de l’absence');
{
  const { sp } = chaine(Object.assign({}, BASE, { verify: false }));
  controle('Simple : relecture INACTIVE', sp.verifyActive, false);
  controle('motif = refusée par l’appelant', sp.verifySautee, 'desactivee_par_appelant');
}

console.log();
if (echecs.length) {
  console.log(`❌ ${echecs.length} contrôle(s) en échec : ${echecs.join(', ')}`);
  process.exit(1);
}
console.log('✅ tous les contrôles passent');
