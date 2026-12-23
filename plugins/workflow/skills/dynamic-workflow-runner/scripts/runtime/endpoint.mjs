import { exactObject } from './inputs.mjs';

const PROVIDER = 'dynamic-workflow-runner-endpoint';

function absoluteHttpUrl(value) {
  // Check the raw text too: URL parsing drops an empty "?" or "#" and strips whitespace.
  if (typeof value !== 'string' || !/^https?:\/\/[^\s?#\\]+$/i.test(value) || !URL.canParse(value)) return false;
  const { username, password } = new URL(value);
  return !username && !password;
}

// The server can echo the key, and the CLI truncates or re-encodes what it quotes, so searching
// for the key cannot remove every form. Keep only facts read from the CLI's own fixed openings.
function withoutServerText(error) {
  if (error instanceof SyntaxError) return new Error('worker output is not valid JSON');
  const status = /^(?:unexpected status|exceeded retry limit, last status:) ([1-5]\d\d) /.exec(error.message)?.[1];
  const detail = status ? `HTTP ${status}`
    : error.message === 'stream disconnected before completion: error sending request' ? 'no HTTP response' : undefined;
  return new Error(`Codex turn failed at the configured endpoint${detail ? ` (${detail})` : ''}`);
}

// Host-selected inference endpoint. Rejections never echo input: it may be a misplaced secret.
export function endpointPolicy(input) {
  if (input === undefined) return {
    configure: config => config,
    validateModel() {},
    prepare: () => ({ backend: 'codex', provider: 'openai' }),
    failure: error => error,
  };
  const { baseUrl, apiKeyEnv } = exactObject(input, ['baseUrl', 'apiKeyEnv'], 'endpoint');
  if (!absoluteHttpUrl(baseUrl))
    throw Error('endpoint.baseUrl requires an absolute http(s) URL without userinfo, query or fragment');
  if (apiKeyEnv !== undefined && (typeof apiKeyEnv !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(apiKeyEnv)))
    throw Error('endpoint.apiKeyEnv requires an environment variable name');
  const keyed = apiKeyEnv !== undefined;
  return {
    configure(config) {
      const shell = config.shell_environment_policy;
      return { ...config,
        model_provider: PROVIDER,
        model_providers: { [PROVIDER]: { name: PROVIDER, base_url: baseUrl, ...(keyed ? { env_key: apiKeyEnv } : {}),
          wire_api: 'responses', requires_openai_auth: false, supports_websockets: false,
          request_max_retries: 0, stream_max_retries: 0 } },
        analytics: { enabled: false },
        // With a stored ChatGPT login, the CLI answers an endpoint 401 by contacting auth.openai.com and resending.
        cli_auth_credentials_store: 'ephemeral',
        // Blank the key in worker shells. "exclude" would replace the user's own list and expose other keys.
        ...(keyed ? { shell_environment_policy: { ...shell, set: { ...shell?.set, [apiKeyEnv]: '' } } } : {}),
      };
    },
    validateModel(selection) {
      if (!selection.model) throw Error('endpoint requires an explicit model or modelMap entry');
    },
    prepare() {
      // The CLI sends the request without Authorization when the key is not a valid header value.
      if (keyed && !/^[\x21-\x7e]+$/.test(process.env[apiKeyEnv] ?? ''))
        throw Error('the environment variable named by endpoint.apiKeyEnv must hold printable ASCII without spaces');
      return { backend: 'codex', baseUrl, ...(keyed ? { apiKeyEnv } : {}) };
    },
    failure: keyed ? withoutServerText : error => error,
  };
}
