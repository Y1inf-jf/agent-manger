import net from 'node:net';
import readline from 'node:readline';

const BASE_URL = (process.env.AM_BB_URL ?? 'http://127.0.0.1:4310').replace(/\/+$/, '');
const PIPE_PATH = process.env.AM_BB_PIPE ?? '';
const TOKEN = process.env.AM_BB_TOKEN ?? '';

const TOOLS = [
  {
    name: 'blackboard_list',
    description:
      '查看当前项目的全局黑板目录（仅返回 key、一句话摘要、版本号与 Token 估算，不拉取正文），用来判断有哪些背景知识可按需加载。',
    inputSchema: {
      type: 'object',
      properties: {
        prefix: { type: 'string', description: '按命名空间前缀筛选，例如 arch/ 或 decisions/' },
        tag: { type: 'string', description: '按标签筛选' },
      },
    },
  },
  {
    name: 'blackboard_read',
    description:
      '按需把黑板条目的完整正文拉入当前上下文。请仅在你判断某条知识对当前任务确有必要时再调用，避免无关内容占用上下文。',
    inputSchema: {
      type: 'object',
      properties: {
        keys: {
          type: 'array',
          items: { type: 'string' },
          description: '需要拉取的黑板条目 key 列表，例如 ["arch/api-spec"]',
        },
        maxTokens: {
          type: 'number',
          description: '单次读取最多允许消耗的估算 Token 上限（默认 12000）',
        },
      },
      required: ['keys'],
    },
  },
  {
    name: 'blackboard_write',
    description:
      '向当前项目黑板写入或提议更新一条全局知识。若本会话为 propose 模式，会进入人工审核列表；若为 read-write 模式，则直接更新同步到 BLACKBOARD.md。',
    inputSchema: {
      type: 'object',
      properties: {
        key: { type: 'string', description: '条目标识，推荐带命名空间，如 arch/api-spec' },
        title: { type: 'string', description: '条目标题（可选）' },
        summary: { type: 'string', description: '1-2 句极短摘要（用于向其他 Agent 推送目录）' },
        content: { type: 'string', description: '完整 Markdown 正文内容' },
        reducer: {
          type: 'string',
          enum: ['replace', 'append', 'json_merge'],
          description: '写入策略：replace(覆盖) / append(追加日志) / json_merge(JSON浅合并)',
        },
        expectedVersion: {
          type: 'number',
          description: '可选乐观锁版本号（防止并发写覆盖）',
        },
        tags: { type: 'array', items: { type: 'string' } },
      },
      required: ['key', 'summary', 'content'],
    },
  },
  {
    name: 'blackboard_search',
    description: '按关键词检索当前项目黑板的标题、摘要与正文，适合条目较多时精准查找。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '搜索关键词' },
      },
      required: ['query'],
    },
  },
];

function writeMessage(msg: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function writeError(id: string | number | null, code: number, message: string): void {
  if (id === null || id === undefined) return;
  writeMessage({
    jsonrpc: '2.0',
    id,
    error: { code, message },
  });
}

function callDaemonPipe(
  method: string,
  args: Record<string, unknown>
): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    const socket = net.connect(PIPE_PATH);
    let buffer = '';
    let settled = false;

    const finish = (res: Record<string, unknown>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(res);
    };

    const timer = setTimeout(() => {
      finish({ ok: false, error: '黑板本地 IPC 请求超时' });
    }, 15_000);

    socket.on('connect', () => {
      socket.write(`${JSON.stringify({ token: TOKEN, method, args })}\n`, 'utf8');
    });

    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      const nl = buffer.indexOf('\n');
      if (nl >= 0) {
        const line = buffer.slice(0, nl).trim();
        try {
          finish(JSON.parse(line) as Record<string, unknown>);
        } catch {
          finish({ ok: false, error: `无效的黑板 IPC 响应: ${line}` });
        }
      }
    });

    socket.on('error', (err) => {
      finish({ ok: false, error: err.message });
    });

    socket.on('end', () => {
      if (!settled) {
        finish({ ok: false, error: '黑板 IPC 连接意外关闭' });
      }
    });
  });
}

async function callDaemonRpc(
  method: string,
  args: Record<string, unknown>
): Promise<Record<string, unknown>> {
  if (PIPE_PATH) {
    return await callDaemonPipe(method, args);
  }
  const res = await fetch(`${BASE_URL}/api/blackboard/rpc`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${TOKEN}`,
    },
    body: JSON.stringify({ method, args }),
  });
  const text = await res.text();
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    return { ok: false, error: text || `HTTP ${res.status}` };
  }
}

async function handleRequest(msg: Record<string, unknown>): Promise<void> {
  const hasId = msg.id !== undefined && msg.id !== null;
  const id = hasId ? (msg.id as string | number) : null;
  const method = typeof msg.method === 'string' ? msg.method : '';
  const params =
    msg.params && typeof msg.params === 'object'
      ? (msg.params as Record<string, unknown>)
      : {};

  if (!method) return;

  if (method === 'initialize') {
    const reqProto =
      typeof params.protocolVersion === 'string' ? params.protocolVersion : '2024-11-05';
    if (id !== null) {
      writeMessage({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: reqProto,
          capabilities: { tools: {} },
          serverInfo: { name: 'agent-manager-blackboard', version: '0.1.0' },
        },
      });
    }
    return;
  }

  if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
    return;
  }

  if (method === 'ping') {
    if (id !== null) writeMessage({ jsonrpc: '2.0', id, result: {} });
    return;
  }

  if (method === 'tools/list') {
    if (id !== null) writeMessage({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
    return;
  }

  if (method === 'tools/call') {
    const toolName = String(params.name ?? '');
    const args =
      params.arguments && typeof params.arguments === 'object'
        ? (params.arguments as Record<string, unknown>)
        : {};
    const toolMap: Record<string, string> = {
      blackboard_list: 'list',
      blackboard_read: 'read',
      blackboard_write: 'write',
      blackboard_search: 'search',
    };
    const rpcMethod = toolMap[toolName];
    if (!rpcMethod) {
      if (id !== null) {
        writeMessage({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify({ ok: false, error: `未知工具: ${toolName}` }) }],
            isError: true,
          },
        });
      }
      return;
    }

    try {
      const rpcRes = await callDaemonRpc(rpcMethod, args);
      if (id !== null) {
        writeMessage({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(rpcRes, null, 2) }],
            isError: !rpcRes.ok,
          },
        });
      }
    } catch (err) {
      if (id !== null) {
        writeMessage({
          jsonrpc: '2.0',
          id,
          result: {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  ok: false,
                  error: err instanceof Error ? err.message : String(err),
                }),
              },
            ],
            isError: true,
          },
        });
      }
    }
    return;
  }

  if (id !== null) {
    writeError(id, -32601, `Method not found: ${method}`);
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  try {
    const msg = JSON.parse(trimmed) as Record<string, unknown>;
    void handleRequest(msg);
  } catch {
    // ignore malformed json line
  }
});
