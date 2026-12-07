// Клиент MCP сценариев: берёт у запуска сессии то же, что получает claude, - адрес из конфига `--mcp-config=` и токен из переменной окружения процесса.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

export interface McpConfig {
  mcpServers: { cyborg: { url: string; headers: { Authorization: string } } };
}

export interface Mcp {
  tools(): Promise<string[]>;
  call(name: string, args?: unknown): Promise<{ text: string; isError: boolean }>;
}

export function connect(configFile: string, token: string): Mcp {
  const { url, headers } = (JSON.parse(readFileSync(configFile, 'utf8')) as McpConfig).mcpServers.cyborg;
  let id = 0;
  const rpc = async (method: string, params?: unknown): Promise<Record<string, unknown>> => {
    const res = await fetch(url, {
      method: 'POST',
      headers: { authorization: headers.Authorization.replace('${CYBORG_MCP_TOKEN}', token), 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
      signal: AbortSignal.timeout(20_000),
    });
    const body = (await res.json()) as { result?: Record<string, unknown> };
    assert.ok(res.status === 200 && body.result, `${method}: ${res.status} ${JSON.stringify(body)}`);
    return body.result;
  };
  return {
    tools: async () => ((await rpc('tools/list')).tools as { name: string }[]).map((t) => t.name).sort(),
    call: async (name, args = {}) => {
      const result = (await rpc('tools/call', { name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
      return { text: result.content[0]?.text ?? '', isError: result.isError === true };
    },
  };
}
