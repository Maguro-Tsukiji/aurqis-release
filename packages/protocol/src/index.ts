/**
 * AURQIS2 Agent Adapter Protocol — TypeScript type definitions.
 *
 * Single source of truth for the wire contract between the AURQIS2 host and
 * agent adapters. Mirrors docs/aurqis2-adapter-protocol-v1.md (spec v1.2;
 * the wire `protocolVersion` stays "1").
 */

export const PROTOCOL_VERSION = "1" as const;
export type ProtocolVersion = typeof PROTOCOL_VERSION;

// ---------------------------------------------------------------------------
// §2.1 Routes
// ---------------------------------------------------------------------------

/** How the adapter currently reaches the agent entity. Configuration, not identity. */
export type Route = "direct" | "ssh" | "relay" | "mcp";

// ---------------------------------------------------------------------------
// §3 describe (handshake)
// ---------------------------------------------------------------------------

export interface AdapterInfo {
  /** Lowercase letters and hyphens, unique per adapter. */
  id: string;
  name: string;
  version: string;
}

export interface AgentInfo {
  displayName: string;
}

export type AuthStatus = "ok" | "missing" | "unknown";

export interface AuthDeclaration {
  /** e.g. "cli-login" | "board-token" | "mcp-oauth" | "none" */
  kind: string;
  status: AuthStatus;
  detail?: string;
}

/** Optional retention / timeout declarations (§3). */
export interface AdapterLimits {
  eventRetentionSec?: number;
  operationRetentionSec?: number;
  /** Seconds from `approval.requested` until it is auto-denied. Host default (recommended 1800) applies when omitted. */
  approvalTimeoutSec?: number;
}

export interface DescribeResult {
  protocolVersion: ProtocolVersion;
  adapter: AdapterInfo;
  agent: AgentInfo;
  capabilities: Capabilities;
  route: Route;
  auth: AuthDeclaration;
  limits?: AdapterLimits;
}

// ---------------------------------------------------------------------------
// §5 Capabilities
// ---------------------------------------------------------------------------

export interface ModelDeclaration {
  id: string;
  label?: string;
  /** Effort levels selectable for this model, e.g. ["low", "medium", "high"]. */
  efforts: string[];
  /** May be null when the entity does not declare a default. */
  defaultEffort: string | null;
  isDefault?: boolean;
  /** Resolved model id when the entity accepts an alias and resolves it internally. */
  resolvedModel?: string;
}

export interface Capabilities {
  canEdit: boolean;
  canPlan: boolean;
  canInterrupt: boolean;
  canResume: boolean;
  canStream: boolean;
  runsLocally: boolean;
  /** "cli-login" | "board-token" | "mcp-oauth" | "none" | ... */
  authKind: string;
  models: ModelDeclaration[];
}

// ---------------------------------------------------------------------------
// §4 Methods (host -> adapter)
// ---------------------------------------------------------------------------

export type SessionRole = "research" | "edit" | "review" | "verify";

export interface PermissionPolicy {
  mode: "read-only" | "edit";
  /** Command execution handling. Defaults to "none" when omitted. */
  exec?: "none" | "on-request" | "allow";
  approval: "never" | "on-request";
  /** Adapter-specific extra detail. */
  detail?: string;
}

export interface ProjectMemory {
  /** Full text of the project's shared memory file. */
  content: string;
  /** Version marker of the memory snapshot. */
  version: string;
}

export interface OkResult {
  ok: true;
}

export interface SessionCreateParams {
  sessionId: string;
  operationId: string;
  cwd: string;
  role: SessionRole;
  permissionPolicy: PermissionPolicy;
  initialPrompt?: string;
  projectMemory?: ProjectMemory;
  model?: string;
  effort?: string;
  approvalTimeoutSec?: number;
}

export interface SessionSendParams {
  sessionId: string;
  operationId: string;
  text: string;
}

export interface SessionInterruptParams {
  sessionId: string;
  operationId: string;
}

export interface SessionStopParams {
  sessionId: string;
  operationId: string;
}

export interface SessionResumeParams {
  sessionId: string;
  operationId: string;
  /** Continuation instruction for the resumed session. */
  text: string;
}

export interface ApprovalRespondParams {
  approvalId: string;
  operationId: string;
  /** One of the `choices` offered by `approval.requested`. */
  decision: string;
  /** Optional short note: denial reason or revision instruction. */
  message?: string;
}

export interface SessionDisposeParams {
  sessionId: string;
  operationId: string;
}

export interface SessionReplayParams {
  sessionId: string;
  /** Exclusive: events with `seq > fromSeq` are returned (§4.1). */
  fromSeq: number;
}

/** Resolve only the original tool call that advertised a right-pane app. */
export interface SessionAppViewParams {
  sessionId: string;
  turnId: string;
  callId: string;
}

export interface SessionAppViewResult {
  resource: { uri: string; mimeType: string; text?: string; blob?: string; _meta?: Record<string, unknown> };
  title?: string;
  toolInput?: Record<string, unknown>;
  toolResult?: Record<string, unknown>;
}

export interface SessionReplayResult {
  protocolVersion: ProtocolVersion;
  events: AdapterEvent[];
}

export type AdapterMethod =
  | "describe"
  | "session.create"
  | "session.send"
  | "session.interrupt"
  | "session.stop"
  | "session.resume"
  | "approval.respond"
  | "session.dispose"
  | "session.replay"
  | "session.app_view";

// ---------------------------------------------------------------------------
// §7 Error kinds (stable codes)
// ---------------------------------------------------------------------------

export type ErrorKind =
  | "auth_missing"
  | "auth_expired"
  | "not_found"
  | "busy"
  | "timeout"
  | "rate_limited"
  | "crashed"
  | "interrupted"
  | "protocol_error"
  | "unknown";

// ---------------------------------------------------------------------------
// §6 Events (adapter -> host)
// ---------------------------------------------------------------------------

export type EffortSource = "applied" | "requested-unverified";

interface EventBase {
  sessionId: string;
  /** Monotonically increasing sequence number within the session. */
  seq: number;
  protocolVersion: ProtocolVersion;
  /** ISO 8601 timestamp. */
  at: string;
}

export interface SessionStartedEvent extends EventBase {
  type: "session.started";
  /** Values actually used (resolved), never silently substituted. */
  model: string;
  effort: string;
  effortSource: EffortSource;
  resumed?: boolean;
}

export interface SessionActivityEvent extends EventBase {
  type: "session.activity";
  summary?: string;
}

export interface MessageDeltaEvent extends EventBase {
  type: "message.delta";
  turnId: string;
  text: string;
}

export interface MessageCompletedEvent extends EventBase {
  type: "message.completed";
  turnId: string;
  text: string;
  /** v1.4: host-local image files copied into the host attachment store. */
  attachments?: { name: string; path: string; mime?: string }[];
}

export type ToolActivityStatus = "requested" | "done" | "failed_or_denied";

export interface ToolActivityEvent extends EventBase {
  type: "tool.activity";
  turnId: string;
  kind: string;
  summary: string;
  status: ToolActivityStatus;
  /** Only files actually changed; omit when a request was denied or failed. */
  changedFiles?: string[];
  /** Optional completed MCP App. Its native turn/call identifiers scope resource reads. */
  appView?: { turnId: string; callId: string; title: string };
}

export type ApprovalKind = "plan" | "tool" | "other";

export interface ApprovalRequestedEvent extends EventBase {
  type: "approval.requested";
  turnId: string;
  approvalId: string;
  kind: ApprovalKind;
  summary: string;
  /** Body of what is being approved (plan text, diff summary, ...). File reference when over the §2 size limit. */
  detail?: string;
  choices: string[];
}

export type ApprovalResolvedBy = "host" | "timeout" | "session_end";

export interface ApprovalResolvedEvent extends EventBase {
  type: "approval.resolved";
  turnId?: string;
  approvalId: string;
  decision: string;
  by: ApprovalResolvedBy;
}

export interface MemoryProposedEvent extends EventBase {
  type: "memory.proposed";
  text: string;
  reason?: string;
}

export interface TurnCompletedEvent extends EventBase {
  type: "turn.completed";
  turnId: string;
  finalText: string;
}

export interface TurnFailedEvent extends EventBase {
  type: "turn.failed";
  turnId: string;
  errorKind: ErrorKind;
  detail: string;
}

export interface SessionCompletedEvent extends EventBase {
  type: "session.completed";
}

export interface SessionFailedEvent extends EventBase {
  type: "session.failed";
  errorKind: ErrorKind;
  detail: string;
}

export interface UsageEvent extends EventBase {
  type: "usage";
  turnId: string;
  /** Non-cache input tokens only; cache usage goes in the dedicated fields. */
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheCreateTokens?: number;
  /** List-price equivalent cost when the entity reports it. */
  costUsd?: number;
}

export type AdapterEvent =
  | SessionStartedEvent
  | SessionActivityEvent
  | MessageDeltaEvent
  | MessageCompletedEvent
  | ToolActivityEvent
  | ApprovalRequestedEvent
  | ApprovalResolvedEvent
  | MemoryProposedEvent
  | TurnCompletedEvent
  | TurnFailedEvent
  | SessionCompletedEvent
  | SessionFailedEvent
  | UsageEvent;

export type AdapterEventType = AdapterEvent["type"];

// ---------------------------------------------------------------------------
// §2 Transport envelope (process-type adapters: stdio JSON-RPC 2.0, NDJSON)
// ---------------------------------------------------------------------------

export interface JsonRpcRequest<P = unknown> {
  jsonrpc: "2.0";
  id: string | number;
  method: string;
  params?: P;
}

export interface JsonRpcNotification<P = unknown> {
  jsonrpc: "2.0";
  method: string;
  params?: P;
}

export interface JsonRpcSuccess<R = unknown> {
  jsonrpc: "2.0";
  id: string | number;
  result: R;
}

export interface JsonRpcFailure {
  jsonrpc: "2.0";
  id: string | number | null;
  error: {
    code: number;
    message: string;
    data?: unknown;
  };
}

export type JsonRpcResponse<R = unknown> = JsonRpcSuccess<R> | JsonRpcFailure;
