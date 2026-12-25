// loom の停止の報告の形（references/design.md「報告の形（#334）」）。decide の結果と契約ファイルからの純粋な射影で、
// 状態も遷移も停止の条件も持たない。ファイル I/O もしない（loom-cli.mjs が next の停止で組んで台帳と status に載せる）。
import path from 'node:path'
import { LedgerError, adviceOf, adviceProblems, numericAfterState, stageEntry, symptomState } from '../../ledger/scripts/api.mjs'
import { ACTION_ADVICE, LOOM_STATUS_PATH, filled, humanAction } from './loom-advice.mjs'
import { reproHandled } from './completion.mjs'
import { auditPhaseOf } from './stage-driver.mjs'
import { acceptedUnreproduced, cycleLimit, preventNotes } from './loom-core.mjs'

export { ACTION_ADVICE }

const arr = (x) => (Array.isArray(x) ? x : [])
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
  audit_design_failed: {
    recommendation: 'out/audit/status-design.json の指摘を確認して設計を修正する（振り返りが必要な場合は retro を明示的に実行する）',
    impact: '設計の検査で問題が見つかったため先へ進まない',
    risk: '設計の指摘を解消しないまま進めると下流のテスト・実装で手戻りが広がる',
    answer_with: 'design の CLI で設計を修正して更新した後に CLI next を流す（再検査される）',
  },
  verify_before_failed: {
    recommendation: '実装の前に通ったテストを書き直す（振り返りが必要な場合は retro を明示的に実行する）',
    impact: '実装の前に通るテストがあるため実装へ進まない',
    risk: '検出力のないテストのまま実装へ進むと欠陥を検出できない',
    answer_with: 'test の CLI でテストを書き直した後に CLI next を流す（verify(before) が再実行される）',
  },
  verify_failed: {
    recommendation: 'out/verify/status.json の失敗内容を確認して修正する（振り返りが必要な場合は retro を明示的に実行する）',
    impact: '検証が失敗したため完了しない',
    risk: '失敗を解消しないまま進めると受け入れ基準を満たさない実装が残る',
    answer_with: 'implement の CLI（または test の CLI）で修正した後に CLI next を流す（verify(full) が再実行される）',
  },
  audit_impl_failed: {
    recommendation: 'out/audit/status-impl.json の指摘を確認して修正する（振り返りが必要な場合は retro を明示的に実行する）',
    impact: '実装の検査で問題が見つかったため完了しない',
    risk: '実装の指摘を解消しないまま終えると目標や設計との食い違いが残る',
    answer_with: 'implement の CLI で実装を修正した後に CLI next を流す（audit(impl) が再検査される）',
  },
  board_inconsistent: {
    recommendation: '黒板の todo と指摘の記録の不整合を解消してから CLI next を流す',
    impact: '黒板の整合が回復するまで次の手に進まない',
    risk: '不整合なまま進めると差し戻し回数や開いている指摘の判定が壊れる',
    answer_with: '不整合な記録を修正した後に CLI next を流す（修復不能なら新しい stateDir でやり直す）',
  },
  insufficient_evidence: {
    recommendation: 'reasons が示す不足（検査の環境・検査の記録・事項の証拠）を埋めてから、同じ run で CLI next を流す',
    impact: '必要な証拠が揃うまで一時停止する（周には数えない）',
    risk: '証拠不足のまま合格扱いにすると未検証の欠陥が残る',
    answer_with: 'reasons の手（検査環境の復旧、記録や証拠の追加）を流してから CLI next を流す。何もせずに next を流しても同じ停止になる。reasons がこの run では直せないと言うものは、そのまま報告して終える',
  },
  unknown_stage: {
    recommendation: 'todo の段が STAGE_SPECS に含まれるか確認し、新しい run でやり直す',
    impact: '未知の段は実行できないため進まない',
    risk: '定義されていない段を飛ばすと検証漏れが起きる',
    answer_with: '正しい playbook で CLI expand-todo または新しい stateDir で CLI init を流す',
  },
  goal_layer_finding: {
    recommendation: 'goal の内容を修正して新しい stateDir でやり直す',
    impact: 'goal 自体に誤りが見つかったためこの run を終了した',
    risk: '誤った goal のまま続けても意図と合わない成果物になる',
    answer_with: 'goal を修正して新しい stateDir で CLI init からやり直す',
  },
  unplaceable_layer: {
    recommendation: '指摘の層を扱える playbook を選び直して同じ黒板で続けるか、新しい stateDir でやり直す',
    impact: '現在の playbook に持ち主の段が無い層の指摘が出たため run を終了した',
    risk: '持ち主の無い指摘を放置すると欠陥が直らない',
    answer_with: 'CLI expand-todo --state <stateDir> --playbook <id> で新しい run を開くか、新しい stateDir で CLI init',
  },
  means_exhausted: {
    recommendation: '使った手段と probe で確かめた前提を読み、goal か前提を見直して同じ黒板で新しい run を開くか、新しい stateDir でやり直す',
    impact: '同じ段の生成物の欠陥が残ったまま、使える手段（単純化・代替案・再分解）を使い切ったため未達で run を終了した',
    risk: '前提を見直さずに同じ手段を繰り返しても同じ反例で落ちる',
    answer_with: '同じ黒板で続けるなら CLI expand-todo --state <stateDir>、やり直すなら新しい stateDir で CLI init',
  },
})
// 合格した段の版ずれ・手の欠けの停止（cause は insufficient_evidence のまま）。段は合格のままなので、同じ run の next では動かない。
export const STALE_AUDIT_ADVICE = Object.freeze({
  recommendation: 'run を取り消し、同じ黒板の新しい run で検査を流し直す',
  impact: '合格した段の検査が今の成果物を確かめていないので complete にしない。新しい run は未解決の事項・判断・保留を引き継ぎ、合格済みの段も流し直す',
  risk: '古い検査のまま完了にすると、変わった成果物の欠陥が残る',
  answer_with: 'CLI record-hand --state <stateDir> --cancel で run を終え、取り消す前と同じ --skip・--artifact を付けた CLI expand-todo --state <stateDir> で新しい run を開く（承認待ちの保留は、新しい questions の値で承認する）',
})
// review の対象か参照が展開の後に変わった停止（cause は insufficient_evidence のまま）。
export const CHANGED_REVIEW_ADVICE = Object.freeze({
  recommendation: 'run を取り消し、同じ黒板の新しい run で今の版を確かめ直す（変更が誤りなら、ファイルを元に戻して CLI next に戻る）',
  impact: '途中で変わった対象の検査の結果を混ぜないので、確かめ直すまで結果を返さない',
  risk: '取り消した run の指摘は、新しい run の報告に載らない',
  answer_with: 'CLI record-hand --state <stateDir> --cancel で run を終え、CLI expand-todo --state <stateDir> で新しい run を開く',
})
export const GENERIC_BLOCKED = Object.freeze({
  recommendation: '止まった子スキルの原因を直してから CLI next に戻る（直せないときは新しい stateDir でやり直す）',
  impact: '子スキルの止まりが解けるまで進まない',
})
const BLOCKED_COMMON = { risk: 'やり直すと、この stateDir の成果は引き継がれない', answer_with: '新しい stateDir で CLI init からやり直す（子スキルの原因なら子の CLI で解いて CLI next）' }

// 子スキルの問い。推奨・根拠・リスクは問いを出した役かスキルが書いたものをそのまま写す（作らない）。欠いた問いは契約違反なので止める
// （子の status は ledger のスキーマが先に拒むので、ここへ来るのは契約を飛ばして呼んだときだけ）。
function childAction(q, h) {
  let f
  try { f = adviceOf(q) } catch (e) { throw new LedgerError(`子スキル ${h.skill} の問い ${q.id}: ${e.message}。旧い台帳は拒む（新しい stateDir でやり直す）`) } // 欄を欠く問いは LedgerError（旧い台帳は拒む）
  const bad = adviceProblems(f)
  if (bad.length) throw new LedgerError(`子スキル ${h.skill} の問い ${q.id} が推奨の欄の契約を破っている（${bad.join(' / ')}）。旧い台帳は拒む（新しい stateDir でやり直す）`)
  const a = ACTION_ADVICE.child
  return {
    id: q.id,
    kind: 'child',
    blocking: true,
    ask: `止まった ${h.skill} の問いに答える`,
    recommendation: q.recommendation,
    has_recommendation: q.has_recommendation,
    impact: a.impact,
    evidence: q.evidence.startsWith(h.status_path) ? q.evidence : `${h.status_path}: ${q.evidence}`,
    risk: q.risk,
    answer_with: `${h.skill} の CLI で answer --id ${q.id} --text <回答> / dismiss --id ${q.id} --reason <理由>`,
  }
}

function limitAction(d, L, snap) {
  const used = d.agents_total
  const h = d.halted_skill
  return filled('limit', {
    id: 'limit',
    ask: h ? `スキル ${h.skill} の上限に達した。上限を上げて続けるか、ここで打ち切るか` : undefined,
    evidence: h ? `${h.status_path}: ${arr(h.reasons).join('。')}` : `${LOOM_STATUS_PATH}: agents_total ${used} / max_agents_total ${L.config.max_agents_total}（周 ${L.cycle} / ${cycleLimit(L)}）`,
  })
}

function blockedAction(d) {
  const cause = d.cause || 'unknown'
  const adv = d.stale_audit ? STALE_AUDIT_ADVICE : d.changed_review ? CHANGED_REVIEW_ADVICE : CAUSE_ADVICE[cause] || GENERIC_BLOCKED
  return {
    id: `blocked:${cause}`,
    kind: 'blocked',
    blocking: true,
    ask: `止まった原因（${cause}）にどう対処するか`,
    recommendation: adv.recommendation,
    has_recommendation: true,
    impact: adv.impact,
    evidence: `${arr(d.reasons).join('。')}${d.halted_skill ? `（${d.halted_skill.status_path}）` : ''}`,
    risk: adv.risk || BLOCKED_COMMON.risk,
    answer_with: adv.answer_with || BLOCKED_COMMON.answer_with,
  }
}

function failedAction(d) {
  const cause = d.cause || 'unknown'
  const adv = CAUSE_ADVICE[cause]
  return filled('failed', {
    id: `failed:${cause}`,
    ask: `終わる返しで run が終了した（${cause}）。同じ黒板で続けるか、やり直すか`,
    ...(adv ? { recommendation: adv.recommendation, impact: adv.impact, risk: adv.risk, answer_with: adv.answer_with } : {}),
    evidence: arr(d.reasons).join('。') || `cause: ${cause}`,
  })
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

// 完了の照合の状態から報告の state へ（references/design.md「完了の照合」の「報告」）。
const COMPLETION_STATE = { met: 'met', unmet: 'unmet', unverified: 'unverified', undetermined: 'unverified', pending: 'pending' }

// 頼まれたこと（create・update と、playbook の create・fix だけ）。state の根拠は、mode では symptomState・numericAfterState・設計の covers、playbook では完了の照合。
function askedItems(L, snap, d) {
  const stop = d.stop
  if (snap.completion) {
    const lacking = unmeasured(snap)
    return snap.completion.items.map(({ id, kind, text, state, detail }) => (state === 'met' && lacking.has(id)
      ? { id, kind, text, state: 'unverified', result: `測定では確かめていない（${lacking.get(id)}）。読解の判定: ${detail}` }
      : { id, kind, text, state: COMPLETION_STATE[state], result: detail || '判定の理由の記録が無い' }))
  }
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

// 実装の後の測定が合格した記録の無い数値の基準と、その理由。
function unmeasured(snap) {
  const { failed, inconclusive, missing } = numericAfterState(snap.goal, snap.verifyStatus)
  return new Map([
    ...missing.map((id) => [id, '実装の後の測定の記録が無い']),
    ...failed.map(({ id }) => [id, '実装の後の測定が閾値を満たさないか、基準側より悪化した']),
    ...inconclusive.map(({ id }) => [id, '実装の後の測定が判断不能']),
  ])
}

// playbook の create・fix で、満たされたと確かめていない項目と、実行指示の結果。
function completionLines(snap) {
  if (!snap.completion) return []
  const lacking = unmeasured(snap)
  const { items, instructions } = snap.completion
  return [
    ...items.flatMap((x) => {
      const why = [
        ...(COMPLETION_STATE[x.state] === 'unverified' ? [`確かめていない（${x.detail}）`] : []),
        ...(lacking.has(x.id) ? [lacking.get(x.id)] : []),
      ]
      return why.length ? [`goal の項目 ${x.id}「${x.text}」: ${why.join('。')}`] : []
    }),
    ...instructions.map(({ id, quote, reported: r }) => `実行指示 ${id}「${quote}」: ${r ? `司令塔の申告では${r.met ? '満たした' : '満たしていない'}（${r.note}）` : '確かめていない'}`),
  ]
}

const HEADLINE = {
  complete: (n) => (n ? `完了した。利用者の判断が要る項目が ${n} 件ある（止めてはいない）` : '完了した。利用者の判断が要る項目は無い'),
  needs_input: (n) => `利用者の判断を待って止まっている（${n} 件）`,
  blocked: () => '続けられず止まった。原因への対処を決める',
  limit: () => '上限に達して止まった。上げて続けるか打ち切るか決める',
  failed: () => '終わる返しで run が終了した。原因を確認して続けるかやり直すか決める',
  cancelled: () => '明示的な取消により run を終了した',
}

const FOLLOWUP_LABEL = {
  no_basis: () => '照らす先の文が無い',
  quote_mismatch: () => '引用が合わない',
  no_runnable: () => '動かせる物が無い',
  not_reproduced: () => '再現しなかった',
  proposal: () => '追加の提案（合格を止めない）',
  // null の版は R4 が比べないので、変化が無いとは書かない。
  reopen_refused: ({ refused: r }) => `前の決定を新しい根拠なしに逆にする指摘（R4。run ${r.run_id} の事項 ${r.items.join('・')} で既に照らした文で、この手の版 ${['basis', 'target', 'check'].filter((k) => r.versions[k] !== null).map((k) => `${k}=${r.versions[k]}`).join('・')} にも決定からの変化が無い）`,
  undetermined: (it) => `判定できなかった（${it.cause}）`,
}
// follow-up の記録の開示（docs/design/loom-playbook.md「共通の段」の合格を止める指摘）。audit の再現を待つ指摘は、同じ入り・周の verify の記録で解く:
// 再現したものは段の記録に移ったので出さず、verify の項にあるものは verify の側の区分で出し、どちらにも無いものは再現が流れていないと出す。
function followupLines(followups) {
  const lines = []
  const tag = (stage, d) => `follow-up [${stage}/周${d.round}/手${d.hand}]`
  for (const rec of followups) {
    const { stage, writer, data } = rec
    for (const it of arr(data.items)) {
      if (writer === 'audit' && it.class === 'awaiting_repro') {
        if (reproHandled(followups, rec, it)) continue
        lines.push(`${tag(stage, data)} 判定できなかった（再現が流れていない）: ${it.claim}`)
        continue
      }
      const label = FOLLOWUP_LABEL[it.class]
      if (label) lines.push(`${tag(stage, data)} ${label(it)}: ${it.claim}`)
    }
  }
  return lines
}

// 直さずに確かめた結果（playbook review の complete だけ。references/design.md「報告の形」）。層の付いた指摘と未実証の指摘は欄を分ける。
function reviewResult(repo, contract, records, followups, unfinished) {
  const rel = (p) => (p !== null && path.isAbsolute(p) ? path.relative(repo, p) : p)
  return {
    source: contract.source,
    findings: records.flatMap(({ data }) => data.findings.map((f) => ({ check: data.check, id: f.id, layer: f.layer, severity: f.severity, claim: f.claim, path: rel(f.path), quote: f.quote }))),
    followups,
    undetermined: contract.undetermined,
    removed: contract.removed,
    not_run: contract.not_run,
    unfinished,
  }
}
// LLM の検査が読み終えなかった単位と、判定を決められなかった問い。audit の status の undecided は主張を持たないので、問いの束の同じ意図から引く。
function unfinishedLines(status, queries) {
  if (!status) return ['読み終えたかを確かめられない: audit の status が無い']
  const units = new Map(status.units.map((u) => [u.id, u]))
  const place = (id) => { const u = units.get(id.replace(/^full_review:/, '')); return u ? `${u.path}（${u.start}〜${u.end} 行）` : id }
  const question = ({ id, key }) => {
    for (const q of queries) {
      const it = q.intents.find((i) => i.id === id && i.key === key)
      if (!it) continue
      const facts = q.facts.filter((f) => it.basis.includes(f.id))
      const claims = facts.map((f) => f.claim).filter(Boolean)
      const paths = [...new Set(facts.flatMap((f) => [f.unit, ...f.locations.map((l) => l.unit)]).filter((u) => units.has(u)).map((u) => units.get(u).path))]
      return `${it.obligation ? `目標の項目 ${it.obligation}` : claims.map((c) => `「${c}」`).join('・') || id}${paths.length ? `（${paths.join('・')}）` : ''}`
    }
    return id
  }
  const undecided = new Set(status.undecided.map((u) => u.id))
  const full = status.full_review
  return [
    // 全文レビューの失敗は unseen に入らない。
    ...(full.state === 'failed' ? [`読み終えなかった: 全文レビュー: ${full.reason || '理由の記録が無い'}`] : []),
    ...status.unseen.filter((u) => !undecided.has(u.what)).map((u) => `読み終えなかった: ${place(u.what)}: ${u.why}`),
    ...status.undecided.map((u) => `判定を決められなかった: ${question(u)}: ${u.reason || '理由の記録が無い'}`),
  ]
}
const reviewHeadline = (r) => `確かめ終えた。層の付いた指摘は ${r.findings.length} 件、未実証の指摘は ${r.followups.length} 件で、どちらも直していない`
  + (r.unfinished.length ? `。確かめ切れなかった単位と問いが ${r.unfinished.length} 件ある` : '')
  + (r.not_run.length || r.undetermined.length ? `。流せなかった検査が ${r.not_run.length} 件、種類を決められず確かめていないファイルが ${r.undetermined.length} 件ある` : '')

// d は decide の stop（{ stop, reasons, cause?, halted_skill?, questions?, notes?, unverified?, human?, agents_total?, review_records?, review_queries? }）。
export function buildReport(L, snap, d) {
  const stop = d.stop
  const statusPath = LOOM_STATUS_PATH
  const experimentIds = new Set(arr(snap.designStatus && snap.designStatus.experiments).map((e) => e.id))
  let actions = []
  if (stop === 'needs_input') {
    actions = arr(d.questions).filter((q) => q.kind === 'approval' || !experimentIds.has(q.id)).map((q) => (d.halted_skill ? childAction(q, d.halted_skill) : humanAction(q, statusPath)))
  } else if (stop === 'limit') {
    actions = [limitAction({ ...d, agents_total: d.agents_total }, L, snap)]
  } else if (stop === 'blocked') {
    actions = [blockedAction(d)]
  } else if (stop === 'failed') {
    actions = [failedAction(d)]
  } else if (stop === 'complete') {
    // review の complete が返す human があれば止めない項目として並べる（retro 自動起動の廃止により既定は空）。
    actions = arr(d.human).map((h) => humanAction(h, 'out/retro/routes.json', { blocking: false, impact: '判断は利用者に返すだけで、review は直さず loom の台帳にも積まない', answer_with: '利用者の判断として返す（loom の CLI では答えない。直すなら update の run を始める）' }))
    actions.push(...preventActions(snap))
  }
  const preventLines = new Set(preventNotes(snap.retroRoutes))
  const notes = [...new Set([...arr(L.notes), ...arr(d.notes)])].filter((n) => !preventLines.has(n))
  // review の成果（振り返りが決めた戻す先）。asked を持たない review の報告の本体。
  // human・goal・notes への戻しは、行動項目か notes の行に同じ出来事が出るので重ねない。
  const routeLines = arr(d.routes).filter((r) => !['human', 'goal', 'notes'].includes(r.target)).map((r) => `戻す先 ${r.target}${r.unit ? `（単位 ${r.unit}）` : ''}: ${r.cause}（出来事 ${r.event_id}）`)
  // playbook で外した段と理由。disclosures の並びの正本は references/design.md の「開示」。
  const skippedStages = arr(d.skipped_stages || (snap.todo && arr(snap.todo.items).filter((i) => i && i.state === 'skipped')))
  const skippedLines = skippedStages.map((s) => `段 ${s.stage} を外した: ${s.reason}`)
  // 並べ直した段の前の入りの結果は、もう今の結果でないので開示しない。
  const inCurrentEntry = (stage, entry) => !!snap.todo && stageEntry(snap.todo, stage) === entry
  const disclosedLight = [...arr(L.disclosed_findings), ...arr(d.disclosed_findings)].filter((f) => inCurrentEntry(f.stage, f.entry))
  const seenLight = new Set()
  const lightLines = []
  for (const f of disclosedLight) {
    const k = f.key || `${f.stage}/${f.id}`
    if (seenLight.has(k)) continue
    seenLight.add(k)
    lightLines.push(`2 周目の軽い指摘（開示して合格） [${f.stage}/${f.id}] (${f.severity}): ${f.claim}`)
  }
  const sourceChangeLines = arr(d.goal_source_changes).map(
    (c) => `goal の引用元が run の途中で変わった（照合はやり直していない）: ${c.key}（${c.path}${c.new_sha === null ? '。読めない' : ''}）`,
  )
  // 回答を待たずに決めた判断。自律判断は条件付きとして、選んだ案・退けた案・根拠・仮定・外れたときの影響を先頭に出す（訂正の手がかり）。
  const judgmentLines = arr(L.judgments).map((j) => {
    if (j.corrected) return `判断 ${j.id} は本人が訂正した: ${j.question} → ${j.corrected}（依る事項だけを開き直した）`
    const head = j.conditional ? `自律判断（条件付き） ${j.id}` : `根拠で決めた（${j.step}） ${j.id}`
    const parts = [
      `${j.question} → ${j.chosen}`,
      ...(arr(j.rejected).length ? [`退けた案: ${j.rejected.join(' / ')}`] : []),
      `根拠: ${arr(j.grounds).join(' / ')}`,
      ...(arr(j.assumptions).length ? [`仮定: ${j.assumptions.join(' / ')}`] : []),
      ...(j.impact ? [`外れたときの影響: ${j.impact}`] : []),
      ...(arr(j.affects).length ? [`依る事項: ${j.affects.join('・')}`] : []),
    ]
    return `${head}: ${parts.join('。')}`
  })
  // 条件付きの完了: 自律判断に依る事項を、依る判断と組で先頭に出す（全てが無条件に満たされたとは書かない）。
  const conditional = stop === 'complete' ? arr(d.conditional) : []
  const conditionalLines = conditional.map((c) => `条件付きで完了した事項 ${c.id}: 自律判断 ${c.premises.join('・')} が外れれば満たさない`)
  const followups = followupLines(arr(snap.followups).filter((r) => inCurrentEntry(r.stage, r.data.entry)))
  const review = d.review_records ? reviewResult(L.repo, snap.review, d.review_records, followups, unfinishedLines(snap.audits[auditPhaseOf({ stage: 'check', hand: 4 })], d.review_queries)) : null
  const disclosures = [
    ...conditionalLines,
    ...judgmentLines,
    ...completionLines(snap),
    ...skippedLines,
    ...lightLines,
    ...(review ? [] : followups),
    ...sourceChangeLines,
    ...routeLines,
    ...notes,
    ...arr(d.unverified).map((u) => `未検証 [${u.phase}] ${u.id}: ${u.claim}（根拠の段 ${u.evidence_level}）`),
  ]
  return {
    stop,
    headline: conditional.length
      ? `条件付きで完了した。事項 ${conditional.map((c) => c.id).join('・')} は自律判断に依り、判断が外れれば満たさない（開示の先頭を確かめる）`
      : review ? reviewHeadline(review) : HEADLINE[stop](actions.length),
    asked: askedItems(L, snap, d),
    actions,
    disclosures,
    ...(review ? { review } : {}),
  }
}
