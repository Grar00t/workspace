import { NextResponse } from 'next/server';
import { callMcpTool, inspectMcpServer, readMcpResource } from '@/lib/mcp';
import { validateMcpEndpointUrl } from '@/lib/url-guard';

interface McpRouteBody {
  action?: 'inspect' | 'read_resource' | 'call_tool';
  endpointUrl?: string;
  authHeaderName?: string;
  authHeaderValue?: string;
  uri?: string;
  toolName?: string;
  toolArgs?: Record<string, unknown>;
  timeoutMs?: number;
}

export async function POST(request: Request) {
  try {
    const body = (await request.json()) as McpRouteBody;
    const endpointUrl = (body.endpointUrl ?? '').trim();
    if (!endpointUrl) {
      return NextResponse.json(
        { ok: false, error: 'MCP server endpoint URL is required.' },
        { status: 400 }
      );
    }

    const check = validateMcpEndpointUrl(endpointUrl);
    if (!check.ok || !check.url) {
      return NextResponse.json(
        { ok: false, error: check.error ?? 'Invalid MCP endpoint URL.' },
        { status: 400 }
      );
    }

    const timeoutMs =
      typeof body.timeoutMs === 'number' &&
      body.timeoutMs >= 1000 &&
      body.timeoutMs <= 60000
        ? body.timeoutMs
        : 15000;

    if (body.action === 'read_resource') {
      const uri = (body.uri ?? '').trim();
      if (!uri) {
        return NextResponse.json(
          { ok: false, error: 'Resource URI is required.' },
          { status: 400 }
        );
      }
      const result = await readMcpResource({
        endpointUrl: check.url.toString(),
        uri,
        authHeaderName: body.authHeaderName,
        authHeaderValue: body.authHeaderValue,
        timeoutMs,
      });
      return NextResponse.json(result, { status: result.ok ? 200 : 502 });
    }

    if (body.action === 'call_tool') {
      const toolName = (body.toolName ?? '').trim();
      if (!toolName) {
        return NextResponse.json(
          { ok: false, error: 'MCP tool name is required.' },
          { status: 400 }
        );
      }
      const toolArgs =
        body.toolArgs &&
        typeof body.toolArgs === 'object' &&
        !Array.isArray(body.toolArgs)
          ? body.toolArgs
          : {};
      const result = await callMcpTool({
        endpointUrl: check.url.toString(),
        toolName,
        toolArgs,
        authHeaderName: body.authHeaderName,
        authHeaderValue: body.authHeaderValue,
        timeoutMs,
      });
      return NextResponse.json(result, { status: result.ok ? 200 : 502 });
    }

    const inspectResult = await inspectMcpServer({
      endpointUrl: check.url.toString(),
      authHeaderName: body.authHeaderName,
      authHeaderValue: body.authHeaderValue,
      timeoutMs,
    });
    return NextResponse.json(inspectResult, {
      status: inspectResult.ok ? 200 : 502,
    });
  } catch (err) {
    return NextResponse.json(
      {
        ok: false,
        error: err instanceof Error ? err.message : 'Invalid MCP request.',
      },
      { status: 400 }
    );
  }
}
