// loom が組む行動項目の静的な表と、欄を埋める関数（loom-core の status と loom-report の報告が同じ表から出す。ファイル I/O も他の import も持たない）。
export const NONE = '推奨なし'
export const UNKNOWN = '不明'

// loom が組む行動項目の静的な表。id の接頭辞ごと。recommendation を null にした項は「推奨なし（理由）」にする。
export const ACTION_ADVICE = Object.freeze({
  cycles: {
    kind: 'cycles',
    ask: '周の上限に達した。保留した差し戻しを続けるか、打ち切るか',
    recommendation: null, why_none: '続ける費用（起動数）と残る欠陥の重さの比べは利用者の判断',
    impact: 'answer なら周の上限を 1 つ増やして保留した差し戻しを流す。dismiss なら差し戻しを打ち切り、残る欠陥を notes に開示して先へ進む',
    risk: 'answer は追加の起動数がかかる（上限は max_agents_total）。dismiss は保留した欠陥が直らないまま残る',
    answer_with: 'CLI answer --id <id> --text <理由> / CLI dismiss --id <id> --reason <理由>',
  },
  baseline: {
    kind: 'baseline',
    ask: '現状の検査で出た目標・方針の層の指摘をどう扱うか',
    recommendation: null, why_none: '目標・方針の変更は依頼の意図に関わり、利用者にしか決められない',
    impact: 'goal の入力（decisions など）に判断を反映して answer すると goal を再照合する。dismiss は受け入れて先へ進む',
    risk: '放置すると目標が現状とずれたまま設計へ進む',
    answer_with: 'goal の CLI で判断を反映してから CLI answer --id <id> --text <判断>',
  },
  route: {
    kind: 'route',
    ask: '振り返りが人間の決めることとして返した欠陥（または目標・方針の層への差し戻し）をどう扱うか',
    recommendation: null, why_none: '欠陥の扱いは目標・方針の判断で、利用者にしか決められない',
    impact: 'goal の入力に判断を反映して answer すると goal を再照合する。dismiss は受け入れる',
    risk: '放置すると同じ欠陥が残ったまま完了を報告する',
    answer_with: 'goal の CLI で判断を反映してから CLI answer --id <id> --text <判断>',
  },
  symptom: {
    kind: 'symptom',
    ask: '依頼の症状が今の実装で起きなかった。再現できないまま進めるか',
    recommendation: '再現の手順が分かるなら受け入れず、goal の症状を直した新しい stateDir でやり直す。分からないなら受け入れて進める',
    impact: 'answer か dismiss で受け入れると設計へ進む。この基準の修正の再現テストは求めず、報告に「未再現」と開示する',
    risk: '症状が本当に起きていたとしても、直ったかを再現で示せない',
    answer_with: 'CLI answer --id <id> --text <理由> / CLI dismiss --id <id> --reason <理由>',
  },
  numeric: {
    kind: 'numeric',
    ask: '数値の基準の測定が判断不能だった。判断不能のまま進めるか',
    recommendation: '測定の定義（--measure）を直して新しい stateDir でやり直す。測定を直せないなら受け入れて進める',
    impact: '受け入れると進み、この基準は合格に数えず報告に判断不能と開示する',
    risk: '修正の前後の比較が無いまま進むので、悪化に気づけない',
    answer_with: 'CLI answer --id <id> --text <理由> / CLI dismiss --id <id> --reason <理由>',
  },
  mutants: {
    kind: 'mutants',
    ask: '固定のテストだけの単位で変異が生き残った。受け入れるか',
    recommendation: '受け入れずに新しい stateDir でやり直す（生き残りはテストが振る舞いを固定していない印）',
    impact: 'dismiss か answer で受け入れると先へ進む。受け入れなければ新しい stateDir でやり直す',
    risk: '受け入れると、固定したはずの振る舞いが壊れても落ちないテストが残る',
    answer_with: 'CLI dismiss --id <id> --reason <理由> / CLI answer --id <id> --text <理由>',
  },
  limit: {
    kind: 'limit',
    ask: '起動数の上限に達した。上限を上げて続けるか、ここで打ち切るか',
    recommendation: null, why_none: '予算を足す判断で、残りの作業量は loom の status から見積もれない',
    impact: '上限を上げて CLI next に戻ると続きから進む。打ち切るとここまでの成果と未完了を報告して終える',
    risk: '上げた分だけ起動数と費用が増える',
    answer_with: 'CLI config --state <stateDir> --max-agents-total <N>（子スキルが止まっていれば子の config も）',
  },
  retro: {
    kind: 'retro',
    ask: '振り返りが人間の決めることとして返した欠陥をどう扱うか',
    recommendation: null, why_none: '欠陥の扱いは目標・方針の判断で、利用者にしか決められない（retro は推奨を持たない）',
    impact: '答えは判断の記録になる（goal の再照合は起きない）。dismiss は受け入れる',
    risk: '放置すると同じ欠陥が残ったまま完了を報告する',
    answer_with: 'CLI answer --id <id> --text <判断> / CLI dismiss --id <id> --reason <理由>',
  },
  approval: {
    kind: 'approval',
    ask: '保留した外部操作を承認するか',
    recommendation: null, why_none: '外部操作をしてよいかは利用者にしか決められない',
    impact: '承認しても操作は実行されず、事項が未解決に戻るだけ。承認しないなら何も流さず、保留のまま残る',
    risk: '承認の後に行う外部操作は、取り消せないことがある',
    answer_with: 'CLI approve --state <stateDir> --id <id> --hold <seq>',
  },
  // 子スキルの問い。推奨・根拠・リスクは問いを出した役かスキルが書き（ledger の「問いの推奨」）、ここは持たない（ask・impact・answer_with だけ）。
  child: {
    kind: 'child',
    ask: '止まった子スキルの問いに答える',
    impact: '答えは止まった子スキルの台帳に入り、CLI next で続きから進む',
    answer_with: '止まったスキルの CLI の answer / dismiss',
  },
  prevent: {
    kind: 'prevent',
    ask: '再発を止める提案を採るか',
    recommendation: null, why_none: '',
    impact: 'loom は当てない。採るなら利用者が別の変更として入れる',
    risk: UNKNOWN,
    answer_with: '利用者が別の変更として入れる（loom の CLI では答えない）',
  },
  failed: {
    kind: 'failed',
    ask: '終わる返しで run が終了した。同じ黒板で続けるか、goal を直して新しい黒板でやり直すか',
    recommendation: null, why_none: '残る指摘を受け入れて同じ黒板で続けるか、goal を直すかは利用者の判断',
    impact: '同じ黒板で続けると新しい run（todo-<n+1>.json）が始まる。goal を直す場合は新しい stateDir でやり直す',
    risk: '根本原因を残したまま続けると下流の段で同じ欠陥が再発する',
    answer_with: '同じ黒板で続けるなら CLI expand-todo --state <stateDir> [--playbook <id>]、やり直すなら新しい stateDir で CLI init',
  },
})

export const idKind = (id) => {
  for (const [prefix, kind] of [['cycles#', 'cycles'], ['baseline:', 'baseline'], ['route:', 'route'], ['symptom:', 'symptom'], ['numeric:', 'numeric'], ['mutants:', 'mutants']]) {
    if (String(id).startsWith(prefix)) return kind
  }
  return null
}

export const filled = (kind, p) => {
  const a = ACTION_ADVICE[kind]
  const recommendation = p.recommendation !== undefined ? p.recommendation : a.recommendation
  const has = typeof recommendation === 'string' && recommendation.length > 0
  return {
    id: p.id,
    kind,
    blocking: p.blocking !== false,
    ask: p.ask || a.ask,
    recommendation: has ? recommendation : `${NONE}（${p.why_none !== undefined ? p.why_none : a.why_none || UNKNOWN}）`,
    has_recommendation: has,
    impact: p.impact || a.impact,
    evidence: p.evidence,
    risk: p.risk || a.risk,
    answer_with: p.answer_with || a.answer_with,
  }
}


export const LOOM_STATUS_PATH = 'out/loom/status.json'
// loom 自身の項目（L.human の { id, reason, text }）から報告の項を作る。報告（loom-report）と status の questions（humanQuestion）が同じ組み立てを使う。
export function humanAction(h, statusPath, extra = {}) {
  // 事項の id は任意の文字列なので、承認待ちは問いが持つ kind だけで決める。
  if (h.kind === 'approval') {
    const a = ACTION_ADVICE.approval
    return filled('approval', {
      id: h.id, ask: `${a.ask}: ${h.text}`, evidence: `run の記録の保留の行（事項 ${h.id}、seq ${h.hold}）`,
      answer_with: a.answer_with.replace('<seq>', () => h.hold).replace('<id>', () => h.id), ...extra,
    })
  }
  // 接頭辞の無い id は retro の human（集めた出来事の id。形は一定でない）。子の問いは halted_skill のある所で別に作る。
  const kind = idKind(h.id) || 'retro'
  return filled(kind, { id: h.id, evidence: `${statusPath}: ${h.reason ? `${h.reason}: ` : ''}${h.text}`, ...extra })
}
// loom 自身の status の questions の 1 項。報告の項（humanAction）から推奨の 4 欄を取り出す。
export function humanQuestion(h) {
  return questionOf(humanAction(h, LOOM_STATUS_PATH), h.reason ? `${h.reason}: ${h.text}` : h.text)
}
const questionOf = (f, text) => ({ id: f.id, text, recommendation: f.recommendation, has_recommendation: f.has_recommendation, evidence: f.evidence, risk: f.risk })
// 承認待ちの問いは L.human に無いので、停止の報告の項から作る。
export const approvalQuestions = (report) => report.actions.filter((a) => a.kind === 'approval').map((a) => questionOf(a, a.ask))
