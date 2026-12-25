// テストの設計の契約（out/test/design.json）を黒板に置く道具と、loom が自分で指摘を計算する機械検査の一覧。
// 手を record-hand で確定させるテストの全てが、この一覧と置き方を使う（写しを持たない）。
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { canon, contentHash } from '../../plugins/loom/skills/ledger/scripts/api.mjs'

// loom が対象と証拠から計算し、--findings-file を拒む検査。
export const COMPUTED_CHECKS = Object.freeze(['analysis_design', 'analysis_evidence', 'case_coverage', 'design_trace', 'goal_coverage', 'test_design'])
export const isComputed = (check) => COMPUTED_CHECKS.includes(check)
// 計算する検査に指摘を渡すテストの誤りを、黙って捨てずに落とす。
export function noFindingsFor(check, findings) {
  assert.deepEqual(findings, [], `検査 ${check} の指摘は loom が計算するので、テストからは渡せない（手の LLM か、指摘を受ける検査で起こす）`)
}

// ケースの契約の ID。設計の式（references の「ケースの ID」）から独立に計算し、実装の caseId を使わない。
const squash = (s) => String(s).replace(/\s+/g, ' ').trim()
const squashAll = (v) => (typeof v === 'string' ? squash(v) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, squashAll(x)])) : v)
export function contractCaseId(c) {
  const of = { spec_ids: [...new Set(c.spec_ids)].sort(), condition: squash(c.condition), expect: squash(c.expect), property: squashAll(c.property) }
  return `${c.id}-${contentHash(Buffer.from(canon(of))).slice(0, 6)}`
}

// design に渡すケース。
export const caseOf = (n, o = {}) => ({
  id: `TC-${n}`, spec_ids: ['AC1'], covers: [], condition: `条件 ${n}`, expect: `期待 ${n}`, before: 'fail', property: null, ...o,
})

const sha16 = (s) => createHash('sha256').update(s).digest('hex').slice(0, 16)
// 照合を通った設計の契約と単位の文書を out/test/ に置く。units は欄の差し替え（cases は番号だけの ID で書く）。
export function putTestDesign(state, { version = 'td-v1', goalVersion = 'gv1', units = [{}] } = {}) {
  const dir = path.join(state, 'out', 'test')
  mkdirSync(path.join(dir, 'docs'), { recursive: true })
  const files = []
  const full = units.map((o, i) => {
    const { doc = `# U${i + 1}\n`, ...rest } = o
    const u = {
      id: `U${i + 1}`, title: `単位 ${i + 1}`, responsibility: '仕様を確かめる', tests: [`src/u${i + 1}.test.mjs`], pins: [], repros: [], test_uses: [], covers: ['G1'],
      partitions: [], cases: [caseOf(i + 1, { spec_ids: ['G1'] })], design_hash: `dh-${i + 1}`, ...rest,
    }
    const name = `docs/${u.id}.md`
    writeFileSync(path.join(dir, name), doc)
    files.push({ name, hash: sha16(doc) })
    return { ...u, cases: u.cases.map((c) => ({ ...c, id: contractCaseId(c) })), file: name }
  })
  const data = { schema: 1, goal_version: goalVersion, version, files, past_tests: full.flatMap((u) => u.tests).sort(), units: full }
  const file = path.join(dir, 'design.json')
  writeFileSync(file, JSON.stringify(data, null, 1))
  return { file, data }
}

// loom が計算する機械検査を確定させながら進め、その次の手（手 2 なら LLM の手）を返す。
export function throughComputed(next, settle) {
  let h = next()
  while (isComputed(h.check)) {
    settle(h)
    h = next()
  }
  return h
}
