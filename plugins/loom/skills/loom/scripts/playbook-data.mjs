// 段と playbook の data（docs/design/loom-p2-stage-driver.md「data: 段と playbook」「手の表」）。
// 段ごとの違いはここだけが持ち、driver（stage-driver.mjs）は段の名前で分けない。形は dataProblems が照らす。
// start の args の `$` で始まる語は driver が黒板から解く（ARG_TOKENS）。init は子の台帳が無いときの始め方。

const deepFreeze = (v) => {
  if (v && typeof v === 'object') {
    for (const x of Object.values(v)) deepFreeze(x)
    Object.freeze(v)
  }
  return v
}

// 始めの引数の語。--state は全ての呼び出しの先頭に driver が置く。
export const ARG_TOKENS = Object.freeze(['$repo', '$spec', '$stage', '$call', '$phase', '$targets', '$checks', '$test', '$measure'])

// audit には $repo を渡さない。repo の根は audit が LOOM_RUN.repo から取り、対象は $targets の表記で解く。
const auditLlm = (hand, layers) => ({
  hand, part: 'llm', skill: 'audit', layers,
  start: { command: 'reframe', args: ['$phase', '$stage', '$call', '$targets'], init: ['$phase', '$stage', '$call', '$targets'] },
})
const auditRecord = (hand) => ({ hand, part: 'record', skill: 'audit', check: 'llm', start: { command: 'record', args: ['$phase', '$stage', '$call'] } })
const childCheck = (hand, skill, check) => ({ hand, part: 'machine', skill, check, start: { command: 'check', args: ['$stage', '$call'] } })
const verifyRun = (hand, mode) => ({
  hand, part: 'machine', skill: 'verify', check: mode,
  start: { command: mode, args: ['$stage', '$call'], init: ['$repo', '--mode', mode, '$checks', '$test', '$measure', '$stage', '$call'] },
})
// 段の流れで再現・数値の基準を固定する段（どれかの基準が goal にあれば外せない）。
const REQUIRES = ['repro', 'numeric', 'invariant']

// 照らすものの指紋の名前（同「照らすものの指紋」）。値は CLI が黒板から作り、段の sigs が手ごとに名前で引く。
export const SIG_NAMES = Object.freeze(['test_design', 'test_files', 'design', 'impl_key'])
// expand の入力（同「入力の契約」）。when は、その種類の基準が goal にあるときだけ要ること。無ければ段を外さない限り要る。
export const INPUT_FLAGS = Object.freeze(['test', 'measure'])

export const STAGES = deepFreeze([
  { id: 'check', targets: [], requires: [], parts: null },
  { id: 'analyze', targets: [], requires: [], parts: null },
  { id: 'prd', targets: ['goal'], requires: [], parts: null },
  { id: 'spec', targets: ['prd'], requires: [], parts: null },
  {
    id: 'test',
    targets: ['spec'],
    requires: REQUIRES,
    sigs: { 2: 'test_design', 4: 'test_files' },
    inputs: [{ flag: 'test' }],
    parts: [
      { hand: 1, part: 'design', skill: 'test', start: { command: 'restart', args: ['--step', 'plan', '$stage', '$call'], init: ['$repo', '$spec', '$stage', '$call'] } },
      childCheck(2, 'test', 'cases'),
      auditLlm(2, ['test', 'spec', 'goal']),
      auditRecord(2),
      { hand: 3, part: 'generate', skill: 'test', start: { command: 'restart', args: ['--step', 'write', '$call'] } },
      verifyRun(4, 'before'),
      childCheck(4, 'test', 'ids'),
      auditLlm(4, ['test', 'spec', 'goal']),
      auditRecord(4),
    ],
  },
  {
    id: 'impl',
    targets: ['spec', 'test'],
    requires: REQUIRES,
    sigs: { 2: 'design', 4: 'impl_key' },
    inputs: [{ flag: 'measure', when: 'numeric' }],
    parts: [
      { hand: 1, part: 'design', skill: 'design', start: { command: 'restart', args: ['$stage', '$call'], init: ['$repo', '$spec', '$stage', '$call'] } },
      childCheck(2, 'design', 'units'),
      auditLlm(2, ['design', 'spec', 'test', 'goal']),
      auditRecord(2),
      { hand: 3, part: 'generate', skill: 'implement', start: { command: 'restart', args: ['$call'], init: ['$repo', '$call'] } },
      verifyRun(4, 'full'),
      auditLlm(4, ['impl', 'spec', 'test', 'design', 'goal']),
      // 再現は同じ手の full の後にしか来ないので、verify の台帳は必ず在る（init を持たない）。
      { hand: 4, part: 'repro', skill: 'verify', start: { command: 'repro', args: ['$phase', '$call'] } },
      auditRecord(4),
    ],
  },
])

export const PLAYBOOKS = deepFreeze([
  { id: 'create', stages: ['prd', 'spec', 'test', 'impl'], when: '新しい機能を作る' },
  { id: 'fix', stages: ['analyze', 'prd', 'spec', 'test', 'impl'], when: '既存の対象を直す' },
  { id: 'review', stages: ['check'], when: '確かめるだけ（直さない）' },
])

// status が phase ごとのファイルに分かれるスキル（audit は 1 つの台帳で status-<phase>.json を書く）。
export const PHASED_STATUS = Object.freeze(['audit'])
