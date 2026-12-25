// 二重返金防止の例を fm-run の契約の並び（段 0〜8）で流すテスト用の駆動（#441）。
// 判定は本物の formal-method-core と本物の z3 が出す（run-checks に executable_override を渡さない）。
// LLM が担う段（抽出・モデル化・意味の確認）は固定の契約で代える。合否の値（verdict・status）は決め打ちせず、core の出力から取る。
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { callCore } from './verification-core.mjs';

const sha256 = (s) => `sha256:${createHash('sha256').update(s).digest('hex')}`;

// 外部の返金が終わった後・結果の保存の前に失敗し、再試行する。
// 冪等キーがあれば外部は同じ要求を重ねて返金しない（r2 = r1）。無ければ再試行は保存を確かめられず、もう一度返金する（r2 = r1 + 1）。
// idempotent=false は冪等性の前提（p_prem）を落とした版。
export function refundQuery({ idempotent, vacuous = false }) {
  return [
    '(declare-const idem Bool)',
    '(declare-const r1 Int)',
    '(declare-const saved Bool)',
    '(declare-const r2 Int)',
    // 1 回目の外部の返金は済み、結果は保存されていない（保存の前の失敗）。
    `(assert (! (and (= r1 1) (not saved)${idempotent ? ' idem' : ''}${vacuous ? ' (= r1 2)' : ''}) :named p_prem))`,
    '(assert (! (and (=> idem (= r2 r1)) (=> (not idem) (= r2 (+ r1 1)))) :named p_rule))',
    '(assert (! (not (<= r2 1)) :named p_goal))',
    '(check-sat)',
    '',
  ].join('\n');
}

// 前提と規則だけが同時に成り立つこと（空虚な unsat でないこと）の確認。
export function refundSanity({ idempotent, vacuous = false }) {
  return [
    '(declare-const idem Bool)',
    '(declare-const r1 Int)',
    '(declare-const r2 Int)',
    `(assert (and (= r1 1)${idempotent ? ' idem' : ''}${vacuous ? ' (= r1 2)' : ''}))`,
    '(assert (and (=> idem (= r2 r1)) (=> (not idem) (= r2 (+ r1 1)))))',
    '(check-sat)',
    '',
  ].join('\n');
}

// workspace の spec（仕様の文書）と unitDocs（設計単位の文書）を対象に fm-run の契約を stateDir に書く。結果の要点を返す。
export function runRefundFm({ workspace, stateDir, specRel, unitRels = [], quote, idempotent, vacuous = false, runId = 'run-refund', expected = null }) {
  for (const d of ['out/models', 'out/mutations', 'out/reviews', 'q']) mkdirSync(path.join(stateDir, d), { recursive: true });
  const targets = [specRel, ...unitRels].map((rel, i) => ({ id: `t${i + 1}`, kind: 'requirements', location: rel }));
  const intake = callCore('intake', {
    request: { targets, goals: [{ id: 'g1', text: '同じ返金要求に対して外部の返金は高々 1 回' }] },
    workspace, state_dir: stateDir, run_id: runId, created_at: '2026-12-23T00:00:00Z',
  });
  if (!intake.ok) throw new Error(`intake: ${JSON.stringify(intake)}`);
  const reqDigest = sha256(readFileSync(path.join(stateDir, 'out', 'request.json'), 'utf8'));
  const manDigest = sha256(readFileSync(path.join(stateDir, 'out', 'manifest.json'), 'utf8'));
  const meta = (kind, input_digests, at) => ({ schema_version: '1', contract_kind: kind, run_id: runId, input_digests, created_at: `2026-12-23T00:00:0${at}Z` });
  const ok = (sub, input) => { const r = callCore(sub, input); if (r.ok === false) throw new Error(`${sub}: ${JSON.stringify(r)}`); return r; };

  // 段 1: 仕様の不変条件の行を要素にする。
  const specText = readFileSync(path.join(workspace, specRel), 'utf8');
  const lines = specText.split('\n');
  const lineNo = lines.findIndex((l) => l.includes(quote)) + 1;
  if (lineNo < 1) throw new Error(`仕様に ${quote} が無い`);
  const skel = callCore('extract-skeleton', { target_id: 't1', files: [{ path: specRel, text: true, lines: lines.length }], scope: [{ file: specRel, spans: null }], references: [] });
  const elements = [{ id: 'e1', source: { target_id: 't1', file: specRel, span: `L${lineNo}-L${lineNo}`, quote_hash: sha256(quote) } }];
  const properties = [{ id: 'p1', source_ids: ['e1'], formalizable: true, nonformal_reason: null }];
  const invContract = { meta: meta('inventory', [{ contract: 'request', path: 'out/request.json', digest: reqDigest }, { contract: 'manifest', path: 'out/manifest.json', digest: manDigest }], 2),
    payload: { elements, properties, external_dependencies: skel.external_dependencies, scanned: skel.scanned,
      verifiability: properties.map((p) => ({ property_id: p.id, gaps: [] })) } };
  ok('validate-contract', { expected_space: 'inventory', contract: invContract });
  writeFileSync(path.join(stateDir, 'out', 'inventory.json'), JSON.stringify(invContract));
  const invDigest = sha256(JSON.stringify(invContract));

  // 段 2: モデル。
  const pm = callCore('partition-models', { properties: properties.map((p) => ({ id: p.id, source_ids: p.source_ids, formalizable: p.formalizable })), previous: [] });
  const modelId = pm.models[0].model_id;
  const mpId = `${modelId}.p1`;
  const mr = callCore('mapping-rows', { model_id: modelId, properties, elements: elements.map((e) => ({ id: e.id, source: { target_id: e.source.target_id, file: e.source.file, span: e.source.span } })) });
  const propQuery = refundQuery({ idempotent, vacuous });
  const sanQuery = refundSanity({ idempotent, vacuous });
  writeFileSync(path.join(stateDir, 'q', `${mpId}.smt2`), propQuery);
  writeFileSync(path.join(stateDir, 'q', 'san1.smt2'), sanQuery);
  const modelObj = { model_id: modelId, properties: [{ id: mpId, query_ref: `q/${mpId}.smt2`, clauses: [{ name: 'p_prem', role: 'premise' }, { name: 'p_rule', role: 'rule' }, { name: 'p_goal', role: 'goal' }], sanity: [] }] };
  ok('check-model', { model: modelObj, smt_files: { [`q/${mpId}.smt2`]: propQuery } });
  const modelContract = { meta: meta('model', [{ contract: 'inventory', path: 'out/inventory.json', digest: invDigest }], 3),
    payload: { model_id: modelId, formalism: 'smt-lib', states: [], events: [], transitions: [], queries: [`q/${mpId}.smt2`], properties: modelObj.properties } };
  ok('validate-contract', { expected_space: 'model', contract: modelContract });
  writeFileSync(path.join(stateDir, 'out', 'models', `${modelId}.json`), JSON.stringify(modelContract));
  const modelDigest = sha256(JSON.stringify(modelContract));
  const mappingContract = { meta: meta('mapping', [{ contract: 'inventory', path: 'out/inventory.json', digest: invDigest }, { contract: 'model', path: `out/models/${modelId}.json`, digest: modelDigest }], 3),
    payload: { rows: mr.rows.map((r) => ({ row_id: r.row_id, property_id: r.property_id, relation: '形式化', model_element: mpId })) } };
  ok('validate-contract', { expected_space: 'mapping', contract: mappingContract });
  writeFileSync(path.join(stateDir, 'out', 'mapping.json'), JSON.stringify(mappingContract));
  const mappingDigest = sha256(JSON.stringify(mappingContract));

  // 段 3: 分割しない。
  const g = callCore('derive-graph', { models: [{ ref: `out/models/${modelId}.json`, model: modelObj }], smt_files: { [`q/${mpId}.smt2`]: propQuery } });
  const decs = g.candidates.map((c) => ({ candidate_id: c.id, adopted: false, reason: '単一モデル' }));
  const asm = callCore('partition-assemble', { candidates: g.candidates.map((c) => ({ id: c.id, nodes: c.nodes })), graph_edges: g.graph.edges.map((e) => ({ id: e.id, from: e.from, to: e.to, kind: e.kind })), decisions: decs, boundaries: [] });
  const partPayload = { decisions: decs, adopted: asm.adopted, parts: asm.parts, boundaries: asm.boundaries, contracts: [], composition_conditions: [] };
  const compose = ok('check-compose', { partitions: partPayload, candidates: g.candidates.map((c) => ({ id: c.id })), graph: g.graph, models: [{ id: modelId, property_ids: [mpId] }], smt_files: {} });
  const partContract = { meta: meta('partitions', [{ contract: 'model', path: `out/models/${modelId}.json`, digest: modelDigest }, { contract: 'mapping', path: 'out/mapping.json', digest: mappingDigest }], 4),
    payload: { graph: g.graph, candidates: g.candidates, ...partPayload, criteria: g.criteria, correspondence: compose.correspondence, reason: '単一モデル' } };
  ok('validate-contract', { expected_space: 'partitions', contract: partContract });
  writeFileSync(path.join(stateDir, 'out', 'partitions.json'), JSON.stringify(partContract));

  // 段 4: 計画。
  const pSkel = callCore('plan-skeleton', { models: [{ model_id: modelId, properties: [{ id: mpId, inventory_property_ids: ['p1'], query_ref: `q/${mpId}.smt2`, sanity: [{ query_ref: 'q/san1.smt2' }] }] }], partitions: null, excluded_property_ids: [], targets: [{ target_id: mpId, tool_time_limit_seconds: 10, assumptions: [], scope: 'all' }] });
  const sel = [{ property_id: 'p1', candidates: [{ role: '実行基盤', name: 'rust' }, { role: '検証器', name: 'z3' }], chosen: { tool: 'z3', formalism: 'smt-lib', guarantee: '範囲を限った検査', reason_code: 'bound-small-smt', reason: '再試行 1 回の返金回数の上界' },
    facts: { kind: 'quantity_bound', state_space: 'small', certificate: 'none', smt_expressible: true } }];
  ok('check-plan', { plan: { selection: sel, checks: pSkel.checks, sanity: pSkel.sanity }, models: [{ id: mpId, model_id: modelId, inventory_property_ids: ['p1'], query_ref: `q/${mpId}.smt2`, clause_names: ['p_prem', 'p_rule', 'p_goal'] }], eligible: ['p1'], property_ids: ['p1'], smt_files: { [`q/${mpId}.smt2`]: propQuery, 'q/san1.smt2': sanQuery } });
  const planContract = { meta: meta('plan', [{ contract: 'model', path: `out/models/${modelId}.json`, digest: modelDigest }], 5), payload: { selection: sel, checks: pSkel.checks, sanity: pSkel.sanity, mutations: [], unavailable: [] } };
  ok('validate-contract', { expected_space: 'plan', contract: planContract });
  writeFileSync(path.join(stateDir, 'out', 'plan.json'), JSON.stringify(planContract));

  // 段 5: 本物の z3。
  const runOut = callCore('run-checks', { state_dir: stateDir, now: '2026-12-23T00:00:06Z' });
  if (!runOut.ok) throw new Error(`run-checks: ${JSON.stringify(runOut)}`);
  const propExec = runOut.executed.find((e) => e.kind === 'property');
  const sanExec = runOut.executed.find((e) => e.kind === 'sanity');
  // expected を渡すと、性質の検査の期待を書き換えた計画を流していた版の run-checks が残した証拠を作る（今の run-checks はその計画を流さない）。
  // 反例の記録を成功に直し、どの記録の計画の digest も、最後に置く書き換えた計画のものにする。
  let expectedPlan = null;
  if (expected) {
    const checks = pSkel.checks.map((c) => ({ ...c, expected }));
    expectedPlan = JSON.stringify({ ...planContract, payload: { ...planContract.payload, checks } });
    for (const e of [propExec, sanExec]) {
      const file = path.join(stateDir, e.path);
      const record = JSON.parse(readFileSync(file, 'utf8'));
      record.meta.input_digests.find((d) => d.path === 'out/plan.json').digest = sha256(expectedPlan);
      if (e === propExec) {
        e.verdict = '成功';
        e.end = { ...e.end, tool_result: '満たす' };
        Object.assign(record.payload, { verdict: e.verdict, end: e.end, counterexample: null });
      }
      const text = JSON.stringify(record);
      writeFileSync(file, text);
      e.sha256 = sha256(text);
    }
  }
  const propCheck = JSON.parse(readFileSync(path.join(stateDir, propExec.path), 'utf8')).payload;
  const rawOutput = (propCheck.evidence_paths || []).map((p) => readFileSync(path.join(stateDir, p), 'utf8')).join('\n');

  // 段 6・7: 意味の確認は成り立つとして固定（LLM の段）。
  const revItems = [{ ref: 'fidelity:p1', result: '成り立つ' }];
  const tally = callCore('review-tally', { findings: [], items: revItems });
  const revContract = { meta: meta('reviews', [{ contract: 'checks', path: propExec.path, digest: propExec.sha256 }], 7),
    payload: { aspect: 'fidelity', reviewer_model: 'independent-model', passed_inputs: [{ contract: 'checks', path: propExec.path, digest: propExec.sha256 }], items: revItems, findings: [], judgments: [], result: tally.result } };
  ok('validate-contract', { expected_space: 'reviews', contract: revContract });
  const revDigest = sha256(JSON.stringify(revContract));

  // 段 8: 判定の集約。反例の有無は z3 の判定から取る。
  const det = callCore('check-det', { checks: [{ id: propExec.check_id, kind: 'property', end: propExec.end }] });
  const verdict = det.checks[0].verdict;
  const counterexample = propExec.verdict === '反例';
  const agg = callCore('aggregate', {
    state_dir: stateDir,
    properties: [{ id: 'p1', facts: { check_verdicts: [verdict], formalizable: true, depends_on_question: false, correspondence: true, meaning_confirmed: tally.result === '成り立つ', deterministic_confirmed: det.confirmations[0].result === '成り立つ', composition_applies: partPayload.adopted, composition_confirmed: false, detection_performed: true, detection_confirmed: true, alternative_confirmed: false, no_suitable_tool: false } }],
    confirmations_unresolved: tally.result !== '成り立つ', uncovered_combinations: 0, pending_questions: 0, all_records_saved: true, detection_unconfirmed: 0, has_counterexample: counterexample, has_unrunnable: false,
  });
  if (expectedPlan) writeFileSync(path.join(stateDir, 'out', 'plan.json'), expectedPlan);
  const resultContract = { meta: meta('result', [{ contract: 'reviews', path: 'out/reviews/fidelity.json', digest: revDigest }], 9),
    payload: {
      status: agg.status, verified_scope: { files: [specRel, ...unitRels], property_ids: ['p1'] }, properties: agg.properties, checks: det.checks, models: [modelContract.payload],
      confirmations: { deterministic: [{ name: 'check-det', ok: true }], meaning: [{ aspect: 'fidelity', status: tally.result }], judgments: [] },
      unverified: agg.properties.filter((p) => !(p.verdict || []).includes('検証済み')).map((p) => ({ property_id: p.id, verdict: p.verdict })),
      counterexamples: counterexample ? [{ property_id: 'p1', check_id: propExec.check_id, witness: propCheck.counterexample && propCheck.counterexample.witness }] : [],
      causes: [], questions: [], records: { report: 'report.md' }, performance: runOut.performance,
    } };
  ok('validate-contract', { expected_space: 'result', contract: resultContract });
  writeFileSync(path.join(stateDir, 'out', 'result.json'), JSON.stringify(resultContract));
  return { propExec, sanExec, propCheck, rawOutput, verdict, aggregate: agg, counterexample };
}
