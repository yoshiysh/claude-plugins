// ledger の CLI の `body` で出した playbook の本文を、会話の圧縮の後に文脈へ戻す hook（loom の references/design.md「圧縮の後の規則（#342）」）。
//   record        PostToolUse(Bash): 本文を出した playbook の名前を、セッションごとのファイルに 1 行足す
//   restore <n>   SessionStart(compact): 戻す本文の n 本目を additionalContext に出す
// 失敗しても利用者の作業を止めない: 何が起きても終了状態 0 で、戻すものが無ければ何も出さない。
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import path from 'node:path'

const PARTS = 2
// Claude Code は 1 つの hook の出力が 10,000 字を超えると、本文をファイルに置いて先頭だけを文脈に載せる。
const PART_LIMIT = 9900
// 本文を試す数。1 つに 1 回 CLI を起動するので、TRIES × bodyOf の timeout が hooks.json の timeout を超えないようにする。
const TRIES = 8
const ROUTER = 'loom'
const SKILLS = path.resolve(import.meta.dirname, '..', 'skills')
// README の allow rule に当たる形で書く。
const CLI = `node ${SKILLS}/${ROUTER}/../ledger/scripts/ledger-cli.mjs body`

function recordFile(input) {
  const data = process.env.CLAUDE_PLUGIN_DATA
  if (!data || input?.agent_id || !/^[\w-]+$/.test(input?.session_id ?? '')) return null
  return path.join(data, 'playbooks', input.session_id)
}

function record(input) {
  const file = recordFile(input)
  if (!file || !/ledger-cli\.mjs\S*\s+body\s/.test(input.tool_input?.command ?? '')) return
  const out = input.tool_response?.stdout ?? input.tool_response
  // コマンドの文字列でなく、実際に出た本文の 1 行目から名前を取る。router の本文は Claude Code が付け直すので記録しない。
  const names = [...String(out).matchAll(/^SKILL_DIR=.*[/\\]([a-z0-9-]+)$/gm)].map((m) => m[1]).filter((n) => n !== ROUTER)
  if (!names.length) return
  mkdirSync(path.dirname(file), { recursive: true })
  appendFileSync(file, `${names.join('\n')}\n`)
}

function bodyOf(name) {
  const r = spawnSync(process.execPath, [path.join(SKILLS, 'ledger', 'scripts', 'ledger-cli.mjs'), 'body', name], { encoding: 'utf8', timeout: 1000 })
  if (r.status !== 0) return null
  // 量が install 先の path の長さで変わらないよう、2 行目からの path を元の記法に戻す。
  const i = r.stdout.indexOf('\n')
  const first = r.stdout.slice(0, i)
  return first + r.stdout.slice(i).split(first.slice('SKILL_DIR='.length)).join('[SKILL_DIR]')
}

function render(bodies, left) {
  return [
    '会話の圧縮の前に、この会話で loom の playbook の本文を読んでいる。その作業が続いているなら、下の本文の規則に、読み直さずにそのまま従う。終わった作業を始め直さない。本文の `[SKILL_DIR]` は、その本文の頭の `SKILL_DIR=` の path に読み替える。',
    `router（loom:router）で進めていたのに、その本文が最後の「報告」の節まで文脈に無ければ、次の手の前に \`${CLI} ${ROUTER}\` で出す。`,
    ...(left.length ? [`戻していない本文（上限に入らないか、出せなかった）: ${left.map((n) => `\`${n}\``).join('・')}。使うときは \`${CLI} <名前>\` で出す。`] : []),
    ...bodies.map((b) => `\n---\n${b.trimEnd()}`),
  ].join('\n') + '\n'
}

// 行の境で分ける。各本は別のプロセスが出すので、並ぶ順は決まらず、片方だけが欠けたり違う組になったりしうる。
// どの本だけが届いても気づけるよう、見出しに何本目か・組の名前・そろわないときの出し直し方を書く。
function split(text, names) {
  const head = (i, n) => `[loom の playbook の引き継ぎ ${i}/${n}（${names.join('・')}）]${n > 1 ? ` ${n} 本がそろい、括弧の名前が同じときだけ本文に従う。違えば \`${CLI} <名前>\` で出し直す。` : ''}\n`
  const room = PART_LIMIT - head(PARTS, PARTS).length
  const parts = ['']
  for (const line of text.split(/(?<=\n)/)) {
    if (line.length > room) return null
    if (parts.at(-1).length + line.length > room) parts.push('')
    parts[parts.length - 1] += line
  }
  return parts.length > PARTS ? null : parts.map((p, i) => head(i + 1, parts.length) + p)
}

function restore(input, n) {
  const file = recordFile(input)
  if (!file || input.source !== 'compact' || !existsSync(file)) return
  const names = [...new Set(readFileSync(file, 'utf8').split('\n').filter(Boolean).reverse())]
  const kept = []
  const pack = (bodies) => split(render(bodies.map((b) => b.body), names.filter((x) => !bodies.some((b) => b.name === x))), bodies.map((b) => b.name))
  // 新しい順に、丸ごと入る本文だけを入れる。本文を途中で切らない。
  for (const name of names.slice(0, TRIES)) {
    const body = bodyOf(name)
    if (body && pack([...kept, { name, body }])) kept.push({ name, body })
  }
  const part = pack(kept)?.[n - 1]
  if (part) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: part } }))
}

try {
  const [command, n] = process.argv.slice(2)
  const input = JSON.parse(readFileSync(0, 'utf8'))
  if (command === 'record') record(input)
  else if (command === 'restore') restore(input, Number(n))
} catch { /* 戻せないときは、利用者が本文を出し直せばよい */ }
