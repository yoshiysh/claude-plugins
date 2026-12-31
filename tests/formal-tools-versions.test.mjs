// 検証器の版の正本（plugins/loom/containers/tools.json）の形と、リポジトリ自身の形式モデルの検査がローカルの道具を使わないこと、
// CI が流す検査が Makefile の target と合うことを照らす。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const text = (rel) => readFileSync(path.join(ROOT, rel), 'utf8');
const tools = JSON.parse(text('plugins/loom/containers/tools.json'));
const ci = text('.github/workflows/verification.yml');
const HEX64 = /^[0-9a-f]{64}$/;

test('z3・tlc・alloy・clingo・isabelle・verus・lemmascript の配布物は、両方の arch に、版を含む URL と sha256 を持つ', () => {
  for (const tool of ['z3', 'tlc', 'alloy', 'clingo', 'isabelle', 'verus', 'lemmascript']) {
    const { version, archives } = tools[tool];
    assert.deepEqual(Object.keys(archives).sort(), ['amd64', 'arm64'], tool);
    for (const { url, sha256 } of Object.values(archives)) {
      assert.ok(url.startsWith('https://') && url.includes(version), `${tool}: ${url} が版 ${version} を含まない`);
      assert.match(sha256, HEX64, tool);
    }
    // jar・ソース・npm の配布物は arch に依らず、ほかは arch ごとに違う
    assert.equal(archives.amd64.sha256 === archives.arm64.sha256, ['tlc', 'alloy', 'clingo', 'lemmascript'].includes(tool), tool);
  }
});

test('goal の引用の検証器を作る Lean の版（lean-toolchain）は、image の正本（tools.json）にあり、両方の arch の配布物を持つ', () => {
  const read = (rel) => readFileSync(path.join(ROOT, 'plugins/loom', rel), 'utf8');
  const [, version] = /^leanprover\/lean4:v(\S+)\n$/.exec(read('lean/lean-toolchain'));
  const { lean } = tools;
  assert.ok(lean?.[version], `tools.json の lean に ${version} が無い`);
  for (const [listed, { archives }] of Object.entries(lean)) {
    assert.deepEqual(Object.keys(archives).sort(), ['amd64', 'arm64'], listed);
    for (const { url, sha256 } of Object.values(archives)) {
      assert.ok(url.includes(`/v${listed}/lean-${listed}-linux`), `${listed}: ${url}`);
      assert.match(sha256, HEX64);
    }
    assert.notEqual(archives.amd64.sha256, archives.arm64.sha256);
  }
});

test('lemmascript の image は、Lean の両方の arch の配布物と、Lean のライブラリの commit を固定する', () => {
  const { lean, library } = tools.lemmascript;
  assert.deepEqual(Object.keys(lean.archives).sort(), ['amd64', 'arm64']);
  for (const { url, sha256 } of Object.values(lean.archives)) {
    assert.ok(url.startsWith('https://') && url.includes(lean.version), `${url} が版 ${lean.version} を含まない`);
    assert.match(sha256, HEX64);
  }
  assert.notEqual(lean.archives.amd64.sha256, lean.archives.arm64.sha256);
  assert.deepEqual(Object.keys(library).sort(), ['lemmascript', 'velvet']);
  for (const [name, source] of Object.entries(library)) {
    // 取得元の URL は Dockerfile だけが持つ
    assert.deepEqual(Object.keys(source), ['commit'], name);
    assert.match(source.commit, /^[0-9a-f]{40}$/, name);
  }
});

test('実物の検証器のテストは、全て CI が流し、集約の job が合格を待つ', () => {
  const [, targets] = /^(test-z3 .+): test-%:/m.exec(text('Makefile'));
  const run = [...ci.matchAll(/^\s+time make ((?:test-\S+ ?)+)$/gm)].flatMap(([, names]) => names.split(' '));
  assert.deepEqual(run.sort(), [...targets.split(' '), 'test-lean'].sort());
  const aggregate = ci.slice(ci.indexOf('\n  verification:\n'));
  const [, needs] = /needs: \[(.+)\]/.exec(aggregate);
  for (const job of needs.split(', ')) {
    const [, result] = new RegExp(`(\\w+): \\$\\{\\{ needs\\.${job}\\.result \\}\\}`).exec(aggregate);
    assert.ok(aggregate.includes(`[ "$${result}" != "success" ]`), job);
  }
  assert.ok(needs.includes('verify-lemmascript'));
});

test('形式モデルの検査と CI は、ローカルの検証器を指さない', () => {
  const local = /versions\.mk|setup-(formal|isabelle|java)|tools\/formal|releases\/download|environ.*"Z3"/;
  const files = readdirSync(path.join(ROOT, 'tests/formal'), { recursive: true })
    .filter((rel) => /\.(sh|py|md)$/.test(rel) && !/(^|\/)(out|states)\//.test(rel))
    .map((rel) => path.join('tests/formal', rel));
  assert.ok(files.length > 20, files.join('\n'));
  for (const rel of [...files, '.github/workflows/verification.yml', '.github/workflows/isabelle.yml']) {
    assert.equal(local.exec(text(rel))?.[0], undefined, rel);
  }
  // TLC を起動する行は image の java と jar を使う。tlc_cases.sh だけは、テストが偽の java を渡せるように check.sh から受け取る
  assert.match(text('tests/formal/bp-prd/check.sh'), /in-image\.sh" tlc JAVA=\/opt\/java\/bin\/java TLA2TOOLS=\/opt\/tla\/tla2tools\.jar /);
  const launches = files.filter((rel) => rel.endsWith('.sh') && !rel.endsWith('bp-prd/tlc_cases.sh'))
    .flatMap((rel) => text(rel).split('\n').filter((line) => line.includes('tlc2.TLC')).map((line) => [rel, line]));
  assert.ok(launches.length > 10, String(launches.length));
  for (const [rel, line] of launches) assert.match(line, /\/opt\/java\/bin\/java .*-cp \/opt\/tla\/tla2tools\.jar tlc2\.TLC/, rel);
});

test('CI が流す形式モデルの検査は、make check の検査に bp-prd と method-z3 を足したもの', () => {
  const listed = /^\s+all=\(([^)]+)\)$/m.exec(ci);
  assert.ok(listed, 'formal-scope の一覧が読めない');
  const checks = /^FORMAL_CHECKS := (.+)$/m.exec(text('Makefile'))[1].split(' ');
  assert.deepEqual(listed[1].split(' ').sort(), [...checks, 'bp-prd', 'method-z3'].sort());
});
