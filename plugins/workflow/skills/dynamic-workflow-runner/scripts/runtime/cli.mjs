import { readFile } from 'node:fs/promises';
import { executeWorkflow } from './adapter.mjs';
import { exactObject, limitKeys } from './inputs.mjs';

// One JSON request file avoids shell interpolation of workflow arguments.
// Nothing defaults to live inference: both flags must be explicitly supplied.
const [requestPath, ...flags] = process.argv.slice(2);
try {
  if (!requestPath || flags.length !== 2 || !flags.includes('--live') || !flags.includes('--trusted-source'))
    throw new Error('usage: node cli.mjs REQUEST.json --live --trusted-source');
  const request = JSON.parse(await readFile(requestPath, 'utf8'));
  exactObject(request, ['scriptPath', 'name', 'trustedPluginRoots', 'args', 'runDir', 'cwd', 'modelMap', 'model',
    'modelReasoningEffort', 'codexPathOverride', 'limits', 'requirements', 'workspace', 'environment', 'context', 'backend', 'endpoint', 'checkpoint', 'resume'], 'CLI request');
  exactObject(request.limits ?? {}, limitKeys, 'limits');
  const { scriptPath, name, args, runDir, cwd, modelMap, model, modelReasoningEffort, codexPathOverride, limits = {} } = request;
  const result = await executeWorkflow({ ...(name === undefined ? { scriptPath } : { name, ...(scriptPath === undefined ? {} : { scriptPath }) }), args }, { ...limits, runDir, trustedSource: true, requirements: request.requirements,
    cwd, modelMap, model, modelReasoningEffort, codexPathOverride, workspace: request.workspace, environment: request.environment, context: request.context,
    backend: request.backend, endpoint: request.endpoint,
    checkpoint: request.checkpoint, resume: request.resume,
    trustedPluginRoots: request.trustedPluginRoots });
  const status = request.checkpoint && result?.status === 'checkpoint' && result.runDir === runDir ? 'checkpoint' : 'completed';
  process.stdout.write(JSON.stringify({ status, runDir, result }) + '\n');
} catch (error) {
  process.stderr.write(JSON.stringify({ status: 'failed', error: error.message }) + '\n');
  process.exitCode = 1;
}
