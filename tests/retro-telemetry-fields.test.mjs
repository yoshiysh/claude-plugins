// retro の selector が見る欄（RULES の field）は telemetry の SOURCES の鍵にあり、SOURCES の各出どころ { kind, path } は
// ledger の登録簿の schema に欄として実在する。契約の欄の名前が変わったときに、黙って null（測っていない）へ落ちないための静的な検査。
import test from 'node:test'
import assert from 'node:assert/strict'
import { REGISTRY } from '../plugins/loom/skills/ledger/scripts/contracts.mjs'
import { RULES } from '../plugins/loom/skills/retro/scripts/selector.mjs'
import { SOURCES } from '../plugins/loom/skills/retro/scripts/telemetry.mjs'

const HOWS = ['value', 'length']

// schema の中で path（. 区切り）を辿り、届いた先の schema を全て返す（届かなければ空）。
// orNull・anyOf はどの分岐で辿れてもよく、path が残っているうちの配列は要素の schema へ入る（undeclared.items は各要素の items）。
function reach(schema, parts) {
  if (schema.anyOf) return schema.anyOf.flatMap((s) => reach(s, parts))
  if (!parts.length) return [schema]
  if (schema.type === 'array') return reach(schema.items, parts)
  if (schema.type !== 'object') return []
  const [head, ...rest] = parts
  return Object.hasOwn(schema.fields, head) ? reach(schema.fields[head], rest) : []
}

function fieldProblems(sources, rules, registry) {
  const problems = []
  for (const r of rules) if (!Object.hasOwn(sources, r.field)) problems.push(`${r.id} の field ${r.field} が SOURCES の鍵に無い`)
  for (const [field, { sources: list, how }] of Object.entries(sources)) {
    if (!HOWS.includes(how)) problems.push(`${field}: how が ${HOWS.join('・')} のどれでもない: ${how}`)
    for (const { kind, path } of list) {
      const e = registry.find((x) => x.kind === kind)
      if (!e) { problems.push(`${field}: 登録簿に無い kind ${kind}`); continue }
      const leaves = reach(e.schema, path.split('.')).filter((s) => s.type !== 'null')
      if (!leaves.length) problems.push(`${field}: ${kind} の schema に ${path} が無い`)
      else if (how === 'length' && !leaves.every((s) => s.type === 'array')) problems.push(`${field}: ${kind} の ${path} は配列でないのに length を当てる`)
    }
  }
  return problems
}

test('RULES の field は SOURCES の鍵にあり、SOURCES の出どころは登録簿の schema に実在する', () => {
  assert.deepEqual(fieldProblems(SOURCES, RULES, REGISTRY), [])
})

// 検査器の自己検査: 契約の表の写し（陽性）は通り、1 つの名前を崩した写し（陰性）は落ちる。
const COPY = {
  status: { sources: [{ kind: 'LOOM_STATUS', path: 'stopped.stop' }], how: 'value' },
  stop_reason: { sources: [{ kind: 'LOOM_STATUS', path: 'stopped.cause' }], how: 'value' },
  agent_count: { sources: [{ kind: 'LOOM_STATUS', path: 'agents_total' }], how: 'value' },
  integrity_count: { sources: [{ kind: 'DRAFT_STATUS', path: 'integrity' }, { kind: 'SETTLE_STATUS', path: 'integrity' }], how: 'length' },
  undeclared_count: { sources: [{ kind: 'DRAFT_STATUS', path: 'undeclared.items' }], how: 'length' },
}
const COPY_RULES = [{ id: 'R2', field: 'status' }, { id: 'R4', field: 'integrity_count' }, { id: 'R5', field: 'undeclared_count' }]
const withSource = (field, i, change) => ({ ...COPY, [field]: { ...COPY[field], sources: COPY[field].sources.map((s, j) => (j === i ? { ...s, ...change } : s)) } })

test('自己検査: 契約の表の写しは問題 0 件', () => {
  assert.deepEqual(fieldProblems(COPY, COPY_RULES, REGISTRY), [])
})

// DRAFT_STATUS の schema の写しで、undeclared の要素の items だけを entries へ改名したもの（登録簿の他の項はそのまま）。
const renamedItems = REGISTRY.map((e) => {
  if (e.kind !== 'DRAFT_STATUS') return e
  const el = e.schema.fields.undeclared.items
  const { items, ...rest } = el.fields
  return { ...e, schema: { ...e.schema, fields: { ...e.schema.fields, undeclared: { ...e.schema.fields.undeclared, items: { ...el, fields: { ...rest, entries: items } } } } } }
})

const BROKEN = [
  ['optional の欄の名前を崩す（stopped.cause → stopped.causes）', withSource('stop_reason', 0, { path: 'stopped.causes' }), COPY_RULES],
  ['入れ子の親の名前を崩す（stopped.stop → stop.stop）', withSource('status', 0, { path: 'stop.stop' }), COPY_RULES],
  ['2 つ目の出どころの欄の名前を崩す（settle の integrity → integrities）', withSource('integrity_count', 1, { path: 'integrities' }), COPY_RULES],
  ['kind を別の契約にする（DRAFT_STATUS の undeclared を SETTLE_STATUS で探す）', withSource('undeclared_count', 0, { kind: 'SETTLE_STATUS' }), COPY_RULES],
  ['登録簿に無い kind', withSource('agent_count', 0, { kind: 'NO_SUCH_STATUS' }), COPY_RULES],
  ['入れ子の欄の名前を崩す（undeclared.items → undeclared.item）', withSource('undeclared_count', 0, { path: 'undeclared.item' }), COPY_RULES],
  ['undeclared の要素の items を別名にした schema の写し', COPY, COPY_RULES, renamedItems],
  ['配列でない欄に length を当てる（agents_total）', { ...COPY, agent_count: { ...COPY.agent_count, how: 'length' } }, COPY_RULES],
  ['how が value・length の外（旧の items）', { ...COPY, undeclared_count: { sources: [{ kind: 'DRAFT_STATUS', path: 'undeclared' }], how: 'items' } }, COPY_RULES],
  ['RULES の field が SOURCES に無い', COPY, [...COPY_RULES.slice(0, 2), { id: 'R5', field: 'undeclared_items' }]],
]
for (const [name, sources, rules, registry = REGISTRY] of BROKEN) {
  test(`自己検査: ${name}と落ちる`, () => {
    assert.equal(fieldProblems(sources, rules, registry).length, 1)
  })
}
