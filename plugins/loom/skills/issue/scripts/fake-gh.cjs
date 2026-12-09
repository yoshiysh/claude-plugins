#!/usr/bin/env node
// テストの偽の gh（references/design.md「テスト」）。`gh api [-X METHOD] <path> [--input -]` だけを受け、状態を GH_FAKE_STATE の JSON に持つ。
// 状態の faults は先頭から当たるものを 1 つ消費する: { op, effect, skip }。skip が正なら、その回数だけ当てずに減らす。effect が真なら作用してから失敗を返す（作用の後、記録の前に落ちた形）。
// no_sub_issues が真なら sub-issue の口は 404 を返す。
'use strict'
const fs = require('node:fs')

const file = process.env.GH_FAKE_STATE
const S = JSON.parse(fs.readFileSync(file, 'utf8'))
const save = () => fs.writeFileSync(file, JSON.stringify(S, null, 1))
const die = (msg, code = 1) => { save(); process.stderr.write(`gh: ${msg}\n`); process.exit(code) }

const argv = process.argv.slice(2)
if (argv[0] !== 'api') die(`偽の gh は api だけを受ける: ${argv.join(' ')}`)
let method = 'GET'
let route = null
let input = false
for (let i = 1; i < argv.length; i++) {
  if (argv[i] === '-X') method = argv[++i]
  else if (argv[i] === '--input') { input = argv[++i] === '-'; if (!input) die('--input は - だけ') }
  else if (route === null) route = argv[i]
  else die(`知らない引数: ${argv[i]}`)
}
const body = input ? JSON.parse(fs.readFileSync(0, 'utf8') || '{}') : {}
S.calls = S.calls || []
S.calls.push({ method, route, body })

const [pathPart] = route.split('?')
const m = (re) => re.exec(pathPart)
const issueOf = (n) => S.issues.find((x) => x.number === Number(n)) || die('Not Found (HTTP 404)')
const out = (v) => { save(); process.stdout.write(JSON.stringify(v)); process.exit(0) }

function fault(op) {
  const i = (S.faults || []).findIndex((f) => f.op === op || f.op === 'any')
  if (i < 0) return null
  if (S.faults[i].skip > 0) { S.faults[i].skip -= 1; return null }
  return S.faults.splice(i, 1)[0]
}
// 作用 fn を、faults に従って流す。
function mutate(op, fn) {
  const f = fault(op)
  if (f && !f.effect) die(`Server Error (HTTP 502)（注入: ${op}）`)
  const r = fn()
  if (f) die(`Server Error (HTTP 502)（注入: ${op} の作用の後）`)
  out(r)
}
const view = (x) => ({ number: x.number, id: x.id, title: x.title, body: x.body, state: x.state, ...(x.pull_request ? { pull_request: {} } : {}) })
const subsOf = (n) => { if (S.no_sub_issues) die('Not Found (HTTP 404)'); S.subs[n] = S.subs[n] || []; return S.subs[n] }

let r
if ((r = m(/^repos\/[^/]+\/[^/]+\/issues$/))) {
  if (method === 'GET') out(S.issues.map(view))
  if (method === 'POST') {
    mutate('create', () => {
      const x = { number: S.next_number++, id: S.next_id++, title: body.title, body: body.body, state: 'open' }
      S.issues.push(x)
      return view(x)
    })
  }
} else if ((r = m(/^repos\/[^/]+\/[^/]+\/issues\/(\d+)$/))) {
  const x = issueOf(r[1])
  if (method === 'GET') { if (fault('get')) die('Server Error (HTTP 502)（注入: get）'); out(view(x)) }
  if (method === 'PATCH') mutate('update', () => { if (body.body !== undefined) x.body = body.body; return view(x) })
} else if ((r = m(/^repos\/[^/]+\/[^/]+\/issues\/(\d+)\/sub_issues$/))) {
  const subs = subsOf(r[1])
  if (method === 'GET') out(subs.map((id) => view(S.issues.find((x) => x.id === id))))
  if (method === 'POST') {
    const id = Number(body.sub_issue_id)
    if (Object.values(S.subs).some((l) => l.includes(id))) die('Validation Failed (HTTP 422)')
    mutate('link', () => { subs.push(id); return view(issueOf(r[1])) })
  }
} else if ((r = m(/^repos\/[^/]+\/[^/]+\/issues\/(\d+)\/sub_issues\/priority$/))) {
  const subs = subsOf(r[1])
  if (method === 'PATCH') {
    mutate('order', () => {
      const id = Number(body.sub_issue_id)
      const ref = Number(body.after_id ?? body.before_id)
      if (!subs.includes(id) || !subs.includes(ref) || id === ref) die('Validation Failed (HTTP 422)')
      subs.splice(subs.indexOf(id), 1)
      subs.splice(subs.indexOf(ref) + (body.after_id !== undefined ? 1 : 0), 0, id)
      return view(issueOf(r[1]))
    })
  }
}
die(`偽の gh が知らない呼び出し: ${method} ${route}`)
