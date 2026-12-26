// 偽のコンテナ実行環境（crate の tests/common/fake-runtime.pl）を node のテストから使う入口。偽物の本体は crate の 1 つだけを持つ。
import { chmodSync, copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { PLUGIN_ROOT, callCore } from './verification-core.mjs';

const FAKE = path.join(PLUGIN_ROOT, 'crates', 'formal-method-core', 'tests', 'common', 'fake-runtime.pl');

// `<dir>/runtime` に偽の Docker を置き、callCore に渡す env を返す。tools は道具の名前と、その本文（sh）。
// 残ったコンテナを片付けないので、すぐに答える道具だけを渡す。
export function fakeContainer(dir, tools) {
  const root = path.join(dir, 'runtime');
  for (const d of ['bin', 'conf', 'image', 'state/containers']) mkdirSync(path.join(root, d), { recursive: true });
  const exe = path.join(root, 'bin', 'docker');
  copyFileSync(FAKE, exe);
  chmodSync(exe, 0o755);
  for (const [tool, body] of Object.entries(tools)) {
    const file = path.join(root, 'image', tool);
    writeFileSync(file, `#!/bin/sh\n${body}\n`);
    chmodSync(file, 0o755);
  }
  const { z3, tlc } = JSON.parse(readFileSync(path.join(PLUGIN_ROOT, 'containers', 'tools.json'), 'utf8'));
  writeFileSync(path.join(root, 'conf', 'versions'), `z3 ${z3.version}\ntlc ${tlc.version}\n`);
  return { LOOM_CONTAINER_RUNTIME: exe };
}

// 今の image で起動した検査の記録の `container`。指紋は core が計算したものを使う。
export function containerRecord(adapter, env) {
  const { image, fingerprint } = callCore('prepare-image', { adapter }, env);
  return { runtime: 'docker', image, fingerprint, digest: `sha256:${'d'.repeat(64)}`, startup_ms: 1, leftover: null, failure: null };
}
