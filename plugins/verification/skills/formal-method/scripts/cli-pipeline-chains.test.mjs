// 1 体の直列の鎖の長さの上限（cli-contract.md の定数 MODEL_CHAIN_MAX・PLAN_CHAIN_MAX、architecture.md「担当の起動」）。
// - モデル化: モデルの task が MODEL_CHAIN_MAX を超えると、モデルの順に連続した区切りで ceil(n / MODEL_CHAIN_MAX) 個の束に
//   等分に近く分け（大きさの差は 1 以下）、1 つの呼び出しの中で束ごとに 1 体。以下なら今どおり 1 体。
// - 計画: 計画の task が PLAN_CHAIN_MAX を超えると、モデルの順に連続した束（各 PLAN_CHAIN_MAX 以下、等分に近く）に分け、
//   束ごとに呼び出しを順に 1 つずつ開く（各 1 体）。分割の担当は 1 つ目の呼び出しの先頭。以下なら呼び出しは 1 つ。
// 束の分け方は純関数 chainBundles（scripts/lib/call.mjs）で境界を照らし、run.mjs がそれを使うことは結合の 2 本で照らす。
// 結合の側の 16・40 は契約の値を直に書く（schemas.mjs の値との一致は lib/schemas-constants.test.mjs が照らす）。
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runScenario } from './test-fixtures/pipeline.mjs';
import { resultInvariants } from './test-fixtures/result-schema.mjs';
import { P, PART_SCENARIO } from './test-fixtures/pipeline-cases.mjs';
import { SM2_PROPS } from './test-fixtures/partition.mjs';

const MODEL_CHAIN_MAX = 16;
const PLAN_CHAIN_MAX = 40;
// export が無い時点でもファイルの他のテストを読み込めるよう、動的に読む
const loadCall = () => import('./lib/call.mjs');
const sizes = (bundles) => bundles.map((b) => b.length).sort((a, b) => b - a);
const range = (n) => Array.from({ length: n }, (_, i) => i);

// ---- 純関数 chainBundles(count, max) → 連続した index の配列の配列 ----

test('chainBundles: 0 件は束を作らない（[]）', async () => {
  const { chainBundles } = await loadCall();
  assert.equal(typeof chainBundles, 'function', 'scripts/lib/call.mjs が chainBundles を export しない');
  assert.deepEqual(chainBundles(0, MODEL_CHAIN_MAX), []);
});

test('chainBundles: 上限以下なら 1 つの束（境界 16・40 を含む）', async () => {
  const { chainBundles } = await loadCall();
  for (const [n, max] of [[1, 16], [16, 16], [1, 40], [40, 40]]) assert.deepEqual(chainBundles(n, max), [range(n)], `${n} 件・上限 ${max}`);
});

test('chainBundles: 上限を 1 つ超えると 2 つの束に等分に近く分ける（17 → 9 と 8、41 → 21 と 20）', async () => {
  const { chainBundles } = await loadCall();
  assert.deepEqual(sizes(chainBundles(17, 16)), [9, 8]);
  assert.deepEqual(sizes(chainBundles(41, 40)), [21, 20]);
  assert.deepEqual(sizes(chainBundles(80, 16)), [16, 16, 16, 16, 16], '割り切れれば上限ちょうどの束');
});

test('chainBundles: 束の数は ceil(n / max)、各束は max 以下、大きさの差は 1 以下、つなげると 0..n−1 の順', async () => {
  const { chainBundles } = await loadCall();
  for (let max = 1; max <= 20; max += 1) {
    for (let n = 0; n <= 100; n += 1) {
      const b = chainBundles(n, max);
      const at = `${n} 件・上限 ${max}: ${JSON.stringify(b)}`;
      assert.equal(b.length, Math.ceil(n / max), at);
      assert.ok(b.every((x) => x.length >= 1 && x.length <= max), at);
      if (b.length) assert.ok(Math.max(...b.map((x) => x.length)) - Math.min(...b.map((x) => x.length)) <= 1, at);
      assert.deepEqual(b.flat(), range(n), at);
    }
  }
});

// ---- 結合: run.mjs の段が束で担当を出す ----

// 性質ごとに別の行に置き、出所を共有させない（性質ごとに 1 つのモデル）。P1 は分割の候補を持つ SM2 の性質
const specWith = (n) => `# 対象\nR1: a と b の和は 0 以上。\n${range(n).map((i) => `R${i + 2}: v${i} は ${i} 以上である。`).join('\n')}\n`;
const extraProps = (n) => range(n).map((i) => P(`P${i + 2}`, i + 3));
// 実行体 partition-models はモデルを model_id の UTF-8 のバイト列の順に返す（crate の src/partition_models.rs）。これがモデルの順
const byBytes = (a, b) => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
const taskById = (harness) => new Map(harness.memory.tasks.map((x) => [x.task_id, x]));
// 呼び出しの worker ごとの task（claim と submit の next で受け取った順）
const workerTasks = (harness, call) => {
  const byId = taskById(harness);
  const ids = [...new Set(call.claims.map((c) => c.worker).filter(Boolean))].sort();
  return ids.map((w) => [...new Set(call.claims.filter((c) => c.worker === w && c.task_ids).flatMap((c) => c.task_ids))].map((id) => byId.get(id)).filter(Boolean));
};
const callsOf = (harness, stage) => harness.memory.calls.filter((c) => c.stage === stage);
const modelIdsOf = (tasks) => tasks.map((x) => x.context.model_id);
const noAgentFailure = (result) => assert.deepEqual((result.stop_report?.reasons ?? []).filter((r) => r.code === '担当の失敗'), [], '担当の失敗 が無い');

describe('cli-pipeline 鎖の上限', { concurrency: 2 }, () => {
  test('architecture 担当の起動: モデル 16 件（MODEL_CHAIN_MAX ちょうど）はモデル化の呼び出しの 1 体に順に並び、計画 16 件（PLAN_CHAIN_MAX 以下）の呼び出しは 1 つ', async (t) => {
    const files = { 'target/spec.md': specWith(15) };
    const { result, harness } = await runScenario(t, { files, scenario: PART_SCENARIO({ properties: [...SM2_PROPS, ...extraProps(15)] }) });
    assert.deepEqual(resultInvariants(result), []);
    const model = callsOf(harness, 'モデル化');
    assert.equal(model.length, 1, 'モデル化の呼び出しは 1 つ');
    assert.equal(model[0].workers.length, 1, 'MODEL_CHAIN_MAX 以下なら 1 体');
    const plan = callsOf(harness, '計画');
    assert.equal(plan.length, 1, 'PLAN_CHAIN_MAX 以下なら計画の呼び出しは 1 つ');
    assert.equal(plan[0].workers.length, 1);
    const [w] = workerTasks(harness, plan[0]);
    assert.equal(w[0].role, 'partition-author', '分割の担当が先頭');
    assert.equal(w.filter((x) => x.role === 'plan-author').length, 16);
    noAgentFailure(result);
  });

  test('architecture 担当の起動: モデル 41 件はモデル化の呼び出しの 3 体（14・14・13）にモデルの順の連続した区切りで並び、計画 41 件は呼び出し 2 つ（21・20、各 1 体）に順に分かれ、分割の担当は 1 つ目の先頭', async (t) => {
    const n = 41;
    const files = { 'target/spec.md': specWith(n - 1) };
    const { result, harness } = await runScenario(t, { files, scenario: PART_SCENARIO({ properties: [...SM2_PROPS, ...extraProps(n - 1)] }) });
    assert.deepEqual(resultInvariants(result), []);

    // モデル化: 1 つの呼び出しに ceil(41 / 16) = 3 体、束の大きさの差は 1 以下、つなげるとモデルの順
    const model = callsOf(harness, 'モデル化');
    assert.equal(model.length, 1, 'モデル化の呼び出しは 1 つ');
    assert.equal(model[0].workers.length, Math.ceil(n / MODEL_CHAIN_MAX), `モデル化の worker の行: ${model[0].workers.length}`);
    assert.ok(model[0].workers.every((w) => w.role === 'model-author'));
    const rows = workerTasks(harness, model[0]);
    assert.deepEqual(sizes(rows), [14, 14, 13], '束の大きさ');
    const modelOrder = modelIdsOf(rows.flat());
    assert.equal(new Set(modelOrder).size, n, 'モデルの task は 41 件で重ならない');
    assert.deepEqual(modelOrder, [...modelOrder].sort(byBytes), 'w01 から順に束をつなげるとモデルの順（各束はモデルの順の連続した区切り）');

    // 計画: 呼び出しが 2 つ、各 1 体、1 つ目の先頭に分割の担当、計画の task は 21 と 20 でモデルの順に連続
    const plan = callsOf(harness, '計画');
    assert.equal(plan.length, 2, `計画の呼び出しは束ごとに 1 つ（${plan.length}）`);
    for (const c of plan) assert.equal(c.workers.length, 1, `${c.callId} は 1 体`);
    const [first, second] = plan.map((c) => workerTasks(harness, c)[0]);
    assert.equal(first[0].role, 'partition-author', '分割の担当は 1 つ目の呼び出しの先頭');
    assert.ok(!second.some((x) => x.role === 'partition-author'), '2 つ目の呼び出しに分割の担当は無い');
    const plans = [first, second].map((ts) => ts.filter((x) => x.role === 'plan-author'));
    assert.deepEqual(sizes(plans), [21, 20], '計画の束の大きさ');
    assert.deepEqual(modelIdsOf(plans.flat()), modelOrder, '計画の task をつなげるとモデルの順');

    // 2 つ目の呼び出しは 1 つ目が閉じた後に開く
    const ids = plan.map((c) => c.callId);
    assert.ok(ids[0] < ids[1], `呼び出しの順: ${ids}`);
    const closed = harness.memory.closes.map((x) => x.call_id);
    const all = harness.memory.calls.map((c) => c.callId);
    assert.ok(closed.indexOf(ids[0]) >= 0 && closed.indexOf(ids[0]) < all.indexOf(ids[1]), '1 つ目の計画の呼び出しを閉じてから 2 つ目を開く');
    assert.equal(all.indexOf(ids[1]), all.indexOf(ids[0]) + 1, '計画の呼び出しは続けて開く');
    noAgentFailure(result);
  });

  test('architecture 担当の起動: 計画 41 件で 2 つ目の束の先頭のモデルの変異の id が 1 つ目の束の最後のモデルの受理済みの id と重なると、mutation-dup は 2 つ目の側に付き、2 つ目の plan-author だけが出し直し、直せば担当の失敗が無い', async (t) => {
    // 計画の呼び出しは束ごとに順（鎖）なので、前の束のモデルの受理は後の束の照合の時点で planParts にある（cli-contract.md の PLAN_CHAIN_MAX）。
    // 鎖の順は同時に 1 体だけが提出するので、plan-author の提出に来たモデルの順がそのままモデルの順。
    // 21 番目に来たモデル（1 つ目の束の最後）の変異の id を控え、22 番目に来たモデル（2 つ目の束の先頭）の 1 回目の提出をその id に重ねる
    const n = 41;
    const [lastOfFirst, firstOfSecond] = [21, 22];
    const order = [];
    const idOf = new Map();
    let dup = null;
    const editMutationsDraft = (d, ctx) => {
      if (!idOf.has(ctx.model_id)) { order.push(ctx.model_id); idOf.set(ctx.model_id, d.mutations[0].id); }
      if (dup !== null || order.length < firstOfSecond || ctx.model_id !== order[firstOfSecond - 1]) return d;
      dup = idOf.get(order[lastOfFirst - 1]);
      return { ...d, mutations: d.mutations.map((m) => ({ ...m, id: dup })) };
    };
    const files = { 'target/spec.md': specWith(n - 1) };
    const { result, harness, status } = await runScenario(t, { files, scenario: PART_SCENARIO({ properties: [...SM2_PROPS, ...extraProps(n - 1)], editMutationsDraft }) });
    assert.deepEqual(resultInvariants(result), []);
    assert.equal(order.length, n, `plan-author に来たモデルは 41 件: ${order.length}`);
    assert.equal(typeof dup, 'string', '重ねた変異の id を決められた');

    // 重ねた 2 つのモデルは、計画の呼び出しの 1 つ目の最後と 2 つ目の先頭にある
    // （呼び出しの数・順は上のテストが照らす。ここは束ごとの 1 体の task の並びだけを見て、束の 2 体が同時に走る形でも照合の結果で落とす）
    const rows = callsOf(harness, '計画').flatMap((c) => workerTasks(harness, c));
    assert.equal(rows.length, 2, `計画の担当は束ごとに 1 体（${rows.length}）`);
    const [first, second] = rows.map((ts) => ts.filter((x) => x.role === 'plan-author'));
    const srcTask = first.at(-1);
    const dupTask = second[0];
    assert.equal(srcTask.context.model_id, order[lastOfFirst - 1], '重ね元は 1 つ目の束の最後のモデル');
    assert.equal(dupTask.context.model_id, order[firstOfSecond - 1], '重ねたのは 2 つ目の束の先頭のモデル');

    // mutation-dup の欠陥は 2 つ目の側に付き、2 つ目の plan-author だけが出し直す
    const keys = JSON.parse(readFileSync(join(status.run_dir, 'ledger.json'), 'utf8')).revisions.flatMap((r) => r.defects.map((d) => d.key));
    assert.ok(keys.includes(`mutation-dup:${dup}`), `mutation-dup:${dup} の欠陥がある: ${keys.join()}`);
    const submitsOf = (task) => harness.memory.submits.filter((x) => x.task_id === task.task_id).length;
    assert.ok(submitsOf(dupTask) >= 2, `2 つ目の束の先頭の plan-author が出し直す（${submitsOf(dupTask)} 回）`);
    assert.equal(submitsOf(srcTask), 1, '1 つ目の束の最後の plan-author は出し直さない');
    const revised = harness.memory.tasks.filter((x) => x.role === 'plan-author' && submitsOf(x) >= 2).map((x) => x.context.model_id);
    assert.deepEqual(revised, [dupTask.context.model_id], '出し直すのは重ねたモデルの plan-author だけ');
    noAgentFailure(result);
  });
});
