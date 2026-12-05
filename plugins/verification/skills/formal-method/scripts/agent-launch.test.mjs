// 担当の起動の経路（SKILL.md「担当の起動」、cli-contract.md の run_agents の行）を文書の字句で確かめる。
// 名前（verification:formal-method-agents）は install 済みの plugin の workflows/ にしか解決されないので、名前が見つからず何も
// 起動しなかったときに限り、同じ call で status.call.workflow_script を scriptPath にして 1 回起動する。それ以外の失敗では起動し直さない。
// 文言には縛らず、要る語が同じ行（文）に並ぶことを照らす。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SKILL = join(fileURLToPath(new URL('.', import.meta.url)), '..');
const SKILL_DOC = readFileSync(join(SKILL, 'SKILL.md'), 'utf8');
const CLI_CONTRACT = readFileSync(join(SKILL, 'references', 'cli-contract.md'), 'utf8');
const section = (doc, title) => doc.match(new RegExp(`^## ${title}\\s*$([\\s\\S]*?)(?=^## )`, 'm'))?.[1] ?? null;
const LAUNCH = section(SKILL_DOC, '担当の起動');
const NOT_FOUND = /見つから|not found/;
const SCRIPT = /scriptPath|workflow_script/;

test('SKILL.md 担当の起動: 名前の Workflow の起動を持つ', () => {
  assert.ok(LAUNCH, 'SKILL.md に「## 担当の起動」が無い');
  assert.match(LAUNCH, /Workflow\(\{\s*name:\s*"verification:formal-method-agents"/);
});

test('SKILL.md 担当の起動: scriptPath の起動は status.call.workflow_script を引用符の無い placeholder で指す', () => {
  // 引用符の付いた literal path を書くと、公開の操作の走査（tests/workflow-callers.test.mjs）に callsite として拾われる
  assert.match(LAUNCH, /scriptPath\s*:\s*(?!['"`])[^,\n}]*workflow_script/, '担当の起動に scriptPath: <status.call.workflow_script> の形の起動が無い');
});

test('SKILL.md 担当の起動: 名前が見つからず何も起動しなかったときに限り、scriptPath で 1 回起動する', () => {
  const lines = LAUNCH.split('\n').filter((l) => NOT_FOUND.test(l) && SCRIPT.test(l));
  assert.ok(lines.length > 0, '名前が見つからないときに scriptPath（workflow_script）を使う、を述べる行が無い');
  assert.ok(lines.some((l) => /限り|だけ/.test(l) && /1 回/.test(l)), `名前が見つからないときに限り 1 回、を述べていない: ${lines.join(' / ')}`);
});

test('SKILL.md: Workflow の callsite に引用符付きの literal の scriptPath を持たない（tests/workflow-callers.test.mjs の正規表現に拾われない）', () => {
  const callsites = [...SKILL_DOC.matchAll(/Workflow\s*\(\s*\{[\s\S]*?scriptPath\s*:\s*['"]([^'"]+)['"][\s\S]*?\}\s*\)/g)];
  assert.deepEqual(callsites.map((m) => m[1]), []);
});

test('cli-contract.md run_agents: 名前が見つからないときに限り workflow_script を scriptPath に使う', () => {
  const line = CLI_CONTRACT.split('\n').find((l) => l.startsWith('- `action: "run_agents"`'));
  assert.ok(line, 'cli-contract.md に run_agents の行が無い');
  assert.match(line, /workflow_script/, line);
  assert.match(line, NOT_FOUND, `名前が見つからないときの扱いを述べていない: ${line}`);
  assert.match(line, /限り|だけ/, `workflow_script を使うのは名前が見つからないときに限る、を述べていない: ${line}`);
  assert.doesNotMatch(line, /`workflow_script`\s*の値を使わない/, `workflow_script を一律に禁じたまま: ${line}`);
});
