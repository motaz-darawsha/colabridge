#!/usr/bin/env node
/**
 * Obtains a Google offline refresh token using the loopback flow, for people
 * who cannot expose a public HTTPS callback (private IP, home lab, NAT).
 *
 * Run this on a machine with a browser, using a **Desktop** OAuth client:
 *
 *   GOOGLE_CLIENT_ID=... GOOGLE_CLIENT_SECRET=... npm run google:token
 *
 * Then put the printed value in the server's environment as
 * GOOGLE_REFRESH_TOKEN and restart the gateway.
 */
import http from 'node:http';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { OAuth2Client } from 'google-auth-library';

import { loadEnv } from '../src/config.js';

const SCOPES = ['https://www.googleapis.com/auth/colaboratory'];
const STATE_TTL_MS = 10 * 60 * 1000;

function arg(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  if (index !== -1 && process.argv[index + 1]) return process.argv[index + 1];
  const inline = process.argv.find((value) => value.startsWith(`--${name}=`));
  if (inline) return inline.slice(name.length + 3);
  return fallback;
}

// Optional .env is convenient when the IDs are already stored there.
try {
  loadEnv();
} catch {
  // Fall through to flags and the process environment.
}

const clientId = arg('client-id', process.env.GOOGLE_CLIENT_ID || '');
const clientSecret = arg('client-secret', process.env.GOOGLE_CLIENT_SECRET || '');
const port = Number(arg('port', '8765'));
const openBrowser = !process.argv.includes('--no-open');

if (!clientId) {
  console.error(
    'error: missing OAuth client ID.\n' +
      'Create a Desktop OAuth client in Google Cloud, then run:\n' +
      '  GOOGLE_CLIENT_ID=... GOOGLE_CLIENT_SECRET=... npm run google:token',
  );
  process.exit(1);
}

const redirectUri = `http://127.0.0.1:${port}/oauth/callback`;
const state = randomBytes(32).toString('base64url');
const client = new OAuth2Client({ clientId, clientSecret, redirectUri });
const { codeVerifier, codeChallenge } = await client.generateCodeVerifierAsync();

const authUrl = client.generateAuthUrl({
  access_type: 'offline',
  prompt: 'consent',
  include_granted_scopes: true,
  scope: SCOPES,
  state,
  code_challenge_method: 'S256',
  code_challenge: codeChallenge,
});

function openInBrowser(url) {
  const command =
    process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
  try {
    spawn(command, args, { stdio: 'ignore', detached: true }).unref();
  } catch {
    // The URL is printed anyway.
  }
}

function page(res, status, title, body) {
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
  res.end(
    `<!doctype html><meta charset="utf-8"><title>${title}</title>` +
      `<body style="font-family:system-ui;max-width:44rem;margin:4rem auto;padding:0 1rem;line-height:1.5">` +
      `<h1>${title}</h1>${body}</body>`,
  );
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${port}`);
  if (url.pathname !== '/oauth/callback') {
    res.writeHead(404, { 'content-type': 'text/plain' }).end('not found');
    return;
  }

  const error = url.searchParams.get('error');
  if (error) {
    page(res, 400, 'Authorization denied', `<p>Google returned <code>${error}</code>.</p>`);
    shutdown(1);
    return;
  }

  if (url.searchParams.get('state') !== state) {
    page(res, 400, 'Invalid state', '<p>The state parameter does not match. Start again.</p>');
    shutdown(1);
    return;
  }

  const code = url.searchParams.get('code');
  if (!code) {
    page(res, 400, 'Missing code', '<p>Google did not return an authorization code.</p>');
    shutdown(1);
    return;
  }

  try {
    const { tokens } = await client.getToken({ code, codeVerifier, redirect_uri: redirectUri });
    if (!tokens?.refresh_token) {
      page(
        res,
        400,
        'No refresh token',
        '<p>Google did not return a refresh token. Remove the app grant at ' +
          '<a href="https://myaccount.google.com/permissions">myaccount.google.com/permissions</a> and try again.</p>',
      );
      shutdown(1);
      return;
    }

    page(
      res,
      200,
      'Refresh token created',
      '<p>Copy the token from the terminal into the server environment as ' +
        '<code>GOOGLE_REFRESH_TOKEN</code>, then restart the gateway.</p>',
    );

    console.log('\nGOOGLE_REFRESH_TOKEN=' + tokens.refresh_token + '\n');
    console.log('Put that line in your .env (or /etc/colabridge/colabridge.env), then:');
    console.log('  docker compose restart   # or: systemctl restart colabridge\n');
    shutdown(0);
  } catch (err) {
    const message = err?.response?.data?.error_description || err?.message || 'token exchange failed';
    console.error(`error: ${message}`);
    if (/invalid_client|redirect_uri_mismatch|unauthorized_client/i.test(message)) {
      console.error('This helper requires a Desktop OAuth client (Application type: Desktop app).');
    }
    page(res, 400, 'Token exchange failed', `<p>${message}</p>`);
    shutdown(1);
  }
});

let closed = false;
function shutdown(code) {
  if (closed) return;
  closed = true;
  setTimeout(() => {
    server.close(() => process.exit(code));
    setTimeout(() => process.exit(code), 1500).unref();
  }, 250);
}

server.on('error', (err) => {
  console.error(`error: cannot listen on 127.0.0.1:${port}: ${err.message}`);
  process.exit(1);
});

server.listen(port, '127.0.0.1', () => {
  console.log('\nOpen this URL in a browser signed in to the Google account that owns Colab:\n');
  console.log(authUrl + '\n');
  console.log(`Waiting for the callback on ${redirectUri} (expires in 10 minutes)...`);
  console.log('This flow uses a Desktop OAuth client and never exposes a public callback.\n');
  if (openBrowser) openInBrowser(authUrl);
});

setTimeout(() => {
  console.error('\nerror: timed out waiting for the Google callback');
  shutdown(1);
}, STATE_TTL_MS).unref();
