// formal-method-core（Rust 実行体）の共通呼び出しヘルパ（tests/ 配下の複数テストで共有）。
import { execFileSync } from 'node:child_process';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
export const PLUGIN_ROOT = path.join(ROOT, 'plugins', 'loom');
export const CORE_BIN = process.env.FORMAL_METHOD_CORE_BIN
  || path.join(PLUGIN_ROOT, 'crates', 'formal-method-core', 'target', 'release', 'formal-method-core');

// 本物の formal-method-core と z3 の image を使うテストの入口。`make test-z3` が立てる LOOM_REQUIRE_CONTAINER=1 のときだけ流し、
// 指定が無ければ skip して true を返す。指定があるのに core か image が無ければ、飛ばさずに失敗する。
export function skipUnlessTools(t) {
  if (process.env.LOOM_REQUIRE_CONTAINER !== '1') { t.skip('LOOM_REQUIRE_CONTAINER=1 のときだけ流す'); return true; }
  const [z3] = callCore('probe-tools', { adapters: ['z3'] }).tools;
  if (!z3.available) throw new Error(`z3 の image を使えない: ${JSON.stringify(z3.unavailable_reason)}`);
  return false;
}

// env は、今の環境変数に足すもの。
export function callCore(subcommand, input, env = {}) {
  const stdout = execFileSync(CORE_BIN, [subcommand], {
    input: JSON.stringify(input),
    encoding: 'utf8',
    env: { ...process.env, ...env },
    timeout: 60_000,
  });
  return JSON.parse(stdout);
}
