// loom の playbook の本文を圧縮の後に戻す hook（loom の references/design.md「圧縮の後の規則（#342）」）。
// hooks.json のコマンドの文字列をそのまま流し、配線と本体を一緒に確かめる。
import test, { describe } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync, cpSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const PLUGIN = path.resolve(import.meta.dirname, '..', 'plugins', 'loom')
const HOOKS = JSON.parse(readFileSync(path.join(PLUGIN, 'hooks', 'hooks.json'), 'utf8')).hooks
const CLI = path.join(PLUGIN, 'skills', 'ledger', 'scripts', 'ledger-cli.mjs')
// Claude Code が 1 つの hook の出力をそのまま文脈に載せる上限（字）。
const HOST_LIMIT = 10000
const SKILLS = readdirSync(path.join(PLUGIN, 'skills'))

function tmp(t) {
  const d = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'loom-memory-')))
  t.after(() => rmSync(d, { recursive: true, force: true }))
  return d
}
// 子プロセスを待つ間に他のテストが進むよう、非同期で流す（同時に進めるテストは PAR 個まで）。
const PAR = { concurrency: 4 }
function sh(command, input, env) {
  return new Promise((resolve, reject) => {
    const c = spawn('/bin/sh', ['-c', command], { env })
    let stdout = '', stderr = ''
    c.stdout.setEncoding('utf8').on('data', (d) => { stdout += d })
    c.stderr.setEncoding('utf8').on('data', (d) => { stderr += d })
    c.stdin.on('error', () => {})
    c.on('error', reject).on('close', (status) => resolve({ status, stdout, stderr }))
    c.stdin.end(input)
  })
}
function runHook(event, input, data, { root = PLUGIN } = {}) {
  return Promise.all(HOOKS[event].flatMap((g) => g.hooks).map(async (h) => {
    const env = { ...process.env, CLAUDE_PLUGIN_ROOT: root, CLAUDE_PLUGIN_DATA: data }
    if (data === undefined) delete env.CLAUDE_PLUGIN_DATA
    const r = await sh(h.command, typeof input === 'string' ? input : JSON.stringify(input), env)
    assert.equal(r.status, 0, `${h.command}: ${r.stderr}`)
    return r.stdout
  }))
}
const BODIES = new Map(SKILLS.map((n) => [n, spawnSync(process.execPath, [CLI, 'body', n], { encoding: 'utf8' }).stdout]))
const cliBody = (name) => BODIES.get(name)
// 戻した文面の [SKILL_DIR] を読み替えれば、CLI の出力の全体がある。
function has(text, name) {
  const body = cliBody(name).trimEnd()
  const first = body.split('\n')[0]
  const i = text.indexOf(`${first}\n`)
  return i >= 0 && text.slice(i).split('[SKILL_DIR]').join(first.slice('SKILL_DIR='.length)).startsWith(body)
}
const bash = (sid, name, extra = {}) => ({
  session_id: sid, hook_event_name: 'PostToolUse', tool_name: 'Bash',
  tool_input: { command: `node ${CLI} body ${name}` }, tool_response: { stdout: cliBody(name), stderr: '' }, ...extra,
})
const compact = (sid, extra = {}) => ({ session_id: sid, hook_event_name: 'SessionStart', source: 'compact', ...extra })
async function record(data, sid, ...names) {
  for (const n of names) assert.deepEqual(await runHook('PostToolUse', bash(sid, n), data), [''], '記録は何も出さない')
}
async function restored(data, sid, opts) {
  return (await runHook('SessionStart', compact(sid), data, opts)).filter(Boolean).map((s) => {
    const o = JSON.parse(s).hookSpecificOutput
    assert.equal(o.hookEventName, 'SessionStart')
    assert.ok(o.additionalContext.length <= HOST_LIMIT, `1 つの出力が ${o.additionalContext.length} 字`)
    return o.additionalContext
  })
}
// 分けた出力の見出しの行を除いてつなぐ。
const joined = (parts) => parts.map((p) => p.slice(p.indexOf('\n') + 1)).join('')

test('配線: 記録は body を流した Bash の後、復元は圧縮の後だけに、時間の上限つきで流れる', () => {
  assert.deepEqual(HOOKS.PostToolUse.map((g) => [g.matcher, g.hooks.map((h) => h.if)]), [['Bash', ['Bash(node *ledger-cli.mjs* body *)']]])
  assert.deepEqual(HOOKS.SessionStart.map((g) => [g.matcher, g.hooks.length]), [['compact', 2]])
  assert.ok(Object.values(HOOKS).flat().flatMap((g) => g.hooks).every((h) => h.timeout > 0))
})

describe('圧縮の後に戻す', PAR, () => {
for (const name of SKILLS.filter((s) => s !== 'loom')) {
  test(`${name}: 直前に読んだ本文が欠けずに戻り、出力ごとの上限を超えない`, async (t) => {
    const data = tmp(t)
    await record(data, 's1', name)
    const parts = await restored(data, 's1')
    assert.ok(parts.length >= 1 && parts.length <= 2)
    assert.ok(has(joined(parts), name), `${name} の本文の全体がある`)
    parts.forEach((p, i) => {
      const head = p.split('\n')[0]
      assert.ok(head.includes(`${i + 1}/${parts.length}（${name}）`), '何本目かと組の名前が分かる')
      assert.equal(head.includes('ledger-cli.mjs body <名前>'), parts.length > 1, '分けたときは、そろわない場合の出し直し方がどの本にもある')
    })
  })
}

test('全てを読んでも合計は 2 本に収まり、新しい順に戻し、入らない名前は body のコマンドとともに挙げる', async (t) => {
  const data = tmp(t)
  const names = SKILLS.filter((s) => s !== 'loom')
  await record(data, 's1', ...names, 'goal')
  const parts = await restored(data, 's1')
  assert.equal(parts.length, 2)
  const text = joined(parts)
  assert.ok(has(text, 'goal'), '最後に読んだ goal が戻る')
  const left = names.filter((n) => !has(text, n))
  assert.ok(left.length > 0)
  const line = text.split('\n').find((l) => l.includes('ledger-cli.mjs body <名前>'))
  assert.ok(line, 'body のコマンドがある')
  for (const n of left) assert.ok(line.includes(`\`${n}\``), `${n} を挙げる`)
  assert.ok(!line.includes('`goal`'), '戻した名前は挙げない')
})

test('記録の無いセッションには何も出さず、セッションどうしの記録が混ざらない', async (t) => {
  const data = tmp(t)
  assert.deepEqual(await restored(data, 's1'), [])
  await record(data, 's1', 'goal')
  await record(data, 's2', 'audit')
  assert.deepEqual(await restored(data, 's3'), [])
  const one = joined(await restored(data, 's1'))
  const two = joined(await restored(data, 's2'))
  assert.ok(has(one, 'goal') && !has(one, 'audit'))
  assert.ok(has(two, 'audit') && !has(two, 'goal'))
})

test('subagent の読み出し・本文を出さなかったコマンド・router だけの読み直しは、戻す対象にならない', async (t) => {
  const data = tmp(t)
  await runHook('PostToolUse', bash('s1', 'goal', { agent_id: 'a1' }), data)
  await runHook('PostToolUse', { ...bash('s1', 'goal'), tool_response: { stdout: '', stderr: 'body を出せない' } }, data)
  await runHook('PostToolUse', { ...bash('s1', 'goal'), tool_input: { command: 'cat note.txt' } }, data)
  await runHook('PostToolUse', bash('s1', 'loom'), data)
  assert.deepEqual(await restored(data, 's1'), [])
  await record(data, 's1', 'goal')
  assert.deepEqual(await runHook('SessionStart', compact('s1', { agent_id: 'a1' }), data), ['', ''], 'subagent の圧縮には戻さない')
  assert.deepEqual(await runHook('SessionStart', compact('s1', { source: 'startup' }), data), ['', ''], '圧縮の後だけ')
})

test('壊れた入力・置き場が無い・session_id が path になる場合も、出力なしで終了状態 0', async (t) => {
  const data = tmp(t)
  for (const bad of ['', '{', 'null', '[]', '{"session_id":1}']) {
    assert.deepEqual(await runHook('PostToolUse', bad, data), [''])
    assert.deepEqual(await runHook('SessionStart', bad, data), ['', ''])
  }
  assert.deepEqual(await runHook('PostToolUse', bash('s1', 'goal'), undefined), [''])
  assert.deepEqual(await runHook('SessionStart', compact('s1'), undefined), ['', ''])
  assert.deepEqual(await runHook('PostToolUse', bash('../x', 'goal'), path.join(data, 'd')), [''])
  assert.deepEqual(readdirSync(data), [])
})

test('書けない置き場では、何も作らず、出力なしで終了状態 0', { skip: process.getuid?.() === 0 }, async (t) => {
  const data = tmp(t)
  chmodSync(data, 0o500)
  try {
    assert.deepEqual(await runHook('PostToolUse', bash('s1', 'goal'), data), [''])
    assert.deepEqual(readdirSync(data), [])
  } finally { chmodSync(data, 0o700) }
})

test('本文を出せなくなった名前は、本文を作らずにコマンドを挙げる', async (t) => {
  const data = tmp(t)
  await record(data, 's1', 'goal')
  const root = path.join(tmp(t), 'loom')
  mkdirSync(path.join(root, 'skills'), { recursive: true })
  cpSync(path.join(PLUGIN, 'hooks'), path.join(root, 'hooks'), { recursive: true })
  cpSync(path.join(PLUGIN, 'skills', 'ledger'), path.join(root, 'skills', 'ledger'), { recursive: true })
  const text = joined(await restored(data, 's1', { root }))
  assert.ok(text.includes('`goal`') && !/^SKILL_DIR=/m.test(text))
})

test('行の途中で分けない（長すぎる 1 行の本文は戻さず、コマンドを挙げる）', async (t) => {
  const data = tmp(t)
  await record(data, 's1', 'goal')
  const root = path.join(tmp(t), 'loom')
  cpSync(path.join(PLUGIN, 'hooks'), path.join(root, 'hooks'), { recursive: true })
  cpSync(path.join(PLUGIN, 'skills', 'ledger'), path.join(root, 'skills', 'ledger'), { recursive: true })
  mkdirSync(path.join(root, 'skills', 'goal'))
  writeFileSync(path.join(root, 'skills', 'goal', 'SKILL.md'), `---\nname: goal\n---\n${'あ'.repeat(HOST_LIMIT)}\n`)
  const text = joined(await restored(data, 's1', { root }))
  assert.ok(text.includes('`goal`') && !text.includes('ああ'))
})
})
