import { existsSync } from 'node:fs';
import path from 'node:path';

const DEFAULT_SCOPES = ['https://www.googleapis.com/auth/colaboratory'];

function bool(value, fallback) {
  if (value === undefined || value === '') return fallback;
  if (/^(1|true|yes|on)$/i.test(value)) return true;
  if (/^(0|false|no|off)$/i.test(value)) return false;
  throw new Error(`Invalid boolean value: ${value}`);
}

function int(value, fallback, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (value === undefined || value === '') return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Error(`Invalid integer value: ${value} (expected ${min}..${max})`);
  }
  return n;
}

function list(value, fallback = []) {
  if (value === undefined || value === '') return fallback;
  return value.split(',').map((s) => s.trim()).filter(Boolean);
}

function hostFromUrl(value) {
  try {
    return new URL(value).hostname.toLowerCase();
  } catch {
    return null;
  }
}

function required(name, value) {
  if (value === undefined || value === null || value === '') {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

export function loadEnv(envFile) {
  const file = envFile || process.env.ENV_FILE;
  if (file) {
    if (!existsSync(file)) throw new Error(`ENV_FILE not found: ${file}`);
    process.loadEnvFile(file);
    return file;
  }
  if (existsSync('.env')) {
    process.loadEnvFile('.env');
    return '.env';
  }
  for (const systemEnv of ['/etc/colabridge/colabridge.env', '/etc/colab-mcp/colab-mcp.env']) {
    if (existsSync(systemEnv)) {
      process.loadEnvFile(systemEnv);
      return systemEnv;
    }
  }
  return null;
}

export function loadConfig(env = process.env) {
  const port = int(env.PORT, 8787, { min: 1, max: 65535 });
  const publicBaseUrl = (env.PUBLIC_BASE_URL || 'http://127.0.0.1:' + port).replace(/\/+$/, '');
  try {
    new URL(publicBaseUrl);
  } catch {
    throw new Error('PUBLIC_BASE_URL must be a valid http(s) URL, e.g. https://colab.example.com');
  }
  const mcpPath = env.MCP_PATH || '/mcp';
  if (!mcpPath.startsWith('/')) throw new Error('MCP_PATH must start with /');

  // AUTH_BEARER_TOKENS is the neutral name; the MISTRAL_* names are kept so
  // existing deployments keep working after upgrading.
  const configuredAuthTokens = list(env.AUTH_BEARER_TOKENS || env.MISTRAL_BEARER_TOKENS || env.MISTRAL_BEARER_TOKEN);
  const authTokens = configuredAuthTokens.filter((t) => t.length >= 32);
  if (configuredAuthTokens.length !== authTokens.length) {
    throw new Error('Every AUTH_BEARER_TOKENS value must be at least 32 characters');
  }
  if (!authTokens.length) {
    throw new Error('Missing required environment variable: AUTH_BEARER_TOKENS');
  }

  const configuredHosts = list(env.ALLOWED_HOSTS);
  const allowedHosts = configuredHosts.length
    ? configuredHosts
    : [...new Set([hostFromUrl(publicBaseUrl), 'localhost', '127.0.0.1', '[::1]'].filter(Boolean))];
  const adminToken = required('ADMIN_TOKEN', env.ADMIN_TOKEN);
  if (adminToken.length < 32) throw new Error('ADMIN_TOKEN must be at least 32 characters');

  const encryptionKey = required('CREDENTIAL_ENCRYPTION_KEY', env.CREDENTIAL_ENCRYPTION_KEY);
  let keyBytes;
  try {
    keyBytes = Buffer.from(encryptionKey, 'base64');
  } catch {
    throw new Error('CREDENTIAL_ENCRYPTION_KEY must be base64');
  }
  if (keyBytes.length !== 32) throw new Error('CREDENTIAL_ENCRYPTION_KEY must decode to exactly 32 bytes');

  const transferRoot = path.resolve(env.TRANSFER_ROOT || path.join(process.cwd(), 'var', 'transfers'));
  const dbPath = path.resolve(env.DB_PATH || path.join(process.cwd(), 'var', 'state.db'));

  const scopes = list(env.GOOGLE_SCOPES, DEFAULT_SCOPES);
  if (!scopes.includes('https://www.googleapis.com/auth/colaboratory')) {
    throw new Error('GOOGLE_SCOPES must include https://www.googleapis.com/auth/colaboratory');
  }

  const executeWaitSeconds = int(env.COLAB_EXECUTE_WAIT_SECONDS, 50, { min: 0, max: 590 });
  const createWaitSeconds = int(env.COLAB_CREATE_WAIT_SECONDS, 120, { min: 5, max: 590 });

  return {
    env: env.NODE_ENV || 'production',
    host: env.HOST || '127.0.0.1',
    port,
    mcpPath,
    publicBaseUrl,
    trustProxy: bool(env.TRUST_PROXY, true),
    requireHttps: bool(env.REQUIRE_HTTPS, true),
    allowedHosts,
    // Browser origins are opt-in. Server-to-server MCP clients send no Origin,
    // so an empty list is safe and avoids coupling the gateway to one vendor.
    allowedOrigins: list(env.ALLOWED_ORIGINS, []),
    maxRequestBody: env.MAX_REQUEST_BODY || '4mb',
    logLevel: env.LOG_LEVEL || 'info',

    authTokens,
    adminToken,

    google: {
      clientId: env.GOOGLE_CLIENT_ID || '',
      clientSecret: env.GOOGLE_CLIENT_SECRET || '',
      redirectUri: env.GOOGLE_REDIRECT_URI || `${publicBaseUrl}/oauth/google/callback`,
      // Optional: seed an offline grant without exposing a public callback.
      // Useful for private-IP / air-gapped installs. See docs/google-cloud-setup.md.
      refreshToken: env.GOOGLE_REFRESH_TOKEN || '',
      scopes,
      configured: Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET),
    },

    dbPath,
    encryptionKey: keyBytes,
    transferRoot,
    allowedRemotePrefixes: list(env.COLAB_ALLOWED_REMOTE_PREFIXES, ['content']),
    maxTransferBytes: int(env.MAX_TRANSFER_BYTES, 2 * 1024 * 1024 * 1024, { min: 1 }),
    uploadChunkBytes: int(env.UPLOAD_CHUNK_BYTES, 32 * 1024 * 1024, { min: 1024, max: 49 * 1024 * 1024 }),

    upstream: {
      url: env.COLAB_MCP_URL || 'https://colaboratory.googleapis.com/mcp',
      timeoutMs: int(env.UPSTREAM_TIMEOUT_MS, 30000, { min: 1000 }),
      maxConcurrency: int(env.UPSTREAM_MAX_CONCURRENCY, 8, { min: 1, max: 64 }),
      retryAttempts: int(env.UPSTREAM_RETRY_ATTEMPTS, 3, { min: 1, max: 8 }),
      // Test-only escape hatch for a loopback mock proxy. Production runtimes
      // always use HTTPS and this stays false by default.
      allowInsecureLocalProxy: bool(env.ALLOW_INSECURE_LOCAL_PROXY, false),
      executeWaitMs: executeWaitSeconds === 0 ? 600000 : executeWaitSeconds * 1000,
      createWaitMs: createWaitSeconds * 1000,
    },

    runtime: {
      requireGpu: bool(env.COLAB_REQUIRE_GPU, true),
      allowCpuFallback: bool(env.COLAB_ALLOW_CPU_FALLBACK, false),
      gpuPreference: list(env.COLAB_GPU_PREFERENCE, ['T4', 'L4', 'A100', 'G4', 'P100', 'V100']),
      variant: env.COLAB_VARIANT || '',
      shape: env.COLAB_SHAPE || 'SHAPE_STANDARD',
      exposeDeleteRuntime: bool(env.EXPOSE_DELETE_RUNTIME, false),
    },

    limits: {
      rateLimitPerMinute: int(env.RATE_LIMIT_PER_MINUTE, 120, { min: 1 }),
      executeRateLimitPerMinute: int(env.EXECUTE_RATE_LIMIT_PER_MINUTE, 20, { min: 1 }),
      maxCodeBytes: int(env.MAX_CODE_BYTES, 1024 * 1024, { min: 1 }),
      auditRetentionDays: int(env.AUDIT_RETENTION_DAYS, 30, { min: 1 }),
    },
  };
}
