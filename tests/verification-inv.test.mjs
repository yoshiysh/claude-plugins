// loom plugin の fm-run スキル群（fm-run router + fm-* 6 内部スキル）の不変条件（INV-V1・INV-V3・INV-V5）最終検査と、
// 契約パイプライン・計画単体検証・資料分離・end-to-end 検証テスト（FM-5〜FM-8）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CORE_BIN, PLUGIN_ROOT, callCore } from './helpers/verification-core.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const SKILLS_DIR = path.join(PLUGIN_ROOT, 'skills');
const INTERNAL_SKILLS = ['fm-extract', 'fm-model', 'fm-decompose', 'fm-plan', 'fm-review', 'fm-diagnose'];

// INV-V5（資料分離）: fm-review・fm-diagnose へ渡してはならない作成側の作業記録・会話・呼び出し記録のパス規則
const FORBIDDEN_REVIEW_MATERIAL_RX = /(?:^|\/)(?:worklog[^/]*\.json|attempts|calls|transcript[^/]*|decisions\.tsv)(?:\/|$)/i;

/**
 * SKILL.md の「入力と出力（資料分離 INV-V5）」節から、
 * 1) `入力（許可）` 行に書かれたバッククォート囲みのパス一覧
 * 2) `受け取らない・読まないもの` 行に書かれたバッククォート囲みの禁止パス一覧
 * を抽出する。
 */
function extractSkillMaterialSpec(skillMdText) {
  const allowedPaths = [];
  const forbiddenPaths = [];
  for (const line of skillMdText.split('\n')) {
    if (/^\|\s*入力（許可）\s*\|/.test(line)) {
      const cells = line.split('|').map((c) => c.trim());
      const pathCell = cells[2] ?? '';
      for (const m of pathCell.matchAll(/`([^`]+)`/g)) {
        allowedPaths.push(m[1]);
      }
    }
    if (line.includes('受け取らない・読まないもの')) {
      const firstSentence = line.split('。')[0] ?? line;
      for (const m of firstSentence.matchAll(/`([^`]+)`/g)) {
        forbiddenPaths.push(m[1]);
      }
    }
  }
  return { allowedPaths, forbiddenPaths };
}

/**
 * INV-V5（資料分離）: fm-review / fm-diagnose の入力資料（passed_inputs / input_digests / SKILL.md 入力表）に
 * 作成側の作業記録や会話履歴が含まれていないかを検査する。
 */
function checkMaterialIsolation(inputs) {
  const violations = [];
  for (const item of inputs) {
    const p = typeof item === 'string' ? item : String(item?.path ?? '');
    if (FORBIDDEN_REVIEW_MATERIAL_RX.test(p)) {
      violations.push({ inv: 'INV-V5', path: p, reason: `作成側の作業記録・会話領域が確認/分類の資料に含まれている: ${p}` });
    }
  }
  return violations;
}
// INV-V3 禁止語（tests/schema.rs の forbidden_keys と完全同期。
// `producer` はドメイン型 Boundary の依存辺の送り手として正当に使うためここには含めない）。
const INV_V3_FORBIDDEN_KEYS = [
  'caller',
  'called_by',
  'invoked_by',
  'checked_by',
  'parent_skill',
  'caller_skill',
  'producer_skill',
  'from_skill',
];

function walkFiles(dir, out = []) {
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walkFiles(full, out);
    else if (ent.isFile()) out.push(full);
  }
  return out;
}

function parseFrontmatter(mdText) {
  const m = mdText.match(/^---\n([\s\S]*?)\n---\n/);
  if (!m) return null;
  const fm = {};
  for (const line of m[1].split('\n')) {
    const kv = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (kv) fm[kv[1]] = kv[2].trim();
  }
  return fm;
}

function isInside(base, target) {
  const rel = path.relative(base, target);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/**
 * 指定した pluginRoot 内の fm-* スキル群に対して INV-V1 / INV-V3 / INV-V5 を静的に検査する。
 * `options.allowedCallEdges` に `"from->to"` を渡すと直接呼び出し違反にはせずグラフ辺としてのみ登録し、
 * 循環検査（INV-V5）を独立に検証できる（FM-8 の router → fm-* 辺にも対応）。
 * @returns {Array<{inv: string, skill: string, file: string, reason: string}>}
 */
function checkVerificationInvariants(pluginRoot, fmSkills, options = {}) {
  const skillsDir = path.join(pluginRoot, 'skills');
  const refsDir = path.join(pluginRoot, 'references');
  const allowedCallEdges = new Set(options.allowedCallEdges ?? []);
  const routerSkills = new Set(options.routerSkills ?? []);
  const violations = [];
  const allSkillDirs = existsSync(skillsDir)
    ? readdirSync(skillsDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name)
    : [];
  const graph = new Map();
  const forbiddenKeyRx = new RegExp(`\\b(${INV_V3_FORBIDDEN_KEYS.join('|')})\\b`);
  const skillNamesForCmp = [...new Set(['fm-run', ...allSkillDirs, ...fmSkills])];
  const escapedSkillNames = skillNamesForCmp.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  // 呼ぶ側のスキル名との文字列比較・分岐（=== / !== / == / != / case）を検出
  const callerCmpRx = new RegExp(`(?:===|!==|==|!=|\\bcase\\b)\\s*['"\`](?:loom:)?(?:${escapedSkillNames})['"\`]`);

  for (const skill of fmSkills) {
    const skillDir = path.join(skillsDir, skill);
    const skillMd = path.join(skillDir, 'SKILL.md');
    graph.set(skill, new Set());

    if (!existsSync(skillMd)) {
      violations.push({ inv: 'INV-V5', skill, file: 'SKILL.md', reason: 'SKILL.md が存在しない' });
      continue;
    }

    const mdText = readFileSync(skillMd, 'utf8');
    const fm = parseFrontmatter(mdText);
    if (!fm || fm.name !== skill) {
      violations.push({ inv: 'INV-V5', skill, file: 'SKILL.md', reason: `frontmatter の name が ${skill} でない` });
    }
    if (!routerSkills.has(skill) && (!fm || fm['disable-model-invocation'] !== 'true')) {
      violations.push({ inv: 'INV-V5', skill, file: 'SKILL.md', reason: '内部スキルに disable-model-invocation: true が無い' });
    }

    for (const full of walkFiles(skillDir)) {
      const relFile = path.relative(skillDir, full).split(path.sep).join('/');
      const text = readFileSync(full, 'utf8');

      // INV-V1: skills/ 内の他スキル参照と、skills/ 外の references/ 以外（crates/・agents/・他 plugin・絶対パス等）を禁じる
      for (const m of text.matchAll(/\[[^\]]*\]\(([^)]+)\)/g)) {
        const href = m[1].split('#')[0].trim();
        if (!href || /^https?:\/\//.test(href)) continue;
        if (path.isAbsolute(href)) {
          violations.push({ inv: 'INV-V1', skill, file: relFile, reason: `絶対パスへのリンク参照: ${href}` });
          continue;
        }
        const resolved = path.resolve(path.dirname(full), href);
        if (isInside(skillsDir, resolved)) {
          const targetSkill = path.relative(skillsDir, resolved).split(path.sep)[0];
          if (targetSkill !== skill) {
            violations.push({ inv: 'INV-V1', skill, file: relFile, reason: `他スキル ${targetSkill} へのリンク参照: ${href}` });
          }
        } else if (!isInside(refsDir, resolved)) {
          violations.push({ inv: 'INV-V1', skill, file: relFile, reason: `skills/ 外の references/ 以外へのリンク参照: ${href}` });
        } else if (!existsSync(resolved)) {
          violations.push({ inv: 'INV-V1', skill, file: relFile, reason: `リンク先が存在しない: ${href}` });
        }
      }

      for (const other of allSkillDirs) {
        if (other === skill) continue;
        const pathPattern = new RegExp(`(?:plugins/loom/skills/|\\.\\./)${other}(?:/|\\b)`);
        if (pathPattern.test(text)) {
          violations.push({ inv: 'INV-V1', skill, file: relFile, reason: `他スキル ${other} のパスを直接参照している` });
        }
      }

      // INV-V3: 呼ぶ側を示す識別子と、他スキル名との文字列比較・分岐を禁じる
      const callerHit = text.match(forbiddenKeyRx);
      if (callerHit) {
        violations.push({ inv: 'INV-V3', skill, file: relFile, reason: `呼ぶ側を示す識別子 ${callerHit[1]} を含んでいる` });
      }
      const cmpHit = text.match(callerCmpRx);
      if (cmpHit) {
        violations.push({ inv: 'INV-V3', skill, file: relFile, reason: `呼ぶ側スキル名との文字列比較を含んでいる: ${cmpHit[0]}` });
      }

      // INV-V5: 呼び出し辺を収集し、許可辺（例: router -> fm-*）以外は直接呼び出し違反とする
      for (const m of text.matchAll(/(?:\/)?loom:([a-z0-9-]+)/g)) {
        const callee = m[1];
        if (callee !== skill) {
          graph.get(skill).add(callee);
          if (!allowedCallEdges.has(`${skill}->${callee}`)) {
            violations.push({ inv: 'INV-V5', skill, file: relFile, reason: `内部スキル ${skill} が他スキル ${callee} を直接呼んでいる` });
          }
        }
      }
    }
  }

  // INV-V5: 呼び出しグラフの非循環検査（3 色 DFS）
  const color = new Map();
  const hasCycle = (u) => {
    color.set(u, 1);
    for (const v of graph.get(u) ?? []) {
      const c = color.get(v) ?? 0;
      if (c === 1) return true;
      if (c === 0 && hasCycle(v)) return true;
    }
    color.set(u, 2);
    return false;
  };
  for (const node of graph.keys()) {
    if ((color.get(node) ?? 0) === 0 && hasCycle(node)) {
      violations.push({ inv: 'INV-V5', skill: node, file: 'SKILL.md', reason: 'スキル呼び出しグラフに循環がある' });
    }
  }

  return violations;
}

const sha256 = (s) => `sha256:${createHash('sha256').update(s).digest('hex')}`;

// ---------------- 1. 実スキルへの INV-V1 / INV-V3 / INV-V5 検査 ----------------

test('FM-5〜FM-7: 全 6 内部スキル（fm-extract・fm-model・fm-decompose・fm-plan・fm-review・fm-diagnose）は INV-V1・INV-V3・INV-V5 を満たし、共通義務を正しく参照する', () => {
  const commonObligations = path.join(PLUGIN_ROOT, 'references', 'common-obligations.md');
  assert.ok(existsSync(commonObligations), 'plugins/loom/references/common-obligations.md が存在する');

  const violations = checkVerificationInvariants(PLUGIN_ROOT, INTERNAL_SKILLS);
  assert.deepEqual(violations, [], `不変条件違反がある: ${JSON.stringify(violations, null, 2)}`);

  for (const skill of INTERNAL_SKILLS) {
    const md = readFileSync(path.join(SKILLS_DIR, skill, 'SKILL.md'), 'utf8');
    assert.match(md, /\.\.\/\.\.\/references\/common-obligations\.md/, `${skill} が共通義務を参照していない`);
    const linkPath = path.join(ROOT, '.agents', 'skills', skill);
    assert.ok(existsSync(linkPath), `.agents/skills/${skill} が存在する`);
    assert.ok(statSync(path.join(linkPath, 'SKILL.md')).isFile());
  }
});

// ---------------- 2. ネガティブフィクスチャで各 INV の検出能力を検証 ----------------

test('FM-5: 静的検査器が INV-V1（他スキル・crates 外リンク）・INV-V3（禁止語・文字列比較）・INV-V5（直接呼出し・単独循環）を検出する', (t) => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'verif-inv-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));

  mkdirSync(path.join(tmp, 'references'), { recursive: true });
  writeFileSync(path.join(tmp, 'references', 'common-obligations.md'), '# ok\n');
  mkdirSync(path.join(tmp, 'crates'), { recursive: true });
  writeFileSync(path.join(tmp, 'crates', 'x.md'), '# crate doc\n');
  mkdirSync(path.join(tmp, 'skills', 'fm-run'), { recursive: true });
  mkdirSync(path.join(tmp, 'skills', 'fm-a'), { recursive: true });
  mkdirSync(path.join(tmp, 'skills', 'fm-b'), { recursive: true });

  writeFileSync(
    path.join(tmp, 'skills', 'fm-a', 'SKILL.md'),
    [
      '---',
      'name: fm-a',
      'description: test',
      '---',
      '他スキル参照: [bad](../fm-run/SKILL.md)',
      'skills 外 references 外参照: [bad-crate](../../crates/x.md)',
      '呼ぶ側: invoked_by で分岐する',
      '文字列比較: if (source === "fm-run") {}',
      '横呼び出し: /loom:fm-b',
    ].join('\n'),
  );
  writeFileSync(
    path.join(tmp, 'skills', 'fm-b', 'SKILL.md'),
    [
      '---',
      'name: fm-b',
      'description: test',
      'disable-model-invocation: true',
      '---',
      '逆呼び出し: /loom:fm-a',
    ].join('\n'),
  );

  const found = checkVerificationInvariants(tmp, ['fm-a', 'fm-b']);
  const invs = new Set(found.map((v) => v.inv));
  assert.ok(invs.has('INV-V1'), `INV-V1 を検出すべき: ${JSON.stringify(found)}`);
  assert.ok(found.some((v) => v.inv === 'INV-V1' && v.reason.includes('references/ 以外')), 'crates/ へのリンク違反を検出すべき');
  assert.ok(invs.has('INV-V3'), `INV-V3 を検出すべき: ${JSON.stringify(found)}`);
  assert.ok(found.some((v) => v.inv === 'INV-V3' && v.reason.includes('文字列比較')), '呼ぶ側スキル名との文字列比較を検出すべき');
  assert.ok(invs.has('INV-V5'), `INV-V5 を検出すべき: ${JSON.stringify(found)}`);
  assert.ok(found.some((v) => v.reason.includes('disable-model-invocation')), 'disable-model-invocation 欠落を検出すべき');

  // 許可辺だけで構成されたグラフでも 3 色 DFS が循環を単独検出することを検証
  const cycleOnly = checkVerificationInvariants(tmp, ['fm-a', 'fm-b'], {
    allowedCallEdges: ['fm-a->fm-b', 'fm-b->fm-a'],
  });
  assert.ok(
    !cycleOnly.some((v) => v.reason.includes('直接呼んでいる')),
    'allowedCallEdges 指定時は直接呼び出し違反を出さない',
  );
  assert.ok(
    cycleOnly.some((v) => v.inv === 'INV-V5' && v.reason.includes('循環')),
    '直接呼び出し違反なしでも循環を単独検出する',
  );
});

// ---------------- 3. 上流 3 スキルの契約パイプライン通しテスト ----------------

test('FM-5: fm-extract → fm-model → fm-decompose が前段出力と input_digests で繋がり独立完結する', (t) => {
  if (!existsSync(CORE_BIN)) {
    t.skip(`formal-method-core binary not found at ${CORE_BIN}`);
    return;
  }

  // --- 3a. fm-extract: extract-skeleton → check-inventory → validate-contract(inventory) ---
  const specText = 'state idle -> run on start\nstate run forbids start\n';
  const targetHash = sha256(specText);
  const reqDigest = sha256('{"meta":{"contract_kind":"request"}}');
  const manDigest = sha256('{"meta":{"contract_kind":"manifest"}}');

  const skel = callCore('extract-skeleton', {
    target_id: 't1',
    files: [{ path: 'spec.md', text: true, lines: 2 }],
    scope: [{ file: 'spec.md', spans: null }],
    references: [],
  });
  assert.equal(skel.scanned.length, 1);

  const invDraft = {
    target_id: 't1',
    content_hash: targetHash,
    scanned: skel.scanned,
    elements: [
      { id: 'e1', source: { target_id: 't1', file: 'spec.md', span: 'L1-L1', quote_hash: sha256('state idle -> run on start') } },
      { id: 'e2', source: { target_id: 't1', file: 'spec.md', span: 'L2-L2', quote_hash: sha256('state run forbids start') } },
    ],
    properties: [
      { id: 'p1', source_ids: ['e1', 'e2'], formalizable: true, nonformal_reason: null },
    ],
    external_dependencies: skel.external_dependencies,
  };
  const invCheck = callCore('check-inventory', {
    inventory: invDraft,
    target: { id: 't1', content_hash: targetHash, files: [{ path: 'spec.md', text: true, content: specText }] },
  });
  assert.equal(invCheck.ok, true, JSON.stringify(invCheck));

  const invContract = {
    meta: {
      schema_version: '1',
      contract_kind: 'inventory',
      run_id: 'run-fm5',
      input_digests: [
        { contract: 'request', path: 'out/request.json', digest: reqDigest },
        { contract: 'manifest', path: 'out/manifest.json', digest: manDigest },
      ],
      created_at: '2026-12-06T00:00:00Z',
    },
    payload: {
      elements: invDraft.elements,
      properties: invDraft.properties,
      external_dependencies: invDraft.external_dependencies,
      scanned: invDraft.scanned,
      verifiability: [{ property_id: 'p1', gaps: [] }],
    },
  };
  assert.equal(callCore('validate-contract', { expected_space: 'inventory', contract: invContract }).ok, true);
  const invDigest = sha256(JSON.stringify(invContract));

  // --- 3b. fm-model: partition-models → mapping-rows → check-model → validate-contract(model & mapping) ---
  const partModels = callCore('partition-models', {
    properties: invContract.payload.properties.map((p) => ({
      id: p.id,
      source_ids: p.source_ids,
      formalizable: p.formalizable,
    })),
    previous: [],
  });
  assert.equal(partModels.models.length, 1);
  const assignedModel = partModels.models[0];
  const modelId = assignedModel.model_id;
  const mpId = `${modelId}.p1`;

  const mapRows = callCore('mapping-rows', {
    model_id: modelId,
    properties: invContract.payload.properties.filter((p) => assignedModel.property_ids.includes(p.id)),
    elements: invContract.payload.elements.map((e) => ({
      id: e.id,
      source: { target_id: e.source.target_id, file: e.source.file, span: e.source.span },
    })),
  });
  assert.ok(mapRows.rows.length >= 1);

  const smtText = '(declare-const x Int)\n(declare-const y Int)\n(assert (! (>= x 0) :named rule1))\n(check-sat)\n';
  const modelObj = {
    model_id: modelId,
    state_machine: {
      states: ['idle', 'run'],
      events: ['start'],
      initial: 'idle',
      variables: [{ id: 'x' }, { id: 'y' }],
      transitions: [
        { id: 't1', from: 'idle', to: 'run', event: 'start', guard: '(> x 0)', updates: [{ var: 'x', term: '(+ x 1)' }] },
        { id: 't2', from: 'idle', to: 'run', event: 'start', guard: '(> x 5)', updates: [{ var: 'y', term: '(+ y 1)' }] },
      ],
      forbidden: [{ from: 'run', event: 'start', source_ids: ['e2'] }],
    },
    properties: [{ id: mpId, query_ref: `q/${mpId}.smt2`, clauses: [{ name: 'rule1', role: 'rule' }], sanity: [] }],
  };
  const modelCheck = callCore('check-model', {
    model: modelObj,
    smt_files: { [`q/${mpId}.smt2`]: smtText },
  });
  assert.equal(modelCheck.ok, true, JSON.stringify(modelCheck));

  let modelDigest = '';
  for (const formalism of ['smt-lib', 'tla+']) {
    const modelContract = {
      meta: {
        schema_version: '1',
        contract_kind: 'model',
        run_id: 'run-fm5',
        input_digests: [
          { contract: 'inventory', path: 'out/inventory.json', digest: invDigest },
          { contract: 'manifest', path: 'out/manifest.json', digest: manDigest },
        ],
        created_at: '2026-12-06T00:00:00Z',
      },
      payload: {
        model_id: modelId,
        formalism,
        states: modelObj.state_machine.states,
        events: modelObj.state_machine.events,
        transitions: modelObj.state_machine.transitions,
        queries: [`q/${mpId}.smt2`],
        properties: modelObj.properties,
      },
    };
    assert.equal(callCore('validate-contract', { expected_space: 'model', contract: modelContract }).ok, true);
    if (formalism === 'smt-lib') modelDigest = sha256(JSON.stringify(modelContract));
  }

  const mappingContract = {
    meta: {
      schema_version: '1',
      contract_kind: 'mapping',
      run_id: 'run-fm5',
      input_digests: [
        { contract: 'inventory', path: 'out/inventory.json', digest: invDigest },
        { contract: 'model', path: `out/models/${modelId}.json`, digest: modelDigest },
      ],
      created_at: '2026-12-06T00:00:00Z',
    },
    payload: {
      rows: mapRows.rows.map((r) => ({
        row_id: r.row_id,
        property_id: r.property_id,
        relation: '形式化',
        model_element: mpId,
      })),
    },
  };
  assert.equal(callCore('validate-contract', { expected_space: 'mapping', contract: mappingContract }).ok, true);
  const mappingDigest = sha256(JSON.stringify(mappingContract));

  // --- 3c. fm-decompose: derive-graph → partition-assemble → check-compose → validate-contract(partitions) ---
  const graphOut = callCore('derive-graph', {
    models: [{ ref: `out/models/${modelId}.json`, model: modelObj }],
    smt_files: { [`q/${mpId}.smt2`]: smtText },
  });
  assert.equal(graphOut.candidates.length, 2);

  const decisions = graphOut.candidates.map((c) => ({ candidate_id: c.id, adopted: false, reason: '単一モデルで検証可能' }));
  const assembled = callCore('partition-assemble', {
    candidates: graphOut.candidates.map((c) => ({ id: c.id, nodes: c.nodes })),
    graph_edges: graphOut.graph.edges.map((e) => ({ id: e.id, from: e.from, to: e.to, kind: e.kind })),
    decisions,
    boundaries: [],
  });
  assert.equal(assembled.adopted, false);

  const partitionsPayload = {
    decisions,
    adopted: assembled.adopted,
    parts: assembled.parts,
    boundaries: assembled.boundaries,
    contracts: [],
    composition_conditions: [],
  };
  const composeCheck = callCore('check-compose', {
    partitions: partitionsPayload,
    candidates: graphOut.candidates.map((c) => ({ id: c.id })),
    graph: graphOut.graph,
    models: [{ id: modelId, property_ids: [mpId] }],
    smt_files: {},
  });
  assert.equal(composeCheck.ok, true, JSON.stringify(composeCheck));

  const partitionsContract = {
    meta: {
      schema_version: '1',
      contract_kind: 'partitions',
      run_id: 'run-fm5',
      input_digests: [
        { contract: 'model', path: `out/models/${modelId}.json`, digest: modelDigest },
        { contract: 'mapping', path: 'out/mapping.json', digest: mappingDigest },
      ],
      created_at: '2026-12-06T00:00:00Z',
    },
    payload: {
      graph: graphOut.graph,
      candidates: graphOut.candidates,
      ...partitionsPayload,
      criteria: graphOut.criteria,
      correspondence: composeCheck.correspondence,
      reason: '単一モデルで検証可能',
    },
  };
  assert.equal(callCore('validate-contract', { expected_space: 'partitions', contract: partitionsContract }).ok, true);
});

// ---------------- 4. FM-6: fm-plan 単体検証と plan.json 単独からの run-checks 実行・再利用・再実行 ----------------

test('FM-6: fm-plan 単体で plan-skeleton → check-plan → validate-contract を閉じ、確定済み plan.json だけで run-checks を実行・再利用・再実行できる', (t) => {
  if (!existsSync(CORE_BIN)) {
    t.skip(`formal-method-core binary not found at ${CORE_BIN}`);
    return;
  }

  // 1. plan-skeleton でモデルから検査と sanity の骨組みを生成
  const propQuery = '(declare-const x Int)\n(assert (! (>= x 0) :named p_prem))\n(assert (! (>= x 0) :named p_rule))\n(assert (! (< x 0) :named p_goal))\n(check-sat)\n';
  const sanQuery = '(declare-const x Int)\n(assert (>= x 0))\n(check-sat)\n';
  const mutQuery = '(declare-const x Int)\n(assert (! (>= x 0) :named p_prem))\n(assert (! (< x 0) :named p_rule))\n(assert (! (< x 0) :named p_goal))\n(check-sat)\n';
  const badMutQuery = '(declare-const x Int)\n(assert (! (< x 0) :named wrong_name))\n(check-sat)\n';

  const skel = callCore('plan-skeleton', {
    models: [{
      model_id: 'm1',
      properties: [{
        id: 'm1.p1',
        inventory_property_ids: ['p1'],
        query_ref: 'q/m1.p1.smt2',
        sanity: [{ query_ref: 'q/san1.smt2' }],
      }],
    }],
    partitions: null,
    excluded_property_ids: [],
    targets: [{
      target_id: 'm1.p1',
      tool_time_limit_seconds: 15,
      assumptions: ['x >= 0'],
      scope: 'all integers',
    }],
  });
  assert.equal(skel.checks.length, 1);
  assert.equal(skel.sanity.length, 1);

  const selection = [{
    property_id: 'p1',
    candidates: [
      { role: '実行基盤', name: 'rust' },
      { role: '検証器', name: 'z3' },
    ],
    chosen: { tool: 'z3', formalism: 'smt-lib', guarantee: '無界の証明', reason_code: 'certificate-smt', reason: '遷移ごとの不等式で足りる' },
    facts: { kind: 'quantity_bound', state_space: 'large', certificate: 'potential', smt_expressible: true },
  }];
  const detectorId = skel.checks[0].id;
  const goodMutation = {
    id: 'MU-m1.p1',
    property_id: 'm1.p1',
    detector_check_id: detectorId,
    mutation_ref: 'out/mutations/mu1.smt2',
    expected_violation: 'sat',
  };

  // 2. 欠陥のある計画（変異の :named 不一致）は実行前に check-plan が検出する
  const badPlanCheck = callCore('check-plan', {
    plan: { selection, checks: skel.checks, sanity: skel.sanity },
    mutations: { mutations: [goodMutation] },
    models: [{
      id: 'm1.p1',
      model_id: 'm1',
      inventory_property_ids: ['p1'],
      query_ref: 'q/m1.p1.smt2',
      clause_names: ['p_prem', 'p_rule', 'p_goal'],
    }],
    eligible: ['p1'],
    property_ids: ['p1'],
    smt_files: {
      'q/m1.p1.smt2': propQuery,
      'q/san1.smt2': sanQuery,
      'out/mutations/mu1.smt2': badMutQuery,
    },
  });
  assert.equal(badPlanCheck.ok, false);
  assert.ok(badPlanCheck.defects.some((d) => d.key === 'mutation-names:MU-m1.p1'));

  // 3. 正当な計画は check-plan と validate-contract(plan) を通過する
  const okPlanCheck = callCore('check-plan', {
    plan: { selection, checks: skel.checks, sanity: skel.sanity },
    mutations: { mutations: [goodMutation] },
    models: [{
      id: 'm1.p1',
      model_id: 'm1',
      inventory_property_ids: ['p1'],
      query_ref: 'q/m1.p1.smt2',
      clause_names: ['p_prem', 'p_rule', 'p_goal'],
    }],
    eligible: ['p1'],
    property_ids: ['p1'],
    smt_files: {
      'q/m1.p1.smt2': propQuery,
      'q/san1.smt2': sanQuery,
      'out/mutations/mu1.smt2': mutQuery,
    },
  });
  assert.equal(okPlanCheck.ok, true, JSON.stringify(okPlanCheck));

  const planContract = {
    meta: {
      schema_version: '1',
      contract_kind: 'plan',
      run_id: 'run-fm6',
      input_digests: [
        { contract: 'model', path: 'out/models/m1.json', digest: sha256('model-m1') },
      ],
      created_at: '2026-12-06T00:00:00Z',
    },
    payload: {
      selection,
      checks: skel.checks,
      sanity: skel.sanity,
      mutations: [goodMutation],
      unavailable: [],
    },
  };
  assert.equal(callCore('validate-contract', { expected_space: 'plan', contract: planContract }).ok, true);

  // 4. 確定済み out/plan.json・out/models/ と参照 query（q/*.smt2・out/mutations/*.smt2）のみを置いた独立 stateDir から run-checks を実行
  //    （上流の request / manifest / inventory / mapping / partitions は置かない）
  const tmp = mkdtempSync(path.join(tmpdir(), 'fm6-standalone-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  mkdirSync(path.join(tmp, 'out', 'models'), { recursive: true });
  mkdirSync(path.join(tmp, 'out', 'mutations'), { recursive: true });
  mkdirSync(path.join(tmp, 'q'), { recursive: true });

  writeFileSync(path.join(tmp, 'q', 'm1.p1.smt2'), propQuery);
  writeFileSync(path.join(tmp, 'q', 'san1.smt2'), sanQuery);
  writeFileSync(path.join(tmp, 'out', 'mutations', 'mu1.smt2'), mutQuery);
  writeFileSync(path.join(tmp, 'out', 'plan.json'), JSON.stringify(planContract, null, 2));
  writeFileSync(
    path.join(tmp, 'out', 'models', 'm1.json'),
    JSON.stringify({
      meta: { schema_version: '1', contract_kind: 'model', run_id: 'run-fm6', input_digests: [], created_at: '2026-12-06T00:00:00Z' },
      payload: {
        model_id: 'm1',
        formalism: 'smt-lib',
        states: [],
        events: [],
        transitions: [],
        queries: ['q/m1.p1.smt2'],
        properties: [{
          id: 'm1.p1',
          query_ref: 'q/m1.p1.smt2',
          clauses: [
            { name: 'p_prem', role: 'premise' },
            { name: 'p_rule', role: 'rule' },
            { name: 'p_goal', role: 'goal' },
          ],
        }],
      },
    }, null, 2),
  );

  const fakeZ3 = path.join(tmp, 'fake-z3.sh');
  writeFileSync(
    fakeZ3,
    [
      '#!/bin/sh',
      'for a in "$@"; do if [ "$a" = "-version" ]; then echo "Z3 version 4.13.3 - 64 bit"; exit 0; fi; done',
      'INPUT=$(/bin/cat)',
      'case "$INPUT" in',
      '  *"(>= x 0) :named p_rule"*) echo "unsat" ;;',
      '  *) echo "sat" ;;',
      'esac',
      'exit 0',
    ].join('\n'),
  );
  chmodSync(fakeZ3, 0o755);

  // 4a. 初回単独実行（checks 1 + sanity 1 + mutations 1 = 3 件すべて成功）
  const run1 = callCore('run-checks', {
    state_dir: tmp,
    executable_override: fakeZ3,
    now: '2026-12-06T00:00:01Z',
  });
  assert.equal(run1.ok, true);
  assert.equal(run1.executed.length, 3);
  assert.equal(run1.reused.length, 0);
  for (const row of run1.executed) {
    assert.equal(row.verdict, '成功', `check ${row.check_id}: ${JSON.stringify(row)}`);
  }

  // 4b. 同一 plan.json と同一 query で再実行（!force）→ 3 件すべて reused
  const run2 = callCore('run-checks', {
    state_dir: tmp,
    executable_override: fakeZ3,
    now: '2026-12-06T00:00:02Z',
  });
  assert.equal(run2.ok, true);
  assert.equal(run2.executed.length, 0);
  assert.equal(run2.reused.length, 3);

  // 4c. 否定側: 変異 query の指紋が変わると（!force でも）該当検査だけ再実行され、不変の 2 件は reused のままになる
  writeFileSync(path.join(tmp, 'out', 'mutations', 'mu1.smt2'), `${mutQuery}; changed\n`);
  const run2b = callCore('run-checks', {
    state_dir: tmp,
    executable_override: fakeZ3,
    now: '2026-12-06T00:00:03Z',
  });
  assert.equal(run2b.ok, true);
  assert.deepEqual(run2b.executed.map((r) => r.check_id), ['MU-m1.p1']);
  assert.equal(run2b.reused.length, 2);

  // 4d. force: true で再現再実行 → 再び 3 件すべて成功
  const run3 = callCore('run-checks', {
    state_dir: tmp,
    executable_override: fakeZ3,
    force: true,
    now: '2026-12-06T00:00:04Z',
  });
  assert.equal(run3.ok, true);
  assert.equal(run3.executed.length, 3);
  for (const row of run3.executed) {
    assert.equal(row.verdict, '成功');
  }
});

// ---------------- 5. FM-7: fm-review・fm-diagnose の下流契約と INV-V5 資料分離テスト ----------------

test('FM-7: fm-review と fm-diagnose は作成側の作業記録を受け取らず（INV-V5 資料分離）、観点拡張可能な ContractReviews と ContractCauses を完結できる', (t) => {
  if (!existsSync(CORE_BIN)) {
    t.skip(`formal-method-core binary not found at ${CORE_BIN}`);
    return;
  }

  // 1. 実スキル（fm-review / fm-diagnose）の SKILL.md 入力表から許可パスと禁止パスを導出して INV-V5 資料分離を照合する
  for (const skill of ['fm-review', 'fm-diagnose']) {
    const md = readFileSync(path.join(SKILLS_DIR, skill, 'SKILL.md'), 'utf8');
    const { allowedPaths, forbiddenPaths } = extractSkillMaterialSpec(md);
    assert.ok(allowedPaths.length >= 4, `${skill} の入力（許可）表に契約パスが列挙されていること`);
    assert.deepEqual(
      checkMaterialIsolation(allowedPaths),
      [],
      `${skill} の入力（許可）表に作成側資料が混入している`,
    );
    assert.ok(forbiddenPaths.length >= 4, `${skill} に禁止資料一覧が明記されていること`);
    // SKILL.md に明記された禁止パスが全て checkMaterialIsolation で検出されること（正本と検査器の同期検証）
    const detected = checkMaterialIsolation(forbiddenPaths);
    assert.equal(
      detected.length,
      forbiddenPaths.length,
      `${skill} の禁止資料一覧が検査器で漏れなく検出されること: forbidden=${JSON.stringify(forbiddenPaths)}, detected=${JSON.stringify(detected)}`,
    );
  }

  // 2. INV-V5 資料分離の負例テスト（worklog 単体分岐を含む全パターンを個別検証）
  const leaked = checkMaterialIsolation([
    { contract: 'model', path: 'out/models/m1.json', digest: sha256('m1') },
    { path: 'worklog.json' },
    { path: 'attempts/task-1/result.json' },
    { path: 'calls/call-1.json' },
    { path: 'decisions.tsv' },
    { path: 'logs/transcript.jsonl' },
  ]);
  assert.equal(leaked.length, 5, `作成側資料 5 件を検出すべき: ${JSON.stringify(leaked)}`);

  // 2. fm-review: omission-candidates → review-tally → validate-contract(reviews)
  const omissions = callCore('omission-candidates', {
    elements: [
      { id: 'e1', source: { target_id: 't1', file: 'spec.md', span: 'L1-L1' } },
      { id: 'e2', source: { target_id: 't1', file: 'spec.md', span: 'L2-L2' } },
    ],
    cited_ids: ['e1'],
    rows: [],
  });
  assert.deepEqual(omissions.candidates.map((c) => c.id), ['e2']);

  const items = [
    { ref: 'omission:e2', result: '成り立つ' },
    { ref: 'clause_role:rule1', result: '成り立つ' },
  ];
  const tally = callCore('review-tally', { findings: [], items });
  assert.equal(tally.result, '成り立つ');

  const passedInputs = [
    { contract: 'inventory', path: 'out/inventory.json', digest: sha256('inv') },
    { contract: 'model', path: 'out/models/m1.json', digest: sha256('m1') },
    { contract: 'mapping', path: 'out/mapping.json', digest: sha256('map') },
    { contract: 'checks', path: 'out/checks/chk-1.json', digest: sha256('chk') },
  ];
  assert.deepEqual(checkMaterialIsolation(passedInputs), []);

  // 既定 4 観点 + 追加カスタム観点のすべてが同一 ContractReviews スキーマを通る（観点追加・差し替えの独立性）
  for (const aspect of ['extraction', 'fidelity', 'composition', 'nonformal', 'custom-security']) {
    const reviewContract = {
      meta: {
        schema_version: '1',
        contract_kind: 'reviews',
        run_id: 'run-fm7',
        input_digests: passedInputs,
        created_at: '2026-12-06T00:00:00Z',
      },
      payload: {
        aspect,
        reviewer_model: 'independent-reviewer-model',
        passed_inputs: passedInputs,
        items,
        findings: [],
        judgments: [],
        result: tally.result,
      },
    };
    assert.equal(
      callCore('validate-contract', { expected_space: 'reviews', contract: reviewContract }).ok,
      true,
      `aspect ${aspect} should conform to ContractReviews`,
    );
  }

  // 3. fm-diagnose: validate-contract(causes) と資料分離
  const diagDigests = [
    { contract: 'request', path: 'out/request.json', digest: sha256('req') },
    { contract: 'inventory', path: 'out/inventory.json', digest: sha256('inv') },
    { contract: 'model', path: 'out/models/m1.json', digest: sha256('m1') },
    { contract: 'checks', path: 'out/checks/chk-ce.json', digest: sha256('ce') },
    { contract: 'reviews', path: 'out/reviews/fidelity.json', digest: sha256('rev') },
  ];
  assert.deepEqual(checkMaterialIsolation(diagDigests), []);

  const causesContract = {
    meta: {
      schema_version: '1',
      contract_kind: 'causes',
      run_id: 'run-fm7',
      input_digests: diagDigests,
      created_at: '2026-12-06T00:00:00Z',
    },
    payload: {
      causes: [
        {
          subject_kind: 'counterexample',
          subject_id: 'chk-ce',
          cause: '対象が性質を満たさない',
          grounds: 'spec.md:L1-L1 と m1.json の遷移が一致しており反例が仕様どおりに再現した',
        },
        {
          subject_kind: 'combination',
          subject_id: 'run/stop',
          cause: '要求の不足',
          grounds: 'spec.md に run 状態で stop が来たときの振る舞いが書かれていない',
        },
      ],
      questions: [
        {
          id: 'q1',
          about: 'run 状態で stop が来たときの扱い',
          affects: ['p1'],
          options: ['idle へ遷移する', '禁止イベントとして拒否する'],
        },
      ],
    },
  };
  assert.equal(callCore('validate-contract', { expected_space: 'causes', contract: causesContract }).ok, true);
});

// ---------------- 6. FM-8: 全スキル対象 INV-V1〜INV-V5 最終検査・旧 Node/daemon 撤去確認・E2E 通しテスト ----------------

test('FM-8: fm-run router を含む全 7 スキルが一方向 DAG（INV-V5）を満たし、旧 run-daemon / Node 実装と旧参照が撤去されている', () => {
  // 1. 旧 run-daemon / Node 実装・旧 agents / workflows / 旧 references が撤去されていること
  for (const legacy of [
    path.join(SKILLS_DIR, 'fm-run', 'scripts'),
    path.join(SKILLS_DIR, 'fm-run', 'references', 'agent-obligations.md'),
    path.join(SKILLS_DIR, 'fm-run', 'references', 'obligations'),
    path.join(SKILLS_DIR, 'fm-run', 'references', 'types'),
    path.join(SKILLS_DIR, 'fm-run', 'references', 'architecture.md'),
    path.join(SKILLS_DIR, 'fm-run', 'references', 'cli-contract.md'),
    path.join(SKILLS_DIR, 'fm-run', 'references', 'artifact-formats.md'),
    path.join(SKILLS_DIR, 'fm-run', 'references', 'verification-plan.md'),
    path.join(PLUGIN_ROOT, 'workflows', 'formal-method-agents.js'),
    path.join(PLUGIN_ROOT, 'agents'),
  ]) {
    assert.ok(!existsSync(legacy), `旧実装・旧文書が撤去されていること: ${legacy}`);
  }
  // 撤去を求めるのは旧い agent の prompt（agents/*.md）だけ。Codex の設定 agents/openai.yaml（#341）は対象外。
  const fmAgents = path.join(SKILLS_DIR, 'fm-run', 'agents');
  const oldPrompts = existsSync(fmAgents) ? readdirSync(fmAgents).filter((f) => f.endsWith('.md')) : [];
  assert.deepEqual(oldPrompts, [], `旧い agent の prompt が撤去されていること: ${fmAgents}`);

  // fm-run/ 配下の全配布ファイル（SKILL.md / references / evals）に旧用語が残っていないこと
  for (const full of walkFiles(path.join(SKILLS_DIR, 'fm-run'))) {
    const rel = path.relative(SKILLS_DIR, full);
    const body = readFileSync(full, 'utf8');
    for (const oldTerm of ['run-daemon', 'formal-method-cli.mjs', 'salvage']) {
      assert.ok(!body.includes(oldTerm), `${rel} に旧用語 ${oldTerm} が残っていないこと`);
    }
  }

  // 2. router -> {fm-extract..fm-diagnose} の一方向 DAG 検証（全 7 スキルを実際に走査する）
  const routerMd = readFileSync(path.join(SKILLS_DIR, 'fm-run', 'SKILL.md'), 'utf8');
  const routerCallees = new Set();
  for (const m of routerMd.matchAll(/(?:\/)?loom:([a-z0-9-]+)/g)) {
    if (m[1] !== 'fm-run') routerCallees.add(m[1]);
  }
  assert.deepEqual(
    [...routerCallees].sort(),
    [...INTERNAL_SKILLS].sort(),
    'router が 6 つの内部スキルのみを呼び出していること',
  );

  const allSevenSkills = ['fm-run', ...INTERNAL_SKILLS];
  const allowedEdges = INTERNAL_SKILLS.map((s) => `fm-run->${s}`);
  const allViolations = checkVerificationInvariants(PLUGIN_ROOT, allSevenSkills, {
    allowedCallEdges: allowedEdges,
    routerSkills: ['fm-run'],
  });
  assert.deepEqual(allViolations, [], `全 7 スキル最終検査で違反がある: ${JSON.stringify(allViolations)}`);

  // 3. 仕様書 docs/specifications/formal-method.md の AC-01〜23 が欠番なく存在する
  const specMd = readFileSync(path.join(ROOT, 'docs', 'specifications', 'formal-method.md'), 'utf8');
  for (let i = 1; i <= 23; i += 1) {
    const ac = `AC-${String(i).padStart(2, '0')}`;
    assert.ok(specMd.includes(ac), `仕様書に ${ac} が存在すること`);
  }

  // 4. plugin.json（Claude / Codex）のバージョンが同期されていること
  const claudePkg = JSON.parse(readFileSync(path.join(PLUGIN_ROOT, '.claude-plugin', 'plugin.json'), 'utf8'));
  const codexPkg = JSON.parse(readFileSync(path.join(PLUGIN_ROOT, '.codex-plugin', 'plugin.json'), 'utf8'));
  assert.equal(claudePkg.version, codexPkg.version);
});

test('FM-8: 状態空間 0〜8 の全段が前段出力と契約ファイルで繋がり formal-method-core で完結する', (t) => {
  if (!existsSync(CORE_BIN)) {
    t.skip(`formal-method-core binary not found at ${CORE_BIN}`);
    return;
  }

  const tmp = mkdtempSync(path.join(tmpdir(), 'fm8-e2e-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const targetDir = path.join(tmp, 'target');
  const stateDir = path.join(tmp, 'state');
  mkdirSync(targetDir, { recursive: true });
  mkdirSync(path.join(stateDir, 'out', 'models'), { recursive: true });
  mkdirSync(path.join(stateDir, 'out', 'mutations'), { recursive: true });
  mkdirSync(path.join(stateDir, 'out', 'reviews'), { recursive: true });
  mkdirSync(path.join(stateDir, 'q'), { recursive: true });

  const specText = 'x must be non-negative\n';
  const specPath = path.join(targetDir, 'spec.md');
  writeFileSync(specPath, specText);
  const targetHash = sha256(specText);

  // 段 0: intake → status → decision-log
  const intakeOut = callCore('intake', {
    request: {
      targets: [{ id: 't1', kind: 'requirements', location: 'spec.md' }],
      goals: [{ id: 'g1', text: 'x >= 0 を満たす' }],
    },
    workspace: targetDir,
    state_dir: stateDir,
    run_id: 'run-fm8-e2e',
    created_at: '2026-12-06T00:00:00Z',
  });
  assert.equal(intakeOut.ok, true, JSON.stringify(intakeOut));
  const reqDigest = sha256(readFileSync(path.join(stateDir, 'out', 'request.json'), 'utf8'));
  const manDigest = sha256(readFileSync(path.join(stateDir, 'out', 'manifest.json'), 'utf8'));

  const st = callCore('status', { state_dir: stateDir });
  assert.ok(Array.isArray(st.spaces));
  assert.equal(callCore('decision-log', {
    action: 'append',
    state_dir: stateDir,
    entry: {
      ts: '2026-12-06T00:00:01Z',
      space: 'request',
      decision: 'start',
      why: 'E2E 検証開始',
      evidence: 'out/request.json',
      result: 'ok',
    },
  }).ok, true);

  // 段 1: extract-skeleton → check-inventory → validate-contract(inventory)
  const skel1 = callCore('extract-skeleton', {
    target_id: 't1',
    files: [{ path: 'spec.md', text: true, lines: 1 }],
    scope: [{ file: 'spec.md', spans: null }],
    references: [],
  });
  const invDraft = {
    target_id: 't1',
    content_hash: targetHash,
    scanned: skel1.scanned,
    elements: [{ id: 'e1', source: { target_id: 't1', file: 'spec.md', span: 'L1-L1', quote_hash: sha256('x must be non-negative') } }],
    properties: [{ id: 'p1', source_ids: ['e1'], formalizable: true, nonformal_reason: null }],
    external_dependencies: skel1.external_dependencies,
  };
  assert.equal(callCore('check-inventory', {
    inventory: invDraft,
    target: { id: 't1', content_hash: targetHash, files: [{ path: 'spec.md', text: true, content: specText }] },
  }).ok, true);
  const invContract = {
    meta: {
      schema_version: '1',
      contract_kind: 'inventory',
      run_id: 'run-fm8-e2e',
      input_digests: [
        { contract: 'request', path: 'out/request.json', digest: reqDigest },
        { contract: 'manifest', path: 'out/manifest.json', digest: manDigest },
      ],
      created_at: '2026-12-06T00:00:02Z',
    },
    payload: {
      elements: invDraft.elements,
      properties: invDraft.properties,
      external_dependencies: invDraft.external_dependencies,
      scanned: invDraft.scanned,
      verifiability: [{ property_id: 'p1', gaps: [] }],
    },
  };
  assert.equal(callCore('validate-contract', { expected_space: 'inventory', contract: invContract }).ok, true);
  writeFileSync(path.join(stateDir, 'out', 'inventory.json'), JSON.stringify(invContract));
  const invDigest = sha256(JSON.stringify(invContract));

  // 段 2: partition-models → mapping-rows → check-model → validate-contract(model & mapping)
  const pm = callCore('partition-models', {
    properties: invContract.payload.properties.map((p) => ({ id: p.id, source_ids: p.source_ids, formalizable: p.formalizable })),
    previous: [],
  });
  const modelId = pm.models[0].model_id;
  const mpId = `${modelId}.p1`;
  const mr = callCore('mapping-rows', {
    model_id: modelId,
    properties: invContract.payload.properties,
    elements: invContract.payload.elements.map((e) => ({ id: e.id, source: { target_id: e.source.target_id, file: e.source.file, span: e.source.span } })),
  });
  const propQuery = '(declare-const x Int)\n(assert (! (>= x 0) :named p_prem))\n(assert (! (>= x 0) :named p_rule))\n(assert (! (< x 0) :named p_goal))\n(check-sat)\n';
  writeFileSync(path.join(stateDir, 'q', `${mpId}.smt2`), propQuery);
  const facts = { kind: 'parametric_generality', state_space: 'unbounded', certificate: 'none', smt_expressible: true };
  const modelObj = {
    model_id: modelId,
    properties: [{
      id: mpId,
      inventory_property_ids: ['p1'],
      query_ref: `q/${mpId}.smt2`,
      facts,
      clauses: [
        { name: 'p_prem', role: 'premise' },
        { name: 'p_rule', role: 'rule' },
        { name: 'p_goal', role: 'goal' },
      ],
      sanity: [],
    }],
  };
  assert.equal(callCore('check-model', { model: modelObj, smt_files: { [`q/${mpId}.smt2`]: propQuery } }).ok, true);
  const modelContract = {
    meta: {
      schema_version: '1',
      contract_kind: 'model',
      run_id: 'run-fm8-e2e',
      input_digests: [{ contract: 'inventory', path: 'out/inventory.json', digest: invDigest }],
      created_at: '2026-12-06T00:00:03Z',
    },
    payload: {
      model_id: modelId,
      formalism: 'smt-lib',
      states: [],
      events: [],
      transitions: [],
      queries: [`q/${mpId}.smt2`],
      properties: modelObj.properties,
    },
  };
  assert.equal(callCore('validate-contract', { expected_space: 'model', contract: modelContract }).ok, true);
  writeFileSync(path.join(stateDir, 'out', 'models', `${modelId}.json`), JSON.stringify(modelContract));
  const modelDigest = sha256(JSON.stringify(modelContract));

  const mappingContract = {
    meta: {
      schema_version: '1',
      contract_kind: 'mapping',
      run_id: 'run-fm8-e2e',
      input_digests: [
        { contract: 'inventory', path: 'out/inventory.json', digest: invDigest },
        { contract: 'model', path: `out/models/${modelId}.json`, digest: modelDigest },
      ],
      created_at: '2026-12-06T00:00:03Z',
    },
    payload: { rows: mr.rows.map((r) => ({ row_id: r.row_id, property_id: r.property_id, relation: '形式化', model_element: mpId })) },
  };
  assert.equal(callCore('validate-contract', { expected_space: 'mapping', contract: mappingContract }).ok, true);
  writeFileSync(path.join(stateDir, 'out', 'mapping.json'), JSON.stringify(mappingContract));
  const mappingDigest = sha256(JSON.stringify(mappingContract));

  // 段 3: derive-graph → partition-assemble → check-compose → validate-contract(partitions)
  const gOut = callCore('derive-graph', {
    models: [{ ref: `out/models/${modelId}.json`, model: modelObj }],
    smt_files: { [`q/${mpId}.smt2`]: propQuery },
  });
  const decs = gOut.candidates.map((c) => ({ candidate_id: c.id, adopted: false, reason: '単一モデル' }));
  const asm = callCore('partition-assemble', {
    candidates: gOut.candidates.map((c) => ({ id: c.id, nodes: c.nodes })),
    graph_edges: gOut.graph.edges.map((e) => ({ id: e.id, from: e.from, to: e.to, kind: e.kind })),
    decisions: decs,
    boundaries: [],
  });
  const partPayload = { decisions: decs, adopted: asm.adopted, parts: asm.parts, boundaries: asm.boundaries, contracts: [], composition_conditions: [] };
  const compose = callCore('check-compose', {
    partitions: partPayload,
    candidates: gOut.candidates.map((c) => ({ id: c.id })),
    graph: gOut.graph,
    models: [{ id: modelId, property_ids: [mpId] }],
    smt_files: {},
  });
  assert.equal(compose.ok, true);
  const partContract = {
    meta: {
      schema_version: '1',
      contract_kind: 'partitions',
      run_id: 'run-fm8-e2e',
      input_digests: [
        { contract: 'model', path: `out/models/${modelId}.json`, digest: modelDigest },
        { contract: 'mapping', path: 'out/mapping.json', digest: mappingDigest },
      ],
      created_at: '2026-12-06T00:00:04Z',
    },
    payload: {
      graph: gOut.graph,
      candidates: gOut.candidates,
      ...partPayload,
      criteria: gOut.criteria,
      correspondence: compose.correspondence,
      reason: '単一モデル',
    },
  };
  assert.equal(callCore('validate-contract', { expected_space: 'partitions', contract: partContract }).ok, true);
  writeFileSync(path.join(stateDir, 'out', 'partitions.json'), JSON.stringify(partContract));

  // 段 4: plan-skeleton → check-plan → validate-contract(plan)
  const sanQuery = '(declare-const x Int)\n(assert (>= x 0))\n(check-sat)\n';
  writeFileSync(path.join(stateDir, 'q', 'san1.smt2'), sanQuery);
  const pSkel = callCore('plan-skeleton', {
    models: [{ model_id: modelId, properties: [{ id: mpId, inventory_property_ids: ['p1'], query_ref: `q/${mpId}.smt2`, sanity: [{ query_ref: 'q/san1.smt2' }] }] }],
    partitions: null,
    excluded_property_ids: [],
    targets: [{ target_id: mpId, tool_time_limit_seconds: 10, assumptions: [], scope: 'all' }],
  });
  const sel = [{ property_id: 'p1', candidates: [{ role: '実行基盤', name: 'rust' }, { role: '検証器', name: 'z3' }], chosen: { tool: 'z3', formalism: 'smt-lib', guarantee: '無界の証明', reason_code: 'parametric-smt-lemma', reason: '全ての整数について 1 つの不等式で足りる' },
    facts }];
  assert.equal(callCore('check-plan', {
    plan: { selection: sel, checks: pSkel.checks, sanity: pSkel.sanity },
    models: [{ id: mpId, model_id: modelId, inventory_property_ids: ['p1'], query_ref: `q/${mpId}.smt2`, clause_names: ['p_prem', 'p_rule', 'p_goal'] }],
    eligible: ['p1'],
    property_ids: ['p1'],
    smt_files: { [`q/${mpId}.smt2`]: propQuery, 'q/san1.smt2': sanQuery },
  }).ok, true);
  const planContract = {
    meta: { schema_version: '1', contract_kind: 'plan', run_id: 'run-fm8-e2e', input_digests: [{ contract: 'model', path: `out/models/${modelId}.json`, digest: modelDigest }], created_at: '2026-12-06T00:00:05Z' },
    payload: { selection: sel, checks: pSkel.checks, sanity: pSkel.sanity, mutations: [], unavailable: [] },
  };
  assert.equal(callCore('validate-contract', { expected_space: 'plan', contract: planContract }).ok, true);
  writeFileSync(path.join(stateDir, 'out', 'plan.json'), JSON.stringify(planContract));

  // 段 5: run-checks（偽 z3）
  const fakeZ3 = path.join(tmp, 'fake-z3.sh');
  writeFileSync(
    fakeZ3,
    [
      '#!/bin/sh',
      'for a in "$@"; do if [ "$a" = "-version" ]; then echo "Z3 version 4.13.3 - 64 bit"; exit 0; fi; done',
      'INPUT=$(/bin/cat)',
      'case "$INPUT" in',
      // 規則と結論の否定が揃ったときだけ矛盾する
      '  *"p_rule"*"p_goal"*) echo "unsat" ;;',
      '  *) echo "sat" ;;',
      'esac',
      'exit 0',
    ].join('\n'),
  );
  chmodSync(fakeZ3, 0o755);

  const runOut = callCore('run-checks', {
    state_dir: stateDir,
    executable_override: fakeZ3,
    now: '2026-12-06T00:00:06Z',
  });
  assert.equal(runOut.ok, true);
  const propExec = runOut.executed.find((e) => e.kind === 'property');
  assert.equal(propExec.verdict, '成功');

  // 段 6: omission-candidates → review-tally → validate-contract(reviews)
  const om = callCore('omission-candidates', {
    elements: invContract.payload.elements.map((e) => ({ id: e.id, source: { target_id: e.source.target_id, file: e.source.file, span: e.source.span } })),
    cited_ids: ['e1'],
    rows: [],
  });
  assert.equal(om.candidates.length, 0);
  const revItems = [{ ref: 'fidelity:p1', result: '成り立つ' }];
  const tally = callCore('review-tally', { findings: [], items: revItems });
  assert.equal(tally.result, '成り立つ');
  const revContract = {
    meta: { schema_version: '1', contract_kind: 'reviews', run_id: 'run-fm8-e2e', input_digests: [{ contract: 'checks', path: propExec.path, digest: propExec.sha256 }], created_at: '2026-12-06T00:00:07Z' },
    payload: { aspect: 'fidelity', reviewer_model: 'independent-model', passed_inputs: [{ contract: 'checks', path: propExec.path, digest: propExec.sha256 }], items: revItems, findings: [], judgments: [], result: tally.result },
  };
  assert.equal(callCore('validate-contract', { expected_space: 'reviews', contract: revContract }).ok, true);
  const revDigest = sha256(JSON.stringify(revContract));

  // 段 7: validate-contract(causes)
  const causesContract = {
    meta: { schema_version: '1', contract_kind: 'causes', run_id: 'run-fm8-e2e', input_digests: [{ contract: 'reviews', path: 'out/reviews/fidelity.json', digest: revDigest }], created_at: '2026-12-06T00:00:08Z' },
    payload: { causes: [], questions: [] },
  };
  assert.equal(callCore('validate-contract', { expected_space: 'causes', contract: causesContract }).ok, true);

  // 段 8: check-det → aggregate → render → validate-contract(result)
  const detOut = callCore('check-det', {
    checks: [{ id: propExec.check_id, kind: 'property', end: propExec.end }],
  });
  const aggOut = callCore('aggregate', {
    state_dir: stateDir,
    properties: [{
      id: 'p1',
      facts: {
        check_verdicts: [detOut.checks[0].verdict],
        formalizable: true,
        depends_on_question: false,
        correspondence: true,
        meaning_confirmed: tally.result === '成り立つ',
        deterministic_confirmed: detOut.confirmations[0].result === '成り立つ',
        composition_applies: partPayload.adopted,
        composition_confirmed: false,
        detection_performed: true,
        detection_confirmed: true,
        alternative_confirmed: false,
        no_suitable_tool: false,
      },
    }],
    confirmations_unresolved: tally.result !== '成り立つ',
    uncovered_combinations: 0,
    pending_questions: causesContract.payload.questions.length,
    all_records_saved: true,
    detection_unconfirmed: 0,
    has_counterexample: false,
    has_unrunnable: false,
  });
  assert.equal(aggOut.status, '完了');
  assert.deepEqual(aggOut.properties[0].verdict, ['検証済み']);

  const renderOut = callCore('render', {
    result: {
      status: aggOut.status,
      properties: [{ id: 'p1', verdict: aggOut.properties[0].verdict, check_ids: [propExec.check_id], detection: { status: '確認済み' } }],
      checks: [{ id: propExec.check_id, kind: 'property', verdict: detOut.checks[0].verdict }],
      stop_report: null,
      questions: causesContract.payload.questions,
    },
  });
  assert.match(renderOut.markdown, /状態: 完了/);
  assert.match(renderOut.markdown, /p1: 検証済み/);

  const resultContract = {
    meta: { schema_version: '1', contract_kind: 'result', run_id: 'run-fm8-e2e', input_digests: [{ contract: 'reviews', path: 'out/reviews/fidelity.json', digest: revDigest }], created_at: '2026-12-06T00:00:09Z' },
    payload: {
      status: aggOut.status,
      verified_scope: { files: ['spec.md'], property_ids: ['p1'] },
      properties: aggOut.properties,
      checks: detOut.checks,
      models: [modelContract.payload],
      confirmations: {
        deterministic: [{ name: 'check-det', ok: true }],
        meaning: [{ aspect: 'fidelity', status: tally.result }],
        judgments: [],
      },
      unverified: [],
      counterexamples: [],
      causes: causesContract.payload.causes,
      questions: causesContract.payload.questions,
      records: { report: 'report.md' },
      performance: runOut.performance,
    },
  };
  assert.equal(callCore('validate-contract', { expected_space: 'result', contract: resultContract }).ok, true);
});
