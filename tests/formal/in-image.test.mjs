// 起動口が中断されたとき、コンテナを止めてから終わること。偽の prepare-image と偽の docker で流す。
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const script = path.join(path.dirname(fileURLToPath(import.meta.url)), 'in-image.sh');

// run は名前と pid を残して待ち、kill は 1 回目に失敗し（コンテナの起動の途中）、2 回目で run を終わらせる
const DOCKER = `#!/bin/sh
dir=$(dirname "$0")
case $1 in
  run)
    while [ "$1" != --name ]; do shift; done
    echo "$$" > "$dir/pid"; echo "$2" > "$dir/name.tmp"; mv "$dir/name.tmp" "$dir/name"
    while [ -d "$dir" ] && [ ! -f "$dir/stopped" ]; do sleep 0.05; done
    exit 137 ;;
  kill)
    echo "$2" >> "$dir/kills"
    [ "$(wc -l < "$dir/kills")" -ge 2 ] || exit 1
    : > "$dir/stopped" ;;
esac
`;

for (const [signal, code] of [['SIGHUP', 129], ['SIGINT', 130], ['SIGTERM', 143]]) {
  test(`${signal} を受けると、kill が効くまで繰り返してコンテナを止め、${code} で終わる`, { timeout: 30_000 }, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'in-image-test-'));
    const file = (name) => path.join(dir, name);
    const read = (name) => fs.readFileSync(file(name), 'utf8').trim();
    fs.writeFileSync(file('docker'), DOCKER, { mode: 0o755 });
    fs.writeFileSync(file('core'), `#!/bin/sh\necho '{"image": "fake:1", "runtime": "${file('docker')}"}'\n`, { mode: 0o755 });
    const child = spawn(script, ['z3', 'true'], { env: { ...process.env, FORMAL_METHOD_CORE_BIN: file('core') }, stdio: 'ignore' });
    const exited = once(child, 'exit');
    t.after(() => {
      child.kill('SIGKILL');
      fs.rmSync(dir, { recursive: true, force: true }); // 途中で落ちて残った偽の run も、これで終わる
    });
    while (!fs.existsSync(file('name'))) await sleep(20);
    child.kill(signal);
    assert.deepEqual(await exited, [code, null]);
    const name = read('name');
    assert.match(name, /^loom-formal-z3-/);
    assert.deepEqual(read('kills').split('\n'), [name, name]);
    assert.throws(() => process.kill(Number(read('pid')), 0), { code: 'ESRCH' });
  });
}
