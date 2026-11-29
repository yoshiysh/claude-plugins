// 対応表の下書きの relation の照合（#264 SP-264-025。PR #265 のレビュー指摘。artifact-formats.md「MappingDraft」）。
// MappingDraft.rows[].relation は「形式化できる性質の行だけが書く（形式化・範囲外・対応なしのどれか）」。
// 骨組みが関係を決めた行（形式化できない性質）に書いた relation と、形式化できる性質の行の「形式検証でない確認」は、
// 黙って捨てたり受けたりせず reference の欠陥にする（修正の巡に乗せる）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { assembleMapping } from './assemble.mjs';
import { coreRole } from './core-schema.mjs';

const NONFORMAL = coreRole('relation_nonformal');
const SRC = (file) => ({ kind: 'location', target_id: 't1', file });
// 骨組み: 形式化できる性質 P1 の行（relation は null）と、形式化できない性質 P2 の行（骨組みが relation を決める）
const skeleton = () => ({
  rows: [
    { row_id: 'P1/e1', source: SRC('a.md'), property_id: 'P1', relation: null, reason: null },
    { row_id: 'P2/e2', source: SRC('b.md'), property_id: 'P2', relation: NONFORMAL, reason: '形式化できない性質' },
  ],
});
const draftOf = (rows) => ({ schema: 'formal-method.mapping-draft/1', rows, extra_rows: [] });
const ctx = { model_id: 'm1', property_ids: ['P1', 'P2'] };
const keysOf = (r) => r.defects.map((d) => d.key);

test('SP-264-025: 規則どおりの下書き（形式化できる行だけが 形式化 を書く）は欠陥が無く、骨組みの関係を使う', () => {
  const r = assembleMapping(draftOf([
    { row_id: 'P1/e1', model_element: 'x', relation: '形式化', reason: null },
    { row_id: 'P2/e2', model_element: '-', reason: null },
  ]), skeleton(), ctx);
  assert.deepEqual(r.defects, []);
  assert.deepEqual(r.mapping.rows.map((x) => x.relation), ['形式化', NONFORMAL]);
});

test('SP-264-025: 骨組みが関係を決めた行（形式化できない性質）に下書きが relation を書くと map-row-relation-fixed の reference の欠陥', () => {
  const r = assembleMapping(draftOf([
    { row_id: 'P1/e1', model_element: 'x', relation: '形式化', reason: null },
    { row_id: 'P2/e2', model_element: '-', relation: '形式化', reason: null },
  ]), skeleton(), ctx);
  const d = r.defects.find((x) => x.key === 'map-row-relation-fixed:P2/e2');
  assert.ok(d, keysOf(r).join(', '));
  assert.equal(d.kind, 'reference');
});

test('SP-264-025: 形式化できる性質の行の relation が「形式検証でない確認」なら map-row-relation-nonformal の reference の欠陥で、その行を確認済みとして組み立てない', () => {
  const r = assembleMapping(draftOf([
    { row_id: 'P1/e1', model_element: 'x', relation: NONFORMAL, reason: null },
    { row_id: 'P2/e2', model_element: '-', reason: null },
  ]), skeleton(), ctx);
  const d = r.defects.find((x) => x.key === 'map-row-relation-nonformal:P1/e1');
  assert.ok(d, keysOf(r).join(', '));
  assert.equal(d.kind, 'reference');
  assert.ok(!r.mapping.rows.some((x) => x.property_id === 'P1' && x.relation === NONFORMAL), JSON.stringify(r.mapping.rows));
});

test('SP-264-025: 形式化できる性質の行は 範囲外・対応なし も書ける（欠陥にしない）', () => {
  for (const rel of ['範囲外', '対応なし']) {
    const r = assembleMapping(draftOf([
      { row_id: 'P1/e1', model_element: 'x', relation: rel, reason: 'r' },
      { row_id: 'P2/e2', model_element: '-', reason: null },
    ]), skeleton(), ctx);
    assert.deepEqual(r.defects, [], rel);
  }
});
