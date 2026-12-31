// LemmaScript の実物のテストで `proved` になる例の契約が、node で動かした本文の値でも成り立つことを確かめる。
// 契約は `//@` の行から読む。証明が通っても、Lean に写した意味が TypeScript と違えば、ここで食い違う。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURES = path.join(ROOT, 'plugins/loom/crates/formal-method-core/tests/fixtures/lemmascript');

const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
const pairs = (as, bs) => as.flatMap((a) => bs.map((b) => [a, b]));
/** `values` の要素を並べた、長さ `max` までの全ての配列。 */
const arrays = (values, max) => {
  if (max === 0) return [[]];
  return [[], ...pairs(arrays(values, max - 1), values).map(([head, last]) => [...head, last])];
};
const isSorted = (array) => array.every((x, i) => i === 0 || array[i - 1] <= x);

/** 例 → 契約（ensures）のある関数 → 引数の組。どの組も requires を満たす。 */
const INPUTS = {
  arithmetic: { arithmetic: [[]] },
  arrays: { arrays: [[['a', 'b'], [false, true], [[3, 7]]], [['b', 'b'], [false, true], [[7, 7]]]] },
  'binary-search': { binarySearch: pairs(arrays([-1, 0, 2, 3], 5).filter(isSorted), range(-2, 4)) },
  'calc-fee': { calcFee: pairs([0, 1, 9, 10, 4999, 5000, 5011, 9999, 10000, 20000], [true, false]) },
  clamp: {
    clamp: pairs(range(-4, 8), pairs(range(-3, 3), range(-3, 5)).filter(([lo, hi]) => lo <= hi))
      .map(([x, bounds]) => [x, ...bounds]),
  },
  'control-flow': {
    controlFlow: [[]],
    countSkipping: range(4, 10).map((n) => [n]),
    countDownTo: pairs(range(0, 6), range(0, 6)).filter(([start, stop]) => stop <= start),
  },
  'linear-search': { linearSearch: pairs(arrays([-1, 0, 2], 4), range(-2, 3)) },
  mts: {
    shippingCost: pairs([0, 1, 999, 1000, 2500], [true, false]).map(([grams, express]) => [{ grams, express }]),
  },
  'underscore-file-name': { clamp: pairs(range(-3, 6), [[0, 0], [-2, 4], [3, 5]]).map(([x, bounds]) => [x, ...bounds]) },
  records: {
    movePoint: pairs([{ x: 1, y: 2, visible: true }, { x: -3, y: 0, visible: false }], range(-3, 3)),
    firstX: [[{ points: [{ x: -2, y: 5, visible: true }, { x: 4, y: 0, visible: false }], name: '' }]],
  },
};

/** 量化変数に入れる値の上限。INPUTS の配列はどれもこれより短い。 */
const QUANTIFIED_TO = 20;

function closing(text, open) {
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    if (text[i] === '(') depth += 1;
    if (text[i] === ')') depth -= 1;
    if (depth === 0) return i;
  }
  throw new Error(`括弧が閉じない: ${text}`);
}

function splitOutside(text, operator) {
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '(') i = closing(text, i);
    else if (text.startsWith(operator, i)) return [text.slice(0, i), text.slice(i + operator.length)];
  }
  return null;
}

/** `//@` の式を JavaScript の式に直す。 */
function toJavaScript(text) {
  const iff = splitOutside(text, '<==>');
  if (iff) return `((${toJavaScript(iff[0])}) === (${toJavaScript(iff[1])}))`;
  const implies = splitOutside(text, '==>');
  if (implies) return `(!(${toJavaScript(implies[0])}) || (${toJavaScript(implies[1])}))`;
  const open = text.indexOf('(');
  if (open < 0) return text.replaceAll('\\result', '$result');
  const close = closing(text, open);
  const inner = text.slice(open + 1, close);
  const rest = toJavaScript(text.slice(close + 1));
  const quantifier = /\b(forall|exists)$/.exec(text.slice(0, open))?.[1];
  if (!quantifier) return `${toJavaScript(text.slice(0, open))}(${toJavaScript(inner)})${rest}`;
  const [, name, type, body] = /^(\w+)(?:: (int|nat))?, (.+)$/.exec(inner);
  const from = type === 'nat' ? 0 : -QUANTIFIED_TO;
  const before = toJavaScript(text.slice(0, open - quantifier.length));
  return `${before}$${quantifier}(${from}, (${name}) => ${toJavaScript(body)})${rest}`;
}

/** ensures のある関数の名前 → 引数の名前と、requires・ensures の式の並び。 */
function contractsOf(source) {
  const contracts = {};
  for (const part of source.split(/^(?=(?:export )?function )/m)) {
    const signature = /^(?:export )?function (\w+)\((.*)\)/.exec(part);
    if (!signature) continue;
    const expressions = (word) => [...part.matchAll(new RegExp(`^\\s*//@ ${word} (.+)$`, 'gm'))].map(([, text]) => text);
    const ensures = expressions('ensures');
    if (ensures.length === 0) continue;
    const parameters = [...signature[2].matchAll(/(\w+):/g)].map(([, name]) => name);
    contracts[signature[1]] = { parameters, requires: expressions('requires'), ensures };
  }
  return contracts;
}

/** 契約の式を本文と同じ module の中で評価し、成り立たないものを返す。 */
async function violations(source, inputs) {
  const contracts = contractsOf(source);
  assert.deepEqual(Object.keys(inputs).sort(), Object.keys(contracts).sort(), 'INPUTS の関数が、ensures のある関数と一致しない');
  const checks = Object.entries(contracts).map(([name, { parameters, requires, ensures }]) => {
    const evaluators = (texts) => texts.map((text) => (
      `[${JSON.stringify(text)}, (${['$result', ...parameters].join(', ')}) => ${toJavaScript(text)}]`
    ));
    return `${name}: { run: ${name}, requires: [${evaluators(requires)}], ensures: [${evaluators(ensures)}] }`;
  });
  const module = `${stripTypeScriptTypes(source)}
const $values = (from) => Array.from({ length: ${QUANTIFIED_TO} - from + 1 }, (_, i) => from + i);
const $forall = (from, holds) => $values(from).every(holds);
const $exists = (from, holds) => $values(from).some(holds);
export const $checks = { ${checks.join(',\n')} };
`;
  const { $checks } = await import(`data:text/javascript,${encodeURIComponent(module)}`);
  const found = [];
  for (const [name, tuples] of Object.entries(inputs)) {
    assert.ok(tuples.length > 0, `${name} の入力が無い`);
    const { run, requires, ensures } = $checks[name];
    for (const args of tuples) {
      const call = `${name}(${args.map((arg) => JSON.stringify(arg)).join(', ')})`;
      for (const [text, holds] of requires) {
        assert.equal(holds(undefined, ...args), true, `${call} が requires を満たさない: ${text}`);
      }
      const result = run(...args);
      for (const [text, holds] of ensures) {
        if (holds(result, ...args) !== true) found.push(`${call} = ${JSON.stringify(result)} が ensures を満たさない: ${text}`);
      }
    }
  }
  return found;
}

const proved = readdirSync(FIXTURES).flatMap((name) => {
  const { file, result } = JSON.parse(readFileSync(path.join(FIXTURES, name, 'case.json'), 'utf8'));
  return result === 'proved' ? [{ name, source: readFileSync(path.join(FIXTURES, name, file), 'utf8') }] : [];
});

test('proved になる LemmaScript の例は、全て照らす入力を持つ', () => {
  assert.deepEqual(Object.keys(INPUTS).sort(), proved.map(({ name }) => name).sort());
});

for (const { name, source } of proved) {
  test(`LemmaScript の例 ${name} の契約は、node で動かした値でも成り立つ`, async () => {
    assert.ok(INPUTS[name], `INPUTS に ${name} が無い`);
    assert.deepEqual(await violations(source, INPUTS[name]), []);
  });
}

test('値と合わない契約は、関数・入力・値と一緒に見つかる', async () => {
  const source = `export function first(xs: number[], i: number): number {
  //@ requires i < 0
  //@ ensures \\result === xs[0]
  //@ ensures forall(k: nat, k < xs.length ==> xs[k] === 7) <==> true
  //@ ensures exists(k, 0 <= k && k < xs.length && (xs[k] === 8 ==> false))
  return xs[i];
}
`;
  const [one, ...none] = await violations(source, { first: [[[7], -1]] });
  assert.equal(one, 'first([7], -1) = undefined が ensures を満たさない: \\result === xs[0]');
  assert.deepEqual(none, []);
  assert.equal((await violations(source, { first: [[[8], -1]] })).length, 3);
});
