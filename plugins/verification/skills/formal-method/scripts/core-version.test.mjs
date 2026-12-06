// 実行体の版の検査（#264 SP-264-002）と、実行体の呼び出しの口 callCore（SP-264-004）を確かめる。
// start は保存先の確認と run の領域を作るより前に、実行体を --version で起動する。合わなければ run を始めず、
// 受付の停止（code 起動の失敗、detail に理由と install のコマンド）を action: terminal で返す。
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cli, cliEnv, expectOk, makeWorkspace, removeTree, RUNS } from './test-fixtures/cli-runner.mjs';

const SCRIPTS = fileURLToPath(new URL('.', import.meta.url));
const SCHEMA = JSON.parse(readFileSync(join(SCRIPTS, '..', 'references', 'core.schema.json'), 'utf8'));
const X = SCHEMA['x-core'];
// install のコマンドは、このスキルと同じ plugin の写しにある crate を path で入れる形（タグを公開しない）。
// crate の path は SKILL_DIR の realpath から ../../crates/formal-method-core。期待値はテストの側で組み、installCommand() の値を写さない
const SKILL_REAL = realpathSync(join(SCRIPTS, '..'));
const CRATE = resolve(SKILL_REAL, '..', '..', 'crates', 'formal-method-core');
const INSTALL_PATH_RE = /cargo install --locked --path '([^']+)'/;
// 文の中の install のコマンドから crate の path を取り出し、正規化した絶対パスで返す（無ければ null）
const installPathIn = (text) => { const m = String(text).match(INSTALL_PATH_RE); return m ? resolve(m[1]) : null; };
const crateVersion = () => readFileSync(join(CRATE, 'Cargo.toml'), 'utf8').split(/^\[/m).find((s) => s.startsWith('package]'))?.match(/^version\s*=\s*"([^"]+)"/m)?.[1];

test('SP-264-002: x-core は実行体の名前・版・時間の上限を持ち、タグの組み立てに使っていた repository・tag_prefix を持たない', () => {
  assert.equal(X.binary, 'formal-method-core');
  assert.equal(X.version_timeout_ms, 5000);
  assert.equal(X.call_timeout_ms, 60000);
  assert.match(X.version, /^\d+\.\d+\.\d+$/);
  assert.equal('repository' in X, false, 'x-core.repository は使い手が無いので持たない');
  assert.equal('tag_prefix' in X, false, 'x-core.tag_prefix は使い手が無いので持たない');
});

test('SP-264-002: SKILL_DIR の realpath から ../../crates/formal-method-core に crate があり、その package.version は x-core.version と等しい', () => {
  assert.ok(existsSync(join(CRATE, 'Cargo.toml')), `${CRATE}/Cargo.toml が無い`);
  assert.ok(existsSync(join(CRATE, 'Cargo.lock')), `${CRATE}/Cargo.lock が無い（--locked が効かない）`);
  assert.equal(crateVersion(), X.version);
});

test('SP-264-002: installCommand() は cargo install --locked --path \'<crate の絶対パス>\' で、--git・--tag を含まない', async () => {
  const { installCommand } = await import('./lib/core.mjs');
  const cmd = installCommand();
  assert.match(cmd, /^cargo install --locked --path '[^']+'$/, cmd);
  const p = cmd.match(INSTALL_PATH_RE)[1];
  assert.ok(isAbsolute(p), `path は絶対パス: ${p}`);
  assert.equal(resolve(p), CRATE, 'path は SKILL_DIR の realpath から ../../crates/formal-method-core');
  assert.ok(existsSync(join(p, 'Cargo.toml')), `path に Cargo.toml が無い: ${p}`);
  assert.ok(!/--git\b|--tag\b/.test(cmd), `--git・--tag を含まない: ${cmd}`);
});

test('SP-264-004: 実行体の呼び出しは scripts/lib/core.mjs の callCore にまとめる', () => {
  // core-wiring.test.mjs の U2 の検査は core.mjs が在るときだけ当たる。ここで在ることを確かめ、その条件で検査が外れたままにしない
  assert.ok(existsSync(join(SCRIPTS, 'lib', 'core.mjs')), 'scripts/lib/core.mjs が無い');
});

function workspace() {
  const ws = makeWorkspace();
  mkdirSync(join(ws, 'target'));
  writeFileSync(join(ws, 'target', 'spec.md'), '# 対象\nR1: x は常に 0 以上である。\n');
  return ws;
}
const request = () => ({ targets: [{ id: 'T1', location: 'target' }], goals: [{ id: 'G1', text: 'R1 が成り立つ' }] });

// 偽の実行体（sh の script）。body は --version の起動の振る舞い
function fakeCore(dir, body) {
  mkdirSync(dir, { recursive: true });
  const p = join(dir, 'formal-method-core');
  writeFileSync(p, `#!/bin/sh\n${body}\n`);
  chmodSync(p, 0o755);
  return p;
}
// runs/index/ は run-daemon が作る run の索引（scripts/lib/daemon.mjs、cli-contract.md / architecture.md の PR-034）で、run の領域ではない
const RUN_INDEX = 'index';
const runDirs = (ws) => (existsSync(join(ws, RUNS)) ? readdirSync(join(ws, RUNS)).filter((e) => !e.startsWith('.') && e !== RUN_INDEX) : []);
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

function assertVersionStop(status, ws) {
  assert.equal(status.action, 'terminal', JSON.stringify(status).slice(0, 500));
  assert.equal(status.run_dir, null);
  assert.equal(status.daemon, null, 'run-daemon を起動しない');
  const r = status.result;
  assert.equal(r.status, '停止');
  assert.equal(r.stop_report.reasons[0].code, '起動の失敗', JSON.stringify(r.stop_report.reasons));
  const detail = r.stop_report.reasons[0].detail;
  assert.equal(installPathIn(detail), CRATE, `detail に crate の絶対パスを path にした install のコマンド: ${detail}`);
  assert.ok(!/--git\b|--tag\b/.test(detail), `detail の install のコマンドは --git・--tag を含まない: ${detail}`);
  assert.deepEqual(runDirs(ws), [], '.formal-method/runs/ に run の領域ができない');
}

const CASES = [
  ['実行体が無い（FORMAL_METHOD_CORE_BIN の path が無い）', (dir) => join(dir, 'missing', 'formal-method-core')],
  ['版が違う', (dir) => fakeCore(dir, `echo 'formal-method-core 0.0.0-other'`)],
  ['0 でない終了コード', (dir) => fakeCore(dir, `echo 'formal-method-core ${X.version}'\nexit 1`)],
];
for (const [name, make] of CASES) {
  test(`SP-264-002 SP-FORMALMETHOD-015 AC-23: ${name} なら run を始めず 起動の失敗 の停止を返す`, async (t) => {
    const ws = workspace();
    t.after(() => removeTree(ws));
    const bin = make(join(ws, '..', `${ws.split('/').pop()}-core`));
    t.after(() => removeTree(join(ws, '..', `${ws.split('/').pop()}-core`)));
    const env = cliEnv({ extra: { FORMAL_METHOD_CORE_BIN: bin } });
    const r = await cli('start', { request: request() }, { cwd: ws, env });
    assertVersionStop(expectOk(r, 'start').status, ws);
  });
}

test('SP-264-002 SP-FORMALMETHOD-015 AC-23: --version が上限（version_timeout_ms）までに終わらなければ、子を止めてから 起動の失敗 の停止を返す', async (t) => {
  const ws = workspace();
  const dir = join(ws, '..', `${ws.split('/').pop()}-core`);
  t.after(() => { removeTree(ws); removeTree(dir); });
  const pidFile = join(dir, 'pid');
  const bin = fakeCore(dir, `echo $$ > '${pidFile}'\nexec sleep 60`);
  const env = cliEnv({ extra: { FORMAL_METHOD_CORE_BIN: bin } });
  const t0 = Date.now();
  const r = await cli('start', { request: request() }, { cwd: ws, env });
  const took = Date.now() - t0;
  assertVersionStop(expectOk(r, 'start').status, ws);
  assert.ok(took >= X.version_timeout_ms - 500, `上限まで待つ（${took}ms）`);
  assert.ok(took < X.version_timeout_ms + 20000, `上限を大きく超えて待たない（${took}ms）`);
  const pid = Number(readFileSync(pidFile, 'utf8').trim());
  assert.equal(alive(pid), false, '時間切れの子が残っていない');
});

test('SP-264-002: 版の合う実行体なら従来どおり run が始まる', async (t) => {
  const ws = workspace();
  const dir = join(ws, '..', `${ws.split('/').pop()}-core`);
  t.after(() => { removeTree(ws); removeTree(dir); });
  const bin = fakeCore(dir, `echo 'formal-method-core ${X.version}'`);
  const env = cliEnv({ extra: { FORMAL_METHOD_CORE_BIN: bin } });
  const r = await cli('start', { request: request() }, { cwd: ws, env });
  const status = expectOk(r, 'start').status;
  t.after(() => { if (status.daemon?.pid) { try { process.kill(status.daemon.pid, 'SIGKILL'); } catch { /* 既に終わった */ } } });
  assert.notEqual(status.run_dir, null, JSON.stringify(status).slice(0, 500));
  assert.equal(runDirs(ws).length, 1, 'run の領域ができる');
});

// ---- callCore（SP-264-004） ----
async function withBin(t, body) {
  const dir = makeWorkspace('fm-core-bin-');
  t.after(() => removeTree(dir));
  const prev = process.env.FORMAL_METHOD_CORE_BIN;
  process.env.FORMAL_METHOD_CORE_BIN = fakeCore(dir, body);
  t.after(() => { if (prev === undefined) delete process.env.FORMAL_METHOD_CORE_BIN; else process.env.FORMAL_METHOD_CORE_BIN = prev; });
  return import('./lib/core.mjs');
}

test('SP-264-004: callCore は入力の JSON を標準入力に書き、標準出力の 1 行を JSON として読む', async (t) => {
  // 標準入力をそのまま {"sub": <引数>, "input": <入力>} に包んで返す偽の実行体
  const { callCore } = await withBin(t, `printf '{"sub":"%s","input":' "$1"; cat; printf '}\\n'`);
  assert.deepEqual(callCore('review-tally', { findings: [], items: [] }), { sub: 'review-tally', input: { findings: [], items: [] } });
});

test('SP-264-004: callCore は 0 でない終了コードで CoreError（subcommand・exit_code・stderr の先頭 4096 バイト）を投げる', async (t) => {
  const { callCore, CoreError } = await withBin(t, `cat > /dev/null; head -c 10000 /dev/zero | tr '\\0' 'e' >&2; exit 2`);
  assert.throws(() => callCore('mapping-rows', {}), (e) => {
    assert.ok(e instanceof CoreError, String(e));
    assert.equal(e.subcommand, 'mapping-rows');
    assert.equal(e.exit_code, 2);
    assert.equal(Buffer.byteLength(e.stderr), 4096);
    return true;
  });
});

test('SP-264-004: callCore は出力が JSON でなければ CoreError を投げる', async (t) => {
  const { callCore, CoreError } = await withBin(t, `cat > /dev/null; echo 'not json'`);
  assert.throws(() => callCore('review-tally', {}), (e) => e instanceof CoreError && e.subcommand === 'review-tally');
});
