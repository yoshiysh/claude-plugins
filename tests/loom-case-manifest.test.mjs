// Issue #440: --cases の manifest の出典（source）は依頼文のちょうど 1 節。複数の節をまたぐ・依頼全体を 1 つにまとめた出典で
// 別の節の条件・結果・根拠を混ぜる、必須の節を落とすことを拒み、同じ節を場合と対象外に二重に分類することも拒む。
import test from 'node:test'
import assert from 'node:assert/strict'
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
