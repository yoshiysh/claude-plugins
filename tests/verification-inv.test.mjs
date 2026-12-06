// verification plugin の内部スキル（fm-*）の不変条件（INV-V1・INV-V3・INV-V5）静的検査と、
// 上流 3 スキル（fm-extract・fm-model・fm-decompose）の独立契約パイプライン統合テスト（FM-5 #296）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const VERIFICATION_ROOT = path.join(ROOT, 'plugins', 'verification');
const SKILLS_DIR = path.join(VERIFICATION_ROOT, 'skills');
const UPSTREAM_SKILLS = ['fm-extract', 'fm-model', 'fm-decompose'];
const CORE_BIN = path.join(VERIFICATION_ROOT, 'crates', 'formal-method-core', 'target', 'release', 'formal-method-core');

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

/**
 * 指定した skillsDir 内の fm-* スキル群に対して INV-V1 / INV-V3 / INV-V5 を静的に検査する。
 * @returns {Array<{inv: string, skill: string, file: string, reason: string}>}
 */
function checkVerificationInvariants(pluginRoot, fmSkills) {
  const skillsDir = path.join(pluginRoot, 'skills');
  const violations = [];
  const allSkillDirs = existsSync(skillsDir)
    ? readdirSync(skillsDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name)
    : [];
  const graph = new Map();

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
    if (!fm || fm['disable-model-invocation'] !== 'true') {
      violations.push({ inv: 'INV-V5', skill, file: 'SKILL.md', reason: '内部スキルに disable-model-invocation: true が無い' });
    }

    for (const full of walkFiles(skillDir)) {
      const relFile = path.relative(skillDir, full).split(path.sep).join('/');
      const text = readFileSync(full, 'utf8');

      // INV-V1: 他スキルへの相対パス・絶対パス参照を禁じる（../../references/* は許可）
      for (const m of text.matchAll(/\[[^\]]*\]\(([^)]+)\)/g)) {
        const href = m[1].split('#')[0].trim();
        if (!href || /^https?:\/\//.test(href)) continue;
        const resolved = path.resolve(path.dirname(full), href);
        const relToSkills = path.relative(skillsDir, resolved).split(path.sep).join('/');
        if (!relToSkills.startsWith('..')) {
          const targetSkill = relToSkills.split('/')[0];
          if (targetSkill && targetSkill !== skill) {
            violations.push({ inv: 'INV-V1', skill, file: relFile, reason: `他スキル ${targetSkill} へのリンク参照: ${href}` });
          }
        } else if (!existsSync(resolved)) {
          violations.push({ inv: 'INV-V1', skill, file: relFile, reason: `リンク先が存在しない: ${href}` });
        }
      }

      for (const other of allSkillDirs) {
        if (other === skill) continue;
        const pathPattern = new RegExp(`(?:plugins/verification/skills/|\\.\\./)${other}(?:/|\\b)`);
        if (pathPattern.test(text)) {
          violations.push({ inv: 'INV-V1', skill, file: relFile, reason: `他スキル ${other} のパスを直接参照している` });
        }
      }

      // INV-V3: 呼ぶ側や生成スキルを示す識別子への依存を禁じる
      const forbiddenCallerRx = /\b(caller|invoked_by|checked_by|from_skill|called_by)\b/;
      const callerHit = text.match(forbiddenCallerRx);
      if (callerHit) {
        violations.push({ inv: 'INV-V3', skill, file: relFile, reason: `呼ぶ側を示す識別子 ${callerHit[1]} を含んでいる` });
      }

      // INV-V5: fm-* からの他スキル直接呼び出し（/verification:<other> や verification:<other>）を禁じる
      for (const m of text.matchAll(/(?:\/)?verification:([a-z0-9-]+)/g)) {
        const callee = m[1];
        if (callee !== skill) {
          graph.get(skill).add(callee);
          violations.push({ inv: 'INV-V5', skill, file: relFile, reason: `内部スキル ${skill} が他スキル ${callee} を直接呼んでいる` });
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

function callCore(subcommand, input) {
  const stdout = execFileSync(CORE_BIN, [subcommand], {
    input: JSON.stringify(input),
    encoding: 'utf8',
    timeout: 15_000,
  });
  return JSON.parse(stdout);
}

const sha256 = (s) => `sha256:${createHash('sha256').update(s).digest('hex')}`;

// ---------------- 1. 実スキルへの INV-V1 / INV-V3 / INV-V5 検査 ----------------

test('FM-5: 上流 3 スキル（fm-extract・fm-model・fm-decompose）は INV-V1・INV-V3・INV-V5 を満たし、共通義務を正しく参照する', () => {
  const commonObligations = path.join(VERIFICATION_ROOT, 'references', 'common-obligations.md');
  assert.ok(existsSync(commonObligations), 'plugins/verification/references/common-obligations.md が存在する');

  const violations = checkVerificationInvariants(VERIFICATION_ROOT, UPSTREAM_SKILLS);
  assert.deepEqual(violations, [], `不変条件違反がある: ${JSON.stringify(violations, null, 2)}`);

  // 各スキルが共通義務文書へリンクしており、.agents/skills/<name> の symlink が実体を指す
  for (const skill of UPSTREAM_SKILLS) {
    const md = readFileSync(path.join(SKILLS_DIR, skill, 'SKILL.md'), 'utf8');
    assert.match(md, /\.\.\/\.\.\/references\/common-obligations\.md/, `${skill} が共通義務を参照していない`);
    const linkPath = path.join(ROOT, '.agents', 'skills', skill);
    assert.ok(existsSync(linkPath), `.agents/skills/${skill} が存在する`);
    assert.ok(statSync(path.join(linkPath, 'SKILL.md')).isFile());
  }
});

// ---------------- 2. ネガティブフィクスチャで各 INV の検出能力を検証 ----------------

test('FM-5: 静的検査器が INV-V1・INV-V3・INV-V5 違反を確実に検出する', (t) => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'verif-inv-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));

  mkdirSync(path.join(tmp, 'references'), { recursive: true });
  writeFileSync(path.join(tmp, 'references', 'common-obligations.md'), '# ok\n');
  mkdirSync(path.join(tmp, 'skills', 'formal-method'), { recursive: true });
  mkdirSync(path.join(tmp, 'skills', 'fm-a'), { recursive: true });
  mkdirSync(path.join(tmp, 'skills', 'fm-b'), { recursive: true });

  writeFileSync(
    path.join(tmp, 'skills', 'fm-a', 'SKILL.md'),
    [
      '---',
      'name: fm-a',
      'description: test',
      '---',
      '他スキル参照: [bad](../formal-method/SKILL.md)',
      '呼ぶ側: invoked_by で分岐する',
      '横呼び出し: /verification:fm-b',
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
      '逆呼び出し: /verification:fm-a',
    ].join('\n'),
  );

  const found = checkVerificationInvariants(tmp, ['fm-a', 'fm-b']);
  const invs = new Set(found.map((v) => v.inv));
  assert.ok(invs.has('INV-V1'), `INV-V1 を検出すべき: ${JSON.stringify(found)}`);
  assert.ok(invs.has('INV-V3'), `INV-V3 を検出すべき: ${JSON.stringify(found)}`);
  assert.ok(invs.has('INV-V5'), `INV-V5 を検出すべき: ${JSON.stringify(found)}`);
  assert.ok(found.some((v) => v.reason.includes('循環')), '循環呼び出しを検出すべき');
  assert.ok(found.some((v) => v.reason.includes('disable-model-invocation')), 'disable-model-invocation 欠落を検出すべき');
});

// ---------------- 3. 上流 3 スキルの独立契約パイプライン統合テスト ----------------

test('FM-5: fm-extract・fm-model・fm-decompose の各契約パイプラインが formal-method-core のみで独立完結する', (t) => {
  if (!existsSync(CORE_BIN)) {
    t.skip(`formal-method-core release binary not built at ${CORE_BIN}`);
    return;
  }

  // --- 3a. fm-extract: check-inventory + validate-contract(inventory) ---
  const specText = 'state idle -> run on start\nstate run forbids start\n';
  const targetHash = sha256(specText);
  const invDraft = {
    target_id: 't1',
    content_hash: targetHash,
    scanned: [{ file: 'spec.md', span: 'L1-L2', status: 'read', reason: null }],
    elements: [
      { id: 'e1', source: { target_id: 't1', file: 'spec.md', span: 'L1-L1', quote_hash: sha256('state idle -> run on start') } },
      { id: 'e2', source: { target_id: 't1', file: 'spec.md', span: 'L2-L2', quote_hash: sha256('state run forbids start') } },
    ],
    properties: [
      { id: 'p1', source_ids: ['e1', 'e2'], formalizable: true, nonformal_reason: null },
    ],
    external_dependencies: [],
  };
  const invCheck = callCore('check-inventory', {
    inventory: invDraft,
    target: { id: 't1', content_hash: targetHash, files: [{ path: 'spec.md', text: true, content: specText }] },
  });
  assert.equal(invCheck.ok, true, JSON.stringify(invCheck));

  const invContract = {
    meta: { schema_version: '1', contract_kind: 'inventory', run_id: 'run-fm5', input_digests: [], created_at: '2026-12-06T00:00:00Z' },
    payload: {
      elements: invDraft.elements,
      properties: invDraft.properties,
      external_dependencies: invDraft.external_dependencies,
      scanned: invDraft.scanned,
    },
  };
  assert.equal(callCore('validate-contract', { expected_space: 'inventory', contract: invContract }).ok, true);

  // --- 3b. fm-model: partition-models + check-model + validate-contract(model/mapping) ---
  const partModels = callCore('partition-models', {
    properties: [{ id: 'p1', source_ids: ['e1', 'e2'], formalizable: true }],
    previous: [],
  });
  assert.equal(partModels.models.length, 1);

  const smtText = '(declare-const x Int)\n(assert (! (>= x 0) :named rule1))\n(check-sat)\n';
  const modelCheck = callCore('check-model', {
    model: {
      model_id: 'm1',
      state_machine: {
        states: ['idle', 'run'],
        events: ['start'],
        initial: 'idle',
        variables: [{ id: 'x' }],
        transitions: [{ id: 'tr1', from: 'idle', to: 'run', event: 'start', guard: '(>= x 0)', updates: [{ var: 'x', term: '(+ x 1)' }] }],
        forbidden: [{ from: 'run', event: 'start', source_ids: ['e2'] }],
      },
      properties: [{ id: 'm1.p1', query_ref: 'q/m1.p1.smt2', clauses: [{ name: 'rule1', role: 'rule' }] }],
    },
    smt_files: { 'q/m1.p1.smt2': smtText },
  });
  assert.equal(modelCheck.ok, true, JSON.stringify(modelCheck));

  // smt-lib と将来手法（tla+）の双方が ContractModel スキーマを通る
  for (const formalism of ['smt-lib', 'tla+']) {
    const modelContract = {
      meta: { schema_version: '1', contract_kind: 'model', run_id: 'run-fm5', input_digests: [], created_at: '2026-12-06T00:00:00Z' },
      payload: {
        model_id: 'm1',
        formalism,
        states: ['idle', 'run'],
        events: ['start'],
        transitions: [{ id: 'tr1', from: 'idle', to: 'run', event: 'start' }],
        queries: ['q/m1.p1.smt2'],
        properties: [{ id: 'm1.p1', query_ref: 'q/m1.p1.smt2', clauses: [{ name: 'rule1', role: 'rule' }] }],
      },
    };
    assert.equal(callCore('validate-contract', { expected_space: 'model', contract: modelContract }).ok, true);
  }

  const mappingContract = {
    meta: { schema_version: '1', contract_kind: 'mapping', run_id: 'run-fm5', input_digests: [], created_at: '2026-12-06T00:00:00Z' },
    payload: { rows: [{ row_id: 'r1', property_id: 'p1', relation: '形式化', model_element: 'm1.p1' }] },
  };
  assert.equal(callCore('validate-contract', { expected_space: 'mapping', contract: mappingContract }).ok, true);

  // --- 3c. fm-decompose: derive-graph + check-compose + validate-contract(partitions) ---
  const graphOut = callCore('derive-graph', {
    models: [{
      ref: 'out/models/m1.json',
      model: {
        model_id: 'm1',
        state_machine: {
          variables: [{ id: 'x' }, { id: 'y' }],
          transitions: [
            { id: 't1', guard: '(> x 0)', updates: [{ var: 'x', term: '(+ x 1)' }] },
            { id: 't2', guard: '(> x 5)', updates: [{ var: 'y', term: '(+ y 1)' }] },
          ],
        },
        properties: [{ id: 'm1.p1', query_ref: 'q/m1.p1.smt2', sanity: [] }],
      },
    }],
    smt_files: { 'q/m1.p1.smt2': smtText },
  });
  assert.equal(graphOut.candidates.length, 2);

  const partitionsPayload = {
    adopted: false,
    decisions: graphOut.candidates.map((c) => ({ candidate_id: c.id, adopted: false, reason: '単一モデルで検証可能' })),
    parts: [],
    boundaries: [],
    contracts: [],
    composition_conditions: [],
  };
  const composeCheck = callCore('check-compose', {
    partitions: partitionsPayload,
    candidates: graphOut.candidates.map((c) => ({ id: c.id })),
    graph: graphOut.graph,
    models: [{ id: 'm1', property_ids: ['m1.p1'] }],
    smt_files: {},
  });
  assert.equal(composeCheck.ok, true, JSON.stringify(composeCheck));

  const partitionsContract = {
    meta: { schema_version: '1', contract_kind: 'partitions', run_id: 'run-fm5', input_digests: [], created_at: '2026-12-06T00:00:00Z' },
    payload: {
      graph: graphOut.graph,
      candidates: graphOut.candidates,
      ...partitionsPayload,
    },
  };
  assert.equal(callCore('validate-contract', { expected_space: 'partitions', contract: partitionsContract }).ok, true);
});
