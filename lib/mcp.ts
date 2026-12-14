import type {
  CapabilityTier,
  McpContextAttachment,
  McpResourceSpec,
  McpServerConfig,
  McpToolSpec,
  StudioMessage,
  WorkspaceContextConfig,
  WorkspaceSource,
} from './types';

export interface McpInspectResult {
  ok: boolean;
  latencyMs: number;
  httpStatus?: number;
  serverInfo?: { name?: string; version?: string };
  tools: McpToolSpec[];
  resources: McpResourceSpec[];
  errorMessage?: string;
}

export interface McpResourceReadResult {
  ok: boolean;
  latencyMs: number;
  httpStatus?: number;
  uri: string;
  mimeType?: string;
  text: string;
  errorMessage?: string;
}

export interface McpToolCallResult {
  ok: boolean;
  latencyMs: number;
  httpStatus?: number;
  toolName: string;
  text: string;
  isToolError?: boolean;
  errorMessage?: string;
}

interface JsonRpcResponse {
  jsonrpc?: string;
  id?: string | number | null;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string; data?: unknown };
}

function buildMcpHeaders(params: {
  sessionId?: string | null;
  authHeaderName?: string;
  authHeaderValue?: string;
}): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  };
  if (params.sessionId) {
    headers['Mcp-Session-Id'] = params.sessionId;
  }
  const hName = params.authHeaderName?.trim();
  const hVal = params.authHeaderValue?.trim();
  if (hName && hVal) {
    headers[hName] = hVal;
  }
  return headers;
}

async function parseJsonRpcBody(res: Response): Promise<JsonRpcResponse> {
  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  const raw = await res.text();
  if (!raw.trim()) return {};

  if (contentType.includes('text/event-stream')) {
    const dataLines = raw
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trim())
      .filter(Boolean);
    for (let i = dataLines.length - 1; i >= 0; i -= 1) {
      try {
        const parsed = JSON.parse(dataLines[i]) as JsonRpcResponse;
        if (parsed && (parsed.result !== undefined || parsed.error !== undefined)) {
          return parsed;
        }
      } catch {
        // Keep scanning SSE frames
      }
    }
    throw new Error('MCP SSE response did not contain a valid JSON-RPC payload.');
  }

  return JSON.parse(raw) as JsonRpcResponse;
}

async function sendMcpRpc(params: {
  endpointUrl: string;
  method: string;
  rpcParams?: Record<string, unknown>;
  id: number | null;
  sessionId?: string | null;
  authHeaderName?: string;
  authHeaderValue?: string;
  timeoutMs?: number;
}): Promise<{
  httpStatus: number;
  sessionId: string | null;
  payload: JsonRpcResponse;
}> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), params.timeoutMs ?? 15000);

  try {
    const body: Record<string, unknown> = {
      jsonrpc: '2.0',
      method: params.method,
    };
    if (params.id !== null) {
      body.id = params.id;
    }
    if (params.rpcParams !== undefined) {
      body.params = params.rpcParams;
    }

    const res = await fetch(params.endpointUrl.trim(), {
      method: 'POST',
      headers: buildMcpHeaders({
        sessionId: params.sessionId,
        authHeaderName: params.authHeaderName,
        authHeaderValue: params.authHeaderValue,
      }),
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    const nextSessionId = res.headers.get('mcp-session-id') ?? params.sessionId ?? null;
    if (!res.ok) {
      const errText = (await res.text()).slice(0, 300);
      throw new Error(`MCP HTTP ${res.status}: ${errText || res.statusText}`);
    }

    if (params.id === null || res.status === 202) {
      return { httpStatus: res.status, sessionId: nextSessionId, payload: {} };
    }

    const payload = await parseJsonRpcBody(res);
    if (payload.error) {
      throw new Error(
        `MCP JSON-RPC ${payload.error.code ?? -1}: ${payload.error.message ?? 'Unknown error'}`
      );
    }

    return { httpStatus: res.status, sessionId: nextSessionId, payload };
  } finally {
    clearTimeout(timer);
  }
}

async function initializeMcpSession(params: {
  endpointUrl: string;
  authHeaderName?: string;
  authHeaderValue?: string;
  timeoutMs?: number;
}): Promise<{
  httpStatus: number;
  sessionId: string | null;
  serverInfo?: { name?: string; version?: string };
}> {
  const initRes = await sendMcpRpc({
    endpointUrl: params.endpointUrl,
    method: 'initialize',
    rpcParams: {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'notebook-workspace', version: '1.0.0' },
    },
    id: 1,
    authHeaderName: params.authHeaderName,
    authHeaderValue: params.authHeaderValue,
    timeoutMs: params.timeoutMs,
  });

  // Best-effort MCP initialized notification
  try {
    await sendMcpRpc({
      endpointUrl: params.endpointUrl,
      method: 'notifications/initialized',
      id: null,
      sessionId: initRes.sessionId,
      authHeaderName: params.authHeaderName,
      authHeaderValue: params.authHeaderValue,
      timeoutMs: 5000,
    });
  } catch {
    // Some stateless HTTP MCP bridges omit notification handling
  }

  const rawInfo = initRes.payload.result?.serverInfo as
    | { name?: string; version?: string }
    | undefined;

  return {
    httpStatus: initRes.httpStatus,
    sessionId: initRes.sessionId,
    serverInfo: rawInfo
      ? {
          name: typeof rawInfo.name === 'string' ? rawInfo.name : undefined,
          version:
            typeof rawInfo.version === 'string' ? rawInfo.version : undefined,
        }
      : undefined,
  };
}

export async function inspectMcpServer(params: {
  endpointUrl: string;
  authHeaderName?: string;
  authHeaderValue?: string;
  timeoutMs?: number;
}): Promise<McpInspectResult> {
  const started = Date.now();
  if (!params.endpointUrl.trim()) {
    return {
      ok: false,
      latencyMs: 0,
      tools: [],
      resources: [],
      errorMessage: 'MCP server endpoint URL is empty.',
    };
  }

  try {
    const session = await initializeMcpSession(params);
    let tools: McpToolSpec[] = [];
    let resources: McpResourceSpec[] = [];

    try {
      const toolsRes = await sendMcpRpc({
        endpointUrl: params.endpointUrl,
        method: 'tools/list',
        rpcParams: {},
        id: 2,
        sessionId: session.sessionId,
        authHeaderName: params.authHeaderName,
        authHeaderValue: params.authHeaderValue,
        timeoutMs: params.timeoutMs,
      });
      const rawTools = toolsRes.payload.result?.tools;
      if (Array.isArray(rawTools)) {
        tools = rawTools
          .filter(
            (t): t is Record<string, unknown> =>
              Boolean(t) && typeof t === 'object' && typeof (t as { name?: unknown }).name === 'string'
          )
          .map((t) => ({
            name: String(t.name),
            description:
              typeof t.description === 'string' ? t.description : undefined,
            inputSchema:
              t.inputSchema && typeof t.inputSchema === 'object'
                ? (t.inputSchema as Record<string, unknown>)
                : undefined,
          }));
      }
    } catch {
      // Server may only expose resources
    }

    try {
      const resourcesRes = await sendMcpRpc({
        endpointUrl: params.endpointUrl,
        method: 'resources/list',
        rpcParams: {},
        id: 3,
        sessionId: session.sessionId,
        authHeaderName: params.authHeaderName,
        authHeaderValue: params.authHeaderValue,
        timeoutMs: params.timeoutMs,
      });
      const rawRes = resourcesRes.payload.result?.resources;
      if (Array.isArray(rawRes)) {
        resources = rawRes
          .filter(
            (r): r is Record<string, unknown> =>
              Boolean(r) && typeof r === 'object' && typeof (r as { uri?: unknown }).uri === 'string'
          )
          .map((r) => ({
            uri: String(r.uri),
            name: typeof r.name === 'string' ? r.name : String(r.uri),
            description:
              typeof r.description === 'string' ? r.description : undefined,
            mimeType:
              typeof r.mimeType === 'string' ? r.mimeType : undefined,
          }));
      }
    } catch {
      // Server may only expose tools
    }

    return {
      ok: true,
      latencyMs: Date.now() - started,
      httpStatus: session.httpStatus,
      serverInfo: session.serverInfo,
      tools,
      resources,
    };
  } catch (err) {
    return {
      ok: false,
      latencyMs: Date.now() - started,
      tools: [],
      resources: [],
      errorMessage:
        err instanceof Error ? err.message : 'Unable to connect to MCP server.',
    };
  }
}

export async function readMcpResource(params: {
  endpointUrl: string;
  uri: string;
  authHeaderName?: string;
  authHeaderValue?: string;
  timeoutMs?: number;
}): Promise<McpResourceReadResult> {
  const started = Date.now();
  try {
    const session = await initializeMcpSession(params);
    const res = await sendMcpRpc({
      endpointUrl: params.endpointUrl,
      method: 'resources/read',
      rpcParams: { uri: params.uri },
      id: 4,
      sessionId: session.sessionId,
      authHeaderName: params.authHeaderName,
      authHeaderValue: params.authHeaderValue,
      timeoutMs: params.timeoutMs,
    });
    const contents = res.payload.result?.contents;
    const chunks: string[] = [];
    let mimeType: string | undefined;

    if (Array.isArray(contents)) {
      for (const item of contents) {
        if (!item || typeof item !== 'object') continue;
        const rec = item as Record<string, unknown>;
        if (!mimeType && typeof rec.mimeType === 'string') {
          mimeType = rec.mimeType;
        }
        if (typeof rec.text === 'string') {
          chunks.push(rec.text);
        }
      }
    }

    const text = chunks.join('\n\n').trim();
    if (!text) {
      throw new Error(`MCP resource "${params.uri}" returned no readable text.`);
    }

    return {
      ok: true,
      latencyMs: Date.now() - started,
      httpStatus: res.httpStatus,
      uri: params.uri,
      mimeType,
      text,
    };
  } catch (err) {
    return {
      ok: false,
      latencyMs: Date.now() - started,
      uri: params.uri,
      text: '',
      errorMessage:
        err instanceof Error ? err.message : 'Failed to read MCP resource.',
    };
  }
}

export async function callMcpTool(params: {
  endpointUrl: string;
  toolName: string;
  toolArgs?: Record<string, unknown>;
  authHeaderName?: string;
  authHeaderValue?: string;
  timeoutMs?: number;
}): Promise<McpToolCallResult> {
  const started = Date.now();
  try {
    const session = await initializeMcpSession(params);
    const res = await sendMcpRpc({
      endpointUrl: params.endpointUrl,
      method: 'tools/call',
      rpcParams: {
        name: params.toolName,
        arguments: params.toolArgs ?? {},
      },
      id: 5,
      sessionId: session.sessionId,
      authHeaderName: params.authHeaderName,
      authHeaderValue: params.authHeaderValue,
      timeoutMs: params.timeoutMs,
    });

    const content = res.payload.result?.content;
    const isToolError = Boolean(res.payload.result?.isError);
    const lines: string[] = [];

    if (Array.isArray(content)) {
      for (const block of content) {
        if (!block || typeof block !== 'object') continue;
        const rec = block as Record<string, unknown>;
        if (typeof rec.text === 'string') {
          lines.push(rec.text);
        } else {
          lines.push(JSON.stringify(rec));
        }
      }
    }

    return {
      ok: !isToolError,
      latencyMs: Date.now() - started,
      httpStatus: res.httpStatus,
      toolName: params.toolName,
      text: lines.join('\n\n').trim(),
      isToolError,
      errorMessage: isToolError
        ? lines.join('\n') || `MCP tool "${params.toolName}" returned an error.`
        : undefined,
    };
  } catch (err) {
    return {
      ok: false,
      latencyMs: Date.now() - started,
      toolName: params.toolName,
      text: '',
      errorMessage:
        err instanceof Error ? err.message : 'Failed to invoke MCP tool.',
    };
  }
}

export function estimateTokensFromChars(chars: number): number {
  if (chars <= 0) return 0;
  return Math.ceil(chars / 3.5);
}

export interface ContextBudgetBreakdown {
  selectedSourcesTokens: number;
  historyTokens: number;
  mcpTokens: number;
  totalEstimatedTokens: number;
  maxContextTokens: number;
  utilizationRatio: number;
}

export function estimateWorkspaceContextBudget(params: {
  sources: WorkspaceSource[];
  messages: StudioMessage[];
  mcpServers?: McpServerConfig[];
  mcpAttachments?: McpContextAttachment[];
  contextConfig?: WorkspaceContextConfig;
  capabilityTier?: CapabilityTier;
}): ContextBudgetBreakdown {
  const tierCap =
    params.capabilityTier === 'small'
      ? 4500
      : params.capabilityTier === 'large'
        ? 16000
        : 9000;
  const maxContextTokens = params.contextConfig?.maxContextTokens ?? 16384;
  const sourceChars = params.sources
    .filter((s) => s.selected)
    .reduce((acc, s) => acc + Math.min(s.content.length, tierCap), 0);

  const historyLimit =
    params.contextConfig?.includeChatHistory === false
      ? 0
      : params.contextConfig?.historyTurnsLimit ?? 6;
  const recentMessages =
    historyLimit > 0
      ? params.messages
          .filter((m) => !m.isError)
          .slice(-(historyLimit * 2))
      : [];
  const historyChars = recentMessages.reduce(
    (acc, m) => acc + Math.min(m.text.length, 2400),
    0
  );

  let mcpChars = 0;
  if (params.contextConfig?.includeMcpContext !== false) {
    for (const att of params.mcpAttachments ?? []) {
      mcpChars += att.label.length + Math.min(att.content.length, 6000);
    }
    for (const srv of params.mcpServers ?? []) {
      if (!srv.enabled) continue;
      for (const tool of srv.tools ?? []) {
        mcpChars += tool.name.length + (tool.description?.length ?? 0);
      }
      for (const resItem of srv.resources ?? []) {
        mcpChars += resItem.name.length + resItem.uri.length;
      }
    }
  }

  const selectedSourcesTokens = estimateTokensFromChars(sourceChars);
  const historyTokens = estimateTokensFromChars(historyChars);
  const mcpTokens = estimateTokensFromChars(mcpChars);
  const totalEstimatedTokens =
    selectedSourcesTokens + historyTokens + mcpTokens + 350;

  return {
    selectedSourcesTokens,
    historyTokens,
    mcpTokens,
    totalEstimatedTokens,
    maxContextTokens,
    utilizationRatio:
      maxContextTokens > 0 ? totalEstimatedTokens / maxContextTokens : 0,
  };
}
