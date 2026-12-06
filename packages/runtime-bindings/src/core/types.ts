export type ComposerPreferences = {
  /** Execution backend; absent in older records means the built-in Cairnly harness. */
  harness_id?: string;
  mode: string | null;
  llm_id: string | null;
  thinking_level?: string | null;
  extra_tool_server_ids: string[];
  disabled_mcp_server_ids?: string[];
  incognito?: boolean;
  /** Auto mode: a review model answers the approval prompts it judges routine. */
  auto_mode?: boolean;
  enabled_runtime_default_mcp_server_ids?: string[];
  /** An external harness's own settings (model, mode, effort), by the option id its agent advertises. */
  harness_options?: Record<string, string | boolean>;
};

export type HarnessDescriptor = {
  id: string;
  label: string;
  kind: 'native' | 'acp';
  available: boolean;
  reason: string | null;
  /** The ACP registry's monochrome SVG for the agent, when it has one. */
  icon?: string | null;
  /** History operations the agent's own session follows: `edit`, `regenerate`, `compact`. */
  history_modes?: string[];
};

/** A message sent while a turn runs: steered into it, or queued for after it. */
export type FollowUp = 'steer' | 'queue';

/** A slash command an external agent offers (its own commands and skills). */
export type HarnessCommand = {
  name: string;
  description: string;
  /** What to type after the name, when the command takes input. */
  hint?: string | null;
};

/** An agent the official ACP registry lists, as Settings › Agents offers it. */
export type AcpRegistryAgent = {
  id: string;
  name: string;
  version: string;
  description: string;
  icon?: string | null;
  website?: string | null;
  authors: string[];
  license?: string | null;
  /** How this computer would run it. */
  distribution?: 'binary' | 'npx' | 'uvx' | null;
  /** Whether this computer can install it (a build for it, npm or uv present). */
  installable: boolean;
  reason?: string | null;
  added: boolean;
};

export type AcpAgentStatus = 'ready' | 'not_installed' | 'not_found' | 'unsupported' | 'disabled';

/** An agent set up on a runtime: from its trusted settings, the ACP registry, or a local command. */
export type AcpAgentEntry = {
  id: string;
  label: string;
  source: 'runtime' | 'registry' | 'local' | 'native';
  agent_id?: string | null;
  version?: string | null;
  description?: string | null;
  icon?: string | null;
  website?: string | null;
  distribution?: string | null;
  enabled: boolean;
  status: AcpAgentStatus;
  reason?: string | null;
  /** A native agent whose CLI is missing: its official installer, to run in a terminal. */
  install_command?: string | null;
  command?: string | null;
  /** The CLI the user named for a native agent, in place of the one Cairnly finds. */
  command_override?: string | null;
  /** The variable naming a native agent's config folder (its sign-in and settings). */
  account_env?: string | null;
  args: string[];
  env: Record<string, string>;
};

export type AcpAgentInput = {
  source: 'runtime' | 'registry' | 'local' | 'native';
  agent_id?: string | null;
  label?: string | null;
  command?: string | null;
  args?: string[];
  env?: Record<string, string>;
  enabled: boolean;
};

/** Whether an agent starts a session, and how to sign in when it does not. */
export type AcpAgentCheck = {
  ready: boolean;
  needs_sign_in: boolean;
  error?: string | null;
  agent_name?: string | null;
  agent_version?: string | null;
  /** Who the agent is signed in as, and on what plan, when it says. */
  account?: string | null;
  plan?: string | null;
  auth_methods: AcpAuthMethod[];
  /** A sign-in waiting on the user: open `url` (and enter `code`, when given). */
  sign_in_prompt?: { url: string; code?: string | null } | null;
  /** The agent's own usage limits, as its account reports them. */
  usage?: { name: string; used_percent: number; resets_at?: number | null }[];
};

/**
 * One way an agent can be signed in: `agent` signs in itself when asked (a
 * browser flow, say), `terminal` is a command to run, `env_var` lists the
 * variables to set and where to get them.
 */
export type AcpAuthMethod = {
  id: string;
  name: string;
  description?: string | null;
  type: 'agent' | 'terminal' | 'env_var';
  command?: string | null;
  vars: Array<{ name: string; label?: string | null; secret: boolean; optional: boolean }>;
  link?: string | null;
};

/** One choice of an external harness's own setting, optionally under a group heading. */
export type HarnessChoice = {
  value: string;
  name: string;
  description?: string | null;
  group?: string | null;
  /** The agent's own default among the choices (a model's usual reasoning level). */
  is_default?: boolean;
};

/** A setting an external harness's agent advertises for its session (ACP `configOptions`). */
export type HarnessOption = {
  id: string;
  name: string;
  /** `model`, `mode`, `thought_level`, or an agent's own category. */
  category?: string | null;
  description?: string | null;
  type: 'select' | 'boolean';
  current_value: string | boolean;
  choices: HarnessChoice[];
};

export type ClientContext = {
  host_client: string;
  client_name: string | null;
  platform: string | null;
  shell: string | null;
  /** @deprecated Path data is owned by the workspace row; ignored by the runtime. */
  cwd?: string | null;
  /** @deprecated Path data is owned by the workspace row; ignored by the runtime. */
  workspace_roots?: string[];
  /** @deprecated Sandbox is the workspace_root; ignored by the runtime. */
  sandbox_request?: {
    mode: string;
    roots: string[];
    approval_policy: string;
  };
  /**
   * @deprecated Skills are discovered automatically from ~/.agents/skills,
   * ~/.cairnly/skills, <workspace>/.agents/skills, and <workspace>/.cairnly/skills.
   */
  skills_paths?: string[];
};

/** Installed skill, as returned by GET /api/skills. */
export type SkillInfo = {
  name: string;
  description: string;
  source_path: string | null;
  scope: 'workspace' | 'global' | 'default' | 'unknown';
};

export type SkillInstallTarget = 'workspace' | 'global';

export type InstallSkillRequest = {
  vercel_repo: string;
  target: SkillInstallTarget;
  workspace_root?: string;
};

export type WorkspaceSource = 'local' | 'ssh';

/**
 * @deprecated `chat.workspace_id` foreign key is the source of truth.
 * Kept as a type alias for in-flight callers; new code should not
 * construct or persist this shape.
 */
export type ChatScope = {
  kind: 'workspace' | 'global';
  workspace_root: string | null;
  workspace_key?: string | null;
  workspace_source?: WorkspaceSource | null;
  host?: string | null;
  user?: string | null;
  port?: number | null;
  remote_path?: string | null;
};

export type LocalToolSummary = {
  alias: string;
  name: string;
  description?: string | null;
};

export type ChatUsageSummary = {
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
  /** Subsets of input tokens; older runtimes may omit these fields. */
  cache_read_tokens?: number;
  cache_write_tokens?: number;
  context_tokens?: number | null;
  context_window?: number | null;
  context_fraction?: number | null;
  compact_threshold?: number | null;
  will_compact?: boolean | null;
};

export type TodoStatus = 'pending' | 'in_progress' | 'completed' | 'blocked';

export type Todo = {
  id: string;
  content: string;
  status: TodoStatus;
  active_form: string;
  parent_id?: string | null;
  depends_on: string[];
};

export type MemoryType = 'user' | 'feedback' | 'project' | 'reference';
export type MemoryScope = 'global' | 'workspace';

export type CustomizationTone = 'default' | 'concise' | 'friendly' | 'professional';

export type CustomizationSettings = {
  tone: CustomizationTone;
  custom_instructions: string;
};

export type UpdateCustomizationRequest = CustomizationSettings;

export type WorkspaceMemoryFileItem = {
  path: string;
  name: string;
  kind: 'file';
  type?: MemoryType | null;
  description?: string | null;
};

export type WorkspaceMemoryIndexResponse = {
  default_path: string;
  files: WorkspaceMemoryFileItem[];
};

export type WorkspaceMemoryFileMetadata = {
  kind: 'index' | 'entry';
  slug?: string | null;
  name?: string | null;
  description?: string | null;
  type?: MemoryType | null;
};

export type WorkspaceMemoryFileResponse = {
  path: string;
  markdown: string;
  metadata: WorkspaceMemoryFileMetadata;
};

export type ChatSummary = {
  chat_id: string;
  title?: string | null;
  status: string;
  is_pinned: boolean;
  metadata: Record<string, unknown>;
  extra: Record<string, unknown>;
  model: string | null;
  composer_preferences: ComposerPreferences;
  client_context?: ClientContext;
  workspace_id?: string | null;
  workspace_root?: string | null;
  tool_count: number;
  local_tools: LocalToolSummary[];
  warnings: string[];
  mcp_config_path?: string | null;
  instructions_path?: string | null;
  /** Running token totals carried over across reloads. ``null`` for chats
   * that haven't completed a turn yet. */
  cumulative_usage?: ChatUsageSummary | null;
  /** Last known input-context size (tokens). */
  context_tokens_estimate?: number | null;
  /** Running background tasks (run_in_background shells) for this chat. Only
   * meaningful while the agent is live; 0 once it is gone. */
  background_task_count?: number;
  /** Slug of the plan currently awaiting user review, if any. */
  pending_plan_slug?: string | null;
  /** @deprecated cwd == workspace_root; read workspace_root instead. */
  cwd?: string;
  /** @deprecated chat.workspace_id is the source; this object is no longer emitted. */
  scope?: ChatScope;
  created_at?: string;
  updated_at?: string;
};

export type ChatMessageRecord = {
  message_id: string;
  chat_id: string;
  role: string;
  content: string;
  feedback?: { rating: 'up' | 'down' } | null;
  metadata: Record<string, unknown>;
  parent_message_id?: string | null;
  sequence?: number | null;
  variant_count: number;
  variant_position?: number | null;
  content_parts?: Array<Record<string, unknown>> | null;
  service_name?: string | null;
  model_name?: string | null;
  finish_reason?: string | null;
  /** Why the turn failed, on an assistant record whose turn did not finish. */
  error?: string | null;
  /** How long a resumed turn spent stopped, left out of its work time. */
  paused_ms?: number | null;
  /** The hidden prompt of a resume still running, on the record it continues. */
  continued_by?: string | null;
  usage?: Record<string, unknown> | null;
  request_params?: Record<string, unknown> | null;
  created_at?: string;
  updated_at?: string;
};

export type PendingApprovalCall = {
  tool_call_id: string;
  tool_name: string;
  /** Unix timestamp in seconds for Auto mode question expiry, when configured. */
  question_timeout_at?: number;
  args?: Record<string, unknown> | string | null;
  reason?: string | null;
  /** Server-provided scope choices for persisting an approval decision. */
  persist_options?: import('../chat/approval.js').PersistOptionWire[] | null;
  /** What "Always" remembers: an external agent's request is allowed for the
   * chat (`chat`) or not at all (`none`); otherwise a project rule. */
  persist_scope?: 'chat' | 'none';
};

/**
 * The approval-specific view a turn is suspended on — the shape approval UIs
 * render. Narrowed from `PendingInteraction` when `kind === 'approval'`.
 */
export type PendingApproval = {
  request_id: string;
  tool_calls: PendingApprovalCall[];
  /** Child commands await an in-process consent future rather than a parent run resume. */
  response_transport?: 'elicitation';
};

export type PendingInteractionKind = 'approval' | 'external_call' | 'elicitation';

/**
 * The unified "turn suspended awaiting the client" model — deferred approvals,
 * deferred external calls, and MCP elicitation. Delivered live via the
 * `approval_request` / `elicitation_request` events and, on reconnect/reload,
 * via the resume snapshot's `pending_deferred` and `ChatRecord.pending_deferred`.
 */
export type PendingInteraction = {
  kind: PendingInteractionKind;
  request_id?: string | null;
  tool_calls?: PendingApprovalCall[];
  payload?: Record<string, unknown>;
};

/** Background work an earlier Runtime process was running when it stopped. */
export type InterruptedTask = {
  task_id: string;
  kind: 'shell' | 'subagent';
  /** Shell IDs restart with each backend; the tool call identifies the work. */
  tool_call_id?: string | null;
  label: string;
  reason?: 'crash' | 'shutdown' | null;
  /** A crashed Runtime's shell can outlive it: then its pid, else null. */
  pid?: number | null;
  still_running?: boolean;
  started_at?: number;
  ended_at?: number | null;
};

export type ChatRecord = ChatSummary & {
  task_elicitations?: Record<string, unknown>[];
  interrupted_tasks?: InterruptedTask[];
  messages: ChatMessageRecord[];
  pending_deferred?: PendingInteraction | null;
  /** Live agent's background shells (run_in_background), so the panel hydrates
   * on chat load/refresh instead of waiting for the next poll event. */
  background_tasks?: BackgroundTaskRecord[] | null;
  task_monitors?: TaskMonitor[] | null;
  subagent_tasks?: SubAgentTaskSnapshot[] | null;
  /**
   * Set when `messages` are only the chat's newest turns (`fetchChat` with
   * `turns`): the cursor for the turns before them (`fetchChatHistory`).
   * Null when `messages` start at the beginning of the chat.
   */
  history_before?: string | null;
};

/** Turns before a history cursor, oldest first. */
export type ChatHistoryPage = {
  messages: ChatMessageRecord[];
  /** The cursor for the turns before these; null at the chat's start. */
  before: string | null;
};

/** One background shell as surfaced on chat load; mirrors `BackgroundTask` in
 * stream-manager (kept structural here to avoid a circular import). */
export type BackgroundTaskRecord = {
  shell_id: string;
  /** OS process ID; absent when connected to an older runtime. */
  pid?: number | null;
  command: string;
  description?: string | null;
  running: boolean;
  stopped?: boolean;
  exit_code: number | null;
  started_at: number | null;
  ended_at?: number | null;
  output: string;
  /** Monotonic captured-byte count; advances even when the fixed tail is full. */
  output_revision?: number;
};

/** A chat's read-only snapshot published to the web client at `url`. */
export type ChatShare = {
  share_id: string;
  url: string;
  title: string;
  message_count: number;
  created_at: string;
  updated_at: string;
  /** When the link stops working unless it is updated again (the bucket clears old objects). */
  expires_at?: string | null;
  expired?: boolean;
};

export type ChatShareStatus = {
  share: ChatShare | null;
};

/**
 * What an artifact is: Markdown (`document`, `plan`), a self-contained HTML
 * page, or one React module (`react` app, `slides` deck, `poster`).
 */
export type ArtifactKind = 'document' | 'html' | 'react' | 'slides' | 'poster' | 'plan';

/** `link`: anyone signed in who has the link. `public`: also listed in the public gallery. */
export type ArtifactVisibility = 'link' | 'public';

/** 1 likes a public artifact, -1 dislikes it, 0 is no vote (or one taken back). */
export type ArtifactVote = -1 | 0 | 1;

/** The artifact's web share as the runtime last saw it. */
export type ArtifactShareState = {
  share_id: string;
  url: string;
  visibility: ArtifactVisibility;
};

/** The shared artifact a copy was made from, as it was when copied. */
/** What a copy was made from: someone's shared artifact, or one of the user's own (a fork). */
export type ArtifactSource = {
  title: string;
  /** The share it was copied from; null for a fork. */
  share_id?: string | null;
  /** The artifact it was forked from; null for a copy of a share. */
  artifact_id?: string | null;
  /** Who shared it; null when it was the user's own. */
  owner_name?: string | null;
};

/**
 * An artifact: a file in the runtime data dir's `artifacts/` folder that the
 * agent created with `create_artifact` and edits with its regular file tools.
 * It belongs to the user and outlives the workspace and chat that made it.
 */
export type ArtifactSummary = {
  artifact_id: string;
  kind: ArtifactKind;
  title: string;
  /** Absolute path of the file, on the runtime's machine. */
  path: string;
  /**
   * The workspace and chat working on it: the ones that made it, or the last
   * chat it was handed to. Either may no longer exist.
   */
  workspace_id?: string | null;
  chat_id?: string | null;
  /** False when the file was deleted by hand. */
  exists: boolean;
  size_bytes: number;
  created_at: string;
  /** The file's last modification time. */
  updated_at: string;
  share?: ArtifactShareState | null;
  /** Set on a copy: of someone's shared artifact, or a fork of the user's own. */
  source?: ArtifactSource | null;
  /** How many images and fonts are in its `assets/` folder. */
  asset_count?: number;
  /** An `html` artifact that is a report or document to read: listed and shown with documents. */
  report?: boolean;
};

/** An image or font in an artifact's `assets/` folder, with its content as a `data:` URL. */
export type ArtifactAsset = {
  /** The path the artifact references it by: `assets/logo.png`. */
  path: string;
  media_type: string;
  size_bytes: number;
  data_url: string;
};

/** An artifact with the file's current content. */
export type ArtifactDetail = ArtifactSummary & {
  content: string;
};

/** An artifact published to the web client at `url`. */
export type ArtifactShare = {
  share_id: string;
  url: string;
  title: string;
  kind: ArtifactKind;
  version: number;
  created_at: string;
  updated_at: string;
  /** When the link stops working unless it is updated again. */
  expires_at?: string | null;
  expired?: boolean;
  visibility?: ArtifactVisibility;
  /** What people made of it, once it is public. */
  likes?: number;
  dislikes?: number;
  forks?: number;
};

export type ArtifactShareStatus = {
  share: ArtifactShare | null;
};

/** An artifact in the user's library, with the title of the chat that made it (if it still exists). */
export type ArtifactLibraryItem = ArtifactSummary & {
  chat_title?: string | null;
};

/** An artifact someone made public, as listed in the public gallery. */
export type PublicArtifact = {
  share_id: string;
  url: string;
  title: string;
  kind: ArtifactKind;
  version: number;
  owner_name?: string | null;
  is_owner: boolean;
  /** An `html` artifact that is a report or document to read: listed and shown with documents. */
  report?: boolean;
  /** Only `public` artifacts can be rated; one reached only by its link cannot. */
  visibility?: ArtifactVisibility;
  /** What people made of it: reactions, how many copied it, and the signed-in user's own vote. */
  likes?: number;
  dislikes?: number;
  forks?: number;
  my_vote?: ArtifactVote;
  created_at: string;
  updated_at: string;
  expires_at?: string | null;
};

export type PublicArtifactPage = {
  items: PublicArtifact[];
  has_more: boolean;
};

export type PublicArtifactDetail = PublicArtifact & {
  content: string;
  /** Its assets as `data:` URLs, by the path it references them by. */
  assets?: Record<string, string>;
};

export type ModelInfo = {
  id: string;
  name?: string | null;
};

export type AuthUser = {
  id?: string | null;
  username?: string | null;
  name?: string | null;
  display_name?: string | null;
  email?: string | null;
  avatar_url?: string | null;
  open_id?: string | null;
  /** Auth-service-owned opaque-session deadline, used by native clients to schedule revalidation. */
  session_expires_at?: string | number | null;
};

/**
 * The local profile: who uses Cairnly on this machine (`GET /api/profile`).
 * Its `id` owns local chats, workspaces and tasks; it never changes when a
 * Cairnly Cloud account is connected or disconnected.
 */
export type LocalProfile = {
  id: string;
  display_name: string;
  email?: string | null;
  avatar_url?: string | null;
};

export type LocalProfileUpdate = {
  display_name?: string | null;
  avatar_url?: string | null;
};

/**
 * The Cairnly Cloud account as seen by the runtime (`GET /api/auth/whoami`).
 * `configured` is false when this build has no cloud sign-in configured (503).
 */
export type CloudAccountStatus = {
  configured: boolean;
  user: AuthUser | null;
};

/** Approximate, display-only model pricing in USD per 1M tokens. */
export type LlmModelPricing = {
  input_per_mtok?: number | null;
  output_per_mtok?: number | null;
  /** Where the numbers came from: provider-supplied vs. the Marketplace LiteLLM map. */
  source: 'openrouter' | 'litellm';
};

export type StoreLlm = {
  llm_id: string;
  display_name?: string | null;
  model_name?: string | null;
  /** Max input tokens for the model, if known. */
  context_length?: number | null;
  provider_id?: string | null;
  provider_kind?: LlmProviderKind | null;
  /** The owning provider's display name (server-derived), for grouping/labeling. */
  provider_label?: string | null;
  readonly?: boolean | null;
  runtime_managed?: boolean | null;
  /** Whether the model belongs to the Incognito provider catalog. */
  incognito?: boolean | null;
  /** Whether the model supports reasoning/thinking (gates the composer picker). */
  supports_reasoning?: boolean | null;
  /** The reasoning effort levels the model accepts (e.g. low/high/max). */
  reasoning_levels?: string[] | null;
  description?: string;
  description_i18n?: Record<string, string>;
  default_reasoning_effort?: string | null;
  /** Model used for on-demand image questions when native image input is unsupported. */
  image_assistance_model_id?: string | null;
  /** Whether read_file may return native image bytes to this model. */
  supports_image_input?: boolean | null;
  /** Whether read_file may return native document bytes to this model. */
  supports_document_input?: boolean | null;
  /** Whether the endpoint accepts more than one leading system message. */
  supports_multiple_system_messages?: boolean | null;
  /** Approximate pricing, when known. */
  pricing?: LlmModelPricing | null;
};

export type LlmProviderKind = string;

export type LlmProviderAuthPreset = {
  type: 'none' | 'api_key' | 'optional_api_key';
  field_label?: string | null;
  placeholder?: string | null;
  help: string;
  api_key_url?: string | null;
};

export type LlmModelDiscoveryPreset = {
  strategy: 'cairnly_gateway' | 'openai_models' | 'anthropic_models' | 'gemini_models' | 'ollama_tags';
  path: string;
  requires_api_key: boolean;
};

export type LlmProviderPreset = {
  kind: LlmProviderKind;
  display_name: string;
  description: string;
  icon_key: string;
  brand_color: string;
  base_url?: string | null;
  base_url_editable: boolean;
  system_managed: boolean;
  readonly: boolean;
  auth: LlmProviderAuthPreset;
  docs_url?: string | null;
  model_discovery: LlmModelDiscoveryPreset;
};

export type LlmProviderPresetCatalog = {
  version: number;
  providers: LlmProviderPreset[];
};

export type LlmProviderModel = StoreLlm & {
  id?: string;
};

export type LlmProvider = {
  id: string;
  kind: LlmProviderKind;
  display_name: string;
  base_url?: string | null;
  enabled: boolean;
  has_api_key: boolean;
  readonly: boolean;
  runtime_managed: boolean;
  incognito: boolean;
  icon_key?: string | null;
  brand_color?: string | null;
  unavailable_reason?: string | null;
  models: LlmProviderModel[];
};

export type DiscoveredLlmModel = {
  model_name: string;
  display_name?: string | null;
  context_length?: number | null;
  pricing?: LlmModelPricing | null;
};

export type CreateLlmProviderRequest = {
  kind: LlmProviderKind;
  id?: string | null;
  display_name?: string | null;
  base_url?: string | null;
  api_key?: string | null;
  enabled?: boolean;
};

export type UpdateLlmProviderRequest = {
  display_name?: string | null;
  base_url?: string | null;
  api_key?: string | null;
  enabled?: boolean;
};

export type CreateLlmProviderModelRequest = {
  model_name: string;
  llm_id?: string | null;
  display_name?: string | null;
  context_length?: number | null;
  enabled?: boolean;
  supports_reasoning?: boolean;
  reasoning_levels?: string[] | null;
  image_assistance_model_id?: string | null;
  supports_image_input?: boolean;
  supports_document_input?: boolean;
  supports_multiple_system_messages?: boolean;
};

export type UpdateLlmProviderModelRequest = {
  display_name?: string | null;
  context_length?: number | null;
  enabled?: boolean;
  supports_reasoning?: boolean | null;
  reasoning_levels?: string[] | null;
  image_assistance_model_id?: string | null;
  supports_image_input?: boolean | null;
  supports_document_input?: boolean | null;
  supports_multiple_system_messages?: boolean | null;
};

export type StoreMcpServer = {
  id?: string | null;
  server_id: string;
  name?: string | null;
  display_name?: string | null;
  description?: string | null;
  category?: string | null;
  tags?: string[];
  author?: string | null;
  source?: string | null;
  transport?: string | null;
  service_category?: string | null;
  server_type?: string | null;
  url?: string | null;
  endpoint_url?: string | null;
  enabled_by_default?: boolean;
  runtime_managed?: boolean;
  readonly?: boolean;
  enabled?: boolean;
  unavailable_reason?: string | null;
};

export type ResolveComposerPayload = {
  composer_preferences: ComposerPreferences;
  default_llm_id: string | null;
  default_llm: StoreLlm | null;
  selected_llm_id: string | null;
  selected_llm: StoreLlm | null;
  extra_tool_servers: StoreMcpServer[];
  enabled_mcp_servers?: StoreMcpServer[];
  effective_model_name: string | null;
  request_params: Record<string, unknown>;
};

// ---------------------------------------------------------------------------
// MCP App info (attached to tool results from MCP servers with ui:// resources)
// ---------------------------------------------------------------------------

export type McpAppInfo = {
  resourceUri: string;
  serverId: string | null;
  csp?: string[];
  permissions?: string[];
};

export type McpAppResourceResponse = {
  html: string;
  uri: string;
  server_id: string;
  workspace_id?: string | null;
};

export type McpAppRpcMessage = {
  jsonrpc: '2.0';
  method: string;
  id: string;
  params: Record<string, unknown>;
};

// ---------------------------------------------------------------------------
// MCP Resource info (exposed in chat summary for client awareness)
// ---------------------------------------------------------------------------

export type ResourceInfo = {
  uri: string;
  name: string;
  title?: string;
  description?: string;
  mime_type?: string;
  server_alias: string;
};

// ---------------------------------------------------------------------------
// Stream metadata (attached to every server→client event when a stream is active)
// ---------------------------------------------------------------------------

export type StreamMeta = {
  chat_id?: string;
  stream_id?: string;
  seq?: number;
  submission_id?: string;
};

// ---------------------------------------------------------------------------
// Stream snapshot & ack payloads
// ---------------------------------------------------------------------------

export type StreamStatus =
  | 'streaming'
  | 'tool_calling'
  | 'eliciting'
  | 'awaiting_client'
  | 'done'
  | 'error';

export type StreamSnapshotPayload = {
  sub_agent_tasks?: Record<string, import('../chat/structured.js').SubAgentTask>;
  type: 'stream_snapshot';
  chat_id: string;
  stream_id: string;
  submission_id?: string | null;
  seq: number;
  status: StreamStatus;
  assistant_content: string;
  assistant_parts: Array<Record<string, unknown>>;
  compactions?: Array<Record<string, unknown>>;
  model_switches?: Array<{ switch_id: string; from_model?: string; to_model?: string; message?: string }>;
  last_usage?: ChatUsageSummary | null;
  last_context_usage?: Record<string, unknown> | null;
  recovery_status?: Record<string, unknown> | null;
  active_auto_reviews?: Record<string, string>;
  pending_deferred?: PendingInteraction | null;
  active_queue_item?: QueuedPrompt | null;
  error?: string | null;
  error_code?: string | null;
  prompt_committed?: boolean;
  user_message_id?: string | null;
};

export type JoinChatAck = {
  status: string;
  active_stream_id?: string | null;
  queued_prompts?: QueuedPrompt[];
  /** The user stopped the chat: queued prompts wait for an explicit resume. */
  queue_held?: boolean;
  active_queue_item?: QueuedPrompt | null;
  snapshot?: StreamSnapshotPayload | null;
};

export type RuntimeTaskReference = {
  task_id: string;
  kind: 'shell' | 'subagent';
  label: string;
  event: string;
  summary: string;
};

/** What a goal-mode turn is for, on its runtime event (`kind: 'goal'`). */
export type GoalRoundMetadata = {
  /** The turn being started, 1-based: the user's own first message is round 1. */
  round: number;
  max_rounds: number;
  step: 'continue' | 'handover' | 'retry' | 'check_in' | 'resume';
  /** The evaluator's reason, which is the turn's instruction; null when there is none. */
  instruction: string | null;
};

export type RuntimeEventMetadata = {
  kind: string;
  event_id: string;
  audience: 'model';
  summary: string;
  tasks?: RuntimeTaskReference[] | null;
  /** Set on a goal-mode turn. */
  goal?: GoalRoundMetadata | null;
};

export type SubAgentTaskSnapshot = {
  task_id: string;
  description?: string;
  subagent_type?: string;
  status: string;
  running: boolean;
  started_at?: number | null;
  completed_at?: number | null;
  result?: string | null;
  error?: string | null;
  can_stop?: boolean;
  total_tokens?: number | null;
  model_name?: string | null;
  /** The child outlived its parent turn; only snapshots describe it now. Older runtimes omit it. */
  detached?: boolean;
  /** Bounded activity retained by the chat for a child that outlives its parent turn. */
  activity?: import('../chat/structured.js').SubAgentTask | null;
  pending_elicitation?: Record<string, unknown> | null;
};

export type TaskMonitor = {
  task_id: string;
  kind: 'shell' | 'subagent';
  label: string;
  listening: boolean;
  status: string;
  exit_code?: number | null;
  pending_event?: string | null;
  last_event?: string | null;
  summary?: string;
};

export type QueuedPrompt = {
  queue_id: string;
  chat_id: string;
  runtime_event?: RuntimeEventMetadata | null;
  submission_id?: string | null;
  submission_payload_hash?: string | null;
  prompt: string;
  mode: string;
  parent_message_id?: string | null;
  service?: string | null;
  harness_mode?: string | null;
  llm_id?: string | null;
  extra_tool_server_ids: string[];
  image_urls: string[];
  scratch_draft_id?: string | null;
  scratch_refs?: Array<{
    scratch_type: 'file' | 'paste' | 'folder' | 'conversation' | 'annotation';
    ref_id: string;
  }>;
  created_at: string;
  position: number;
  state?: 'queued' | 'starting';
  user_message_id?: string | null;
  /** Canonical attachment parts from the durable user turn, on started items. */
  user_content_parts?: Record<string, unknown>[] | null;
};

export type PromptAck = {
  accepted: boolean;
  disposition?: 'started' | 'queued' | null;
  stream_id?: string | null;
  queue_item?: QueuedPrompt | null;
  submission_id?: string | null;
  duplicate?: boolean;
  prompt_committed?: boolean;
  user_message_id?: string | null;
  snapshot?: StreamSnapshotPayload | null;
  error?: string | null;
  error_code?: string | null;
};

/** A client's position in one stream: it has applied every event up to `last_seq`. */
export type StreamResumeCursor = {
  stream_id: string;
  last_seq: number;
};

/** One missed stream event, exactly as the runtime emitted it to the chat room. */
export type ReplayedStreamEvent = {
  event: string;
  data: Record<string, unknown>;
};

export type ResumeStreamAck = {
  /** `replay` is only sent when the request set `accept_replay`; older runtimes never send it. */
  status: 'snapshot' | 'no_active_stream' | 'interrupted' | 'completed' | 'replay';
  snapshot?: StreamSnapshotPayload | null;
  /** `replay`: every event after the requested `last_seq`, in seq order. */
  events?: ReplayedStreamEvent[] | null;
};

// ---------------------------------------------------------------------------
// Server → Client messages (WebSocket + SSE compatible)
// ---------------------------------------------------------------------------

export type RuntimeStreamEvent =
  | ({ type: 'auto_review'; review_id: string; tool_name?: string; phase: 'started' | 'finished' } & StreamMeta)
  // Goal mode emits one of these per round. The desktop indicator reads the
  // status route rather than these events, but they are part of the stream
  // contract and a typed client has to be able to see them: every verdict is
  // surfaced deliberately, because the reason is also the next turn's
  // instruction, so an evaluator fixated on a wrong idea would otherwise steer
  // the run silently.
  | ({
      type: 'goal_verdict';
      /** The transcript row this notice persisted as (role `status`). */
      message?: ChatMessageRecord;
      verdict: GoalVerdict['verdict'];
      reason: string;
      phase: GoalPhase;
      rounds: number;
      max_rounds: number;
      note?: string | null;
    } & StreamMeta)
  // The turn failed. `action` is what that did to the goal: `clear` for a
  // failure the user has to fix, `pause` for anything that might clear on its
  // own. The round is not counted either way.
  | ({
      type: 'goal_failed';
      /** The transcript row this notice persisted as (role `status`). */
      message?: ChatMessageRecord;
      action: 'clear' | 'pause';
      reason: string;
      note: string;
    } & StreamMeta)
  // A transient failure is being retried rather than stopping the run. After
  // `max_attempts` the goal pauses instead.
  | ({
      type: 'goal_retry';
      /** The transcript row this notice persisted as (role `status`). */
      message?: ChatMessageRecord;
      attempt: number;
      max_attempts: number;
      wait_seconds: number;
      reason: string;
      note: string;
    } & StreamMeta)
  // Background work has kept the goal waiting long enough that the agent is
  // being asked to look at it: read the output, keep waiting if it is
  // progressing, fix or stop it if not.
  | ({
      type: 'goal_check_in';
      number: number;
      tasks: string;
      note: string;
    } & StreamMeta)
  // A round that was not judged, because a subagent or a background shell was
  // still running when the turn ended.
  | ({
      type: 'goal_deferred';
      /** The transcript row this notice persisted as (role `status`). */
      message?: ChatMessageRecord;
      reason: string;
      rounds: number;
      max_rounds: number;
    } & StreamMeta)
  | ({ type: 'model_request_reset'; content: string; content_parts: Record<string, unknown>[] } & StreamMeta)
  | ({
      type: 'prompt_committed';
      user_message_id: string;
      submission_id: string;
      /** Set on a runtime-event turn that starts inside a running stream (a goal's next round). */
      runtime_event?: RuntimeEventMetadata;
    } & StreamMeta)
  | ({
      type: 'status';
      switch_id?: string;
      from_model?: string;
      to_model?: string;
      status?: string;
      message?: string;
      retry_attempt?: number;
      max_retries?: number;
      wait_seconds?: number;
      /** `context_handed_over`: what an external agent was handed of the conversation. */
      handoff?: { messages: number; omitted: number; from: string[] };
	  } & StreamMeta)
  | ({ type: 'text_delta'; text?: string } & StreamMeta)
  | ({ type: 'reasoning_delta'; text?: string } & StreamMeta)
  | ({ type: 'steering_applied'; message: ChatMessageRecord } & StreamMeta)
  | ({ type: 'steering_queue_updated'; steering_prompts: SteeringPrompt[] } & StreamMeta)
  | ({ type: 'prompt_queue_updated'; queued_prompts: QueuedPrompt[]; held?: boolean } & StreamMeta)
  | ({ type: 'prompt_started'; queue_item: QueuedPrompt } & StreamMeta)
  | ({ type: 'tool_call'; call_id?: string; name?: string; arguments?: string } & StreamMeta)
  | ({
      type: 'tool_call_args_delta';
      call_id?: string;
      name?: string;
      arguments?: string;
    } & StreamMeta)
  | ({
      type: 'tool_result';
      call_id?: string;
      name?: string;
      output?: unknown;
      mcp_app?: McpAppInfo;
      shell_id?: string;
    } & StreamMeta)
  | ({ type: 'tool_error'; call_id?: string; name?: string; error?: string } & StreamMeta)
  | ({
      type: 'elicitation_request';
      elicitation_id: string;
      server_alias: string;
      mode: 'form' | 'url';
      message: string;
      requested_schema?: Record<string, unknown>;
      url?: string;
    } & StreamMeta)
  | ({
      type: 'approval_request';
      request_id: string;
      tool_calls: Array<{
        tool_call_id: string;
        tool_name: string;
        args?: Record<string, unknown> | string | null;
        reason?: string | null;
      }>;
    } & StreamMeta)
  | ({
      type: 'committed_message';
      mode?: 'append' | 'edit' | 'regenerate' | 'continue';
      message?: ChatMessageRecord | null;
      user_message?: ChatMessageRecord | null;
    } & StreamMeta)
  | ({
      type: 'usage';
      input_tokens?: number;
      output_tokens?: number;
      total_tokens?: number;
      cache_read_tokens?: number;
      cache_write_tokens?: number;
    } & StreamMeta)
  | ({
      type: 'context_usage';
      context_tokens_estimate?: number;
      context_window?: number;
      context_fraction?: number;
      compact_threshold?: number;
      will_compact?: boolean;
      source?: string;
      llm_id?: string | null;
      harness_mode?: string | null;
    } & StreamMeta)
  | ({
      type: 'plan_saved';
      workspace_id: string;
      plan_slug: string;
      plan_name: string;
      content: string;
      /** The agent that wrote it. */
      harness_id?: string | null;
      is_active: boolean;
    } & StreamMeta)
  | ({
      type: 'todo_state';
      todos: Todo[];
    } & StreamMeta)
  | ({
      type: 'sub_agent_event';
      task_id: string;
      parent_tool_call_id?: string | null;
      depth?: number;
      kind:
        | 'task_started'
        | 'task_completed'
        | 'task_error'
        | 'task_aborted'
        | 'task_status'
        | 'request_started'
        | 'request_rollback'
        | 'text_delta'
        | 'thinking_delta'
        | 'tool_call_start'
        | 'tool_call_args_delta'
        | 'tool_result'
        | 'foreground'
        | 'handed_off';
      description?: string | null;
      subagent_type?: string | null;
      output?: string | null;
      error?: string | null;
      text?: string | null;
      tool_call_id?: string | null;
      tool_name?: string | null;
      args?: string | null;
      result?: string | null;
      is_error?: boolean | null;
      status?: 'running' | 'waiting_for_connection' | 'retrying' | 'compacting' | 'awaiting_parent' | null;
      message?: string | null;
      retry_attempt?: number | null;
      max_retries?: number | null;
      /** `foreground`: whether the user may send it to the background, and in
       * how many seconds the parent's task call hands it off by itself. */
      can_background?: boolean | null;
      background_in?: number | null;
      background_at?: number | null;
      /** `handed_off`: why the parent's task call stopped waiting. */
      reason?: 'background' | 'question' | null;
    } & StreamMeta)
  | ({
      type: 'compaction_started';
      compaction_id?: string;
      reason?: string;
      message?: string;
      context_tokens_estimate?: number;
      context_window?: number;
    } & StreamMeta)
  | ({
      type: 'compaction';
      summary?: string;
      tokens_summarized?: number;
      segment_seq?: number;
      context_tokens_estimate?: number;
      context_window?: number;
    } & StreamMeta)
  | ({
      type: 'compaction_finished';
      compaction_id?: string;
      reason?: string;
      status?: 'completed' | 'skipped' | 'failed' | string;
      message?: string;
      segment_seq?: number;
      context_tokens_estimate?: number;
      context_window?: number;
    } & StreamMeta)
  /** `finish_reason` says why a stopped turn ended: `user_stopped`, or `interrupted` when the app stopped it. */
  | ({ type: 'done'; finish_reason?: string } & StreamMeta)
  | ({ type: 'error'; error?: string; code?: string } & StreamMeta)
  | StreamSnapshotPayload;

// Alias for clarity — ServerMessage is RuntimeStreamEvent sent over WebSocket
export type ServerMessage = RuntimeStreamEvent;

// ---------------------------------------------------------------------------
// Client → Server messages (WebSocket)
// ---------------------------------------------------------------------------

export type ClientMessage =
  | {
      type: 'prompt';
      prompt: string;
      mode?: string;
      parent_message_id?: string;
      service?: string;
      llm_id?: string;
      extra_tool_server_ids?: string[];
    }
  | {
      type: 'elicitation_response';
      elicitation_id: string;
      action: 'accept' | 'decline' | 'cancel';
      content?: Record<string, unknown>;
    }
  | { type: 'cancel' }
  | {
      type: 'resume_stream';
      chat_id: string;
      stream_id: string;
      last_seq?: number | null;
      accept_replay?: boolean;
    };

// ---------------------------------------------------------------------------
// UI
// ---------------------------------------------------------------------------

export type UiLine = {
  id: string;
  kind: 'user' | 'assistant' | 'tool' | 'error' | 'status';
  text: string;
};

// ---------------------------------------------------------------------------
// Workspaces
// ---------------------------------------------------------------------------

export type WorkspaceRecord = {
  id: string;
  workspace_root: string;
  workspace_key?: string | null;
  label: string;
  created_at: string | null;
  updated_at: string | null;
  last_seen_at: string | null;
  last_client: string | null;
};

export type WorkspaceSummary = {
  id: string;
  workspace_root: string;
  workspace_key?: string | null;
  label: string;
  chat_count: number;
  pinned_count: number;
  last_chat_id: string | null;
  last_chat_title: string | null;
  last_updated_at: string | null;
  created_at: string | null;
  updated_at: string | null;
  last_seen_at: string | null;
  last_client: string | null;
  worktree?: WorkspaceWorktreeDescriptor | null;
};

export type WorkspaceWorktreeDescriptor = import('../workspace/git-types.js').RuntimeWorktreeDescriptor;

/** Why the Runtime refused Steer now. The prompt stays queued either way. */
export type SteerRefusalReason =
  | 'images_need_scratchpad'
  | 'scratchpad_unavailable'
  | 'scratchpad_reference_not_in_prompt'
  | 'scratchpad_reference_missing'
  | 'not_queued'
  | 'unavailable';

/** Outcome of Steer now. A refusal is an answer, not a stream error. */
export type SteerQueuedPromptResult = {
  steered: boolean;
  /** Stable refusal code; absent from older Runtimes. */
  reason?: SteerRefusalReason | (string & {});
  /** Readable Runtime message for logs and unrecognised reasons. */
  error?: string;
};

export type SteeringPrompt = {
  steering_id: string;
  source: 'user' | 'system';
  state: 'pending' | 'applied';
  prompt: string;
  created_at: string;
  /** A user's steered message keeps the attachments it was queued with. */
  scratch_draft_id?: string | null;
  scratch_refs?: QueuedPrompt['scratch_refs'];
  message?: ChatMessageRecord;
};

/**
 * A chat's goal: one completion condition the runtime keeps working toward.
 *
 * `armed` is deliberately separate from `phase`. A goal restored from disk is
 * `active` but not armed, so nothing runs until the user resumes it in this
 * process — a client that showed only the phase would claim a run was in
 * progress when nothing was happening. `runnable` is the honest "is it going
 * to take another turn" answer: armed, active, and with budget left.
 */
export type GoalPhase = 'active' | 'paused' | 'blocked' | 'complete';

export type GoalVerdict = {
	verdict: 'met' | 'not_yet' | 'impossible';
	reason: string;
	at: string;
	failed: boolean;
};

export type GoalStatus = {
	id: string;
	objective: string;
	phase: GoalPhase;
	rounds: number;
	max_rounds: number;
	rounds_left: number;
	no_progress_rounds: number;
	failed_evaluations: number;
	/** Tokens used since the goal was set or last resumed. */
	tokens_spent: number;
	/** The token budget, or null when the round cap is the only bound. */
	max_tokens: number | null;
	/**
	 * The loop is armed but this round was deferred: a background shell or a
	 * subagent is still running. Reported separately from `armed` because the
	 * two look identical in the record and mean opposite things to a reader —
	 * one is working, the other is waiting.
	 */
	waiting_on_work: boolean;
	/**
	 * How long the current run has been going. Reset on resume along with the
	 * round count and the token baseline, so it times this run rather than the
	 * age of the condition.
	 */
	elapsed_seconds: number;
	blocked_reason: string | null;
	last_verdict: GoalVerdict | null;
	created_at: string;
	armed: boolean;
	runnable: boolean;
};
