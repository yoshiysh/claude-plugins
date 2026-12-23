import { Codex } from '@openai/codex-sdk';
import { modelResolver } from './models.mjs';
import { exactObject, backendKeys } from './inputs.mjs';
import { workspacePolicy } from './workspaces.mjs';
import { environmentPolicy } from './environment.mjs';
import { contextPolicy } from './contexts.mjs';
import { endpointPolicy } from './endpoint.mjs';

// Transport only: keep the caller schema unchanged for runtime validation.
const transportSchema = { type: 'object', properties: { json: { type: 'string' } },
  required: ['json'], additionalProperties: false };
const updateBackends = new WeakMap();
const updateSandboxConfig = Object.freeze({
  sandbox_workspace_write: Object.freeze({
    writable_roots: Object.freeze([]),
    exclude_slash_tmp: true,
    exclude_tmpdir_env_var: true,
    network_access: false,
  }),
});

export function enforcesUpdateBoundary(backend, updateContract) {
  const configured = backend && updateBackends.get(backend);
  return Boolean(configured && updateContract &&
    ['targetRoot', 'stagingRoot', 'targetDir', 'stagingDir']
      .every(key => configured[key] === updateContract[key]));
}

// No aliases or automatic provider substitution. Caller owns the mapping.
export function codexBackend(config = {}) {
  exactObject(config, backendKeys, 'Codex backend');
  const { cwd, modelMap = {}, codexPathOverride, model, modelReasoningEffort, CodexClass = Codex } = config;
  if (!cwd) throw new Error('explicit worker cwd required');
  const workspaces = workspacePolicy(cwd, config.workspace, config.updateContract);
  const environment = environmentPolicy(config.environment);
  const context = contextPolicy(config.context);
  const endpoint = endpointPolicy(config.endpoint);
  const scopedContext = config.context !== undefined;
  const updateEnabled = config.updateContract !== undefined;
  if (updateEnabled && CodexClass !== Codex)
    throw new Error('update contract requires the bundled Codex SDK backend');
  if (updateEnabled && codexPathOverride !== undefined)
    throw new Error('update contract does not permit a Codex binary override');
  const strictConfig = updateEnabled ? updateSandboxConfig : {};
  const prepare = async () => ({ ...await workspaces.prepare(), environment: await environment.prepare(), context: await context.prepare(),
    inference: endpoint.prepare() });
  const resolveModel = modelResolver({ model, modelReasoningEffort, modelMap });
  const inheritedCodex = scopedContext ? null : new CodexClass({ codexPathOverride,
    config: endpoint.configure({ features: { multi_agent: false }, model_provider: 'openai', ...environment.sdkConfig, ...strictConfig }) });
  const parseOutput = text => {
    try { return JSON.parse(text); }
    catch (error) { throw endpoint.failure(error); }
  };
  const backend = {
    resumeIdentity: { backend: 'codex-sdk-v1', model: model ?? null, modelMap,
      modelReasoningEffort: modelReasoningEffort ?? null, codexPathOverride: codexPathOverride ?? null },
    validateCheckpointPolicy() {
      if (config.environment === undefined) throw Error('checkpoint protocol requires explicit worker environment');
    },
    validateCheckpoint(options) {
      const selected = resolveModel(options.model, options.effort);
      if (!selected.model || !selected.modelReasoningEffort)
        throw Error('checkpoint protocol requires explicit model and reasoning effort');
    },
    capabilities: workspaces.capabilities,
    prepare,
    validate(options) {
      endpoint.validateModel(resolveModel(options.model, options.effort));
      workspaces.validate(options);
      context.validate(options);
    },
    async run(prompt, options, { signal, emit }) {
      const selection = resolveModel(options.model, options.effort);
      context.validate(options);
      const policy = await prepare();
      const selectedContext = await context.select(options);
      const codex = !scopedContext ? inheritedCodex : new CodexClass({ codexPathOverride,
        config: endpoint.configure({ ...selectedContext.sdkConfig, model_provider: 'openai', ...environment.sdkConfig,
          features: { ...selectedContext.sdkConfig.features, multi_agent: false }, ...strictConfig }) });
      const directory = await workspaces.allocate(options, { signal, emit });
      const sandboxMode = workspaces.modeFor(options);
      emit({ type: 'model.selected', ...selection });
      if (scopedContext) emit({ type: 'context.selected', ...selectedContext.receipt });
      await workspaces.validateDispatch(options, directory);
      const thread = codex.startThread({ workingDirectory: directory, skipGitRepoCheck: true,
        sandboxMode: sandboxMode ?? policy.mode, approvalPolicy: 'never', webSearchMode: 'disabled',
        networkAccessEnabled: false, model: selection.model,
        modelReasoningEffort: selection.modelReasoningEffort });
      let answer, completed = false, failure, notice;
      const controller = new AbortController();
      const abort = () => controller.abort(signal?.reason);
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) abort();
      const sdkPrompt = options.schema === undefined ? prompt : `${prompt}\n\n[OUTPUT TRANSPORT]\nReturn an object with a single string field "json". That string must contain the JSON serialization of your role result satisfying this original schema: ${JSON.stringify(options.schema)}. The envelope is transport only; do not add it inside the role result.`;
      try {
        const { events } = await thread.runStreamed(sdkPrompt, { signal: controller.signal,
          outputSchema: options.schema === undefined ? undefined : transportSchema });
        try {
          for await (const event of events) {
            // Do not stream full tool output into the parent conversation or journal.
            if (event.type === 'thread.started') emit(event);
            if (event.type === 'item.completed' && event.item.type === 'agent_message') answer = event.item.text;
            if (event.type === 'turn.completed') { completed = true; emit(event); }
            // Drain the SDK generator so its process cleanup finishes before returning.
            if (event.type === 'turn.failed') failure = new Error(event.error.message);
            if (event.type === 'error') notice ??= new Error(event.message);
          }
        } catch (error) {
          if (controller.signal.aborted) throw error;
          // After a failed turn the SDK also throws the CLI exit code, which hides the actual reason.
          failure ??= error;
        }
        failure ??= notice;
        if (failure) throw endpoint.failure(failure);
        if (!completed || answer === undefined) throw new Error('incomplete Codex turn');
        if (options.schema === undefined) return answer;
        const envelope = parseOutput(answer);
        if (!envelope || Array.isArray(envelope) || typeof envelope.json !== 'string' ||
            Object.keys(envelope).length !== 1) throw new Error('invalid structured output envelope');
        return parseOutput(envelope.json);
      } finally {
        // SDK removes process error listeners at cleanup; never abort it again later.
        signal?.removeEventListener('abort', abort);
      }
    },
  };
  if (updateEnabled) updateBackends.set(backend, Object.freeze({ ...config.updateContract }));
  return backend;
}
