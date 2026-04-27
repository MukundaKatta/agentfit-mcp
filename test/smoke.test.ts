/**
 * End-to-end smoke test: spawn the MCP server, ask for the tool catalog, and call
 * each tool with a representative input. Validates wire-level shape.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.resolve(__dirname, '..', 'src', 'server.ts');

function rpc(child: ReturnType<typeof spawn>, request: object): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let buf = '';
    const onData = (chunk: Buffer) => {
      buf += chunk.toString('utf8');
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const msg = JSON.parse(line);
          if ('id' in msg && (msg as { id: number }).id === (request as { id: number }).id) {
            child.stdout?.off('data', onData);
            resolve(msg);
            return;
          }
        } catch {
          // partial line, keep buffering
        }
      }
    };
    child.stdout?.on('data', onData);
    child.on('error', reject);
    child.stdin?.write(JSON.stringify(request) + '\n');
  });
}

async function withServer(fn: (child: ReturnType<typeof spawn>) => Promise<void>) {
  const child = spawn('npx', ['tsx', SERVER], {
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  await rpc(child, {
    jsonrpc: '2.0',
    id: 0,
    method: 'initialize',
    params: {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'smoke-test', version: '1.0.0' },
    },
  });
  child.stdin?.write(
    JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n',
  );
  try {
    await fn(child);
  } finally {
    child.kill();
  }
}

test('server lists three tools', async () => {
  await withServer(async (child) => {
    const res = (await rpc(child, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
      params: {},
    })) as { result: { tools: Array<{ name: string }> } };
    const names = res.result.tools.map((t) => t.name).sort();
    assert.deepEqual(names, ['count_tokens', 'fit_messages', 'list_estimators']);
  });
});

test('count_tokens returns a positive integer for a string', async () => {
  await withServer(async (child) => {
    const res = (await rpc(child, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'count_tokens',
        arguments: { input: 'hello world', model: 'claude-sonnet-4-6' },
      },
    })) as { result: { content: Array<{ text: string }> } };
    const payload = JSON.parse(res.result.content[0]!.text) as { tokens: number };
    assert.ok(payload.tokens > 0, 'expected positive token count');
  });
});

test('fit_messages drops oldest user turns under a tight budget', async () => {
  await withServer(async (child) => {
    const messages = [
      { role: 'system', content: 'You are precise.' },
      { role: 'user', content: 'one '.repeat(50) },
      { role: 'assistant', content: 'two '.repeat(50) },
      { role: 'user', content: 'three '.repeat(50) },
      { role: 'assistant', content: 'four '.repeat(50) },
      { role: 'user', content: 'final question' },
    ];
    const res = (await rpc(child, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'fit_messages',
        arguments: {
          messages,
          maxTokens: 80,
          preserveSystem: true,
          preserveLastN: 1,
          strategy: 'drop-oldest',
        },
      },
    })) as { result: { content: Array<{ text: string }> } };
    const payload = JSON.parse(res.result.content[0]!.text) as {
      messages: any[];
      dropped: any[];
      tokens: { before: number; after: number; budget: number };
    };
    assert.equal(payload.tokens.budget, 80);
    assert.ok(payload.dropped.length > 0, 'expected at least one drop');
    // System and last user message preserved
    assert.equal(payload.messages[0].role, 'system');
    assert.equal(payload.messages[payload.messages.length - 1].content, 'final question');
  });
});

test('list_estimators returns the built-in family names', async () => {
  await withServer(async (child) => {
    const res = (await rpc(child, {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'list_estimators', arguments: {} },
    })) as { result: { content: Array<{ text: string }> } };
    const payload = JSON.parse(res.result.content[0]!.text) as {
      estimators: string[];
    };
    assert.ok(payload.estimators.includes('anthropic'));
    assert.ok(payload.estimators.includes('openai'));
    assert.ok(payload.estimators.includes('default'));
  });
});
