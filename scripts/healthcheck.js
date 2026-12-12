#!/usr/bin/env node
import { loadConfig, loadEnv } from '../src/config.js';

try {
  loadEnv();
  const config = loadConfig();
  const response = await fetch(`http://127.0.0.1:${config.port}/health/ready`, {
    signal: AbortSignal.timeout(5000),
  });
  const body = await response.json();
  console.log(JSON.stringify(body, null, 2));
  process.exit(response.ok ? 0 : 1);
} catch (error) {
  console.error(JSON.stringify({ status: 'unreachable', error: error.message }));
  process.exit(1);
}
