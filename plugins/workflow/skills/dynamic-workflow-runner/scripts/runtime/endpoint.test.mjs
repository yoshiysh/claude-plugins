// 推論先の指定を、SDK 同梱の実物の CLI と 127.0.0.1 の偽の Responses サーバーで確かめる。
import test, { after, describe } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { access, appendFile, chmod, copyFile, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { mkdtempSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { inspect } from 'node:util';
import { Codex } from '@openai/codex-sdk';
import { createWorkflow, executeWorkflow } from './adapter.mjs';
import { codexBackend } from './codex.mjs';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'workflow-endpoint-')));
const home = join(root, 'home');
mkdirSync(home);

// JSON・URL で形が変わる文字の間に 8 字以上の英数字を置き、形が変わっても断片を見つけられるようにする。
const secret = 'Wq7Zx9KdPa"Rt5Yb8NcEu\\Hm3Vg6LpTk/Js2Df4QaXw+410=';
const keyName = 'WORKFLOW_TEST_CREDENTIAL';
const marker = 'rejected-input-410';
const malformedKeys = { '末尾の改行': `${marker}\n`, '途中の改行': `${marker}\nx`, '先頭の空白': ` ${marker}`,
  '途中の空白': `${marker} x`, '空白だけ': ' ', 'タブ': `${marker}\tx`, '制御文字': `${marker}\x7f`, 'ASCII の外': `${marker}鍵` };
const malformedName = name => `WORKFLOW_TEST_MALFORMED_${Object.keys(malformedKeys).indexOf(name)}`;
const jwtPart = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const jwt = `${jwtPart({ alg: 'none' })}.${jwtPart({ email: 'a@example.test', exp: 4102444800,
  'https://api.openai.com/auth': { chatgpt_plan_type: 'plus', chatgpt_account_id: 'fake-account', chatgpt_user_id: 'fake-user' } })}.x`;
writeFileSync(join(home, 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt', OPENAI_API_KEY: null,
  tokens: { id_token: jwt, access_token: jwt, refresh_token: 'fake-refresh', account_id: 'fake-account' },
  last_refresh: new Date().toISOString() }));
writeFileSync(join(home, 'config.toml'),
  'model_provider = "openai"\n\n[shell_environment_policy]\nexclude = ["WORKFLOW_TEST_HIDDEN*"]\n');

// 外向きの通信は全てここで拒否し、宛先を残す。
const outbound = [];
const proxy = http.createServer((request, response) => {
  outbound.push(request.url);
  response.writeHead(403).end();
});
proxy.on('connect', (request, socket) => {
  outbound.push(request.url);
  socket.on('error', () => {});
  socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
});
await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));

// codexBackend は env を渡さず process.env を CLI へ引き継ぐ。node:test はファイルごとに process を分けるので戻さない。
for (const name of Object.keys(process.env))
  if (/^(CODEX_|OPENAI_|WORKFLOW_TEST_|ZDOTDIR$|BASH_ENV$|ENV$)/.test(name) || /_proxy$/i.test(name)) delete process.env[name];
Object.assign(process.env, {
  HOME: home, CODEX_HOME: home,
  OPENAI_API_KEY: 'fake-openai-key', CODEX_API_KEY: 'fake-codex-key',
  [keyName]: secret, WORKFLOW_TEST_OTHER_CREDENTIAL: 'fake-endpoint-other-410', WORKFLOW_TEST_EMPTY: '',
  ...Object.fromEntries(Object.entries(malformedKeys).map(([name, value]) => [malformedName(name), value])),
  WORKFLOW_TEST_HIDDEN: 'hidden-by-user', WORKFLOW_TEST_VISIBLE: 'visible-to-worker',
});
for (const name of ['HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY'])
  process.env[name] = process.env[name.toLowerCase()] = `http://127.0.0.1:${proxy.address().port}`;
process.env.NO_PROXY = process.env.no_proxy = '127.0.0.1';

after(async () => {
  proxy.closeAllConnections();
  await new Promise(resolve => proxy.close(resolve));
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

// 実物の CLI を動かす run の期限。CPU が混んでいても、期限切れを別の失敗と取り違えない長さにする。
const patient = { timeoutMs: 300000 };

// respond は受けた本文から { status, error }（JSON の本文）・{ status, text }・{ message }・{ command }・
// { reset: true }（応答せず切断）・null（応答しない）を返す。
async function inferenceServer(t, respond) {
  const requests = [];
  const server = http.createServer(async (request, response) => {
    let text = '';
    for await (const chunk of request) text += chunk;
    let body = {};
    try { body = JSON.parse(text); } catch { /* 推論以外の要求も記録に残す */ }
    requests.push({ method: request.method, url: request.url, headers: request.headers, body });
    const reply = respond(body, request);
    if (reply === null) return;
    if (reply.reset) { request.socket.destroy(); return; }
    if (reply.status) {
      response.writeHead(reply.status, { 'content-type': reply.text === undefined ? 'application/json' : 'text/plain' });
      response.end(reply.text ?? JSON.stringify({ error: { message: reply.error } }));
      return;
    }
    const item = reply.message !== undefined
      ? { type: 'message', role: 'assistant', id: 'm1', content: [{ type: 'output_text', text: reply.message }] }
      : { type: 'function_call', id: 'f1', call_id: 'c1', ...shellCall(body, reply.command) };
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const [type, data] of [['response.created', { response: { id: 'r1' } }],
      ['response.output_item.done', { output_index: 0, item }],
      ['response.completed', { response: { id: 'r1', usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2,
        input_tokens_details: null, output_tokens_details: null } } }]])
      response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    response.end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  return { requests, origin, baseUrl: `${origin}/v1` };
}
function shellCall(body, command) {
  const { name } = body.tools.find(tool => ['exec_command', 'shell_command', 'shell'].includes(tool.name));
  return { name, arguments: JSON.stringify(name === 'exec_command' ? { cmd: command } : { command }) };
}
const envelope = value => JSON.stringify({ json: JSON.stringify(value) });
const toolOutputs = body => (body.input ?? []).filter(item => /call_output$/.test(item.type));
// CASE:<名前> を prompt に置き、サーバーの側でどの agent の要求かを見分ける。
const caseOf = body => /CASE:([a-z]+)/.exec(JSON.stringify(body.input))?.[1];

const openaiTargets = () => outbound.filter(target => /(^|[/.])(api|auth)\.openai\.com/.test(target));

async function fixture(body) {
  const dir = await mkdtemp(join(root, 'case-')), cwd = join(dir, 'project'), scriptPath = join(dir, 'flow.js');
  await mkdir(cwd);
  await writeFile(scriptPath, `export const meta={name:'endpoint',description:'test'};\n${body}`);
  return { dir, cwd, runDir: join(dir, 'run'), request: { scriptPath, args: {} } };
}
const readEvents = async runDir => (await readFile(join(runDir, 'events.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
const readRequest = async runDir => JSON.parse(await readFile(join(runDir, 'request.json'), 'utf8'));
const assertMissing = path => assert.rejects(access(path), { code: 'ENOENT' });
const fragments = Array.from({ length: secret.length - 7 }, (_, i) => secret.slice(i, i + 8));
async function assertNoSecret(directory) {
  const files = (await readdir(directory, { recursive: true, withFileTypes: true })).filter(entry => entry.isFile());
  assert.ok(files.length > 0);
  for (const file of files) {
    const text = await readFile(join(file.parentPath, file.name), 'utf8');
    assert.deepEqual(fragments.filter(fragment => text.includes(fragment)), [], `${file.name} に鍵の断片がある`);
  }
}
const outcomeOf = (journal, name, type, inner) => {
  const { id } = journal.find(event => event.type === 'agent.started' && event.options.label === name);
  return journal.find(event => event.type === type && event.id === id && event.event?.type === inner);
};
function runCli(f, name, value, env = process.env) {
  const requestPath = join(f.dir, `${name}.json`);
  writeFileSync(requestPath, JSON.stringify({ scriptPath: f.request.scriptPath, cwd: f.cwd, runDir: join(f.dir, name),
    model: 'local-model', limits: patient, ...value }));
  return new Promise(resolve => execFile(process.execPath, [fileURLToPath(new URL('./cli.mjs', import.meta.url)),
    requestPath, '--live', '--trusted-source'], { env }, (error, stdout, stderr) => resolve({ code: error?.code ?? 0, stdout, stderr })));
}
// 未知の項目としての拒否と、値を検証した上での拒否を取り違えない。
function assertExplained(error, pattern, ...inputs) {
  assert.match(error.message, pattern);
  assert.doesNotMatch(error.message, /unsupported (adapter host|CLI request|Codex backend) field: (endpoint|backend)\b/);
  for (const input of inputs) assert.ok(!error.message.includes(input), `拒否の文面に入力値がある: ${error.message}`);
  return true;
}

// endpoint の実装を通さず、この OS で CLI の sandbox がコマンドを動かせるかだけを見る。動けば null を返す。
async function sandboxUnavailable(t, cwd) {
  const server = await inferenceServer(t, body => toolOutputs(body).length
    ? { message: 'done' } : { command: 'echo sandbox-$((40+2))' });
  const emptyHome = join(root, 'probe-home');
  await mkdir(emptyHome);
  const { PATH, HTTPS_PROXY, HTTP_PROXY, NO_PROXY } = process.env;
  const thread = new Codex({ env: { PATH, HTTPS_PROXY, HTTP_PROXY, NO_PROXY, HOME: emptyHome, CODEX_HOME: emptyHome },
    config: { model_provider: 'probe', model_providers: { probe: { name: 'probe', base_url: server.baseUrl, wire_api: 'responses',
      requires_openai_auth: false, supports_websockets: false, request_max_retries: 0, stream_max_retries: 0 } } } })
    .startThread({ workingDirectory: cwd, skipGitRepoCheck: true, sandboxMode: 'read-only', approvalPolicy: 'never',
      webSearchMode: 'disabled', model: 'probe' });
  await thread.run('probe', { signal: AbortSignal.timeout(patient.timeoutMs) });
  const output = JSON.stringify(server.requests.flatMap(({ body }) => toolOutputs(body)));
  return output.includes('sandbox-42') ? null : `CLI の sandbox がコマンドを実行できない: ${output.slice(0, 300)}`;
}

describe('実物の CLI', { concurrency: 4 }, () => {
  test('鍵を使う endpoint だけへ推論を送り、結果と接続先を残し、失敗は固定文と状態番号だけを残す', async t => {
    const schema = { type: 'object', properties: { answer: { type: 'number' } }, required: ['answer'], additionalProperties: false };
    const echoed = 'server-text', long = 'x'.repeat(985);
    const replies = {
      good: { message: envelope({ answer: 42 }) },
      invalid: { message: envelope({ answer: 'not a number' }) },
      shape: { message: '{"unexpected":1}' },
      // 接続先が鍵を写す。CLI は JSON の message を取り出し、長い本文は途中で切り、500 の本文は捨てる。
      plain: { status: 401, error: `${echoed} ${secret}` },
      truncated: { status: 401, text: long + secret },
      escaped: { status: 401, text: JSON.stringify({ detail: `${echoed} ${secret}` }).replaceAll('/', '\\/') },
      encoded: { status: 401, error: `${echoed} ${encodeURIComponent(secret)}` },
      broken: { status: 500, error: `${echoed} ${secret}` },
      malformed: { status: 400, error: `${echoed} ${secret}` },
      answer: { message: secret },
      nested: { message: JSON.stringify({ json: secret }) },
    };
    const names = Object.keys(replies);
    const server = await inferenceServer(t, body => replies[caseOf(body)]);
    const f = await fixture(`const schema=${JSON.stringify(schema)}, names=${JSON.stringify(names)};
      const all=await Promise.all(names.map(name=>agent('CASE:'+name, {label:name, model:name==='invalid'?'opus':'sonnet', schema})));
      return {...Object.fromEntries(names.map((name,i)=>[name,all[i]])), sum: all[0].answer + 1};`);
    const result = await executeWorkflow(f.request, { ...patient, trustedSource: true, cwd: f.cwd, runDir: f.runDir,
      maxAgents: names.length, concurrency: 4,
      modelMap: { sonnet: 'local-model-a', opus: { model: 'local-model-b', modelReasoningEffort: 'high' } },
      backend: 'codex', endpoint: { baseUrl: server.baseUrl, apiKeyEnv: keyName } });
    assert.deepEqual(result, { ...Object.fromEntries(names.map(name => [name, null])), good: { answer: 42 }, sum: 43 });

    // 失敗しても 1 回だけで、環境の別の鍵やログインは使わない。
    const journal = await readEvents(f.runDir);
    const threadOf = name => outcomeOf(journal, name, 'agent.event', 'thread.started').event.thread_id;
    const sorted = rows => rows.sort((a, b) => a[0].localeCompare(b[0]));
    assert.deepEqual(sorted(server.requests.map(({ method, url, headers, body }) =>
      [caseOf(body), body.model, headers['thread-id'], method, url, headers.authorization])),
    sorted(names.map(name => [name, name === 'invalid' ? 'local-model-b' : 'local-model-a', threadOf(name),
      'POST', '/v1/responses', `Bearer ${secret}`])));
    assert.deepEqual(openaiTargets(), []);

    await assertNoSecret(f.runDir);
    assert.ok(outcomeOf(journal, 'invalid', 'agent.invalid_output'));
    const failure = name => outcomeOf(journal, name, 'agent.failed').error;
    assert.match(failure('shape'), /envelope/);
    // 本文が違っても同じ文面なら、接続先の文は混ざっていない。
    assert.match(failure('plain'), /\b401\b/);
    for (const name of ['truncated', 'escaped', 'encoded']) assert.equal(failure(name), failure('plain'), name);
    // CLI は 400 と 500 の文面に状態番号を入れない。
    assert.equal(failure('malformed'), failure('broken'));
    assert.doesNotMatch(failure('broken'), /\b[45]\d\d\b/);
    assert.equal(failure('answer'), failure('nested'));
    for (const name of ['plain', 'broken', 'answer'])
      assert.ok(failure(name).length > 0 && !/server-text|high demand|Codex Exec exited/.test(failure(name)), failure(name));
    assert.deepEqual((await readRequest(f.runDir)).backendPolicy.inference,
      { backend: 'codex', baseUrl: server.baseUrl, apiKeyEnv: keyName });
  });

  test('鍵を使わない endpoint は、ログインと OpenAI の鍵があっても認証ヘッダーを送らず、CLI の理由を残す', async t => {
    const server = await inferenceServer(t, body => ({ ok: { message: 'hello' },
      unauthorized: { status: 401, error: 'server-text' }, broken: { status: 500, error: 'server-text' } })[caseOf(body)]);
    const f = await fixture(`return await Promise.all(['ok','unauthorized','broken'].map(name=>agent('CASE:'+name,{label:name})));`);
    const runRoot = join(f.dir, 'runs');
    await mkdir(runRoot);
    const Workflow = createWorkflow({ ...patient, trustedSource: true, cwd: f.cwd, runRoot, model: 'local-model', maxAgents: 3,
      concurrency: 3, endpoint: { baseUrl: server.baseUrl } });
    assert.deepEqual(await Workflow(f.request), ['hello', null, null]);
    assert.deepEqual(server.requests.map(({ headers }) => headers.authorization), [undefined, undefined, undefined]);
    const [run] = await readdir(runRoot);
    const { inference } = (await readRequest(join(runRoot, run))).backendPolicy;
    assert.equal(inference.baseUrl, server.baseUrl);
    assert.equal(inference.apiKeyEnv ?? null, null);
    const journal = await readEvents(join(runRoot, run));
    assert.match(outcomeOf(journal, 'unauthorized', 'agent.failed').error, /401.*server-text/);
    // 500 の本文は CLI が固定の文へ置き換える。
    assert.match(outcomeOf(journal, 'broken', 'agent.failed').error, /high demand/);
  });

  // 環境に CODEX_API_KEY があると CLI はログインを使わず、401 で認証を更新する経路に入らない。
  test('ChatGPT のログインだけがあるとき、401 でも認証を更新せず要求は 1 回で終わる', async t => {
    const { CODEX_API_KEY: _, OPENAI_API_KEY: __, ...env } = process.env;
    const server = await inferenceServer(t, () => ({ status: 401, error: 'rejected' }));
    const f = await fixture(`return await agent('CASE:login');`);
    const done = await runCli(f, 'login', { endpoint: { baseUrl: server.baseUrl, apiKeyEnv: keyName } }, env);
    assert.equal(done.code, 0, done.stderr);
    assert.equal(JSON.parse(done.stdout).result, null);
    assert.deepEqual(openaiTargets(), []);
    assert.deepEqual(server.requests.map(({ headers }) => headers.authorization), [`Bearer ${secret}`]);
  });

  test('応答しない endpoint は要求 1 回のまま agent.timeout になり、閉じたポートも同じで、切断は別の失敗になる', async t => {
    let reply = { reset: true };
    const server = await inferenceServer(t, () => reply);
    const f = await fixture(`return await agent('CASE:silent',{label:'x'});`);
    const run = (name, change) => executeWorkflow(f.request, { ...patient, trustedSource: true, cwd: f.cwd, runDir: join(f.dir, name),
      model: 'local-model', endpoint: { baseUrl: server.baseUrl, apiKeyEnv: keyName }, ...change });
    const failure = async name => outcomeOf(await readEvents(join(f.dir, name)), 'x', 'agent.failed').error;
    assert.equal(await run('reset'), null);
    assert.equal(server.requests.length, 1);

    // 期限は CLI の起動を含むので、同じ条件の起動時間を測って余裕を足す。
    reply = { status: 500, error: 'rejected' };
    const started = performance.now();
    assert.equal(await run('answered'), null);
    const agentTimeoutMs = Math.ceil(3000 + 5 * (performance.now() - started));
    assert.notEqual(await failure('reset'), await failure('answered'));
    reply = null;
    // CLI は再試行 0 回でも、閉じたポートへの接続を待ち続ける。
    const refused = { baseUrl: 'http://127.0.0.1:1/v1', apiKeyEnv: keyName };
    assert.deepEqual(await Promise.all([run('silent', { agentTimeoutMs }), run('refused', { agentTimeoutMs, endpoint: refused })]), [null, null]);
    // 応答なしは、要求が届いてから切れたことを要求の数で確かめる。
    assert.equal(server.requests.length, 3);
    for (const name of ['silent', 'refused'])
      assert.ok(outcomeOf(await readEvents(join(f.dir, name)), 'x', 'agent.timeout'), name);
    await assertNoSecret(f.dir);
  });

  test('checkpoint は同じ endpoint でだけ続き、済んだ agent の要求を繰り返さない', async t => {
    const server = await inferenceServer(t, body => ({ message: caseOf(body) }));
    const f = await fixture(`const a=await agent('CASE:first',{label:'a'}); await checkpoint('one');
      return a+' '+await agent('CASE:second',{label:'b'});`);
    const endpoint = { baseUrl: server.baseUrl, apiKeyEnv: keyName };
    const host = { ...patient, trustedSource: true, cwd: f.cwd, model: 'local-model', modelReasoningEffort: 'high',
      environment: { path: dirname(process.execPath), requiredCommands: ['node'] },
      checkpoint: { files: [], dependenciesComplete: true, stopAfter: 'one' }, endpoint };
    const stopped = await executeWorkflow(f.request, { ...host, runDir: f.runDir });
    assert.equal(stopped.status, 'checkpoint');
    assert.deepEqual((await readRequest(f.runDir)).identity.backendPolicy.inference, { backend: 'codex', ...endpoint });
    const resume = (name, change) => executeWorkflow(f.request, { ...host, ...change, runDir: join(f.dir, name),
      resume: { previousRun: stopped.runDir, freshness: 'verified' } });
    for (const [name, changed] of [
      ['base-url', { ...endpoint, baseUrl: `${server.origin}/v2` }],
      ['key-name', { ...endpoint, apiKeyEnv: 'WORKFLOW_TEST_OTHER_CREDENTIAL' }],
      ['no-endpoint', undefined],
    ]) {
      await assert.rejects(resume(name, { endpoint: changed }), /identity mismatch/, name);
      await assertMissing(join(f.dir, name));
    }
    assert.deepEqual(server.requests.map(({ body }) => caseOf(body)), ['first']);
    assert.equal(await resume('same', {}), 'first second');
    assert.deepEqual(server.requests.map(({ body }) => caseOf(body)), ['first', 'second']);
    await assertNoSecret(f.runDir);
    await assertNoSecret(join(f.dir, 'same'));
  });

  test('endpoint.mjs の変更は checkpoint からの続きを拒否する', async () => {
    const f = await fixture(`const a=await agent('first'); await checkpoint('one'); return a+await agent('second');`);
    const source = dirname(fileURLToPath(import.meta.url)), copy = join(f.dir, 'runtime');
    await mkdir(copy);
    for (const name of await readdir(source))
      if (/\.(mjs|json)$/.test(name) && !name.endsWith('.test.mjs')) await copyFile(join(source, name), join(copy, name));
    await symlink(join(source, 'node_modules'), join(copy, 'node_modules'));
    const { Workflow } = await import(pathToFileURL(join(copy, 'runtime.mjs')));
    const invoked = [];
    const host = { trustedSource: true, backend: { run: async prompt => { invoked.push(prompt); return prompt; } },
      checkpoint: { files: [], dependenciesComplete: true, backendIdentity: 'mock-v1', stopAfter: 'one' } };
    const stopped = await Workflow(f.request, { ...host, runDir: f.runDir });
    await appendFile(join(copy, 'endpoint.mjs'), '\n// drift\n');
    await assert.rejects(Workflow(f.request, { ...host, runDir: join(f.dir, 'next'),
      resume: { previousRun: stopped.runDir, freshness: 'verified' } }), /identity mismatch/);
    assert.deepEqual(invoked, ['first']);
  });

  test('worker のシェルでは鍵が空で、利用者の exclude と environment.path を保ち、read-only で書けない', async t => {
    const f = await fixture(`return await agent('CASE:shell');`);
    const unavailable = await sandboxUnavailable(t, f.cwd);
    if (unavailable) return t.skip(unavailable);
    const bin = join(f.dir, 'bin');
    await mkdir(bin);
    await writeFile(join(bin, 'workflow-path-probe'), '#!/bin/sh\necho path-probe-ran\n');
    await chmod(join(bin, 'workflow-path-probe'), 0o755);
    const command = `echo "key=[$${keyName}] hidden=[$WORKFLOW_TEST_HIDDEN] visible=[$WORKFLOW_TEST_VISIBLE]"; `
      + 'workflow-path-probe; if echo x > written.txt; then echo write-allowed; else echo write-denied; fi';
    const server = await inferenceServer(t, body => toolOutputs(body).length ? { message: 'done' } : { command });
    assert.equal(await executeWorkflow(f.request, { ...patient, trustedSource: true, cwd: f.cwd, runDir: f.runDir, model: 'local-model',
      environment: { path: [bin, '/usr/bin', '/bin'].join(delimiter), requiredCommands: ['workflow-path-probe'] },
      endpoint: { baseUrl: server.baseUrl, apiKeyEnv: keyName } }), 'done');
    const output = JSON.stringify(server.requests.flatMap(({ body }) => toolOutputs(body)));
    for (const expected of ['key=[] hidden=[] visible=[visible-to-worker]', 'path-probe-ran', 'write-denied'])
      assert.ok(output.includes(expected), `${expected}: ${output}`);
    await assertMissing(join(f.cwd, 'written.txt'));
    await assertNoSecret(f.runDir);
  });

  test('CLI は backend と endpoint を渡し、null を省略と取り違えない', async t => {
    const server = await inferenceServer(t, () => ({ message: 'from cli' }));
    const f = await fixture(`return await agent('CASE:cli');`);
    const endpoint = { baseUrl: server.baseUrl, apiKeyEnv: keyName };
    const done = await runCli(f, 'done', { backend: 'codex', endpoint });
    assert.equal(done.code, 0, done.stderr);
    assert.equal(JSON.parse(done.stdout).result, 'from cli');
    assert.deepEqual(server.requests.map(({ headers }) => headers.authorization), [`Bearer ${secret}`]);
    const supported = /backend[\s\S]*codex|codex[\s\S]*backend/i;
    for (const [name, value, pattern] of [
      ['backend-unknown', { backend: 'opencode', endpoint }, supported],
      ['backend-null', { backend: null, endpoint }, supported],
      ['endpoint-null', { endpoint: null }, /endpoint/],
    ]) {
      const { code, stderr } = await runCli(f, name, value);
      assert.equal(code, 1, name);
      assertExplained({ message: JSON.parse(stderr).error }, pattern);
      await assertMissing(join(f.dir, name));
    }
    assert.equal(server.requests.length, 1);
  });
});

test('不正な backend・endpoint と鍵の不足は、runDir と agent の前に入力値を写さず拒否する', async t => {
  const server = await inferenceServer(t, () => ({ message: 'must not run' }));
  const f = await fixture(`return await agent('must not run');`);
  let starts = 0;
  class Recorder { startThread() { starts++; throw Error('must not start'); } }
  const ok = server.baseUrl, address = new URL(ok).host;
  const supported = /backend[\s\S]*codex|codex[\s\S]*backend/i;
  const cases = [
    ['未対応の backend', { backend: marker }, supported],
    ['backend が null', { backend: null }, supported],
    ['backend が空文字', { backend: '' }, supported],
    ['backend が object', { backend: { name: marker } }, supported],
    ['endpoint が null', { endpoint: null }, /endpoint/],
    ['endpoint が文字列', { endpoint: `${ok}/${marker}` }, /endpoint/],
    ['endpoint が配列', { endpoint: [marker] }, /endpoint/],
    ['鍵の値を書く欄', { endpoint: { baseUrl: ok, apiKey: marker } }, /endpoint/],
    ['baseUrl なし', { endpoint: {} }, /baseUrl/],
    ...Object.entries({
      'null': null, '数値': 410, '空文字': '', '相対': `/${marker}`, 'scheme なし': `${address}/${marker}`,
      'ftp': `ftp://${address}/${marker}`, 'file': `file:///${marker}`,
      'userinfo': `http://user:${marker}@${address}/v1`, 'user だけ': `http://${marker}@${address}/v1`,
      'query': `${ok}?token=${marker}`, 'fragment': `${ok}#${marker}`,
    }).map(([name, baseUrl]) => [`baseUrl: ${name}`, { endpoint: { baseUrl } }, /baseUrl/]),
    ...Object.entries({ 'null': null, '空文字': '', '数字始まり': '4rejected_input_410', '記号': marker,
      '代入の形': `${keyName}=${marker}`, '末尾の改行': `${keyName}\n` })
      .map(([name, apiKeyEnv]) => [`apiKeyEnv: ${name}`, { endpoint: { baseUrl: ok, apiKeyEnv } }, /apiKeyEnv/]),
    ['鍵の変数が無い', { endpoint: { baseUrl: ok, apiKeyEnv: 'WORKFLOW_TEST_UNSET' } }, /apiKeyEnv|WORKFLOW_TEST_UNSET/],
    ['鍵の変数が空', { endpoint: { baseUrl: ok, apiKeyEnv: 'WORKFLOW_TEST_EMPTY' } }, /apiKeyEnv|WORKFLOW_TEST_EMPTY/],
    ...Object.keys(malformedKeys).map(name => [`鍵の値: ${name}`,
      { endpoint: { baseUrl: ok, apiKeyEnv: malformedName(name) } }, /apiKeyEnv|WORKFLOW_TEST_MALFORMED/]),
  ];
  for (const [index, [name, config, pattern]] of cases.entries()) await t.test(name, async () => {
    const runDir = join(f.dir, `run-${index}`), runRoot = join(f.dir, `runs-${index}`), before = starts;
    await mkdir(runRoot);
    const host = { trustedSource: true, cwd: f.cwd, model: 'local-model', CodexClass: Recorder, ...config };
    const explained = error => assertExplained(error, pattern, marker, '4rejected_input_410');
    await assert.rejects(async () => executeWorkflow(f.request, { ...host, runDir }), explained);
    await assertMissing(runDir);
    await assert.rejects(async () => createWorkflow({ ...host, runRoot })(f.request), explained);
    assert.deepEqual(await readdir(runRoot), []);
    assert.equal(starts, before);
    assert.equal(server.requests.length, 0);
  });
});

test('モデルが明示されていない agent は、endpoint があるとき起動の前に run を止める', async t => {
  const server = await inferenceServer(t, () => ({ message: 'must not run' }));
  const f = await fixture(`return await agent('must not run');`);
  await assert.rejects(async () => executeWorkflow(f.request, { trustedSource: true, cwd: f.cwd, runDir: f.runDir,
    modelMap: { sonnet: 'local-model' }, endpoint: { baseUrl: server.baseUrl, apiKeyEnv: keyName } }), /model/i);
  const types = (await readEvents(f.runDir)).map(event => event.type);
  assert.ok(types.includes('run.failed'));
  assert.ok(!types.includes('agent.started'));
  assert.equal(server.requests.length, 0);
});

// SDK へ渡す値だけを見る偽物。既定では 1 turn を完了する。
function recordingCodex(turn = async function* () {
  yield { type: 'item.completed', item: { type: 'agent_message', text: 'ok' } };
  yield { type: 'turn.completed' };
}) {
  const seen = { configs: [], threads: [] };
  seen.CodexClass = class {
    constructor(options) { this.config = options.config; }
    startThread(options) {
      seen.configs.push(this.config); seen.threads.push(options);
      return { runStreamed: async (_, { signal }) => ({ events: turn(signal) }) };
    }
  };
  return seen;
}
const environment = { path: dirname(process.execPath), requiredCommands: ['node'] };
const runOnce = (backend, signal) => backend.run('x', {}, { signal, emit() {} });

test('endpoint なしの SDK config は今のまま', async () => {
  const f = await fixture(`return await agent('x');`);
  const expected = { model_provider: 'openai', features: { multi_agent: false },
    shell_environment_policy: { set: { PATH: environment.path } } };
  const direct = recordingCodex(), adapter = recordingCodex();
  await runOnce(codexBackend({ cwd: f.cwd, environment, CodexClass: direct.CodexClass }));
  assert.deepEqual(direct.configs, [expected]);
  await executeWorkflow(f.request, { trustedSource: true, cwd: f.cwd, runDir: f.runDir, environment, CodexClass: adapter.CodexClass });
  assert.deepEqual(adapter.configs, [{ ...expected, memories: { use_memories: false, generate_memories: false } }]);
});

test('endpoint が undefined なら指定なしと同じで、記録は OpenAI を示す', async () => {
  const f = await fixture(`return await agent('x');`);
  const seen = recordingCodex();
  await executeWorkflow(f.request, { trustedSource: true, cwd: f.cwd, runDir: f.runDir, backend: 'codex', endpoint: undefined,
    CodexClass: seen.CodexClass });
  assert.equal(seen.configs[0].model_provider, 'openai');
  assert.deepEqual((await readRequest(f.runDir)).backendPolicy.inference, { backend: 'codex', provider: 'openai' });
});

test('endpoint は runner 固有の provider と鍵の遮断を足し、権限の設定を変えない', async () => {
  const f = await fixture('return 1;');
  const baseUrl = 'http://127.0.0.1:9/v1';
  assert.throws(() => codexBackend({ cwd: f.cwd, backend: 'codex' }), /unsupported Codex backend field: backend/);
  const context = { profiles: { p: { memory: 'inherit', apps: 'inherit', plugins: 'inherit', references: [] } },
    assignments: {}, defaultProfile: 'p' };
  for (const [name, scoped] of [['context なし', {}], ['context あり', { context }]]) {
    const seen = recordingCodex();
    const base = { cwd: f.cwd, environment, model: 'local-model', CodexClass: seen.CodexClass, ...scoped };
    await runOnce(codexBackend(base));
    for (const [endpoint, key, cleared] of [
      [{ baseUrl, apiKeyEnv: keyName }, { env_key: keyName }, { [keyName]: '' }],
      [{ baseUrl }, {}, {}],
    ]) {
      await runOnce(codexBackend({ ...base, endpoint }));
      const { model_provider: id, model_providers: providers, ...rest } = seen.configs.at(-1);
      assert.notEqual(id, 'openai', name);
      assert.deepEqual(Object.keys(providers), [id], name);
      const { name: _, ...provider } = providers[id];
      assert.deepEqual(provider, { base_url: baseUrl, wire_api: 'responses', requires_openai_auth: false,
        supports_websockets: false, request_max_retries: 0, stream_max_retries: 0, ...key }, name);
      assert.deepEqual(rest, { features: { multi_agent: false }, analytics: { enabled: false },
        cli_auth_credentials_store: 'ephemeral',
        shell_environment_policy: { set: { PATH: environment.path, ...cleared } } }, name);
      assert.deepEqual(seen.threads.at(-1), seen.threads[0], name);
    }
  }
});

test('turn.failed は先の error 通知と終了コードの例外より優先し、error 通知だけなら終了コードの例外を、中断なら中断を投げる', async () => {
  const notice = { type: 'error', message: 'notice-text' };
  const exit = () => { throw Error('Codex Exec exited with code 1: exit-text'); };
  const failing = async function* () {
    yield notice;
    yield { type: 'turn.failed', error: { message: 'unexpected status 418 I am a teapot: reason-text' } };
    exit();
  };
  const noticeOnly = async function* () { yield notice; exit(); };
  const baseUrl = 'http://127.0.0.1:9/v1';
  const attempt = async (turn, endpoint, signal) => {
    const { CodexClass } = recordingCodex(turn);
    return runOnce(codexBackend({ cwd: root, model: 'local-model', CodexClass, endpoint }), signal).then(() => assert.fail('失敗しない'), error => error);
  };
  for (const endpoint of [undefined, { baseUrl }]) {
    assert.match((await attempt(failing, endpoint)).message, /418.*reason-text/);
    assert.match((await attempt(noticeOnly, endpoint)).message, /exited with code 1: exit-text/);
  }
  const keyed = { baseUrl, apiKeyEnv: keyName };
  assert.match((await attempt(failing, keyed)).message, /\b418\b/);
  for (const turn of [failing, noticeOnly])
    assert.doesNotMatch(inspect(await attempt(turn, keyed), { depth: Infinity }), /(notice|reason|exit)-text/);
  for (const endpoint of [undefined, { baseUrl }, keyed]) {
    const controller = new AbortController();
    const aborted = async function* (signal) {
      yield { type: 'turn.failed', error: { message: 'interrupted' } };
      controller.abort();
      signal.throwIfAborted();
    };
    assert.equal((await attempt(aborted, endpoint, controller.signal)).name, 'AbortError');
  }
});
