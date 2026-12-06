// formal-method-core（Rust 実行体）の共通呼び出しヘルパ（tests/ 配下の複数テストで共有）。
import { execFileSync } from 'node:child_process';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
export const VERIFICATION_ROOT = path.join(ROOT, 'plugins', 'verification');
export const CORE_BIN = process.env.FORMAL_METHOD_CORE_BIN
  || path.join(VERIFICATION_ROOT, 'crates', 'formal-method-core', 'target', 'release', 'formal-method-core');

export function callCore(subcommand, input) {
  const stdout = execFileSync(CORE_BIN, [subcommand], {
    input: JSON.stringify(input),
    encoding: 'utf8',
    timeout: 15_000,
  });
  return JSON.parse(stdout);
}
