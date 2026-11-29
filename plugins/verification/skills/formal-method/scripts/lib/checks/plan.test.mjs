// 契約・合成の条件の「検査の欠け」の判定（#264 SP-264-020。PR #265 のレビュー指摘）。
// 実行体 plan-skeleton（plan_skeleton.rs の is_excluded）は、derived_from のモデルの性質の inventory の性質が全て
// 問いに依存する（blocked）か道具が無い（noTool）なら、その契約・合成の条件の検査を骨組みに出さない。
// 計画の照合（planCheck）も同じ集合を除かないと、担当が書けない検査を missing-check として求め、修正の巡を使い切って止まる。
// 除く式はモデルの性質の checkGaps と同じ（blocked か noTool）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { planCheck } from './plan.mjs';

const plan = () => ({ schema: 'formal-method.plan/1', selection: [], checks: [], sanity: [] });
const mutations = () => ({ schema: 'formal-method.mutations/1', mutations: [], unavailable: [] });

// モデル m1 の性質 mp1 は inventory の性質 P1 から作る。契約 k1 と合成の条件 c1 は mp1 から導く
const ctxOf = ({ blocked }) => ({
  runDir: '/nonexistent', prefix: 'attempts/plan-author/1/',
  models: [{ id: 'm1', data: { properties: [{ id: 'mp1', inventory_property_ids: ['P1'], query_ref: 'q/mp1.smt2', clauses: [] }] } }],
  partitions: {
    contracts: [{ id: 'k1', model_id: 'm1', derived_from: 'mp1', part_id: 'part-1', statement: 's', query_ref: 'q/k1.smt2' }],
    composition_conditions: [{ id: 'c1', model_id: 'm1', derived_from: 'mp1', statement: 's', query_ref: 'q/c1.smt2', depends_on: [] }],
  },
  eligible: new Set(), blocked: new Set(blocked), prepare: null,
  authorQueries: new Set(), smtBad: new Map(), propertyIds: new Set(['P1']),
});
const keysOf = (r) => r.defects.map((d) => d.key);

test('SP-264-020: derived_from の inventory の性質が全て問いに依存する（blocked）契約・合成の条件は、計画に検査が無くても missing-check にしない（plan-skeleton の is_excluded と同じ集合）', () => {
  const r = planCheck(plan(), mutations(), ctxOf({ blocked: ['P1'] }));
  assert.equal(r.valid, true);
  const keys = keysOf(r);
  assert.ok(!keys.includes('missing-check:k1'), `契約 k1 は骨組みに出ないので欠けにしない: ${keys.join(', ')}`);
  assert.ok(!keys.includes('missing-check:c1'), `合成の条件 c1 は骨組みに出ないので欠けにしない: ${keys.join(', ')}`);
  // モデルの性質の判定（checkGaps）と同じ扱い: mp1 自身も欠けにならない
  assert.ok(!keys.includes('missing-check:mp1'), keys.join(', '));
});

test('SP-264-020: 問いに依存せず道具もある契約・合成の条件は、計画に検査が無ければ missing-check のまま（除く集合を広げすぎない）', () => {
  const keys = keysOf(planCheck(plan(), mutations(), ctxOf({ blocked: [] })));
  assert.ok(keys.includes('missing-check:k1'), keys.join(', '));
  assert.ok(keys.includes('missing-check:c1'), keys.join(', '));
  assert.ok(keys.includes('missing-check:mp1'), keys.join(', '));
});

test('SP-264-020: 道具が無い（prepare が失敗）契約・合成の条件は、従来どおり missing-check にしない', () => {
  const ctx = { ...ctxOf({ blocked: [] }), prepare: { ok: false } };
  const keys = keysOf(planCheck(plan(), mutations(), ctx));
  for (const id of ['k1', 'c1', 'mp1']) assert.ok(!keys.includes(`missing-check:${id}`), keys.join(', '));
});
