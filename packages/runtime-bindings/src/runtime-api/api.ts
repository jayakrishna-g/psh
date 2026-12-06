import type {
  ArtifactAsset,
  ArtifactDetail,
  ArtifactKind,
  ArtifactLibraryItem,
  ArtifactShare,
  ArtifactShareStatus,
  ArtifactSummary,
  ArtifactVisibility,
  ArtifactVote,
  PublicArtifact,
  PublicArtifactDetail,
  PublicArtifactPage,
  AuthUser,
  CloudAccountStatus,
  LocalProfile,
  LocalProfileUpdate,
  ChatHistoryPage,
  ChatMessageRecord,
  ChatRecord,
  ChatScope,
  ChatShare,
  ChatShareStatus,
  ChatSummary,
  ClientContext,
  ComposerPreferences,
  HarnessDescriptor,
  HarnessOption,
  HarnessCommand,
  AcpRegistryAgent,
  AcpAgentEntry,
  AcpAgentInput,
  AcpAgentCheck,
  CustomizationSettings,
  CreateLlmProviderModelRequest,
  CreateLlmProviderRequest,
  DiscoveredLlmModel,
  LlmProvider,
  LlmProviderPresetCatalog,
  LocalToolSummary,
  ModelInfo,
  McpAppResourceResponse,
  ResolveComposerPayload,
  StoreLlm,
  StoreMcpServer,
  Todo,
  UpdateLlmProviderModelRequest,
  UpdateLlmProviderRequest,
  UpdateCustomizationRequest,
  WorkspaceMemoryFileResponse,
  WorkspaceMemoryIndexResponse,
	GoalStatus,
} from '../core/types.js';
import { runtimeClientIdentity } from '../core/client-identity.js';
import { runtimeAuthHeaders } from '../core/runtime-auth.js';
import { normalizeTodos } from '../chat/todos.js';
import { runtimeFetch } from '../core/http.js';
import ky, { type KyInstance, type Options } from 'ky';

export { normalizeTodos as normalizeChatTodos } from '../chat/todos.js';

const DEFAULT_CLIENT_CONTEXT: ClientContext = {
  host_client: 'other',
  client_name: null,
  platform: null,
  shell: null,
};


type JsonOptions = {
  /** Overrides the 30 s default, e.g. for long-running installs. */
  timeout?: number;
  method?: string;
  body?: unknown;
};

export type FilesystemBrowseResult = {
  path: string;
  parent: string | null;
  entries: Array<{ name: string; is_dir: boolean }>;
};


// ---------------------------------------------------------------------------
// Typed runtime error envelope
// ---------------------------------------------------------------------------

/**
 * Structured error response from the local-runtime HTTP API.
 *
 * Every non-2xx response from a runtime route returns this shape (set up by
 * `apps/runtime/local_runtime/api/errors.py:install_error_handlers`):
 *
 *     { code, message, details?, request_id }
 *
 * Plus an `X-Request-ID` response header. The `request_id` correlates with
 * the runtime log entry that has the full traceback.
 */
export type RuntimeErrorEnvelope = {
  code: string;
  message: string;
  details?: unknown;
  request_id: string;
};

/**
 * Typed error thrown by `runtimeJson` and friends when the runtime returns
 * a non-2xx response. Carries the structured envelope so UI code can show
 * the message and ops can correlate with logs via `request_id`.
 *
 * Falls back to a synthetic envelope when the response body isn't JSON
 * (e.g., a backend that hasn't been migrated yet, like web-client's BFF —
 * its raw text response is captured in `message`).
 */
export class RuntimeError extends Error {
  readonly status: number;
  readonly code: string;
  readonly request_id: string;
  readonly details?: unknown;
  /** Request URL when the error originated from an HTTP call. */
  readonly url?: string;

  constructor(status: number, envelope: RuntimeErrorEnvelope, url?: string) {
    super(envelope.message);
    this.name = 'RuntimeError';
    this.status = status;
    this.code = envelope.code;
    this.request_id = envelope.request_id;
    this.details = envelope.details;
    if (url) this.url = url;
  }
}

/**
 * Type guard for `RuntimeError`. Use instead of `instanceof` across module
 * boundaries where the class identity might be duplicated by bundlers.
 */
export function isRuntimeError(value: unknown): value is RuntimeError {
  return (
    value instanceof Error &&
    'code' in value &&
    'request_id' in value &&
    'status' in value
  );
}

const VERSION_INCOMPATIBLE_CODES = new Set([
  'client_version_incompatible',
  'client_variant_incompatible',
]);

const UNAUTHORIZED_ERROR_CODES = new Set([
  'unauthorized',
  'unauthenticated',
  'authentication_required',
  'not_authenticated',
  'token_expired',
  'invalid_token',
]);

const CONNECTIVITY_ERROR_MESSAGE_RE =
  /failed to fetch|fetch failed|load failed|network|offline|timeout|timed out|socket hang up|cannot reach|gateway|upstream|unreachable|unavailable|econn|enotfound|eai_again|err_internet_disconnected|err_network_changed/i;

const AUTH_PROBE_PATH_SUFFIXES = ['/api/auth/whoami'] as const;

function pathFromRuntimeUrl(raw: string): string | null {
  if (!raw) return null;
  try {
    return new URL(raw).pathname;
  } catch {
    const slash = raw.indexOf('/', raw.indexOf('://') + 3);
    return slash >= 0 ? raw.slice(slash) : raw;
  }
}

/** A 401 from the whoami probe is its answer ("signed out"), not a failure. */
function isExpectedAuthProbeUnauthorized(
  runtimeError: RuntimeError,
  ...urlCandidates: string[]
): boolean {
  if (runtimeError.status !== 401) return false;
  for (const raw of urlCandidates) {
    const path = pathFromRuntimeUrl(raw);
    if (!path) continue;
    if (AUTH_PROBE_PATH_SUFFIXES.some((suffix) => path === suffix || path.endsWith(suffix))) {
      return true;
    }
  }
  return false;
}

export function isRuntimeVersionIncompatibleCode(value: unknown): value is string {
  return typeof value === 'string' && VERSION_INCOMPATIBLE_CODES.has(value);
}

export function isRuntimeUnauthorizedCode(value: unknown): value is string {
  return typeof value === 'string' && UNAUTHORIZED_ERROR_CODES.has(value);
}

/**
 * Detect whether an error is a client version incompatible response from the
 * runtime (HTTP 409). The runtime sends this when the desktop/CLI/extension
 * version doesn't match the running runtime version.
 *
 * The version middleware sends `{"error": "client_version_incompatible", ...}`
 * which `parseRuntimeError` maps to `code: "client_version_incompatible"`.
 * We also pattern-match the message as a fallback for edge cases where the
 * envelope parsing produced a generic code.
 *
 * NOTE: We intentionally do NOT treat a bare 409 status as version-incompatible.
 * Other routes may legitimately return 409 for resource conflicts (code: "conflict"),
 * and blanket-matching the status would misidentify those as version errors.
 */
export function isVersionIncompatibleError(value: unknown): value is RuntimeError {
  if (!isRuntimeError(value)) return false;
  if (isRuntimeVersionIncompatibleCode(value.code)) {
    return true;
  }
  // Fallback: version error name appears in the message body (raw JSON or text)
  if (value.message?.includes('client_version_incompatible') || value.message?.includes('client_variant_incompatible')) {
    return true;
  }
  return false;
}

export function isRuntimeUnauthorizedError(value: unknown): value is RuntimeError {
  return isRuntimeError(value) && (value.status === 401 || isRuntimeUnauthorizedCode(value.code));
}

export function isRuntimeConnectivityErrorMessage(message: string): boolean {
  return CONNECTIVITY_ERROR_MESSAGE_RE.test(message);
}

export function isRuntimeConnectivityError(value: unknown): boolean {
  if (!value) return false;
  if (isRuntimeError(value)) {
    if (
      value.status === 401 ||
      isRuntimeVersionIncompatibleCode(value.code) ||
      value.message.includes('client_version_incompatible') ||
      value.message.includes('client_variant_incompatible')
    ) {
      return false;
    }
    if (value.status === 408 || value.status === 502 || value.status === 503 || value.status === 504) return true;
    if (isRuntimeConnectivityErrorMessage(value.code) || isRuntimeConnectivityErrorMessage(value.message)) return true;
  }
  if (value instanceof Error) {
    return isRuntimeConnectivityErrorMessage(value.name) || isRuntimeConnectivityErrorMessage(value.message);
  }
  return typeof value === 'string' && isRuntimeConnectivityErrorMessage(value);
}

export function runtimeErrorMessage(value: unknown, fallback = 'Operation failed'): string {
  if (value instanceof Error && value.message.trim()) return value.message;
  if (typeof value === 'string' && value.trim()) return value;
  if (value && typeof value === 'object') {
    const message = (value as { message?: unknown }).message;
    if (typeof message === 'string' && message.trim()) return message;
  }
  return fallback;
}

// ---------------------------------------------------------------------------
// Runtime interceptor registry (ky-powered middleware)
// ---------------------------------------------------------------------------

/**
 * Interceptor hook that fires on every runtime HTTP response or error.
 * Register via `addRuntimeInterceptor()`. Hooks run in registration order.
 */
export type RuntimeInterceptor = {
  /** Called when the runtime returns a non-2xx response (parsed into RuntimeError). */
  onError?: (error: RuntimeError, url: string) => void;
  /** Called when the network request itself fails (DNS, timeout, connection refused). */
  onNetworkError?: (error: Error, url: string) => void;
};

const _interceptors: RuntimeInterceptor[] = [];

/**
 * Register a global interceptor for all runtime HTTP calls.
 * Returns an unsubscribe function.
 *
 * Example:
 * ```ts
 * const unsub = addRuntimeInterceptor({
 *   onError(error) {
 *     if (isVersionIncompatibleError(error)) showUpdateOverlay();
 *   },
 * });
 * ```
 */
export function addRuntimeInterceptor(interceptor: RuntimeInterceptor): () => void {
  _interceptors.push(interceptor);
  return () => {
    const idx = _interceptors.indexOf(interceptor);
    if (idx >= 0) _interceptors.splice(idx, 1);
  };
}

function notifyInterceptorsError(error: RuntimeError, url: string): void {
  for (const i of _interceptors) {
    i.onError?.(error, url);
  }
}

function notifyInterceptorsNetworkError(error: Error, url: string): void {
  for (const i of _interceptors) {
    i.onNetworkError?.(error, url);
  }
}

// ---------------------------------------------------------------------------
// ky-based runtime HTTP client
// ---------------------------------------------------------------------------

/**
 * Create a ky instance pre-configured with runtime identity headers, auth
 * token, and the afterResponse hook that converts non-2xx responses into
 * RuntimeError (so callers never see ky's HTTPError).
 */
function createRuntimeClient(runtimeUrl: string, streaming = false): KyInstance {
  return ky.create({
    fetch: runtimeFetch,
    prefix: runtimeUrl,
    throwHttpErrors: !streaming,
    retry: 0, // React Query or caller handles retries
    timeout: 30_000,
    hooks: {
      beforeRequest: [
        ({ request }) => {
          const identity = runtimeClientIdentity();
          request.headers.set('X-Cairnly-Client-Name', identity.name);
          request.headers.set('X-Cairnly-Client-Version', identity.version);
          request.headers.set('X-Cairnly-Client-Variant', identity.variant);
          const authHeaders = runtimeAuthHeaders(runtimeUrl);
          for (const [key, value] of Object.entries(authHeaders)) {
            request.headers.set(key, value);
          }
        },
      ],
      afterResponse: streaming ? [] : [
        async ({ request, response }) => {
          if (!response.ok) {
            // Parse the structured error envelope and throw RuntimeError
            // (prevents ky's default HTTPError from being thrown)
            const runtimeError = await parseRuntimeError(response, request.url);
            if (!isExpectedAuthProbeUnauthorized(runtimeError, request.url, response.url)) {
              notifyInterceptorsError(runtimeError, request.url);
            }
            throw runtimeError;
          }
        },
      ],
    },
  });
}

/**
 * Parse a non-OK fetch response into a RuntimeError. Tries to read the
 * structured envelope first; if that fails (older backends, non-JSON body)
 * synthesizes one with `code='http_error'` and the raw text as `message`.
 */
export function errorMessageFrom(body: unknown, fallback: string): string {
  if (!body || typeof body !== 'object') return fallback;
  const record = body as Record<string, unknown>;

  const { detail } = record;
  if (typeof detail === 'string' && detail) return detail;
  // FastAPI request validation: [{ loc, msg, type }, ...]
  if (Array.isArray(detail)) {
    const joined = detail
      .map((entry) => (entry as { msg?: unknown } | null)?.msg)
      .filter((msg): msg is string => typeof msg === 'string' && msg.length > 0)
      .join('; ');
    if (joined) return joined;
  }
  // HTTPException(detail={"code", "message", ...}) -- how the runtime's auth
  // dependency refuses a request.
  if (detail && typeof detail === 'object') {
    const nested = (detail as Record<string, unknown>).message;
    if (typeof nested === 'string' && nested) return nested;
  }

  // ErrorEnvelope, nested and flattened spellings.
  const error = record.error;
  if (error && typeof error === 'object') {
    const message = (error as Record<string, unknown>).message;
    if (typeof message === 'string' && message) return message;
  }
  if (typeof error === 'string' && error) return error;
  if (typeof record.message === 'string' && record.message) return record.message;

  return fallback;
}


async function parseRuntimeError(response: Response, requestUrl?: string): Promise<RuntimeError> {
  const requestIdHeader = response.headers.get('X-Request-ID');
  let envelope: RuntimeErrorEnvelope | null = null;
  let fallbackMessage: string | null = null;
  // Read body once. If JSON parse fails, fall back to text.
  const rawText = await response.text();
  if (rawText) {
    try {
      const parsed = JSON.parse(rawText) as Record<string, unknown>;
      fallbackMessage = errorMessageFrom(parsed, rawText);
      if (typeof parsed === 'object' && parsed != null) {
        const detail = parsed.details ?? parsed.detail;
        const nestedDetails = detail && typeof detail === 'object'
          ? detail as Record<string, unknown>
          : null;
        const source = nestedDetails
          && typeof nestedDetails.code === 'string'
          && typeof nestedDetails.message === 'string'
          ? nestedDetails
          : parsed;
        // Standard envelope: { code, message, ... }
        // Compat envelope:   { error, message, ... } (from client_version_incompatible)
        const code = typeof source.code === 'string' ? source.code
          : typeof source.error === 'string' ? source.error
            : null;
        if (code && typeof source.message === 'string') {
          envelope = {
            code,
            message: source.message,
            details: parsed.details,
            request_id:
              typeof parsed.request_id === 'string' && parsed.request_id
                ? parsed.request_id
                : requestIdHeader ?? '',
          };
        }
      }
    } catch {
      // Not JSON — fall through to synthetic envelope below.
    }
  }
  if (envelope == null) {
    envelope = {
      code: 'http_error',
      message: fallbackMessage || rawText || `HTTP ${response.status}`,
      request_id: requestIdHeader ?? '',
    };
  }
  return new RuntimeError(response.status, envelope, requestUrl ?? response.url);
}

/**
 * Send a JSON request to the runtime via ky. Includes identity headers, auth
 * token, and structured error parsing. All interceptors are notified on error.
 *
 * This is the primary transport function for all runtime API calls.
 */
export async function runtimeJson<T>(runtimeUrl: string, path: string, options: JsonOptions = {}): Promise<T> {
  const client = createRuntimeClient(runtimeUrl);
  const kyOptions: Record<string, unknown> = {
    method: options.method ?? 'GET',
    ...(options.timeout !== undefined ? { timeout: options.timeout } : {}),
  };
  if (options.body !== undefined) {
    kyOptions.json = options.body;
  }
  try {
    const response = await client(path, kyOptions);
    if (response.status === 204) {
      return undefined as T;
    }
    const text = await response.text();
    return text ? JSON.parse(text) as T : undefined as T;
  } catch (err) {
    // RuntimeError is already thrown by afterResponse hook — propagate as-is.
    // For network-level failures (DNS, timeout, connection refused), notify interceptors.
    if (!(err instanceof RuntimeError) && !isRuntimeError(err)) {
      const error = err instanceof Error ? err : new Error(String(err));
      notifyInterceptorsNetworkError(error, `${runtimeUrl}${path}`);
    }
    throw err;
  }
}

/** On `GET /api/chats/search`: readable chats the Runtime index has not reached yet. */
export const RUNTIME_INDEX_PENDING_HEADER = 'X-Cairnly-Index-Pending';

/** Raw/streamed transport with the same auth, identity and error contract as JSON. */
export async function runtimeResponse(runtimeUrl: string, path: string, options: Options = {}): Promise<Response> {
  try {
    // Ky clones responses passed to afterResponse hooks, which reads ahead on
    // streams. Validate the original response here so bounded readers can cancel
    // without pulling extra content. The same auth and error interceptors apply.
    const response = await createRuntimeClient(runtimeUrl, true)(path, options);
    if (!response.ok) {
      const error = await parseRuntimeError(response, `${runtimeUrl}${path}`);
      notifyInterceptorsError(error, `${runtimeUrl}${path}`);
      throw error;
    }
    return response;
  } catch (err) {
    if (!isRuntimeError(err)) {
      notifyInterceptorsNetworkError(err instanceof Error ? err : new Error(String(err)), `${runtimeUrl}${path}`);
    }
    throw err;
  }
}

export function normalizeComposerPreferences(
  // `selected_service` is the legacy name for `mode`, still read from old records.
  composerPreferences: (Partial<ComposerPreferences> & { selected_service?: unknown }) | null | undefined,
): ComposerPreferences {
  const legacySelectedService = composerPreferences?.selected_service;
  const mode =
    typeof composerPreferences?.mode === 'string' &&
    composerPreferences.mode.trim().length > 0
      ? composerPreferences.mode.trim()
      : typeof legacySelectedService === 'string' && legacySelectedService.trim().length > 0
        ? legacySelectedService.trim()
      : null;

  const thinkingLevel =
    typeof composerPreferences?.thinking_level === 'string' &&
    composerPreferences.thinking_level.trim().length > 0
      ? composerPreferences.thinking_level.trim().toLowerCase()
      : null;

  const extraToolServerIds = Array.isArray(composerPreferences?.extra_tool_server_ids)
    ? Array.from(
        new Set(
          composerPreferences.extra_tool_server_ids
            .filter((value): value is string => typeof value === 'string')
            .map((value) => value.trim())
            .filter(Boolean),
        ),
      )
    : [];

  const disabledMcpServerIds = Array.isArray(composerPreferences?.disabled_mcp_server_ids)
    ? Array.from(
        new Set(
          composerPreferences.disabled_mcp_server_ids
            .filter((value): value is string => typeof value === 'string')
            .map((value) => value.trim())
            .filter(Boolean),
        ),
      )
    : [];

  const enabledRuntimeDefaultMcpServerIds = Array.isArray(
    composerPreferences?.enabled_runtime_default_mcp_server_ids,
  )
    ? Array.from(
        new Set(
          composerPreferences.enabled_runtime_default_mcp_server_ids
            .filter((value): value is string => typeof value === 'string')
            .map((value) => value.trim())
            .filter(Boolean),
        ),
      )
    : [];

  return {
    harness_id: typeof composerPreferences?.harness_id === 'string' && composerPreferences.harness_id.trim()
      ? composerPreferences.harness_id.trim() : 'cairnly',
    mode,
    llm_id:
      typeof composerPreferences?.llm_id === 'string' && composerPreferences.llm_id.trim().length > 0
        ? composerPreferences.llm_id.trim()
        : null,
    incognito: composerPreferences?.incognito === true,
    // Strict `=== true`: anything unrecognized leaves auto mode off, so a
    // malformed preference can never start auto-approving.
    auto_mode: composerPreferences?.auto_mode === true,
    thinking_level: thinkingLevel,
    extra_tool_server_ids: extraToolServerIds,
    disabled_mcp_server_ids: disabledMcpServerIds,
    enabled_runtime_default_mcp_server_ids: enabledRuntimeDefaultMcpServerIds,
    harness_options: normalizeHarnessOptions(composerPreferences?.harness_options),
  };
}

function normalizeHarnessOptions(value: unknown): Record<string, string | boolean> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value).filter(
      (entry): entry is [string, string | boolean] => typeof entry[1] === 'string' || typeof entry[1] === 'boolean',
    ),
  );
}

function normalizeChatScope(scope: Partial<ChatScope> | null | undefined): ChatScope {
  return {
    kind: scope?.kind === 'global' ? 'global' : 'workspace',
    workspace_root: typeof scope?.workspace_root === 'string' ? scope.workspace_root : null,
    workspace_key: typeof scope?.workspace_key === 'string' ? scope.workspace_key : null,
    workspace_source:
      scope?.workspace_source === 'local' || scope?.workspace_source === 'ssh'
        ? scope.workspace_source
        : null,
    host: typeof scope?.host === 'string' ? scope.host : null,
    user: typeof scope?.user === 'string' ? scope.user : null,
    port: typeof scope?.port === 'number' ? scope.port : null,
    remote_path: typeof scope?.remote_path === 'string' ? scope.remote_path : null,
  };
}

function normalizeChatMessage(message: Partial<ChatMessageRecord>): ChatMessageRecord {
  const normalized: ChatMessageRecord = {
    message_id: typeof message.message_id === 'string' ? message.message_id : '',
    chat_id: typeof message.chat_id === 'string' ? message.chat_id : '',
    role: typeof message.role === 'string' ? message.role : 'assistant',
    content: typeof message.content === 'string' ? message.content : '',
    metadata: message.metadata && typeof message.metadata === 'object' ? message.metadata : {},
    parent_message_id:
      typeof message.parent_message_id === 'string' || message.parent_message_id === null
        ? message.parent_message_id
        : null,
    sequence: typeof message.sequence === 'number' ? message.sequence : null,
    variant_count: typeof message.variant_count === 'number' ? message.variant_count : 1,
    variant_position: typeof message.variant_position === 'number' ? message.variant_position : null,
    content_parts: Array.isArray(message.content_parts) ? message.content_parts : null,
    service_name:
      typeof message.service_name === 'string' || message.service_name === null ? message.service_name : null,
    model_name: typeof message.model_name === 'string' || message.model_name === null ? message.model_name : null,
    finish_reason:
      typeof message.finish_reason === 'string' || message.finish_reason === null
        ? message.finish_reason
        : null,
    error: typeof message.error === 'string' ? message.error : null,
    paused_ms: typeof message.paused_ms === 'number' ? message.paused_ms : null,
    continued_by: typeof message.continued_by === 'string' ? message.continued_by : null,
    usage: message.usage && typeof message.usage === 'object' ? message.usage : null,
    request_params:
      message.request_params && typeof message.request_params === 'object' ? message.request_params : null,
  };
  if (typeof message.created_at === 'string') {
    normalized.created_at = message.created_at;
  }
  if (typeof message.updated_at === 'string') {
    normalized.updated_at = message.updated_at;
  }
  return normalized;
}

export function normalizeChatSummary(chat: Partial<ChatSummary>): ChatSummary {
  const normalized: ChatSummary = {
    chat_id: typeof chat.chat_id === 'string' ? chat.chat_id : '',
    title: typeof chat.title === 'string' ? chat.title : null,
    status: typeof chat.status === 'string' ? chat.status : 'active',
    is_pinned: Boolean(chat.is_pinned),
    metadata: chat.metadata && typeof chat.metadata === 'object' ? chat.metadata : {},
    extra: chat.extra && typeof chat.extra === 'object' ? chat.extra : {},
    model: typeof chat.model === 'string' ? chat.model : 'auto',
    composer_preferences: normalizeComposerPreferences(chat.composer_preferences),
    client_context:
      chat.client_context && typeof chat.client_context === 'object'
        ? (chat.client_context as ClientContext)
        : DEFAULT_CLIENT_CONTEXT,
    scope: normalizeChatScope(chat.scope),
    tool_count: typeof chat.tool_count === 'number' ? chat.tool_count : 0,
    local_tools: Array.isArray(chat.local_tools) ? chat.local_tools : [],
    warnings: Array.isArray(chat.warnings) ? chat.warnings : [],
    pending_plan_slug:
      typeof chat.pending_plan_slug === 'string' ? chat.pending_plan_slug : null,
  };
  if (typeof chat.workspace_id === 'string') {
    normalized.workspace_id = chat.workspace_id;
  }
  if (typeof chat.workspace_root === 'string') {
    normalized.workspace_root = chat.workspace_root;
  }
  if (chat.cumulative_usage && typeof chat.cumulative_usage === 'object') {
    normalized.cumulative_usage = chat.cumulative_usage as ChatSummary['cumulative_usage'];
  }
  if (typeof chat.context_tokens_estimate === 'number') {
    normalized.context_tokens_estimate = chat.context_tokens_estimate;
  }
  if (typeof chat.cwd === 'string') {
    normalized.cwd = chat.cwd;
  }
  if (typeof chat.mcp_config_path === 'string' || chat.mcp_config_path === null) {
    normalized.mcp_config_path = chat.mcp_config_path;
  }
  if (typeof chat.instructions_path === 'string' || chat.instructions_path === null) {
    normalized.instructions_path = chat.instructions_path;
  }
  if (typeof chat.created_at === 'string') {
    normalized.created_at = chat.created_at;
  }
  if (typeof chat.updated_at === 'string') {
    normalized.updated_at = chat.updated_at;
  }
  return normalized;
}

export function normalizeChatRecord(chat: Partial<ChatRecord>): ChatRecord {
  return {
    ...normalizeChatSummary(chat),
    messages: Array.isArray(chat.messages) ? chat.messages.map(normalizeChatMessage) : [],
    // Preserve a suspended deferred interaction so a reloaded chat re-renders the card.
    pending_deferred: chat.pending_deferred ?? null,
    background_tasks: Array.isArray(chat.background_tasks) ? chat.background_tasks : [],
    task_monitors: Array.isArray(chat.task_monitors) ? chat.task_monitors : [],
    subagent_tasks: Array.isArray(chat.subagent_tasks) ? chat.subagent_tasks : [],
    task_elicitations: Array.isArray(chat.task_elicitations) ? chat.task_elicitations : [],
    interrupted_tasks: Array.isArray(chat.interrupted_tasks) ? chat.interrupted_tasks : [],
    history_before: typeof chat.history_before === 'string' ? chat.history_before : null,
  };
}

export async function fetchModels(runtimeUrl: string): Promise<ModelInfo[]> {
  const payload = await runtimeJson<{ data?: ModelInfo[] }>(runtimeUrl, '/api/models');
  return payload.data ?? [];
}

export async function fetchExecutionHarnesses(runtimeUrl: string): Promise<HarnessDescriptor[]> {
  return runtimeJson<HarnessDescriptor[]>(runtimeUrl, '/api/execution-harnesses');
}

/**
 * An external harness's own settings with their current values: a chat's live
 * session when it already has the chat's picks, otherwise a probe session in
 * the workspace (the home folder before a project is chosen). The picks are
 * sent because what an agent offers can depend on them.
 */
export async function fetchExecutionHarnessOptions(
  runtimeUrl: string,
  harnessId: string,
  options: { workspaceId?: string | null; chatId?: string | null; picks?: Record<string, string | boolean> } = {},
): Promise<HarnessOption[]> {
  const query = new URLSearchParams();
  if (options.workspaceId) query.set('workspace_id', options.workspaceId);
  if (options.chatId) query.set('chat_id', options.chatId);
  if (options.picks && Object.keys(options.picks).length) query.set('picks', JSON.stringify(options.picks));
  return runtimeJson<HarnessOption[]>(
    runtimeUrl,
    `/api/execution-harnesses/${encodeURIComponent(harnessId)}/options?${query}`,
  );
}

/** An external agent's own slash commands: its live session's, or a fresh probe's. */
export async function fetchExecutionHarnessCommands(
  runtimeUrl: string,
  harnessId: string,
  options: { workspaceId?: string | null; chatId?: string | null } = {},
): Promise<HarnessCommand[]> {
  const query = new URLSearchParams();
  if (options.workspaceId) query.set('workspace_id', options.workspaceId);
  if (options.chatId) query.set('chat_id', options.chatId);
  return runtimeJson<HarnessCommand[]>(
    runtimeUrl,
    `/api/execution-harnesses/${encodeURIComponent(harnessId)}/commands?${query}`,
  );
}

/** The agents the official ACP registry lists, marked with whether this runtime can install each. */
export async function fetchAcpRegistry(runtimeUrl: string, refresh = false): Promise<AcpRegistryAgent[]> {
  return runtimeJson<AcpRegistryAgent[]>(runtimeUrl, `/api/acp/registry${refresh ? '?refresh=true' : ''}`, { timeout: 60_000 });
}

/** The agents set up on a runtime (built-in, registry and local), enabled or not. */
export async function fetchAcpAgents(runtimeUrl: string): Promise<AcpAgentEntry[]> {
  return runtimeJson<AcpAgentEntry[]>(runtimeUrl, '/api/acp/agents');
}

export async function putAcpAgent(runtimeUrl: string, id: string, input: AcpAgentInput): Promise<AcpAgentEntry> {
  return runtimeJson<AcpAgentEntry>(runtimeUrl, `/api/acp/agents/${encodeURIComponent(id)}`, { method: 'PUT', body: input });
}

export async function deleteAcpAgent(runtimeUrl: string, id: string): Promise<void> {
  await runtimeJson<void>(runtimeUrl, `/api/acp/agents/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

/** Download or install a registry agent; can take minutes for a large binary. */
export async function installAcpAgent(runtimeUrl: string, id: string): Promise<AcpAgentEntry> {
  return runtimeJson<AcpAgentEntry>(runtimeUrl, `/api/acp/agents/${encodeURIComponent(id)}/install`, { method: 'POST', timeout: 20 * 60_000 });
}

/** Ask the agent to sign in with one of its `agent` methods, then check it again. */
export async function signInAcpAgent(runtimeUrl: string, id: string, methodId: string, workspaceId?: string | null): Promise<AcpAgentCheck> {
  const query = workspaceId ? `?workspace_id=${encodeURIComponent(workspaceId)}` : '';
  return runtimeJson<AcpAgentCheck>(runtimeUrl, `/api/acp/agents/${encodeURIComponent(id)}/sign-in${query}`, {
    method: 'POST',
    body: { method_id: methodId },
    timeout: 11 * 60_000,
  });
}

/** Start the agent and a session: ready, or why not (often, how to sign in). */
export async function checkAcpAgent(runtimeUrl: string, id: string, workspaceId?: string | null): Promise<AcpAgentCheck> {
  const query = workspaceId ? `?workspace_id=${encodeURIComponent(workspaceId)}` : '';
  return runtimeJson<AcpAgentCheck>(runtimeUrl, `/api/acp/agents/${encodeURIComponent(id)}/check${query}`, { method: 'POST', timeout: 120_000 });
}

export async function browseFilesystem(
  runtimeUrl: string,
  path: string,
): Promise<FilesystemBrowseResult> {
  return runtimeJson<FilesystemBrowseResult>(runtimeUrl, '/api/filesystem/browse', {
    method: 'POST',
    body: { path },
  });
}

// ---------------------------------------------------------------------------
// Workspace-scoped chat API
// ---------------------------------------------------------------------------

export async function createChat(
  runtimeUrl: string,
  workspaceId: string,
  {
    title,
    titleIsPlaceholder,
    composerPreferences,
    clientContext,
  }: {
    title?: string | null;
    /**
     * The title stands in until the runtime names the chat from its first
     * prompt with the chat's own model (e.g. the prompt cut short).
     */
    titleIsPlaceholder?: boolean;
    composerPreferences: ComposerPreferences;
    clientContext?: ClientContext | null;
    /** @deprecated path data is owned by the workspace row; this field is ignored. */
    cwd?: string;
  },
): Promise<ChatSummary> {
  const chat = await runtimeJson<Partial<ChatSummary>>(runtimeUrl, `/api/workspaces/${workspaceId}/chats`, {
    method: 'POST',
    body: {
      title: title ?? null,
      title_is_placeholder: titleIsPlaceholder || undefined,
      composer_preferences: composerPreferences,
      client_context: clientContext ?? undefined,
    },
  });
  return normalizeChatSummary(chat);
}

export async function updateChat(
  runtimeUrl: string,
  workspaceId: string,
  chatId: string,
  body: {
    title?: string | null;
    /** A title sent without this is a rename, which the runtime never replaces. */
    titleIsPlaceholder?: boolean;
    isPinned?: boolean | null;
    composerPreferences?: ComposerPreferences | null;
    /** Mark the chat done (or not); not counted as activity (`extra.done_at`). */
    done?: boolean | null;
  },
): Promise<ChatSummary> {
  const base = `/api/workspaces/${workspaceId}/chats`;
  const chat = await runtimeJson<Partial<ChatSummary>>(runtimeUrl, `${base}/${chatId}`, {
    method: 'PATCH',
    body: {
      title: body.title ?? undefined,
      title_is_placeholder: body.titleIsPlaceholder || undefined,
      is_pinned: body.isPinned ?? undefined,
      composer_preferences: body.composerPreferences ?? undefined,
      done: body.done ?? undefined,
    },
  });
  return normalizeChatSummary(chat);
}

/** The user's likely next prompt after a chat's newest finished reply. */
export type PromptSuggestion = {
  /** The reply it follows. */
  message_id: string;
  /**
   * Null when there is none: no clear next step, a plan awaiting review, or a
   * reply that is too old or no longer the chat's newest finished one.
   */
  prompt: string | null;
};

/**
 * Ask the runtime what the user will likely ask next after the reply
 * `messageId`, the chat's newest finished one. The chat's own model answers
 * once per reply; asking again reads the runtime's cache. A call that failed
 * throws (503), so the caller can ask again.
 */
export async function suggestNextPrompt(
  runtimeUrl: string,
  workspaceId: string,
  chatId: string,
  messageId: string,
): Promise<PromptSuggestion> {
  const result = await runtimeJson<Partial<PromptSuggestion> | undefined>(
    runtimeUrl,
    `/api/workspaces/${workspaceId}/chats/${chatId}/prompt-suggestion`,
    { method: 'POST', body: { message_id: messageId } },
  );
  return { message_id: result?.message_id ?? messageId, prompt: result?.prompt ?? null };
}

/** How many of a chat's newest turns to open it with; older ones page in. */
export const CHAT_OPEN_TURNS = 8;
/** How many earlier turns each `fetchChatHistory` page brings. */
export const CHAT_HISTORY_PAGE_TURNS = 10;

/**
 * The chat with its transcript. With `turns`, only its newest turns: a long
 * chat then opens in time that grows with the turns shown, not with its whole
 * history, and `history_before` pages back through `fetchChatHistory`.
 */
export async function fetchChat(
  runtimeUrl: string,
  workspaceId: string,
  chatId: string,
  options: { turns?: number } = {},
): Promise<ChatRecord> {
  const base = `/api/workspaces/${workspaceId}/chats`;
  const query = options.turns ? `?turns=${options.turns}` : '';
  const chat = await runtimeJson<Partial<ChatRecord>>(runtimeUrl, `${base}/${chatId}${query}`);
  return normalizeChatRecord(chat);
}

/** Manual compaction can wait on a model; never automatically retry this mutation. */
export async function compactChat(runtimeUrl: string, workspaceId: string, chatId: string): Promise<{ status: 'completed' | 'skipped' }> {
  return runtimeJson(runtimeUrl, `/api/workspaces/${encodeURIComponent(workspaceId)}/chats/${encodeURIComponent(chatId)}/compact`, {
    method: 'POST', timeout: 310_000,
  });
}

export type ChatContextCategoryId =
  | 'messages'
  | 'system_prompt'
  | 'system_tools'
  | 'mcp_tools'
  | 'memory'
  | 'skills'
  | 'mcp_instructions';

/** What fills a chat's context, as of its last measured request (`GET …/context`). */
export type ChatContextBreakdown = {
  context_window: number | null;
  used_tokens: number;
  /** Where automatic compaction starts; null without a window. */
  auto_compact_tokens: number | null;
  /** False until a request was measured: only the total is known then. */
  measured: boolean;
  /** The provider's input count for the last request, and the part served from its cache. */
  request_tokens?: number | null;
  cached_tokens?: number | null;
  categories: { id: ChatContextCategoryId; tokens: number; count?: number | null }[];
  mcp_servers: { server: string; tools: number; tokens: number }[];
};

export async function fetchChatContext(runtimeUrl: string, workspaceId: string, chatId: string): Promise<ChatContextBreakdown> {
  return runtimeJson(runtimeUrl, `/api/workspaces/${encodeURIComponent(workspaceId)}/chats/${encodeURIComponent(chatId)}/context`);
}

/**
 * The `turns` turns before a `history_before` cursor. Throws a 409
 * `RuntimeError` when the chat was edited or truncated since the cursor was
 * issued; reopen the chat's newest turns then.
 */
export async function fetchChatHistory(
  runtimeUrl: string,
  workspaceId: string,
  chatId: string,
  { before, turns = CHAT_HISTORY_PAGE_TURNS }: { before: string; turns?: number },
): Promise<ChatHistoryPage> {
  const query = new URLSearchParams({ before, turns: String(turns) });
  const page = await runtimeJson<Partial<ChatHistoryPage>>(
    runtimeUrl,
    `/api/workspaces/${workspaceId}/chats/${chatId}/history?${query}`,
  );
  return {
    messages: Array.isArray(page.messages) ? page.messages.map(normalizeChatMessage) : [],
    before: typeof page.before === 'string' ? page.before : null,
  };
}

export async function fetchChatTodos(
  runtimeUrl: string,
  workspaceId: string,
  chatId: string,
): Promise<Todo[]> {
  const base = `/api/workspaces/${workspaceId}/chats`;
  const todos = await runtimeJson<unknown>(runtimeUrl, `${base}/${chatId}/todos`);
  return normalizeTodos(todos);
}

export async function getCustomization(
  runtimeUrl: string,
): Promise<CustomizationSettings> {
  return runtimeJson<CustomizationSettings>(runtimeUrl, '/api/customization');
}

export async function updateCustomization(
  runtimeUrl: string,
  customization: UpdateCustomizationRequest,
): Promise<CustomizationSettings> {
  return runtimeJson<CustomizationSettings>(runtimeUrl, '/api/customization', {
    method: 'PUT',
    body: customization,
  });
}

export async function listWorkspaceMemory(
  runtimeUrl: string,
  workspaceId: string,
): Promise<WorkspaceMemoryIndexResponse> {
  return runtimeJson<WorkspaceMemoryIndexResponse>(
    runtimeUrl,
    `/api/workspaces/${workspaceId}/memory`,
  );
}

export async function listGlobalMemory(
  runtimeUrl: string,
): Promise<WorkspaceMemoryIndexResponse> {
  return runtimeJson<WorkspaceMemoryIndexResponse>(runtimeUrl, '/api/memory');
}

export async function getGlobalMemoryFile(
  runtimeUrl: string,
  path: string,
): Promise<WorkspaceMemoryFileResponse> {
  return runtimeJson<WorkspaceMemoryFileResponse>(
    runtimeUrl,
    `/api/memory/${encodeURIComponent(path)}`,
  );
}

export async function getWorkspaceMemoryFile(
  runtimeUrl: string,
  workspaceId: string,
  path: string,
): Promise<WorkspaceMemoryFileResponse> {
  return runtimeJson<WorkspaceMemoryFileResponse>(
    runtimeUrl,
    `/api/workspaces/${workspaceId}/memory/${encodeURIComponent(path)}`,
  );
}

/**
 * A project's settings document, stored by its runtime at
 * `<data dir>/workspaces/<id>/settings.json`. Open-ended by design: clients
 * own the keys they write (Desktop: `label`, `appearance`), and later
 * project-level settings join without a migration. `version` is managed by
 * the runtime.
 */
export type ProjectSettingsDocument = { version?: number } & Record<string, unknown>;

export async function getProjectSettings(
  runtimeUrl: string,
  workspaceId: string,
): Promise<ProjectSettingsDocument> {
  return runtimeJson<ProjectSettingsDocument>(
    runtimeUrl,
    `/api/workspaces/${encodeURIComponent(workspaceId)}/settings`,
  );
}

/** Merge top-level keys into a project's settings; a `null` value removes the key. */
export async function updateProjectSettings(
  runtimeUrl: string,
  workspaceId: string,
  patch: Record<string, unknown>,
): Promise<ProjectSettingsDocument> {
  return runtimeJson<ProjectSettingsDocument>(
    runtimeUrl,
    `/api/workspaces/${encodeURIComponent(workspaceId)}/settings`,
    { method: 'PATCH', body: patch },
  );
}

export async function fetchMcpAppResource(
  runtimeUrl: string,
  resourceUri: string,
  serverId: string,
  workspaceId?: string | null,
): Promise<McpAppResourceResponse> {
  const params = new URLSearchParams({ uri: resourceUri, server_id: serverId });
  if (workspaceId) {
    params.set('workspace_id', workspaceId);
  }
  return runtimeJson<McpAppResourceResponse>(
    runtimeUrl,
    `/api/mcp-apps/resource?${params.toString()}`,
  );
}

export async function deleteChat(
  runtimeUrl: string,
  workspaceId: string,
  chatId: string,
): Promise<void> {
  const base = `/api/workspaces/${workspaceId}/chats`;
  await runtimeJson<{ status?: string }>(runtimeUrl, `${base}/${chatId}`, {
    method: 'DELETE',
  });
}

export async function listChats(
  runtimeUrl: string,
  workspaceId: string,
  options: { limit?: number } = {},
): Promise<ChatSummary[]> {
  const base = `/api/workspaces/${workspaceId}/chats`;
  const params = new URLSearchParams();
  if (typeof options.limit === 'number') {
    params.set('limit', String(options.limit));
  }
  const suffix = params.size > 0 ? `?${params.toString()}` : '';
  const chats = await runtimeJson<Array<Partial<ChatSummary>>>(runtimeUrl, `${base}${suffix}`);
  return chats.map(normalizeChatSummary);
}

/** How a chat list orders the chats after the pinned ones. */
export type ChatListSort = 'recent' | 'created' | 'name';

/**
 * One page of chats across workspaces, pinned first and then by `sort`, each
 * carrying its `workspace_id`. `workspaceIds` keeps to the workspaces a client
 * lists (the runtime still holds forgotten ones); leave it out for them all.
 */
export async function listAllChats(
  runtimeUrl: string,
  options: {
    workspaceIds?: readonly string[];
    sort?: ChatListSort;
    limit?: number;
    offset?: number;
  } = {},
): Promise<ChatSummary[]> {
  if (options.workspaceIds?.length === 0) return [];
  const params = chatPageParams(options);
  if (options.sort) params.set('sort', options.sort);
  const suffix = params.size > 0 ? `?${params.toString()}` : '';
  const chats = await runtimeJson<Array<Partial<ChatSummary>>>(runtimeUrl, `/api/chats${suffix}`);
  return chats.map(normalizeChatSummary);
}

/** The query a page of chats across workspaces shares. */
function chatPageParams(options: {
  workspaceIds?: readonly string[];
  limit?: number;
  offset?: number;
}): URLSearchParams {
  const params = new URLSearchParams();
  for (const workspaceId of options.workspaceIds ?? []) {
    params.append('workspace_id', workspaceId);
  }
  if (typeof options.limit === 'number') params.set('limit', String(options.limit));
  if (typeof options.offset === 'number') params.set('offset', String(options.offset));
  return params;
}

/**
 * The recycle bin: archived chats that can come back, the most recently
 * archived first, each carrying its `workspace_id`. `updated_at` is when each
 * was archived.
 */
export async function listArchivedChats(
  runtimeUrl: string,
  options: { workspaceIds?: readonly string[]; limit?: number; offset?: number } = {},
): Promise<ChatSummary[]> {
  if (options.workspaceIds?.length === 0) return [];
  const params = chatPageParams(options);
  const suffix = params.size > 0 ? `?${params.toString()}` : '';
  const chats = await runtimeJson<Array<Partial<ChatSummary>>>(runtimeUrl, `/api/chats/archived${suffix}`);
  return chats.map(normalizeChatSummary);
}

/** Bring an archived chat back from the recycle bin. */
export async function restoreChat(
  runtimeUrl: string,
  workspaceId: string,
  chatId: string,
): Promise<ChatSummary> {
  const chat = await runtimeJson<Partial<ChatSummary>>(
    runtimeUrl,
    `/api/workspaces/${workspaceId}/chats/${chatId}/restore`,
    { method: 'POST' },
  );
  return normalizeChatSummary(chat);
}

/** Delete an archived chat for good; the runtime refuses a live one (409). */
export async function purgeChat(runtimeUrl: string, workspaceId: string, chatId: string): Promise<void> {
  await runtimeJson<unknown>(runtimeUrl, `/api/workspaces/${workspaceId}/chats/${chatId}/purge`, {
    method: 'POST',
  });
}

/** Empty the recycle bin for the given workspaces; resolves to how many chats went. */
export async function purgeArchivedChats(
  runtimeUrl: string,
  options: { workspaceIds?: readonly string[] } = {},
): Promise<number> {
  if (options.workspaceIds?.length === 0) return 0;
  const result = await runtimeJson<{ purged?: number }>(runtimeUrl, '/api/chats/archived/purge', {
    method: 'POST',
    body: { workspace_ids: options.workspaceIds ? [...options.workspaceIds] : null },
  });
  return typeof result?.purged === 'number' ? result.purged : 0;
}

export async function fetchLatestChat(
  runtimeUrl: string,
  workspaceId: string,
): Promise<ChatSummary | null> {
  const base = `/api/workspaces/${workspaceId}/chats`;
  const chat = await runtimeJson<Partial<ChatSummary> | null>(runtimeUrl, `${base}/latest`);
  return chat ? normalizeChatSummary(chat) : null;
}

export async function searchChats(
  runtimeUrl: string,
  workspaceId: string,
  query: string,
  options: { limit?: number } = {},
): Promise<ChatSummary[]> {
  const base = `/api/workspaces/${workspaceId}/chats`;
  const limit = options.limit ?? 20;
  const params = new URLSearchParams({ q: query, limit: String(limit) });
  const chats = await runtimeJson<Array<Partial<ChatSummary>>>(runtimeUrl, `${base}/search?${params.toString()}`);
  return chats.map(normalizeChatSummary);
}

export async function fetchPinnedChats(
  runtimeUrl: string,
  workspaceId: string,
): Promise<ChatSummary[]> {
  const base = `/api/workspaces/${workspaceId}/chats`;
  const chats = await runtimeJson<Array<Partial<ChatSummary>>>(runtimeUrl, `${base}/pinned`);
  return chats.map(normalizeChatSummary);
}

export async function fetchChatMessages(
  runtimeUrl: string,
  workspaceId: string,
  chatId: string,
): Promise<ChatMessageRecord[]> {
  const base = `/api/workspaces/${workspaceId}/chats`;
  const messages = await runtimeJson<Array<Partial<ChatMessageRecord>>>(runtimeUrl, `${base}/${chatId}/messages`);
  return messages.map(normalizeChatMessage);
}

export async function fetchMessageVariants(
  runtimeUrl: string,
  workspaceId: string,
  chatId: string,
  messageId: string,
): Promise<ChatMessageRecord[]> {
  const base = `/api/workspaces/${workspaceId}/chats`;
  const messages = await runtimeJson<Array<Partial<ChatMessageRecord>>>(
    runtimeUrl,
    `${base}/${chatId}/messages/${messageId}/variants`,
  );
  return messages.map(normalizeChatMessage);
}

export async function selectVariant(
  runtimeUrl: string,
  workspaceId: string,
  chatId: string,
  messageId: string,
): Promise<ChatMessageRecord[]> {
  const base = `/api/workspaces/${workspaceId}/chats`;
  const messages = await runtimeJson<Array<Partial<ChatMessageRecord>>>(
    runtimeUrl,
    `${base}/${chatId}/messages/${messageId}/select`,
    { method: 'POST' },
  );
  return messages.map(normalizeChatMessage);
}

export async function forkChat(
  runtimeUrl: string,
  workspaceId: string,
  chatId: string,
  forkAtMessageId: string,
): Promise<ChatSummary> {
  const base = `/api/workspaces/${workspaceId}/chats`;
  const chat = await runtimeJson<Partial<ChatSummary>>(runtimeUrl, `${base}/${chatId}/fork`, {
    method: 'POST',
    body: { fork_at_message_id: forkAtMessageId },
  });
  return normalizeChatSummary(chat);
}

/** The chat's current web share, or `{ share: null }` when it isn't shared. */
export async function fetchChatShare(
  runtimeUrl: string,
  workspaceId: string,
  chatId: string,
): Promise<ChatShareStatus> {
  return await runtimeJson<ChatShareStatus>(runtimeUrl, `/api/workspaces/${workspaceId}/chats/${chatId}/share`);
}

/** Publish the chat's transcript to the web client; sharing again refreshes the same link. */
export async function shareChat(runtimeUrl: string, workspaceId: string, chatId: string): Promise<ChatShare> {
  return await runtimeJson<ChatShare>(runtimeUrl, `/api/workspaces/${workspaceId}/chats/${chatId}/share`, {
    method: 'POST',
  });
}

/** Delete the chat's share link; it stops working for everyone. */
export async function deleteChatShare(
  runtimeUrl: string,
  workspaceId: string,
  chatId: string,
): Promise<ChatShareStatus> {
  return await runtimeJson<ChatShareStatus>(runtimeUrl, `/api/workspaces/${workspaceId}/chats/${chatId}/share`, {
    method: 'DELETE',
  });
}

function artifactPath(artifactId: string): string {
  return `/api/artifacts/${encodeURIComponent(artifactId)}`;
}

/**
 * The user's artifacts (files in the runtime data dir, outliving their
 * workspaces), most recently changed first; `workspaceIds` keeps to those
 * made in some workspaces.
 */
export async function fetchArtifacts(
  runtimeUrl: string,
  options: { workspaceIds?: readonly string[]; kinds?: readonly ArtifactKind[] } = {},
): Promise<ArtifactLibraryItem[]> {
  const params = new URLSearchParams();
  for (const id of options.workspaceIds ?? []) params.append('workspace_id', id);
  for (const kind of options.kinds ?? []) params.append('kind', kind);
  const query = params.toString();
  return await runtimeJson<ArtifactLibraryItem[]>(runtimeUrl, `/api/artifacts${query ? `?${query}` : ''}`);
}

/** One artifact with its file's current content. */
export async function fetchArtifact(runtimeUrl: string, artifactId: string): Promise<ArtifactDetail> {
  return await runtimeJson<ArtifactDetail>(runtimeUrl, artifactPath(artifactId));
}

/**
 * Rename the artifact (its file keeps its name), and/or hand it to the chat
 * that will work on it next so that chat's workspace lists it. Its web link
 * survives the move.
 */
export async function updateArtifact(
  runtimeUrl: string,
  artifactId: string,
  update: { title?: string; workspaceId?: string; chatId?: string },
): Promise<ArtifactSummary> {
  const body: Record<string, string> = {};
  if (update.title !== undefined) body.title = update.title;
  if (update.workspaceId !== undefined) body.workspace_id = update.workspaceId;
  if (update.chatId !== undefined) body.chat_id = update.chatId;
  return await runtimeJson<ArtifactSummary>(runtimeUrl, artifactPath(artifactId), { method: 'PATCH', body });
}

/**
 * Copy a shared artifact (public, or a link the user has) into the user's own
 * artifacts, to edit and build on; given a workspace and chat, straight into
 * that chat.
 */
export async function cloneSharedArtifact(
  runtimeUrl: string,
  shareId: string,
  into?: { workspaceId: string; chatId: string },
): Promise<ArtifactDetail> {
  return await runtimeJson<ArtifactDetail>(runtimeUrl, '/api/artifacts/clone', {
    method: 'POST',
    body: into ? { share_id: shareId, workspace_id: into.workspaceId, chat_id: into.chatId } : { share_id: shareId },
  });
}

/** The artifact's assets (images and fonts in its `assets/` folder) with their content. */
export async function fetchArtifactAssets(runtimeUrl: string, artifactId: string): Promise<ArtifactAsset[]> {
  const result = await runtimeJson<{ assets: ArtifactAsset[] }>(runtimeUrl, `${artifactPath(artifactId)}/assets`);
  return result.assets;
}

/** The artifact as a zip: its file and its `assets/` folder, as it would open from disk. */
export async function fetchArtifactArchive(runtimeUrl: string, artifactId: string): Promise<Blob> {
  const response = await runtimeResponse(runtimeUrl, `${artifactPath(artifactId)}/archive`);
  return await response.blob();
}

/**
 * Fork one of the user's artifacts: a copy to change without touching the
 * original, which it remembers; given a workspace and chat, straight into it.
 */
export async function forkArtifact(
  runtimeUrl: string,
  artifactId: string,
  fork: { title?: string; into?: { workspaceId: string; chatId: string } } = {},
): Promise<ArtifactDetail> {
  const body: Record<string, string> = {};
  if (fork.title !== undefined) body.title = fork.title;
  if (fork.into) {
    body.workspace_id = fork.into.workspaceId;
    body.chat_id = fork.into.chatId;
  }
  return await runtimeJson<ArtifactDetail>(runtimeUrl, `${artifactPath(artifactId)}/fork`, { method: 'POST', body });
}

/** Delete the artifact and its file (and its share link first, if it has one). */
export async function deleteArtifact(runtimeUrl: string, artifactId: string): Promise<void> {
  await runtimeJson<void>(runtimeUrl, artifactPath(artifactId), { method: 'DELETE' });
}

/** The artifact's current web share, or `{ share: null }` when it isn't shared. */
export async function fetchArtifactShare(runtimeUrl: string, artifactId: string): Promise<ArtifactShareStatus> {
  return await runtimeJson<ArtifactShareStatus>(runtimeUrl, `${artifactPath(artifactId)}/share`);
}

/**
 * Publish the artifact file as it is now; sharing again refreshes the same
 * link. `visibility` picks who may find it: anyone with the link (`link`) or
 * also everyone browsing the public gallery (`public`); omitted, a new link is
 * `link` and an existing one keeps its visibility.
 */
export async function shareArtifact(
  runtimeUrl: string,
  artifactId: string,
  options: { visibility?: ArtifactVisibility } = {},
): Promise<ArtifactShare> {
  return await runtimeJson<ArtifactShare>(runtimeUrl, `${artifactPath(artifactId)}/share`, {
    method: 'POST',
    ...(options.visibility ? { body: { visibility: options.visibility } } : {}),
  });
}

/** Delete the artifact's share link; it stops working for everyone. */
export async function deleteArtifactShare(runtimeUrl: string, artifactId: string): Promise<ArtifactShareStatus> {
  return await runtimeJson<ArtifactShareStatus>(runtimeUrl, `${artifactPath(artifactId)}/share`, {
    method: 'DELETE',
  });
}

/** List the shared artifact in the public gallery, or take it out again (it must have a link). */
export async function setArtifactShareVisibility(
  runtimeUrl: string,
  artifactId: string,
  visibility: ArtifactVisibility,
): Promise<ArtifactShare> {
  return await runtimeJson<ArtifactShare>(runtimeUrl, `${artifactPath(artifactId)}/share`, {
    method: 'PATCH',
    body: { visibility },
  });
}

/** Artifacts people made public, most popular first (likes minus dislikes, plus copies; newest among equals). */
export async function fetchPublicArtifacts(
  runtimeUrl: string,
  options: { kind?: ArtifactKind | null; limit?: number; offset?: number } = {},
): Promise<PublicArtifactPage> {
  const params = new URLSearchParams();
  if (options.kind) params.set('kind', options.kind);
  if (options.limit) params.set('limit', String(options.limit));
  if (options.offset) params.set('offset', String(options.offset));
  const query = params.toString();
  return await runtimeJson<PublicArtifactPage>(runtimeUrl, `/api/artifacts/public${query ? `?${query}` : ''}`);
}

/** Like (1), dislike (-1) or clear (0) the user's vote on a public artifact; answers it with fresh counts. */
export async function voteOnSharedArtifact(
  runtimeUrl: string,
  shareId: string,
  value: ArtifactVote,
): Promise<PublicArtifact> {
  return await runtimeJson<PublicArtifact>(runtimeUrl, `/api/artifacts/shared/${encodeURIComponent(shareId)}/vote`, {
    method: 'PUT',
    body: { value },
  });
}

/** A shared artifact by its share id, with its content. */
export async function fetchSharedArtifact(runtimeUrl: string, shareId: string): Promise<PublicArtifactDetail> {
  return await runtimeJson<PublicArtifactDetail>(runtimeUrl, `/api/artifacts/shared/${encodeURIComponent(shareId)}`);
}

function modelContextLength(model: Record<string, unknown>): number | null {
  for (const key of ['context_length', 'max_input_tokens', 'max_tokens', 'context_window']) {
    const value = Number(model[key]);
    if (Number.isFinite(value) && value > 0) return value;
  }
  return null;
}

function normalizeStoreLlmsFromModelsPayload(payload: { data?: Array<Record<string, unknown>> }): StoreLlm[] {
  const models = Array.isArray(payload.data) ? payload.data : [];
  return models.flatMap((model) => {
    const id = model.id;
    if (typeof id !== 'string' || !id) return [];
    const entry: StoreLlm = {
      llm_id: id,
      display_name: typeof model.display_name === 'string' && model.display_name
        ? model.display_name
        : id,
    };
    if (typeof model.model_name === 'string' && model.model_name) {
      entry.model_name = model.model_name;
    }
    if (typeof model.provider_id === 'string' && model.provider_id) {
      entry.provider_id = model.provider_id;
    }
    if (typeof model.provider_kind === 'string' && model.provider_kind) {
      entry.provider_kind = model.provider_kind as StoreLlm['provider_kind'];
    }
    if (typeof model.provider_label === 'string' && model.provider_label) {
      entry.provider_label = model.provider_label;
    }
    if (typeof model.readonly === 'boolean') {
      entry.readonly = model.readonly;
    }
    if (typeof model.runtime_managed === 'boolean') {
      entry.runtime_managed = model.runtime_managed;
    }
    if (typeof model.incognito === 'boolean') {
      entry.incognito = model.incognito;
    }
    if (typeof model.description === 'string') entry.description = model.description;
    if (model.description_i18n && typeof model.description_i18n === 'object') {
      entry.description_i18n = Object.fromEntries(
        Object.entries(model.description_i18n).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
      );
    }
    if (typeof model.default_reasoning_effort === 'string') {
      entry.default_reasoning_effort = model.default_reasoning_effort;
    }
    if (typeof model.supports_reasoning === 'boolean') {
      entry.supports_reasoning = model.supports_reasoning;
    }
    if (Array.isArray(model.reasoning_levels)) {
      entry.reasoning_levels = model.reasoning_levels.filter(
        (level): level is string => typeof level === 'string',
      );
    }
    if (typeof model.image_assistance_model_id === 'string' || model.image_assistance_model_id === null) {
      entry.image_assistance_model_id = model.image_assistance_model_id;
    }
    if (typeof model.supports_image_input === 'boolean') {
      entry.supports_image_input = model.supports_image_input;
    }
    if (typeof model.supports_document_input === 'boolean') {
      entry.supports_document_input = model.supports_document_input;
    }
    if (typeof model.supports_multiple_system_messages === 'boolean') {
      entry.supports_multiple_system_messages = model.supports_multiple_system_messages;
    }
    const contextLength = modelContextLength(model);
    if (contextLength != null) {
      entry.context_length = contextLength;
    }
    return [entry];
  });
}

export async function fetchStoreLlms(runtimeUrl: string, incognito = false): Promise<StoreLlm[]> {
  const payload = await runtimeJson<{ data?: Array<Record<string, unknown>> }>(
    runtimeUrl,
    `/llm/v1/models?incognito=${incognito ? 'true' : 'false'}`,
  );
  return normalizeStoreLlmsFromModelsPayload(payload);
}

export async function fetchLlmProviderPresets(runtimeUrl: string): Promise<LlmProviderPresetCatalog> {
  return await runtimeJson<LlmProviderPresetCatalog>(runtimeUrl, '/api/llm/provider-presets');
}

export async function refreshLlmCatalogAssets(runtimeUrl: string): Promise<{ provider_presets: boolean; prices: boolean }> {
  return await runtimeJson<{ provider_presets: boolean; prices: boolean }>(
    runtimeUrl,
    '/api/llm/refresh-catalog-assets',
    { method: 'POST' },
  );
}

export async function fetchLlmProviders(
  runtimeUrl: string,
  includeSystem = true,
  incognito = false,
): Promise<LlmProvider[]> {
  return await runtimeJson<LlmProvider[]>(
    runtimeUrl,
    `/api/llm/providers?include_system=${includeSystem ? 'true' : 'false'}&incognito=${incognito ? 'true' : 'false'}`,
  );
}

export async function createLlmProvider(
  runtimeUrl: string,
  body: CreateLlmProviderRequest,
): Promise<LlmProvider> {
  return await runtimeJson<LlmProvider>(runtimeUrl, '/api/llm/providers', {
    method: 'POST',
    body,
  });
}

export async function updateLlmProvider(
  runtimeUrl: string,
  providerId: string,
  body: UpdateLlmProviderRequest,
): Promise<LlmProvider> {
  return await runtimeJson<LlmProvider>(runtimeUrl, `/api/llm/providers/${encodeURIComponent(providerId)}`, {
    method: 'PATCH',
    body,
  });
}

export async function deleteLlmProvider(runtimeUrl: string, providerId: string): Promise<void> {
  await runtimeJson<void>(runtimeUrl, `/api/llm/providers/${encodeURIComponent(providerId)}`, {
    method: 'DELETE',
  });
}

export async function discoverLlmProviderModels(
  runtimeUrl: string,
  providerId: string,
): Promise<DiscoveredLlmModel[]> {
  const payload = await runtimeJson<{ models?: DiscoveredLlmModel[] }>(
    runtimeUrl,
    `/api/llm/providers/${encodeURIComponent(providerId)}/discover-models`,
    { method: 'POST' },
  );
  return Array.isArray(payload.models) ? payload.models : [];
}

export async function addLlmProviderModel(
  runtimeUrl: string,
  providerId: string,
  body: CreateLlmProviderModelRequest,
): Promise<LlmProvider> {
  return await runtimeJson<LlmProvider>(
    runtimeUrl,
    `/api/llm/providers/${encodeURIComponent(providerId)}/models`,
    { method: 'POST', body },
  );
}

export async function updateLlmProviderModel(
  runtimeUrl: string,
  providerId: string,
  llmId: string,
  body: UpdateLlmProviderModelRequest,
): Promise<LlmProvider> {
  return await runtimeJson<LlmProvider>(
    runtimeUrl,
    `/api/llm/providers/${encodeURIComponent(providerId)}/models/${encodeURIComponent(llmId)}`,
    { method: 'PATCH', body },
  );
}

export async function deleteLlmProviderModel(
  runtimeUrl: string,
  providerId: string,
  llmId: string,
): Promise<LlmProvider> {
  return await runtimeJson<LlmProvider>(
    runtimeUrl,
    `/api/llm/providers/${encodeURIComponent(providerId)}/models/${encodeURIComponent(llmId)}`,
    { method: 'DELETE' },
  );
}

/**
 * Remove many models in one atomic request. Pass `null` (or omit) to clear every
 * model on the provider — used by "Hide all". Avoids the lost-update race that
 * concurrent single deletes cause server-side.
 */
export async function bulkDeleteLlmProviderModels(
  runtimeUrl: string,
  providerId: string,
  llmIds: string[] | null = null,
): Promise<LlmProvider> {
  return await runtimeJson<LlmProvider>(
    runtimeUrl,
    `/api/llm/providers/${encodeURIComponent(providerId)}/models/bulk-delete`,
    { method: 'POST', body: { llm_ids: llmIds } },
  );
}

export async function fetchLlmModels(runtimeUrl: string, incognito = false): Promise<StoreLlm[]> {
  const payload = await runtimeJson<{ data?: Array<Record<string, unknown>> }>(
    runtimeUrl,
    `/api/llm/models?incognito=${incognito ? 'true' : 'false'}`,
  );
  return normalizeStoreLlmsFromModelsPayload(payload);
}

export async function fetchStoreMcpServers(runtimeUrl: string): Promise<StoreMcpServer[]> {
  return await runtimeJson<StoreMcpServer[]>(runtimeUrl, '/api/store/mcp-servers');
}

export async function resolveComposerPreferences(
  runtimeUrl: string,
  composerPreferences: ComposerPreferences,
): Promise<ResolveComposerPayload> {
  return await runtimeJson<ResolveComposerPayload>(runtimeUrl, '/api/store/composer/resolve', {
    method: 'POST',
    body: composerPreferences,
  });
}

export async function fetchWhoami(
  runtimeUrl: string,
  options: { force?: boolean } = {},
): Promise<AuthUser | null> {
  // 401 normally means "not logged in" → return null instead of throwing.
  // EXCEPTION: when the 401 carries a `details.code: 'callback_failed'`
  // marker, the runtime is telling us the OAuth callback failed (token
  // exchange 4xx, etc.). Re-throw so callers (the polling loop) can
  // short-circuit instead of treating it as a transient unauthenticated
  // state and continuing to poll.
  try {
    return await runtimeJson<AuthUser>(
      runtimeUrl,
      `api/auth/whoami${options.force ? '?force=true' : ''}`,
    );
  } catch (err) {
    if (isRuntimeError(err) && err.status === 401) {
      if (err.code === 'runtime_transport_unauthorized'
        || (err.code === 'unauthorized' && err.message === 'Missing or invalid bearer token')) {
        throw err;
      }
      const details = err.details as { code?: unknown } | undefined;
      if (details && details.code === 'callback_failed') {
        throw err;
      }
      return null;
    }
    throw err;
  }
}

export async function fetchLoginUrl(runtimeUrl: string): Promise<string> {
  const payload = await runtimeJson<{ auth_url?: string }>(runtimeUrl, '/api/auth/login-url');
  if (!payload.auth_url) {
    throw new Error('Runtime did not return a login URL.');
  }
  return payload.auth_url;
}

export async function logoutUser(runtimeUrl: string): Promise<void> {
  await runtimeJson<{ ok?: boolean }>(runtimeUrl, '/api/auth/logout', {
    method: 'POST',
  });
}

/**
 * The Cairnly Cloud account, if connected. A 503 means this build has no cloud
 * sign-in configured; that is a normal state, not an error.
 */
export async function fetchCloudAccount(
  runtimeUrl: string,
  options: { force?: boolean } = {},
): Promise<CloudAccountStatus> {
  try {
    return { configured: true, user: await fetchWhoami(runtimeUrl, options) };
  } catch (err) {
    if (isRuntimeError(err) && err.status === 503) {
      return { configured: false, user: null };
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Local profile
// ---------------------------------------------------------------------------

export async function fetchLocalProfile(runtimeUrl: string): Promise<LocalProfile> {
  return await runtimeJson<LocalProfile>(runtimeUrl, '/api/profile');
}

export async function updateLocalProfile(
  runtimeUrl: string,
  update: LocalProfileUpdate,
): Promise<LocalProfile> {
  return await runtimeJson<LocalProfile>(runtimeUrl, '/api/profile', {
    method: 'PATCH',
    body: update,
  });
}

/** Map the local profile into the user shape the clients already consume. */
export function localProfileToUser(profile: LocalProfile): AuthUser {
  return {
    id: profile.id,
    username: profile.display_name,
    name: profile.display_name,
    display_name: profile.display_name,
    email: profile.email ?? null,
    avatar_url: profile.avatar_url ?? null,
  };
}

export async function shutdownRuntime(runtimeUrl: string): Promise<void> {
  await runtimeJson<{ ok?: boolean }>(runtimeUrl, '/api/runtime/shutdown', {
    method: 'POST',
  });
}

// ---------------------------------------------------------------------------
// Workspaces
// ---------------------------------------------------------------------------

export type WorkspaceCreateBody = {
  workspace_root: string;
  workspace_key?: string | null;
  cwd?: string | null;
  client_context?: Record<string, unknown> | null;
  mcp_config_path?: string | null;
  /** Conditional recycle-bin restore; null expects no archive marker. */
  expected_archive_updated_at?: string | null;
  restore_archived?: boolean;
};

export type WorkspaceSummaryResponse = {
  workspace_id: string;
  workspace_root: string;
  workspace_key?: string | null;
  cwd?: string | null;
  mcp_config_path?: string | null;
  created_at?: string | null;
  updated_at?: string | null;
  last_accessed_at?: string | null;
};

export type WorkspaceDetailResponse = WorkspaceSummaryResponse & {
  tools?: LocalToolSummary[];
  warnings?: string[];
};

export async function registerWorkspace(
  runtimeUrl: string,
  body: WorkspaceCreateBody,
): Promise<WorkspaceDetailResponse> {
  return runtimeJson<WorkspaceDetailResponse>(runtimeUrl, '/api/workspaces', {
    method: 'POST',
    body,
  });
}

export async function listWorkspaces(runtimeUrl: string): Promise<WorkspaceSummaryResponse[]> {
  return runtimeJson<WorkspaceSummaryResponse[]>(runtimeUrl, '/api/workspaces');
}

export async function getWorkspace(
  runtimeUrl: string,
  workspaceId: string,
): Promise<WorkspaceDetailResponse> {
  return runtimeJson<WorkspaceDetailResponse>(runtimeUrl, `/api/workspaces/${workspaceId}`);
}

export type WorkspaceDisposeResult =
  | { status: 'disposed'; reason: null; active_agent_count: number }
  | {
      status: 'requires_confirmation';
      reason: 'active_agents';
      active_agent_count: number;
    };

export async function disposeWorkspace(
  runtimeUrl: string,
  workspaceId: string,
  options: { force?: boolean } = {},
): Promise<WorkspaceDisposeResult> {
  return runtimeJson<WorkspaceDisposeResult>(runtimeUrl, `/api/workspaces/${workspaceId}/dispose`, {
    method: 'POST',
    body: { force: options.force ?? false },
  });
}

export async function deleteWorkspace(runtimeUrl: string, workspaceId: string): Promise<void> {
  await runtimeJson<unknown>(runtimeUrl, `/api/workspaces/${workspaceId}`, { method: 'DELETE' });
}

// ---------------------------------------------------------------------------
// Plan API
// ---------------------------------------------------------------------------

export type PlanSummaryResponse = {
  slug: string;
  name: string;
  is_active: boolean;
  created_at?: string | null;
};

export type PlanDetailResponse = PlanSummaryResponse & {
  content: string;
};

export type PlanActionResponse = {
  next_prompt: string;
  harness_mode: string;
  plan_slug: string;
  harness_id?: string | null;
  auto_mode?: boolean;
  harness_options?: Record<string, string | boolean> | null;
};

export type PlanAcceptMode = 'edit' | 'auto' | 'dangerous-edit';

export async function listChatPlans(
  runtimeUrl: string,
  workspaceId: string,
  chatId: string,
): Promise<PlanSummaryResponse[]> {
  return runtimeJson<PlanSummaryResponse[]>(
    runtimeUrl,
    `/api/workspaces/${workspaceId}/chats/${chatId}/plans`,
  );
}

export async function getChatPlan(
  runtimeUrl: string,
  workspaceId: string,
  chatId: string,
  slug: string,
): Promise<PlanDetailResponse> {
  return runtimeJson<PlanDetailResponse>(
    runtimeUrl,
    `/api/workspaces/${workspaceId}/chats/${chatId}/plans/${slug}`,
  );
}

export async function acceptChatPlan(
  runtimeUrl: string,
  workspaceId: string,
  chatId: string,
  planSlug: string,
  harnessMode: PlanAcceptMode = 'edit',
  harnessId?: string,
  llmId?: string | null,
): Promise<PlanActionResponse> {
  return runtimeJson<PlanActionResponse>(
    runtimeUrl,
    `/api/workspaces/${workspaceId}/chats/${chatId}/plans/accept`,
    {
      method: 'POST',
      body: {
        plan_slug: planSlug,
        // Auto is `edit` with a reviewer approving, as the composer sends it.
        harness_mode: harnessMode === 'auto' ? 'edit' : harnessMode,
        auto_mode: harnessMode === 'auto',
        ...(harnessId ? { harness_id: harnessId } : {}),
        ...(llmId ? { llm_id: llmId } : {}),
      },
    },
  );
}

export async function requestPlanFeedback(
  runtimeUrl: string,
  workspaceId: string,
  chatId: string,
  slug: string,
  feedback: string,
): Promise<PlanActionResponse> {
  return runtimeJson<PlanActionResponse>(
    runtimeUrl,
    `/api/workspaces/${workspaceId}/chats/${chatId}/plans/${slug}/feedback`,
    { method: 'POST', body: { feedback } },
  );
}

// ── goal mode ───────────────────────────────────────────────────────────────

function goalPath(workspaceId: string, chatId: string): string {
	return `/api/workspaces/${workspaceId}/chats/${chatId}/goal`;
}

/** `{ goal }` is null when the chat has never had one, or after a clear. */
async function goalCall(
	runtimeUrl: string,
	path: string,
	init?: { method?: string; body?: unknown },
): Promise<GoalStatus | null> {
	const result = await runtimeJson<{ goal?: GoalStatus | null } | undefined>(runtimeUrl, path, init);
	return result?.goal ?? null;
}

/**
 * Set (or replace) the chat's goal, and arm it.
 *
 * Throws 422 for a blank or oversized condition — the runtime validates rather
 * than storing a record it could not read back.
 */
export async function setChatGoal(
	runtimeUrl: string,
	workspaceId: string,
	chatId: string,
	condition: string,
	bounds?: { maxRounds?: number; maxTokens?: number },
): Promise<GoalStatus | null> {
	// Each bound is sent only when given: the runtime's own defaults decide the
	// round cap, and an absent token budget means the round cap is the only
	// bound. Sending `null` for either would be a request to have no cap.
	const body: Record<string, unknown> = { condition };
	if (bounds?.maxRounds !== undefined) body.max_rounds = bounds.maxRounds;
	if (bounds?.maxTokens !== undefined) body.max_tokens = bounds.maxTokens;
	return goalCall(runtimeUrl, goalPath(workspaceId, chatId), { method: 'POST', body });
}

export async function fetchChatGoal(
	runtimeUrl: string,
	workspaceId: string,
	chatId: string,
): Promise<GoalStatus | null> {
	return goalCall(runtimeUrl, goalPath(workspaceId, chatId));
}

/** What an edit may change. An absent field stays as it is. */
export type GoalUpdate = {
	condition?: string;
	maxRounds?: number;
	/** `null` removes the token budget. */
	maxTokens?: number | null;
};

/**
 * Edit the goal in place, keeping its rounds, spend and timer.
 *
 * `goalId` is the goal the edit was made against: the runtime refuses it
 * with 409 when that goal has since been replaced, cleared or finished, so
 * an edit never lands on a goal its author did not see.
 */
export async function updateChatGoal(
	runtimeUrl: string,
	workspaceId: string,
	chatId: string,
	goalId: string,
	update: GoalUpdate,
): Promise<GoalStatus | null> {
	const body: Record<string, unknown> = { goal_id: goalId };
	if (update.condition !== undefined) body.condition = update.condition;
	if (update.maxRounds !== undefined) body.max_rounds = update.maxRounds;
	if (update.maxTokens !== undefined) body.max_tokens = update.maxTokens;
	return goalCall(runtimeUrl, goalPath(workspaceId, chatId), { method: 'PATCH', body });
}

/** Disarm the loop; the condition stays set. */
export async function pauseChatGoal(
	runtimeUrl: string,
	workspaceId: string,
	chatId: string,
): Promise<GoalStatus | null> {
	return goalCall(runtimeUrl, `${goalPath(workspaceId, chatId)}/pause`, { method: 'POST' });
}

/**
 * Re-arm the loop and start the budgets again.
 *
 * `maxTokens` raises (or lowers) the token budget as it resumes, so a goal
 * stopped by its budget can be given more room while keeping its rounds and
 * verdicts. Omitted, the goal keeps the budget it had.
 */
export async function resumeChatGoal(
	runtimeUrl: string,
	workspaceId: string,
	chatId: string,
	maxTokens?: number,
): Promise<GoalStatus | null> {
	return goalCall(runtimeUrl, `${goalPath(workspaceId, chatId)}/resume`, {
		method: 'POST',
		...(maxTokens === undefined ? {} : { body: { max_tokens: maxTokens } }),
	});
}

export async function clearChatGoal(
	runtimeUrl: string,
	workspaceId: string,
	chatId: string,
): Promise<null> {
	await goalCall(runtimeUrl, goalPath(workspaceId, chatId), { method: 'DELETE' });
	return null;
}
