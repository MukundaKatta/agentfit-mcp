#!/usr/bin/env node
/**
 * agentfit MCP server.
 *
 * Exposes three tools to any MCP client (Claude Desktop, Cursor, Cline, Windsurf,
 * Zed, etc.):
 *
 *   count_tokens       — estimate tokens in a string or chat-message array
 *   fit_messages       — drop messages until under a token budget
 *   list_estimators    — list built-in estimator families
 *
 * Configure your client to spawn this binary over stdio. Example for Claude Desktop's
 * `claude_desktop_config.json`:
 *
 *   {
 *     "mcpServers": {
 *       "agentfit": {
 *         "command": "npx",
 *         "args": ["-y", "@mukundakatta/agentfit-mcp"]
 *       }
 *     }
 *   }
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { count, fit, estimators, VERSION } from '@mukundakatta/agentfit';

const server = new Server(
  {
    name: 'agentfit',
    version: '0.1.0',
  },
  {
    capabilities: {
      tools: {},
    },
  },
);

// --- tool catalog ---------------------------------------------------------

const TOOLS = [
  {
    name: 'count_tokens',
    description:
      'Estimate tokens in a string or chat-message array. Fast, dependency-free, within ~10-20% of true tokenizer counts on English prose. Pass a model name to pick the right per-family estimator (openai, anthropic, google, llama, default).',
    inputSchema: {
      type: 'object',
      properties: {
        input: {
          oneOf: [
            { type: 'string', description: 'A single text blob.' },
            {
              type: 'array',
              description: 'An array of {role, content} chat messages.',
              items: {
                type: 'object',
                properties: {
                  role: { type: 'string' },
                  content: { type: 'string' },
                },
              },
            },
          ],
          description: 'String or array of chat messages.',
        },
        model: {
          type: 'string',
          description:
            'Optional model name (e.g. "gpt-5", "claude-sonnet-4-6"). Picks the closest estimator family.',
        },
        overhead: {
          type: 'number',
          description:
            'Per-message overhead in tokens (default depends on model family, usually 4-6).',
        },
      },
      required: ['input'],
    },
  },
  {
    name: 'fit_messages',
    description:
      'Drop messages from the input array until the total is under maxTokens. Three strategies: drop-oldest (default), drop-middle, priority (uses each message\'s `priority` field). Always returns a structured result with token counts before and after; never throws across the wire.',
    inputSchema: {
      type: 'object',
      properties: {
        messages: {
          type: 'array',
          description: 'Chat messages to fit.',
          items: {
            type: 'object',
            properties: {
              role: { type: 'string' },
              content: { type: 'string' },
              priority: { type: 'number' },
            },
          },
        },
        maxTokens: {
          type: 'number',
          description: 'Token budget the result must come in under.',
        },
        model: {
          type: 'string',
          description: 'Optional model name for estimator selection.',
        },
        preserveSystem: {
          type: 'boolean',
          description: 'Default true: never drop messages with role === "system".',
        },
        preserveFirstN: {
          type: 'number',
          description: 'Never drop the first N messages of the input array. Default 0.',
        },
        preserveLastN: {
          type: 'number',
          description: 'Never drop the last N messages of the input array. Default 0.',
        },
        strategy: {
          type: 'string',
          enum: ['drop-oldest', 'drop-middle', 'priority'],
          description: 'Drop strategy. Default drop-oldest.',
        },
        overhead: {
          type: 'number',
          description: 'Per-message overhead in tokens.',
        },
      },
      required: ['messages', 'maxTokens'],
    },
  },
  {
    name: 'list_estimators',
    description:
      'List the built-in estimator families this server knows about. Useful for picking a model alias when the exact model name isn\'t recognized.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
] as const;

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: TOOLS,
}));

// --- tool dispatch --------------------------------------------------------

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const { name, arguments: args } = req.params;
  try {
    switch (name) {
      case 'count_tokens':
        return countTool(args as { input: string | any[]; model?: string; overhead?: number });
      case 'fit_messages':
        return fitTool(args as any);
      case 'list_estimators':
        return listEstimatorsTool();
      default:
        return errorResult('unknown tool: ' + name);
    }
  } catch (err) {
    return errorResult('internal error: ' + (err as Error).message);
  }
});

// --- tool implementations -------------------------------------------------

function countTool(args: { input: string | any[]; model?: string; overhead?: number }) {
  const opts: { model?: string; overhead?: number } = {};
  if (args.model !== undefined) opts.model = args.model;
  if (args.overhead !== undefined) opts.overhead = args.overhead;
  const tokens = count(args.input as any, opts);
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify({ tokens, model: args.model ?? 'default' }, null, 2),
      },
    ],
  };
}

function fitTool(args: {
  messages: any[];
  maxTokens: number;
  model?: string;
  preserveSystem?: boolean;
  preserveFirstN?: number;
  preserveLastN?: number;
  strategy?: 'drop-oldest' | 'drop-middle' | 'priority';
  overhead?: number;
}) {
  const result = fit(args.messages, {
    maxTokens: args.maxTokens,
    model: args.model,
    preserveSystem: args.preserveSystem ?? true,
    preserveFirstN: args.preserveFirstN ?? 0,
    preserveLastN: args.preserveLastN ?? 0,
    strategy: args.strategy ?? 'drop-oldest',
    overhead: args.overhead,
    onOverBudget: 'return-partial', // never throw across the wire
  });
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify(result, null, 2),
      },
    ],
  };
}

function listEstimatorsTool() {
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify(
          {
            estimators: Object.keys(estimators),
            note: 'Pass model name to count/fit; matched fuzzily (e.g. "gpt-5" -> openai, "claude-haiku-4-5" -> anthropic). Falls back to "default" estimator (chars/4).',
            agentfit_version: VERSION,
          },
          null,
          2,
        ),
      },
    ],
  };
}

function errorResult(message: string) {
  return {
    isError: true,
    content: [{ type: 'text', text: message }],
  };
}

// --- bootstrap ------------------------------------------------------------

const transport = new StdioServerTransport();
await server.connect(transport);

process.stderr.write('agentfit MCP server v0.1.0 ready on stdio\n');
