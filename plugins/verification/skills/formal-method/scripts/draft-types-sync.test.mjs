// 下書きの型（MappingDraft ほか）の欄は core.schema.json の `$defs` が正本で、artifact-formats.md の型ブロックはその写しである（PR #265 の指摘）。
// 欄の名前と、MappingDraft の relation の値が 2 つで食い違えば落とす。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { CORE_SCHEMA, coreEnum, coreRole } from './lib/core-schema.mjs';

const DOC = readFileSync(fileURLToPath(new URL('../references/artifact-formats.md', import.meta.url)), 'utf8');
const DRAFTS = ['MappingDraft', 'PartitionsDraft', 'PlanDraft', 'MutationsDraft'];

// schema の型が持つ欄の名前（$ref は $defs を辿り、欄を持たない型は何も足さない）
function fieldNames(node, seen = new Set()) {
  const out = new Set();
  if (!node || typeof node !== 'object') return out;
  if (node.$ref) {
    const name = node.$ref.split('/').pop();
    if (seen.has(name)) return out;
    seen.add(name);
    return fieldNames(CORE_SCHEMA.$defs[name], seen);
  }
  for (const [k, v] of Object.entries(node.properties ?? {})) { out.add(k); for (const f of fieldNames(v, seen)) out.add(f); }
  for (const f of fieldNames(node.items, seen)) out.add(f);
  return out;
}

// 文書の型ブロック（`Name = {` から次の型の定義か ``` まで）の欄の名前。行末の // の注釈と <...> の参照は除く
function docFields(name) {
  const start = DOC.indexOf(`\n${name} = {`);
  assert.ok(start >= 0, `${name} の型ブロックが artifact-formats.md に無い`);
  const body = DOC.slice(start + 1).split(/\n(?=[A-Z][A-Za-z]* *= )|\n```/)[0];
  const code = body.split('\n').map((l) => l.replace(/\/\/.*$/, '')).join('\n').replace(/<[^>]*>/g, '');
  return new Set([...code.matchAll(/([a-z_]+)\??:/g)].map((m) => m[1]));
}

// 文書は他の型の形を `<... と同じ形>` で参照するので、文書の欄は schema の部分集合で、schema の最上位の欄は全て文書にある、を確かめる
for (const name of DRAFTS) {
  test(`SP-264-003: ${name} の欄の名前が artifact-formats.md と core.schema.json の $defs で食い違わない`, () => {
    const schema = fieldNames({ $ref: `#/$defs/${name}` });
    const doc = docFields(name);
    const top = Object.keys(CORE_SCHEMA.$defs[name].properties);
    assert.deepEqual([...doc].filter((f) => !schema.has(f)), [], `${name}: 文書にあって schema に無い欄。正本は core.schema.json`);
    assert.deepEqual(top.filter((f) => !doc.has(f)), [], `${name}: schema の最上位の欄で文書に無いもの`);
  });
}

test('SP-264-003: MappingDraft.rows の relation の注釈の値は、MappingRelation から形式検証でない確認を除いた値と一致する', () => {
  const nonformal = coreRole('relation_nonformal');
  const want = coreEnum('MappingRelation').filter((v) => v !== nonformal);
  const line = DOC.split('\n').find((l) => /relation\?:/.test(l) && l.includes('形式化できる性質の行だけが書く'));
  assert.ok(line, 'MappingDraft の relation の行が無い');
  for (const v of want) assert.ok(line.includes(v), `relation の注釈に ${v} が無い`);
  assert.ok(!line.includes(nonformal), `relation の注釈に ${nonformal} がある（下書きは書けない）`);
});
