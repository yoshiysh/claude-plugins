// loom の停止の報告の形（references/design.md「報告の形（#334）」）。decide の結果と契約ファイルからの純粋な射影で、
// 状態も遷移も停止の条件も持たない。ファイル I/O もしない（loom-cli.mjs が next の停止で組んで台帳と status に載せる）。
import { numericAfterState, symptomState } from '../../ledger/scripts/api.mjs'
import { acceptedUnreproduced, cycleLimit, preventNotes, skippedAudits } from './loom-core.mjs'

const arr = (x) => (Array.isArray(x) ? x : [])
const NONE = '推奨なし'
const UNKNOWN = '不明'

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
  child: {
    kind: 'child',
    ask: '止まった子スキルの問いに答える',
    recommendation: null, why_none: '問いを出した役が推奨を持たない（問いの契約は { id, text } だけ）',
    impact: '答えは止まった子スキルの台帳に入り、CLI next で続きから進む',
    risk: UNKNOWN,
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
})

// blocked の cause ごとの推奨と影響。decide が返す cause は全て載せる（テストがソースと照らす）。子の cause は GENERIC_BLOCKED。
export const CAUSE_ADVICE = Object.freeze({
  issue_repo_mismatch: { recommendation: '--issue-repo を正しい repo にして新しい stateDir でやり直す', impact: '同じ stateDir では進まない' },
  invariant_without_test: { recommendation: '--test つきの新しい stateDir でやり直す', impact: '振る舞い不変の基準にテストの argv が無いと確かめられない' },
  numeric_without_measure: { recommendation: '--measure つきの新しい stateDir でやり直す', impact: '数値の基準の測り方が無いと基準値が取れない' },
  symptom_missing: { recommendation: '新しい stateDir でやり直す', impact: '症状の段の結果が verify に残っていない' },
  numeric_missing: { recommendation: '新しい stateDir でやり直す', impact: '数値の基準の測定の行が verify に残っていない' },
  repro_without_test: { recommendation: '--test つきの新しい stateDir でやり直す', impact: '症状が起きたのに再現のテストを実行できない' },
  goal_changed: { recommendation: '新しい stateDir でやり直す', impact: 'design は既存の台帳で目標の版を差し替えられない' },
  verify_without_test: { recommendation: 'テストの argv を渡した新しい stateDir でやり直す', impact: 'verify の台帳にテストの argv が無い' },
  pin_not_green: { recommendation: '新しい stateDir でやり直す', impact: '固定のテストに今の中身の緑の記録が無い' },
  repro_not_red: { recommendation: '新しい stateDir でやり直す', impact: '再現のテストに今の中身の赤の記録が無い' },
  numeric_failed: { recommendation: '新しい stateDir でやり直す', impact: '数値の基準が閾値を満たさないか悪化のまま' },
  repro_not_green: { recommendation: '新しい stateDir でやり直す', impact: '再現のテストに実装の後の緑の記録が無い' },
})
export const GENERIC_BLOCKED = Object.freeze({
  recommendation: '止まった子スキルの原因を直してから CLI next に戻る（直せないときは新しい stateDir でやり直す）',
  impact: '子スキルの止まりが解けるまで進まない',
})
const BLOCKED_COMMON = { risk: 'やり直すと、この stateDir の成果は引き継がれない', answer_with: '新しい stateDir で CLI init からやり直す（子スキルの原因なら子の CLI で解いて CLI next）' }

const idKind = (id) => {
  for (const [prefix, kind] of [['cycles#', 'cycles'], ['baseline:', 'baseline'], ['route:', 'route'], ['symptom:', 'symptom'], ['numeric:', 'numeric'], ['mutants:', 'mutants']]) {
    if (String(id).startsWith(prefix)) return kind
  }
  return null
}

const filled = (kind, p) => {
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

// loom 自身の項目（L.human の { id, reason, text }）から。
function humanAction(h, statusPath, extra = {}) {
  // 接頭辞の無い id は retro の human（集めた出来事の id。形は一定でない）。子の問いは halted_skill のある所で別に作る。
  const kind = idKind(h.id) || 'retro'
  return filled(kind, { id: h.id, evidence: `${statusPath}: ${h.reason ? `${h.reason}: ` : ''}${h.text}`, ...extra })
}

function limitAction(d, L, snap) {
  const used = d.agents_total
  const h = d.halted_skill
  return filled('limit', {
    id: 'limit',
    ask: h ? `スキル ${h.skill} の上限に達した。上限を上げて続けるか、ここで打ち切るか` : undefined,
    evidence: h ? `${h.status_path}: ${arr(h.reasons).join('。')}` : `out/loom/status.json: agents_total ${used} / max_agents_total ${L.config.max_agents_total}（周 ${L.cycle} / ${cycleLimit(L)}）`,
  })
}

function blockedAction(d) {
  const cause = d.cause || 'unknown'
  const adv = CAUSE_ADVICE[cause] || GENERIC_BLOCKED
  return {
    id: `blocked:${cause}`,
    kind: 'blocked',
    blocking: true,
    ask: `止まった原因（${cause}）にどう対処するか`,
    recommendation: adv.recommendation,
    has_recommendation: true,
    impact: adv.impact,
    evidence: `${arr(d.reasons).join('。')}${d.halted_skill ? `（${d.halted_skill.status_path}）` : ''}`,
    risk: BLOCKED_COMMON.risk,
    answer_with: BLOCKED_COMMON.answer_with,
  }
}

function preventActions(snap) {
  return arr(snap.retroRoutes && snap.retroRoutes.prevent).map((p) => filled('prevent', {
    id: `prevent:${p.event_id}`,
    blocking: false,
    recommendation: p.proposal,
    impact: `${p.level} の変更の提案。loom は当てず、採るなら利用者が別の変更として入れる`,
    evidence: `out/retro/routes.json の prevent: 出来事 ${p.event_id}、同じ原因の過去の差し戻し ${p.recurrences} 回${p.cheap_signal ? `。安く常に出す信号: ${p.cheap_signal}` : ''}`,
  }))
}

const covered = (snap) => new Set(arr(snap.design && snap.design.units).flatMap((u) => arr(u && u.covers)))

// 頼まれたこと（create・update だけ）。state の根拠は symptomState・numericAfterState・設計の covers。
function askedItems(L, snap, d) {
  const stop = d.stop
  if (L.mode !== 'create' && L.mode !== 'update') return []
  const g = snap.goal
  if (!g) return []
  const done = stop === 'complete'
  const cov = covered(snap)
  const sym = symptomState(g, snap.verifyStatus)
  const num = numericAfterState(g, snap.verifyStatus)
  const accepted = new Set(acceptedUnreproduced(L, snap))
  const items = arr(g.goal).map((x) => {
    if (!done) return { id: x.id, kind: 'goal', text: x.text, state: 'pending', result: '停止のため、まだ確かめていない' }
    return cov.has(x.id)
      ? { id: x.id, kind: 'goal', text: x.text, state: 'met', result: '設計の単位が受け持ち、完了まで進んだ' }
      : { id: x.id, kind: 'goal', text: x.text, state: 'unverified', result: 'どの単位の covers にも無く、確かめていない' }
  })
  for (const c of arr(g.criteria)) {
    let state = 'pending'
    let result = '停止のため、まだ確かめていない'
    if (c.kind === 'none') {
      state = 'unverified'; result = '確かめる手段を持たない種類（kind: none）'
    } else if (c.kind === 'repro') {
      if (sym.unreproduced.includes(c.id)) { state = accepted.has(c.id) ? 'unverified' : 'pending'; result = accepted.has(c.id) ? '症状が起きないまま受け入れた（未再現）' : '症状が起きなかった。利用者の判断待ち' }
      else if (done && sym.reproduced.includes(c.id)) { state = 'met'; result = '症状が起き、実装の後の再現テストが緑' }
      else if (done) { state = 'unverified'; result = '症状の段を流していない（create か --no-exec）' }
    } else if (c.kind === 'numeric') {
      const failed = num.failed.find((x) => x.id === c.id)
      // 完了前の停止では、今の実装の測定だと言えない（rework で実装が変わった後の古い行かもしれない）。不合格だと止まった blocked だけ unmet を言う。
      if (failed && (done || d.cause === 'numeric_failed')) { state = 'unmet'; result = '閾値を満たさない、または基準側より悪化した' }
      else if (done && num.passed.includes(c.id)) { state = 'met'; result = '実装の後の測定が合格' }
      else if (num.inconclusive.some((x) => x.id === c.id)) { state = done ? 'unverified' : 'pending'; result = done ? '判断不能のまま進めた（合格に数えない）' : '判断不能。利用者の判断待ち' }
      else if (done) { state = 'unverified'; result = '実装の後の測定が無い' }
    } else if (done) {
      state = cov.has(c.id) ? 'met' : 'unverified'
      result = cov.has(c.id) ? '設計の単位が受け持ち、固定のテストの記録を満たして完了まで進んだ' : 'どの単位の covers にも無く、確かめていない'
    }
    items.push({ id: c.id, kind: c.kind, text: c.text, state, result })
  }
  return items
}

const HEADLINE = {
  complete: (n) => (n ? `完了した。利用者の判断が要る項目が ${n} 件ある（止めてはいない）` : '完了した。利用者の判断が要る項目は無い'),
  needs_input: (n) => `利用者の判断を待って止まっている（${n} 件）`,
  blocked: () => '続けられず止まった。原因への対処を決める',
  limit: () => '上限に達して止まった。上げて続けるか打ち切るか決める',
}

// d は decide の stop（{ stop, reasons, cause?, halted_skill?, questions?, notes?, unverified?, human?, agents_total? }）。
export function buildReport(L, snap, d) {
  const stop = d.stop
  const statusPath = 'out/loom/status.json'
  const experimentIds = new Set(arr(snap.designStatus && snap.designStatus.experiments).map((e) => e.id))
  let actions = []
  if (stop === 'needs_input') {
    actions = arr(d.questions).filter((q) => !experimentIds.has(q.id)).map((q) => (d.halted_skill
      ? filled('child', { id: q.id, ask: `止まった ${d.halted_skill.skill} の問いに答える`, why_none: `問いを出した ${d.halted_skill.skill} が推奨を持たない（問いの契約は { id, text } だけ）`, answer_with: `${d.halted_skill.skill} の CLI で answer --id ${q.id} --text <回答> / dismiss --id ${q.id} --reason <理由>`, evidence: `${d.halted_skill.status_path}: ${q.text}` })
      : humanAction(q, statusPath)))
  } else if (stop === 'limit') {
    actions = [limitAction({ ...d, agents_total: d.agents_total }, L, snap)]
  } else if (stop === 'blocked') {
    actions = [blockedAction(d)]
  } else if (stop === 'complete') {
    // review の complete が返す human（振り返りが返した、まだ開いていない項目）は止めない項目として並べる。
    // review は直さず、loom の台帳に積まないので CLI answer では答えられない（利用者の判断として返すだけ）。
    actions = arr(d.human).map((h) => humanAction(h, 'out/retro/routes.json', { blocking: false, impact: '判断は利用者に返すだけで、review は直さず loom の台帳にも積まない', answer_with: '利用者の判断として返す（loom の CLI では答えない。直すなら update の run を始める）' }))
    actions.push(...preventActions(snap))
  }
  const preventLines = new Set(preventNotes(snap.retroRoutes))
  const notes = [...new Set([...arr(L.notes), ...arr(d.notes)])].filter((n) => !preventLines.has(n))
  // review の成果（振り返りが決めた戻す先）。asked を持たない review の報告の本体。
  // human・goal・notes への戻しは、行動項目か notes の行に同じ出来事が出るので重ねない。
  const routeLines = arr(d.routes).filter((r) => !['human', 'goal', 'notes'].includes(r.target)).map((r) => `戻す先 ${r.target}${r.unit ? `（単位 ${r.unit}）` : ''}: ${r.cause}（出来事 ${r.event_id}）`)
  const disclosures = [
    ...routeLines,
    ...notes,
    ...arr(d.unverified).map((u) => `未検証 [${u.phase}] ${u.id}: ${u.claim}（根拠の段 ${u.evidence_level}）`),
    ...skippedAudits(L).map((s) => `検査の段 ${s.phase} を外した: ${s.reason}`),
  ]
  return {
    stop,
    headline: HEADLINE[stop](actions.length),
    asked: askedItems(L, snap, d),
    actions,
    disclosures,
  }
}
