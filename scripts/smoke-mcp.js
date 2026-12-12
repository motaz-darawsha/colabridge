#!/usr/bin/env node
/**
 * Small MCP conformance client used for acceptance tests.
 *
 *   node scripts/smoke-mcp.js [--url URL] [--token TOKEN] [--call TOOL --args JSON]
 */
import { loadConfig, loadEnv } from '../src/config.js';

function arg(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? fallback : process.argv[index + 1];
}

async function parseResponse(response) {
  const type = response.headers.get('content-type') || '';
  const text = await response.text();
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${text.slice(0, 500)}`);
  if (!text) return null;
  if (type.includes('text/event-stream')) {
    const messages = [];
    for (const block of text.split(/\r?\n\r?\n/)) {
      const data = block
        .split(/\r?\n/)
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trim())
        .join('\n');
      if (data) {
        try {
          messages.push(JSON.parse(data));
        } catch {
          // ignore keepalives
        }
      }
    }
    return messages[messages.length - 1];
  }
  return JSON.parse(text);
}

try {
  loadEnv();
  const config = loadConfig();
  const url = arg('url', `http://127.0.0.1:${config.port}${config.mcpPath}`);
  const token = arg('token', config.authTokens[0]);
  if (!token) throw new Error('No AUTH_BEARER_TOKENS configured');

  let id = 1;
  const post = async (payload) => {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${token}`,
        'x-request-id': `smoke-${Date.now()}`,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(900000),
    });
    return parseResponse(response);
  };

  const initialized = await post({
    jsonrpc: '2.0',
    id: id++,
    method: 'initialize',
    params: {
      protocolVersion: arg('protocol', '2025-06-18'),
      capabilities: {},
      clientInfo: { name: 'colabridge-smoke', version: '1.0.0' },
    },
  });
  const headers = {};
  console.log('initialize:', JSON.stringify(initialized));
  await post({ jsonrpc: '2.0', method: 'notifications/initialized' });

  const listed = await post({ jsonrpc: '2.0', id: id++, method: 'tools/list', params: {} });
  const tools = listed?.result?.tools || [];
  console.log(`tools/list: ${tools.length} tools`);
  console.log(tools.map((tool) => tool.name).join(', '));

  const call = arg('call');
  if (call) {
    let args = {};
    try {
      args = JSON.parse(arg('args', '{}'));
    } catch {
      throw new Error('--args must be valid JSON');
    }
    const result = await post({
      jsonrpc: '2.0',
      id: id++,
      method: 'tools/call',
      params: { name: call, arguments: args },
    });
    console.log('tools/call:', JSON.stringify(result, null, 2));
  }
} catch (error) {
  console.error(`error: ${error.message}`);
  process.exit(1);
}
