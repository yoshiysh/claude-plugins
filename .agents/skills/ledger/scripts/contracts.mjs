// 契約ファイル: 閉じた小さなスキーマの照合器、status の共通の欄、goal の契約、登録簿（KIND と種類ごとの置き場・スキーマ）と読み出し
// （references/api.md「契約ファイル」）。書く口は api.mjs の手がかりの writeContract だけで、ここは照合と読み出しを持つ。
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { LedgerError, realState } from './store.mjs'

// スキーマの照合。問題 { path, why } の配列を返す。
export function check(schema, v, at = '$') {
  if (schema.anyOf) {
    const all = schema.anyOf.map((s) => check(s, v, at))
    return all.some((p) => !p.length) ? [] : [{ path: at, why: `どの形にも合わない（${all.map((p) => p[0].why).join(' / ')}）` }]
  }
  const bad = (why) => [{ path: at, why }]
  switch (schema.type) {
    case 'string':
      if (typeof v !== 'string') return bad('文字列でない')
      if (schema.min !== undefined && v.length < schema.min) return bad(`${schema.min} 字より短い`)
      if (schema.enum && !schema.enum.includes(v)) return bad(`${schema.enum.join('・')} のどれでもない: ${v}`)
      if (schema.pattern && !schema.pattern.test(v)) return bad(`${schema.pattern} に合わない: ${v}`)
      return []
    case 'int':
      if (!Number.isInteger(v)) return bad('整数でない')
      if (schema.min !== undefined && v < schema.min) return bad(`${schema.min} より小さい`)
      if (schema.enum && !schema.enum.includes(v)) return bad(`${schema.enum.join('・')} のどれでもない: ${v}`)
      return []
    case 'number': return typeof v === 'number' && Number.isFinite(v) ? [] : bad('数でない')
    case 'bool': return typeof v === 'boolean' ? [] : bad('真偽でない')
    case 'null': return v === null ? [] : bad('null でない')
    case 'array':
      if (!Array.isArray(v)) return bad('配列でない')
      return v.flatMap((x, i) => check(schema.items, x, `${at}[${i}]`))
    case 'object': {
      if (!v || typeof v !== 'object' || Array.isArray(v)) return bad('object でない')
      const opt = schema.optional || []
      const p = []
      for (const k of Object.keys(v)) if (!Object.hasOwn(schema.fields, k)) p.push({ path: `${at}.${k}`, why: '知らない欄（閉じた object）' })
      for (const [k, s] of Object.entries(schema.fields)) {
        if (!Object.hasOwn(v, k)) { if (!opt.includes(k)) p.push({ path: `${at}.${k}`, why: '欄が無い' }); continue }
        p.push(...check(s, v[k], `${at}.${k}`))
      }
      return p
    }
    default: throw new LedgerError(`スキーマの型が知らない形: ${schema.type}`)
  }
}

const str = { type: 'string' }
const text = { type: 'string', min: 1 }
const int0 = { type: 'int', min: 0 }
const obj = (fields, optional) => ({ type: 'object', fields, ...(optional ? { optional } : {}) })
const list = (items) => ({ type: 'array', items })
const orNull = (s) => ({ anyOf: [s, { type: 'null' }] })

// 出来事の形（api.md「出来事の形」）。
const EVENT = obj({ id: { type: 'string', pattern: /^E\d+$/ }, cycle: { type: 'int', min: 1 }, stage: str, kind: text, text: str, ref: orNull(str), unit: orNull(str) })
// status の共通の欄と固有の欄を 1 つの閉じた object にする。
export function statusSchema(own = {}) {
  return obj({
    schema: { type: 'int', enum: [1] },
    cycle: { type: 'int', min: 1 },
    stopped: orNull(obj({ stop: { type: 'string', enum: ['complete', 'needs_input', 'blocked', 'limit'] }, reasons: list(str), cause: str }, ['cause'])),
    questions: list(obj({ id: text, text: str })),
    pending: orNull(obj({ call_id: text, step: text, wave: { type: 'int', min: 1 } })),
    events: list(EVENT),
    calls: list(obj({ call_id: text, agents: int0, failed: int0, tokens: orNull(int0) })),
    agents_total: int0,
    unseen: list(obj({ what: str, why: str })),
    ...own,
  })
}
const QUOTES = list(obj({ source: { type: 'string', enum: ['request', 'decisions', 'spec'] }, quote: text }))
const CITED = list(obj({ id: { type: 'string', pattern: /^[A-Z][A-Z0-9]*\d$/ }, text, cites: QUOTES }))
export const GOAL_SCHEMA = obj({
  schema: { type: 'int', enum: [1] },
  text,
  goal: CITED,
  criteria: CITED,
  constraints: CITED,
  decisions: CITED,
  sources: obj({ request: text, decisions: orNull(text), spec: orNull(text) }),
  version: text,
  unmet: list(obj({ id: { type: 'string', pattern: /^O\d+$/ }, outcome: text, quotes: QUOTES })),
})

// 登録簿。項は { kind, dir（持ち主）, file（名前か名前の型の正規表現）, schema, status }。固有の欄と新しい種類は各段が足す。
const STATUS_DIRS = { LOOM_STATUS: 'loom', GOAL_STATUS: 'goal', DESIGN_STATUS: 'design', TEST_STATUS: 'test', IMPLEMENT_STATUS: 'implement', VERIFY_STATUS: 'verify', PROBE_STATUS: 'probe', RETRO_STATUS: 'retro', LOCATE_STATUS: 'locate' }
export const REGISTRY = Object.freeze([
  { kind: 'GOAL', dir: 'goal', file: 'goal.json', schema: GOAL_SCHEMA, status: false },
  ...Object.entries(STATUS_DIRS).map(([kind, dir]) => ({ kind, dir, file: 'status.json', schema: statusSchema({}), status: true })),
  { kind: 'AUDIT_STATUS', dir: 'audit', file: /^status-[a-z0-9_-]+\.json$/, schema: statusSchema({}), status: true },
].map((e) => Object.freeze(e)))
export const KIND = Object.freeze(Object.fromEntries(REGISTRY.map((e) => [e.kind, e.kind])))

const fileOk = (e, file) => (typeof e.file === 'string' ? e.file === file : typeof file === 'string' && e.file.test(file))
// 書く口の照合: (持ち主, file) の項を引き、無ければ拒む。
export function entryFor(owner, file) {
  const e = REGISTRY.find((x) => x.dir === owner && fileOk(x, file))
  if (!e) throw new LedgerError(`登録簿に (${owner}, ${file}) の契約ファイルが無い`)
  return e
}
const problemText = (ps) => ps.map((p) => `${p.path}: ${p.why}`)
export function checkContract(e, data, where) {
  const ps = check(e.schema, data)
  if (ps.length) throw new LedgerError(`${where} が ${e.kind} のスキーマに合わない（${problemText(ps).join(' / ')}）`, { problems: problemText(ps) })
}
function entryOf(kind) {
  const e = REGISTRY.find((x) => x.kind === kind)
  if (!e) throw new LedgerError(`KIND の定数でない: ${kind}`)
  return e
}

// 1 つの契約ファイルを読み、{ file, data } か { file, problems } を返す（無ければ null）。
function inspect(state, e, file) {
  const f = path.join(state, 'out', e.dir, file)
  if (!existsSync(f)) return null
  let data
  try { data = JSON.parse(readFileSync(f, 'utf8')) } catch (err) { return { file, problems: [`JSON として読めない（${err.message}）`] } }
  const ps = check(e.schema, data)
  return ps.length ? { file, problems: problemText(ps) } : { file, data }
}
// 種類の置き場の全ての契約ファイルを、照合の結果つきで返す（人が読む CLI が 1 つの崩れで止めずに全体を見せるため）。
export function inspectKind(stateDir, kind) {
  const state = realState(stateDir)
  const e = entryOf(kind)
  if (typeof e.file === 'string') { const r = inspect(state, e, e.file); return r ? [r] : [] }
  const dir = path.join(state, 'out', e.dir)
  if (!existsSync(dir)) return []
  return readdirSync(dir).filter((f) => e.file.test(f)).sort().map((f) => inspect(state, e, f)).filter(Boolean)
}
const unwrapOne = (kind, r) => {
  if (r.problems) throw new LedgerError(`契約ファイル ${r.file}（${kind}）がスキーマに合わない（${r.problems.join(' / ')}）`, { problems: r.problems })
  return r.data
}
export function readContract(stateDir, kind, { file } = {}) {
  const e = entryOf(kind)
  let name = e.file
  if (typeof e.file !== 'string') {
    if (file === undefined) throw new LedgerError(`${kind} は名前の型の種類なので file が要る`)
    if (!fileOk(e, file)) throw new LedgerError(`${kind} の名前の型に合わない file: ${file}`)
    name = file
  } else if (file !== undefined && file !== e.file) throw new LedgerError(`${kind} の file は ${e.file} だけ: ${file}`)
  const r = inspect(realState(stateDir), e, name)
  return r ? unwrapOne(kind, r) : null
}
export function listContracts(stateDir, kind) {
  return inspectKind(stateDir, kind).map((r) => ({ file: r.file, data: unwrapOne(kind, r) }))
}
