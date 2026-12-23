// Issue #440: --cases の manifest の出典（source）は依頼文のちょうど 1 節。複数の節をまたぐ・依頼全体を 1 つにまとめた出典で
// 別の節の条件・結果・根拠を混ぜる、必須の節を落とすことを拒み、同じ節を場合と対象外に二重に分類することも拒む。
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { parseCaseManifest } from '../plugins/loom/skills/loom/scripts/loom-cli.mjs'

const REQUEST = '処理の再起動判定を定める。RS-004 は同一処理が稼働中なら再起動せず状態を維持する。RS-009 は同一処理の稼働を確認できなければ失敗状態にする。停止を確認できた場合は再起動する。各分岐に根拠を示す。\n'
const S_TITLE = '処理の再起動判定を定める。'
const S_RUNNING = 'RS-004 は同一処理が稼働中なら再起動せず状態を維持する。'
const S_UNKNOWN = 'RS-009 は同一処理の稼働を確認できなければ失敗状態にする。'
const S_STOPPED = '停止を確認できた場合は再起動する。'
const S_GROUNDS = '各分岐に根拠を示す。'
const CASES = [
  { id: 'F-020/running', item: 'F-020', when: '同一処理が稼働中なら', then: '状態を維持する', grounds: ['RS-004'], source: S_RUNNING },
  { id: 'F-020/unknown', item: 'F-020', when: '稼働を確認できなければ', then: '失敗状態にする', grounds: ['RS-009'], source: S_UNKNOWN },
  { id: 'F-020/stopped', item: 'F-020', when: '停止を確認できた場合', then: '再起動する', grounds: [], source: S_STOPPED },
]
const EXCLUDED = [
  { source: S_TITLE, reason: '題目' },
  { source: S_GROUNDS, reason: '横断の条件' },
]
const reject = (m, re) => assert.throws(() => parseCaseManifest(m, REQUEST), re)

test('1 節単位の正しい manifest は通る', () => {
  const r = parseCaseManifest({ cases: CASES, excluded: EXCLUDED }, REQUEST)
  assert.equal(r.items.length, 3)
  assert.equal(r.excluded.length, 2)
})

test('依頼全体を 1 つの出典にまとめ、別の節の when・then を組み合わせ必須の場合を落とす manifest を拒む', () => {
  const mixed = [{ id: 'F-020/x', item: 'F-020', when: '停止を確認できた場合', then: '状態を維持する', grounds: ['RS-004'], source: REQUEST }]
  reject({ cases: mixed, excluded: [] }, /F-020\/x: source が依頼文のちょうど 1 節でない/)
})

test('複数の節をまたぐ出典で別の分岐を混ぜる場合を拒む', () => {
  const spanning = { ...CASES[0], when: '停止を確認できた場合', grounds: ['RS-009'], source: S_UNKNOWN + S_STOPPED }
  reject({ cases: [spanning, CASES[1], CASES[2]], excluded: EXCLUDED }, /F-020\/running: source が依頼文のちょうど 1 節でない/)
  reject({ cases: CASES.slice(0, 2), excluded: [EXCLUDED[0], { source: S_STOPPED + S_GROUNDS, reason: 'まとめ' }] }, /excluded\[1\]: source が依頼文のちょうど 1 節でない/)
})

test('同じ節を場合と対象外の両方に分類すると拒む', () => {
  reject({ cases: CASES, excluded: [...EXCLUDED, { source: S_STOPPED, reason: '重複' }] }, /excluded\[2\]: 同じ節が場合と対象外の両方にある/)
})

test('既存のエラー文は保つ（逐語で無い出典・覆われない節）', () => {
  reject({ cases: [{ ...CASES[0], source: 'x' }, CASES[1], CASES[2]], excluded: EXCLUDED }, /source が依頼文に逐語で無い/)
  reject({ cases: CASES.slice(0, 2), excluded: EXCLUDED }, /依頼文の節が場合にも対象外にも無い: 停止を確認できた場合は再起動する。/)
})

test('同じ文字列を含む別の節は部分一致で覆わない（未停止なら待つ。停止なら待つ。）', () => {
  const req = '未停止なら待つ。停止なら待つ。\n'
  const c = { id: 'W-001/running', item: 'W-001', when: '未停止なら', then: '待つ', grounds: [], source: '未停止なら待つ。' }
  assert.throws(() => parseCaseManifest({ cases: [c], excluded: [] }, req), /依頼文の節が場合にも対象外にも無い: 停止なら待つ。/)
})

// 根拠 ID は空白を潰す前の依頼文の節に完全な ID として在るときだけ受ける（source は空白を除いて節と一致すればよい）。
// ID の直後の . は、その連なりの後に ID の文字（英数字・_・/・-）が続くときだけ ID の続き。
const parseOne = (request, source, ground) => parseCaseManifest({ cases: [{ id: 'W/a', item: 'W', when: '稼働中なら', then: '状態を維持する', grounds: [ground], source }], excluded: [] }, request)

for (const [name, request, ground = 'RS-004', source = request] of [
  ['ID の後に空白と ASCII の語が続く', 'RS-004 keeps 稼働中なら状態を維持する。'],
  ['ID の後に空白と ASCII の略語が続く', 'RS-004 API が稼働中なら状態を維持する。'],
  ['ID の前に ASCII の語と空白がある', 'See RS-004 稼働中なら状態を維持する。'],
  ['source だけが空白を詰めている', 'RS-004 keeps 稼働中なら状態を維持する。', 'RS-004', 'RS-004keeps稼働中なら状態を維持する。'],
  ['source だけが ID の中に空白を持つ', 'RS-004 は稼働中なら状態を維持する。', 'RS-004', 'RS-00 4 は稼働中なら状態を維持する。'],
  ['ID が文末の . の前にある', '稼働中なら状態を維持する根拠は RS-009.', 'RS-009'],
  ['ID の . の後に日本語の次の文がある', '根拠は RS-009. 稼働中なら状態を維持する。', 'RS-009'],
  ['ID の . の後に ASCII の次の文がある', '根拠は RS-009. Then 稼働中なら状態を維持する。', 'RS-009'],
  ['ID の後に ... がある', '稼働中なら状態を維持する根拠は RS-009...', 'RS-009'],
]) {
  test(`根拠 ID を受ける: ${name}`, () => {
    assert.deepEqual(parseOne(request, source, ground).items[0].grounds, [ground])
  })
}

for (const [name, request, source = request] of [
  ['依頼文の ID が空白で切れ、source も同じ', 'RS-00 4 は稼働中なら状態を維持する。'],
  ['依頼文の ID が空白で切れ、source は詰めて写した', 'RS-00 4 は稼働中なら状態を維持する。', 'RS-004 は稼働中なら状態を維持する。'],
  ['RS-004.1', 'RS-004.1 は稼働中なら状態を維持する。'],
  ['RS-004..1', 'RS-004..1 は稼働中なら状態を維持する。'],
  ['RS-0040', 'RS-0040 は稼働中なら状態を維持する。'],
  ['RS-004-x', 'RS-004-x は稼働中なら状態を維持する。'],
  ['左に英字が続く XRS-004', 'XRS-004 は稼働中なら状態を維持する。'],
  ['左に / が続く x/RS-004', 'x/RS-004 は稼働中なら状態を維持する。'],
]) {
  test(`根拠 ID を拒む: ${name}`, () => {
    assert.throws(() => parseOne(request, source, 'RS-004'), { message: '--cases が誤り: W/a: 根拠 RS-004 が出典の節に無い' })
  })
}

for (const [name, request] of [
  ['ID が完全な節が先', 'RS-004 は稼働中なら状態を維持する。RS-00 4 は稼働中なら状態を維持する。'],
  ['ID が完全な節が後', 'RS-00 4 は稼働中なら状態を維持する。RS-004 は稼働中なら状態を維持する。'],
]) {
  test(`空白を潰すと同じになる節が 2 つあれば、順序によらず根拠 ID を受ける: ${name}`, () => {
    assert.deepEqual(parseOne(request, 'RS-004 は稼働中なら状態を維持する。', 'RS-004').items[0].grounds, ['RS-004'])
  })
}

// 戻らない同期ループは test の timeout で止められないので、子プロセスの timeout で落とす。
test('空文字列の根拠は形の誤りとして拒み、必ず戻る', () => {
  const section = 'RS-004 keeps running.'
  const manifest = { cases: [{ id: 'W/a', item: 'W', when: 'keeps', then: 'running', grounds: [''], source: section }], excluded: [] }
  const script = `import { parseCaseManifest } from ${JSON.stringify(new URL('../plugins/loom/skills/loom/scripts/loom-cli.mjs', import.meta.url).href)}
try { parseCaseManifest(${JSON.stringify(manifest)}, ${JSON.stringify(section)}) } catch (e) { process.stdout.write(e.message) }`
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 10000 })
  assert.equal(r.error?.code, undefined, '10 秒以内に戻らない')
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /W\/a: grounds が ID の配列でない/)
})
