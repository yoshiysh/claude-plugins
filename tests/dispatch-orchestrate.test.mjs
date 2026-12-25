import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Workflow } from '../plugins/workflow/skills/dynamic-workflow-runner/scripts/runtime/runtime.mjs';
import { readSourceMetadata } from '../plugins/workflow/skills/dynamic-workflow-runner/scripts/runtime/source.mjs';
import { bodyLiteral } from './helpers/workflow-source.mjs';

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const skillDir = join(repoRoot, 'plugins', 'research', 'skills', 'dispatch');
const sourcePath = join(skillDir, 'scripts', 'orchestrate.js');

function fakeBackend(profile, calls) {
  const plan = profile === 'codex_host_default'
    ? { round_goal: 'Check the behavior.', subagents: [{ label: 'inspect', role: 'inspector', prompt: 'Inspect evidence.', needs_verification: true, verification_reason: 'The conclusion will inform synthesis.' }] }
    : { round_goal: 'Check the behavior.', subagents: [{ label: 'inspect', role: 'inspector', model: 'sonnet', effort: 'medium', prompt: 'Inspect evidence.', needs_verification: true, verification_reason: 'The conclusion will inform synthesis.', verifier_model: 'haiku' }] };
  return {
    async run(prompt, options) {
      calls.push({ prompt, options });
      switch (options.phase) {
        case 'Plan': return plan;
        case 'Execute': return 'The inspected evidence supports the claim.';
        case 'Verify': return { verdict: 'CONFIRMED', concerns: [], notes: 'Checked the evidence.' };
        case 'Evaluate': return { status: 'converged', round_summary: 'Evidence checked.', new_findings: [], open_questions: [], justification: 'The supplied evidence supports the answer.' };
        case 'Synthesize': return 'The evidence supports the claim.';
        default: throw new Error(`unexpected phase ${options.phase}`);
      }
    },
  };
}

async function runProfile(executionProfile) {
  const testRoot = await mkdtemp(join(tmpdir(), 'dispatch-profile-test-'));
  const runDir = join(testRoot, 'run');
  const calls = [];
  try {
    const sourceText = await readFile(sourcePath, 'utf8');
    const sourceMeta = readSourceMetadata(sourceText);
    const args = { skillDir, topic: 'Check the behavior.', ...(executionProfile === 'codex_host_default' ? { executionProfile } : {}), maxRounds: 1, subagentsPerRoundCap: 1 };
    const limits = sourceMeta.limits;
    const result = await Workflow({
      scriptPath: sourcePath,
      args,
    }, {
      backend: fakeBackend(executionProfile, calls),
      runDir,
      trustedSource: true,
      ...limits,
    });
    return { result, calls, limits, args, hardSubagentsCap: bodyLiteral(sourceText, 'HARD_SUBAGENTS_CAP') };
  } finally {
    await rm(testRoot, { recursive: true, force: true });
  }
}

test('Claude native profile preserves explicit model and effort selection', async () => {
  const { result, calls, args, hardSubagentsCap } = await runProfile('claude_native');
  assert.equal(result.execution_profile, 'claude_native');
  assert.equal(result.model_map_disclosure.provider, 'native Claude Workflow');
  assert.equal(Object.hasOwn(args, 'executionProfile'), false);
  const planSchemaMaxItems = calls.find(({ options }) => options.phase === 'Plan').options.schema.properties.subagents.maxItems;
  assert.equal(planSchemaMaxItems, hardSubagentsCap);
  assert.deepEqual(calls.map(({ options }) => [options.phase, options.model, options.effort]), [
    ['Plan', 'fable', 'high'],
    ['Execute', 'sonnet', 'medium'],
    ['Verify', 'haiku', undefined],
    ['Evaluate', 'fable', 'high'],
    ['Synthesize', 'fable', 'high'],
  ]);
});

test('Codex host-default profile keeps separate roles, omits model/effort, and exposes canonical meta limits', async () => {
  const { result, calls, limits, hardSubagentsCap } = await runProfile('codex_host_default');
  assert.equal(result.execution_profile, 'codex_host_default');
  assert.deepEqual(Object.values(result.model_map_disclosure.roles), Array(5).fill('Codex host-default'));
  assert.equal(result.model_map_disclosure.model_equivalence_claimed, false);
  assert.match(result.model_map_disclosure.model_id_visibility, /not exposed/);
  assert.match(result.model_map_disclosure.selection_evidence, /origin=host-default/);
  const planSchemaMaxItems = calls.find(({ options }) => options.phase === 'Plan').options.schema.properties.subagents.maxItems;
  assert.equal(planSchemaMaxItems, hardSubagentsCap);
  const routedRoles = [
    ['Plan', 'planner'],
    ['Verify', 'verifier'],
    ['Evaluate', 'evaluator'],
    ['Synthesize', 'synthesis'],
  ];
  for (const [phase, role] of routedRoles) {
    const prompt = calls.find(({ options }) => options.phase === phase).prompt;
    assert.match(prompt, new RegExp(`references/codex-host-default/${role}-role\\.md`));
  }
  assert.deepEqual(result.model_map_disclosure.required_runner_limits, { ...limits });
  assert.deepEqual(calls.map(({ options }) => options.phase), ['Plan', 'Execute', 'Verify', 'Evaluate', 'Synthesize']);
  for (const { options } of calls) {
    assert.equal(Object.hasOwn(options, 'model'), false);
    assert.equal(Object.hasOwn(options, 'effort'), false);
  }
  assert.match(calls.find(({ options }) => options.phase === 'Execute').prompt, /Do not identify yourself as Claude Fable 5/);
});

test('meta.limits covers the worst case of the body caps and the body keeps an exact copy (native Workflow does not bind meta in the body)', async () => {
  const source = await readFile(sourcePath, 'utf8');
  const limits = readSourceMetadata(source).limits;
  const rounds = bodyLiteral(source, 'HARD_MAX_ROUNDS');
  const cap = bodyLiteral(source, 'HARD_SUBAGENTS_CAP');
  assert.deepEqual(bodyLiteral(source, 'CODEX_RUNNER_LIMITS'), { ...limits });
  assert.equal(limits.maxAgents, rounds * (2 + 2 * cap) + 1, 'plan/evaluate plus capped execute/verify calls per round and synthesis');
  const fanoutWaves = Math.ceil(cap / limits.concurrency);
  assert.ok(limits.timeoutMs >= (rounds * (2 + 2 * fanoutWaves) + 1) * limits.agentTimeoutMs, 'sequential agent timeouts of every round and synthesis');
  assert.ok(bodyLiteral(source, 'DEFAULT_MAX_ROUNDS') <= rounds);
  assert.ok(bodyLiteral(source, 'DEFAULT_SUBAGENTS_CAP') <= cap);
  assert.equal(readSourceMetadata(source).caps, undefined, 'caps live only in the body');
  assert.equal(readSourceMetadata(source).defaults, undefined, 'defaults live only in the body');
});

const REJECT = Symbol('reject');
const FILLED = Symbol('filled');

function settle(value) {
  if (value === REJECT) throw new Error('agent failed');
  return value;
}

// runner は agent() の throw を null に変えるので、throw が parallel() の要素の null になる native の経路は本体を直に流して起こす。
async function runNative(rounds, maxRounds) {
  const source = await readFile(sourcePath, 'utf8');
  const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
  const body = new AsyncFunction('agent', 'parallel', 'phase', 'log', 'args', source.replace(/^export const meta = /, 'const meta = '));
  const parallel = (thunks) => Promise.all(thunks.map((thunk) => Promise.resolve().then(thunk).catch(() => null)));
  const planned = rounds.map(({ checks }, r) => checks?.map(({ execute = FILLED, verify, ...spec }, i) => {
    const prompt = `Task ${r + 1}/${i + 1}.`;
    const output = `Output of task ${r + 1}/${i + 1}.`;
    return { spec: { model: 'opus', effort: 'low', needs_verification: true, prompt, ...spec }, output, execute: execute === FILLED ? output : execute, verify };
  }));
  // label は重複しうるので、偽の役は一意な prompt と出力でどの調査かを引く。
  const tasks = planned.flatMap((round) => round ?? []);
  const calls = [];
  let round = 0;
  const agent = async (prompt, options) => {
    calls.push({ prompt, options });
    switch (options.phase) {
      case 'Plan': {
        const specs = planned[round++];
        return specs ? { round_goal: `Goal ${round}.`, subagents: specs.map(({ spec }) => spec) } : null;
      }
      case 'Execute': return settle(tasks.find(({ spec }) => spec.prompt === prompt).execute);
      case 'Verify': return settle(tasks.find(({ output }) => prompt.includes(output))?.verify);
      case 'Evaluate': return { round_summary: `Summary ${round}.`, new_findings: [], open_questions: [], justification: 'Because.', ...rounds[round - 1].evaluation };
      case 'Synthesize': return 'Synthesis.';
      default: throw new Error(`unexpected phase ${options.phase}`);
    }
  };
  const result = await body(agent, parallel, () => {}, () => {}, { skillDir, topic: 'Check the behavior.', maxRounds });
  return { result, calls };
}

function promptsOf(calls, phase) {
  return calls.filter(({ options }) => options.phase === phase).map(({ prompt }) => prompt);
}

function section(prompt, heading) {
  const found = prompt.split('\n\n# ').find((part) => part.startsWith(heading));
  assert.ok(found, `prompt has the section ${heading}`);
  return found.slice(found.indexOf('\n') + 1);
}

test('every combination of executor and verifier results leaves one row with the specified outcome', async () => {
  const judged = (verdict) => ({ verdict, concerns: ['A concern.'], notes: 'A note.' });
  const found = { concerns: ['A concern.'], notes: 'A note.' };
  const none = { concerns: [], notes: '' };
  const executions = { filled: FILLED, null: null, empty: '', reject: REJECT };
  const verifications = [
    ['not requested', { needs_verification: false, verify: judged('CONFIRMED') }, { outcome: 'NOT_REQUESTED', ...none }, 0],
    ['CONFIRMED', { verify: judged('CONFIRMED') }, { outcome: 'CONFIRMED', ...found }, 1],
    ['PLAUSIBLE', { verify: judged('PLAUSIBLE') }, { outcome: 'PLAUSIBLE', ...found }, 1],
    ['REFUTED', { verify: judged('REFUTED') }, { outcome: 'REFUTED', ...found }, 1],
    ['INSUFFICIENT', { verify: judged('INSUFFICIENT') }, { outcome: 'INSUFFICIENT', ...found }, 1],
    ['null', { verify: null }, { outcome: 'VERIFIER_FAILED', ...none }, 1],
    ['reject', { verify: REJECT }, { outcome: 'VERIFIER_FAILED', ...none }, 1],
  ];
  const actual = {};
  const expected = {};
  for (const [executionName, execute] of Object.entries(executions)) {
    for (const [verificationName, input, row, verifierCalls] of verifications) {
      const name = `executor ${executionName} / verifier ${verificationName}`;
      const { result, calls } = await runNative([{
        checks: [{ label: 'inspect', role: 'inspector', verification_reason: 'It matters.', execute, ...input }],
        evaluation: { status: 'converged' },
      }], 1);
      actual[name] = { checks: result.history[0].checks, verifierCalls: promptsOf(calls, 'Verify').length };
      const identity = { id: 'r1-1', label: 'inspect', role: 'inspector', verification_reason: 'It matters.' };
      expected[name] = executionName === 'filled'
        ? { checks: [{ ...identity, ...row }], verifierCalls }
        : { checks: [{ ...identity, outcome: 'NO_OUTPUT', ...none }], verifierCalls: 0 };
    }
  }
  assert.deepEqual(actual, expected);
});

test('failures before other checks neither shift verdicts between rows nor change which agents start', async () => {
  const { result, calls } = await runNative([{
    checks: [
      { label: 'same', role: 'first', verification_reason: 'Reason 1.', execute: REJECT, verify: { verdict: 'CONFIRMED', notes: 'Unused.' } },
      { label: 'same', role: 'second', verification_reason: 'Reason 2.', verifier_model: 'haiku', verify: { verdict: 'CONFIRMED', concerns: ['Concern 2.'], notes: 'Note 2.' } },
      { label: 'same', role: 'third', verification_reason: 'Reason 3.', verify: { verdict: 'REFUTED', concerns: ['Concern 3.'], notes: 'Note 3.' } },
      { label: 'skipped', role: 'fourth', verification_reason: 'Reason 4.', needs_verification: false },
      { label: 'unverified', role: 'fifth', verification_reason: 'Reason 5.', verify: REJECT },
      { label: 'terse', role: 'sixth', verification_reason: 'Reason 6.', verify: { verdict: 'PLAUSIBLE', notes: 'Note 6.' } },
    ],
    evaluation: { status: 'continue' },
  }], 1);
  assert.deepEqual(calls.map(({ options }) => [options.phase, options.label, options.model, options.effort]), [
    ['Plan', 'plan-r1', 'fable', 'high'],
    ['Execute', 'same-r1', 'opus', 'low'],
    ['Execute', 'same-r1', 'opus', 'low'],
    ['Execute', 'same-r1', 'opus', 'low'],
    ['Execute', 'skipped-r1', 'opus', 'low'],
    ['Execute', 'unverified-r1', 'opus', 'low'],
    ['Execute', 'terse-r1', 'opus', 'low'],
    ['Verify', 'verify-same-r1', 'haiku', undefined],
    ['Verify', 'verify-same-r1', 'sonnet', undefined],
    ['Verify', 'verify-unverified-r1', 'sonnet', undefined],
    ['Verify', 'verify-terse-r1', 'sonnet', undefined],
    ['Evaluate', 'eval-r1', 'fable', 'high'],
    ['Synthesize', undefined, 'fable', 'high'],
  ]);
  assert.deepEqual([result.rounds_run, result.termination_reason], [1, 'max_rounds']);
  const checks = [
    { id: 'r1-1', label: 'same', role: 'first', outcome: 'NO_OUTPUT', verification_reason: 'Reason 1.', concerns: [], notes: '' },
    { id: 'r1-2', label: 'same', role: 'second', outcome: 'CONFIRMED', verification_reason: 'Reason 2.', concerns: ['Concern 2.'], notes: 'Note 2.' },
    { id: 'r1-3', label: 'same', role: 'third', outcome: 'REFUTED', verification_reason: 'Reason 3.', concerns: ['Concern 3.'], notes: 'Note 3.' },
    { id: 'r1-4', label: 'skipped', role: 'fourth', outcome: 'NOT_REQUESTED', verification_reason: 'Reason 4.', concerns: [], notes: '' },
    { id: 'r1-5', label: 'unverified', role: 'fifth', outcome: 'VERIFIER_FAILED', verification_reason: 'Reason 5.', concerns: [], notes: '' },
    { id: 'r1-6', label: 'terse', role: 'sixth', outcome: 'PLAUSIBLE', verification_reason: 'Reason 6.', concerns: [], notes: 'Note 6.' },
  ];
  assert.deepEqual(result.history[0].checks, checks);
  assert.deepEqual(JSON.parse(section(promptsOf(calls, 'Evaluate')[0], '今回のラウンドのデータ')), {
    round: 1,
    goal: 'Goal 1.',
    results: [
      { id: 'r1-2', label: 'same', role: 'second', output: 'Output of task 1/2.' },
      { id: 'r1-3', label: 'same', role: 'third', output: 'Output of task 1/3.' },
      { id: 'r1-4', label: 'skipped', role: 'fourth', output: 'Output of task 1/4.' },
      { id: 'r1-5', label: 'unverified', role: 'fifth', output: 'Output of task 1/5.' },
      { id: 'r1-6', label: 'terse', role: 'sixth', output: 'Output of task 1/6.' },
    ],
    checks,
  });
});

test('planner, evaluator, and synthesis receive the same history that is returned', async () => {
  const check = { label: 'inspect', role: 'inspector', verification_reason: 'It matters.', verify: { verdict: 'REFUTED', concerns: ['A concern.'], notes: 'A note.' } };
  const round = (number, status) => ({
    checks: [check],
    evaluation: { status, new_findings: [{ finding: `Finding ${number}.`, check_ids: [`r${number}-1`] }], open_questions: [`Question ${number}.`] },
  });
  const { result, calls } = await runNative([round(1, 'continue'), round(2, 'continue'), round(3, 'converged')], 4);
  assert.deepEqual([result.rounds_run, result.termination_reason], [3, 'converged']);
  const planHistory = promptsOf(calls, 'Plan').map((prompt) => section(prompt, 'これまでのラウンド履歴'));
  const evaluationHistory = promptsOf(calls, 'Evaluate').map((prompt) => section(prompt, 'これまでのラウンド履歴'));
  assert.equal(planHistory[0], '(初回ラウンド。まだ履歴なし)');
  assert.equal(evaluationHistory[0], '(初回ラウンド)');
  assert.deepEqual(result.history[1], {
    round: 2,
    goal: 'Goal 2.',
    summary: 'Summary 2.',
    checks: [{ id: 'r2-1', label: 'inspect', role: 'inspector', outcome: 'REFUTED', verification_reason: 'It matters.', concerns: ['A concern.'], notes: 'A note.' }],
    findings: [{ finding: 'Finding 2.', check_ids: ['r2-1'] }],
    open_questions: ['Question 2.'],
  });
  const historyBefore = (number) => JSON.stringify(result.history.slice(0, number - 1), null, 2);
  assert.deepEqual(planHistory.slice(1), [historyBefore(2), historyBefore(3)]);
  assert.deepEqual(evaluationHistory.slice(1), [historyBefore(2), historyBefore(3)]);
  assert.equal(section(promptsOf(calls, 'Synthesize')[0], '全ラウンドの履歴'), JSON.stringify(result.history, null, 2));
});

test('check_ids keep only ids that exist by that round, once each and in order', async () => {
  const checks = [
    { label: 'inspect', role: 'inspector', verification_reason: '', needs_verification: false },
    { label: 'broken', role: 'inspector', verification_reason: '', execute: null },
  ];
  const { result } = await runNative([
    { checks, evaluation: { status: 'continue', new_findings: [
      { finding: 'Repeated ids, one of them without output.', check_ids: ['r1-2', 'r1-1', 'r1-2'] },
      { finding: 'Only an id of a later round and an unknown id.', check_ids: ['r2-1', 'inspect'] },
      { finding: 'No ids.', check_ids: [] },
    ] } },
    { checks, evaluation: { status: 'converged', new_findings: [
      { finding: 'Past, unknown, and current ids.', check_ids: ['r2-1', 'r2-3', 'r1-2'] },
    ] } },
  ], 2);
  assert.deepEqual(result.history.map(({ findings }) => findings), [
    [
      { finding: 'Repeated ids, one of them without output.', check_ids: ['r1-2', 'r1-1'] },
      { finding: 'Only an id of a later round and an unknown id.', check_ids: [] },
      { finding: 'No ids.', check_ids: [] },
    ],
    [{ finding: 'Past, unknown, and current ids.', check_ids: ['r2-1', 'r1-2'] }],
  ]);
});

test('rounds whose plan failed or is empty record no checks', async () => {
  const { result, calls } = await runNative([
    { checks: null, evaluation: { status: 'continue' } },
    { checks: [], evaluation: { status: 'stalled' } },
  ], 3);
  assert.deepEqual(calls.map(({ options }) => options.phase), ['Plan', 'Evaluate', 'Plan', 'Evaluate', 'Synthesize']);
  assert.deepEqual([result.rounds_run, result.termination_reason], [2, 'stalled']);
  assert.deepEqual(result.history.map(({ checks }) => checks), [[], []]);
});

test('both profiles record the same row and require findings to name their checks', async () => {
  for (const profile of ['claude_native', 'codex_host_default']) {
    const { result, calls } = await runProfile(profile);
    assert.deepEqual(result.history[0].checks, [
      { id: 'r1-1', label: 'inspect', role: 'inspector', outcome: 'CONFIRMED', verification_reason: 'The conclusion will inform synthesis.', concerns: [], notes: 'Checked the evidence.' },
    ], profile);
    const { items } = calls.find(({ options }) => options.phase === 'Evaluate').options.schema.properties.new_findings;
    assert.deepEqual({
      type: items.type,
      required: [...(items.required ?? [])].sort(),
      finding: items.properties?.finding?.type,
      check_ids: [items.properties?.check_ids?.type, items.properties?.check_ids?.items?.type],
    }, { type: 'object', required: ['check_ids', 'finding'], finding: 'string', check_ids: ['array', 'string'] }, profile);
  }
});

test('planner, evaluator, and synthesis always receive one meaning for every possible outcome', async () => {
  const check = { label: 'inspect', role: 'inspector', verification_reason: 'It matters.', verify: { verdict: 'CONFIRMED', notes: 'A note.' } };
  const runs = [
    await runProfile('claude_native'),
    await runProfile('codex_host_default'),
    await runNative([{ checks: [check], evaluation: { status: 'continue' } }, { checks: [check], evaluation: { status: 'converged' } }], 2),
  ];
  const calls = runs.flatMap((run) => run.calls);
  const heading = 'checks の outcome の意味';
  for (const phase of ['Execute', 'Verify']) {
    for (const prompt of promptsOf(calls, phase)) assert.equal(prompt.includes(heading), false, phase);
  }
  const sections = ['Plan', 'Evaluate', 'Synthesize'].flatMap((phase) => promptsOf(calls, phase)).map((prompt) => section(prompt, heading));
  assert.deepEqual(sections, sections.map(() => sections[0]));
  const meanings = JSON.parse(sections[0]);
  for (const { options } of calls.filter(({ options }) => options.phase === 'Verify')) {
    assert.deepEqual(Object.keys(meanings).sort(), [...options.schema.properties.verdict.enum, 'NOT_REQUESTED', 'VERIFIER_FAILED', 'NO_OUTPUT'].sort());
  }
  for (const [outcome, meaning] of Object.entries(meanings)) {
    assert.ok(typeof meaning === 'string' && meaning.trim(), outcome);
  }
});
