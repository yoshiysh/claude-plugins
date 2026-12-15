// workspace API（references/api.md「bind」の openWorkspace）: 持ち主の置き場の中の文書を、段の token ごとの控えつきで書く・消す・戻す・退避する・指紋を取る・展開する。
// 持ち主は openWorkspace の metaUrl から導かれ（INV-2）、操作はスキル名も呼び手も受けない（INV-3(a)）。置き場の外は書けず、読めない。兄弟のスキルは import しない（api.mjs から使う）。
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { LedgerError, checkRel, checkSegment, contentHash, flatRel, needFn, regularOrMissing } from './store.mjs'

const TX_TOKEN = /^t(\d+)(?:r(\d+))?$/
const LABEL = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const PRE = '.pre'
const ABSENT = '.absent'
// 控え（tx/）・退避（tmp/）・段の置き場（stages/）・台帳と lock は ledger の操作が持つ。workspace の put・del・backup・stash が書く名前にしない。
// stages は段に結んだ workspace でも拒む（txCommit が控えを書いた後に writeOwn が拒む半端を作らないよう、名前の照合を最初に済ませる）。
const RESERVED_TOP = ['tx', 'tmp', 'stages']
const RESERVED_FILE = ['ledger.json', 'ledger.lock', 'ws.lock']
const LOCK = { name: 'ws.lock' }

const txOrder = (token) => {
  const m = TX_TOKEN.exec(token)
  return m ? [Number(m[1]), Number(m[2] || 0)] : null
}
const txBefore = (a, b) => a[0] < b[0] || (a[0] === b[0] && a[1] < b[1])
const tokenOf = (token) => {
  if (typeof token !== 'string' || !txOrder(token)) throw new LedgerError(`token は t<数> か t<数>r<数> の形: ${token}`)
  return token
}
const labelOf = (label) => {
  checkSegment(label, 'label')
  if (!LABEL.test(label)) throw new LedgerError(`label は英数字と . _ - だけ: ${label}`)
  return label
}
// 書く・消す・控える・退避する名前の照合（読む側の sha・view は flatRel だけ。段に結んだ workspace でも stages/ は名前にしない）。
function workRel(rel) {
  const n = checkRel(rel)
  if (RESERVED_TOP.includes(n.split(path.sep)[0])) throw new LedgerError(`workspace の名前が控えか退避の置き場（${RESERVED_TOP.join('・')}）の中: ${rel}`)
  if (RESERVED_FILE.includes(n)) throw new LedgerError(`workspace の名前が台帳か lock のファイル: ${rel}`)
  return n.split(path.sep).join('/')
}
const relList = (rels, what) => {
  if (!Array.isArray(rels) || !rels.length) throw new LedgerError(`${what} の名前の一覧が空か配列でない`)
  return [...new Set(rels.map(workRel))]
}

// S は makeStore の戻り。
export function makeWorkspace(S) {
  const bytes = (n) => {
    const f = S.ownPath(n)
    return regularOrMissing(f) ? readFileSync(f) : null
  }
  const shaOf = (n) => { const b = bytes(n); return b ? contentHash(b) : null }
  const txDirOf = (token) => `tx/${token}`

  // 新しい token の最初の書き込みで、それ以外の token の控えを消す（済んだ段より前へ戻せないように）。後の token の控えがあれば書かずに拒む
  // （止まった run の遅れた書き込みが、今の段の再実行が戻す控えを消す）。控えは最初の 1 回だけ取る。
  // 2 段: txPrepare が全ての rel を照らし（後の token・読めるか）、何も書かない。txCommit だけが書く。複数の rel の途中で失敗しても控えを半端に残さない。
  const txPrepare = (token, rels) => {
    const own = txOrder(token)
    const root = S.ownPath('tx')
    const others = existsSync(root) ? readdirSync(root).filter((t) => t !== token) : []
    const later = others.filter((t) => txOrder(t) && !txBefore(txOrder(t), own))
    if (later.length) throw new LedgerError(`token ${token} より後の token（${later.join(', ')}）の控えがある（何も書いていない）`, { later })
    return { token, others, items: rels.map((n) => ({ n, cur: bytes(n) })) }
  }
  const txCommit = ({ token, others, items }) => {
    for (const t of others) S.removeOwn(txDirOf(t))
    for (const { n, cur } of items) {
      const pre = `${txDirOf(token)}/${n}${PRE}`
      const absent = `${txDirOf(token)}/${n}${ABSENT}`
      if (S.ownExists(pre) || S.ownExists(absent)) continue
      if (cur) S.writeOwn(pre, cur)
      else S.writeOwn(absent, '')
    }
  }

  const put = (rel, text, { token, validate } = {}) => {
    const tk = tokenOf(token)
    const n = workRel(rel)
    if (typeof text !== 'string') throw new LedgerError('put の text が文字列でない')
    if (validate !== undefined) {
      const v = needFn(validate, 'put の validate')(n, text)
      if (!Array.isArray(v)) throw new LedgerError('put の validate が問題の配列を返さない')
      if (v.length) return { ok: false, problems: v }
    }
    return S.withLock(() => {
      txCommit(txPrepare(tk, [n]))
      S.writeOwn(n, text)
      return { ok: true, rel: n, sha: contentHash(Buffer.from(text)) }
    }, LOCK)
  }
  const del = (rel, { token } = {}) => {
    const tk = tokenOf(token)
    const n = workRel(rel)
    return S.withLock(() => {
      txCommit(txPrepare(tk, [n]))
      const existed = bytes(n) !== null
      S.removeOwn(n)
      return { ok: true, rel: n, existed }
    }, LOCK)
  }
  // 書き手が Edit で書き、put を通らないファイルの控え。書く前に段の token で控えを取る。
  const backup = (token, rels) => {
    const tk = tokenOf(token)
    const list = relList(rels, 'backup')
    return S.withLock(() => {
      txCommit(txPrepare(tk, list))
      return { ok: true, token: tk, rels: list }
    }, LOCK)
  }
  // 控えを戻し、token の下で作られたファイルを消す。全部戻してから控えを消すので、途中で落ちても流し直せば同じ結果になる。
  // 控えが無く後の段（通し番号が大きい）の token があれば、戻す控えが失われているので何も変えずに pruned_by に挙げる。
  const restore = (token) => {
    const tk = tokenOf(token)
    return S.withLock(() => {
      const root = S.ownPath('tx')
      const dir = S.ownPath(txDirOf(tk))
      const prunedBy = existsSync(dir) || !existsSync(root) ? [] : readdirSync(root).filter((t) => txOrder(t) && txOrder(t)[0] > txOrder(tk)[0]).sort()
      if (prunedBy.length) return { token: tk, restored: 0, files: [], pruned_by: prunedBy }
      const plan = []
      const walk = (sub) => {
        for (const e of readdirSync(path.join(dir, sub), { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
          const r = sub ? `${sub}/${e.name}` : e.name
          if (e.isDirectory()) walk(r)
          else if (!e.name.endsWith('.tmp')) {
            const kind = r.endsWith(PRE) ? PRE : r.endsWith(ABSENT) ? ABSENT : null
            if (!kind) throw new LedgerError(`${txDirOf(tk)}/${r} は控えでない（何も戻していない）`)
            plan.push({ rel: workRel(r.slice(0, -kind.length)), kind })
          }
        }
      }
      if (existsSync(dir)) walk('')
      const files = []
      for (const { rel, kind } of plan) {
        const before = shaOf(rel)
        if (kind === PRE) S.writeOwn(rel, readFileSync(S.ownPath(`${txDirOf(tk)}/${rel}${PRE}`)))
        else S.removeOwn(rel)
        files.push({ rel, before, after: shaOf(rel) })
      }
      S.removeOwn(txDirOf(tk))
      return { token: tk, restored: files.length, files, pruned_by: [] }
    }, LOCK)
  }

  // 退避: 指定ファイルの内容（無ければ無い印）を tmp/<label>/stash.json に控え、unstash が戻す。戻す版は stash の時点の内容で、段の token の控えは入口の版のまま残る。
  const stashRel = (label) => `tmp/${label}/stash.json`
  const stash = (label, rels) => {
    const lb = labelOf(label)
    const list = relList(rels, 'stash')
    return S.withLock(() => {
      if (S.ownExists(stashRel(lb))) throw new LedgerError(`同じ label の退避が既にある: ${lb}（unstash で戻すか、別の label にする）`)
      const files = Object.fromEntries(list.map((n) => { const b = bytes(n); return [n, b ? b.toString('base64') : null] }))
      S.writeOwn(stashRel(lb), JSON.stringify({ files }))
      return { ok: true, label: lb, rels: list }
    }, LOCK)
  }
  const unstash = (label, { token } = {}) => {
    const tk = tokenOf(token)
    const lb = labelOf(label)
    return S.withLock(() => {
      if (!S.ownExists(stashRel(lb))) throw new LedgerError(`label ${lb} の退避が無い（何も戻していない）`)
      let saved
      try { saved = JSON.parse(S.readOwn(stashRel(lb))) } catch (e) { throw new LedgerError(`label ${lb} の退避を JSON として読めない（${e.message}）`) }
      if (!saved || typeof saved.files !== 'object' || saved.files === null || Array.isArray(saved.files)) throw new LedgerError(`label ${lb} の退避の形が合わない`)
      const entries = Object.entries(saved.files).map(([rel, text]) => {
        if (!(text === null || typeof text === 'string')) throw new LedgerError(`label ${lb} の退避の中身が base64 の文字列か null でない: ${rel}`)
        return [workRel(rel), text]
      })
      if (!entries.length) throw new LedgerError(`label ${lb} の退避が空`)
      txCommit(txPrepare(tk, entries.map(([n]) => n)))
      for (const [n, text] of entries) {
        if (text === null) S.removeOwn(n)
        else S.writeOwn(n, Buffer.from(text, 'base64'))
      }
      S.removeOwn(`tmp/${lb}`)
      return { ok: true, label: lb, rels: entries.map(([n]) => n) }
    }, LOCK)
  }

  // 内容の指紋（バイト）。無ければ absent（既定は空）の指紋 — 空の台帳の正規形を absent に渡すと、あるものと無いものが同じ値になる。
  const sha = (rel, { absent = '' } = {}) => {
    const n = flatRel(rel)
    const b = bytes(n)
    return contentHash(b || Buffer.from(String(absent)))
  }
  // view: object の JSON を、配列の要素と欄を 1 行ずつに展開した txt にする（Read が 2000 字を超える行を切るから）。名前は rel を encodeURIComponent した 1 対 1 の名前で、
  // 並列の呼び出しは、同じ rel なら同じ中身を同じ名前に書き、違う rel は違う名前に書く。
  const view = (rel) => {
    const n = flatRel(rel)
    const b = bytes(n)
    if (!b) throw new LedgerError(`置き場に無い: ${n}`)
    let doc
    try { doc = JSON.parse(b.toString('utf8')) } catch (e) { throw new LedgerError(`JSON として読めない: ${n}（${e.message}）`) }
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw new LedgerError(`view の対象が object でない: ${n}`)
    const field = ([k, v]) => ` ${JSON.stringify(k)}: ${Array.isArray(v) && v.length ? `[\n${v.map((x) => `  ${JSON.stringify(x)}`).join(',\n')}\n ]` : JSON.stringify(v)}`
    const isEl = (x) => x && typeof x === 'object' && !Array.isArray(x)
    let elements = 0
    const blocks = Object.entries(doc).flatMap(([k, v]) => {
      if (Array.isArray(v) && v.length && v.every(isEl)) {
        elements += v.length
        return v.map((el) => `{${JSON.stringify(k)}: {\n${Object.entries(el).map(field).join(',\n')}\n}}`)
      }
      return [`{${JSON.stringify(k)}: ${JSON.stringify(v)}}`]
    })
    const lines = blocks.join('\n').split('\n')
    const out = `tmp/view-${encodeURIComponent(n.split(path.sep).join('/'))}.txt`
    S.writeOwn(out, lines.map((l) => `${l}\n`).join(''))
    return { path: S.ownPath(out), elements, lines: lines.length, sha: contentHash(b) }
  }

  return Object.freeze({ put, del, backup, restore, stash, unstash, sha, view })
}
