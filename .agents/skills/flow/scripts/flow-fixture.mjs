// flow のテストが共有する、指摘 0 件の基準の flow。
export const src = [{ input: '依頼の第 1 文' }]

// 指摘 0 件の基準の flow。判断 D1 は入力 I1 の値 a/b で S1 か O1 へ分かれる。
export function baseFlow() {
  return {
    schema: 1,
    kinds: [{ name: '入力', definition: '依頼者が渡すもの' }, { name: '処理', definition: '仕様が定める操作' }, { name: '判断', definition: '値で行き先が分かれる点' }, { name: '出力', definition: '利用者へ返すもの' }],
    closure: 'この一覧の外に要素は無い。依頼の第 1 文の列挙で尽きる',
    elements: [
      { id: 'I1', type: 'input', kind: '入力', label: '依頼を受ける', next: ['D1'], source: src, obtain: 'always' },
      {
        id: 'D1', type: 'decision', kind: '判断', label: '種別で分ける', source: src,
        branches: [{ value: 'a', next: 'S1' }, { value: 'b', next: 'O1' }],
        inputs: [{ name: 'n', values: ['a', 'b'], from: 'I1' }],
        cases: [{ when: [{ name: 'n', value: 'a' }], branch: 'a', source: src }, { when: [{ name: 'n', value: 'b' }], branch: 'b', source: [{ decision: 'D-1' }] }],
      },
      { id: 'S1', type: 'step', kind: '処理', label: '読む', next: ['O1'], source: src, effect: 'read', obtain: 'always' },
      { id: 'O1', type: 'output', kind: '出力', label: '結果を返す', source: src },
    ],
    open: [],
  }
}
