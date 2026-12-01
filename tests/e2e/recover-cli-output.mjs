// What the recover command prints.
//
// Runs the shipped `axonflow-openclaw-recover` command, unmodified, against a
// local server, and searches everything it writes to stdout and stderr. The
// proof is on the command's real output, not on its source text:
//
//   - no part of the recovered secret is printed, including the first
//     characters the server sends back as `secret_prefix`;
//   - the saved credential file holds the secret (control: it was received);
//   - a malformed answer, and an unexpected status on the request step, are
//     reported without repeating the answer;
//   - an endpoint named by the answer on a host outside getaxonflow.com is
//     not saved: the endpoint that was queried is, and the command says so;
//   - a plain http:// endpoint on another host is refused before a request,
//     and the refusal does not name a setting the command does not have.
//
// Run after `npm run build`:  node tests/e2e/recover-cli-output.mjs
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const SECRET = 'S3CRETVALUE-do-not-print-0123456789abcdef';
const PREFIX = SECRET.slice(0, 8);
const CLI = resolve('bin/axonflow-openclaw-recover.mjs');
const root = mkdtempSync(join(tmpdir(), 'axonflow-recover-output-'));

let failures = 0;
const check = (name, ok, detail = '') => {
  if (!ok) failures += 1;
  process.stdout.write(`${ok ? 'PASS' : 'FAIL'} | ${name}${detail ? ' | ' + detail : ''}\n`);
};

function listen(handler) {
  return new Promise((done) => {
    const seen = [];
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => { seen.push({ method: req.method, url: req.url, body }); handler(req, res); });
    });
    server.listen(0, '127.0.0.1', () => done({ server, seen, url: `http://127.0.0.1:${server.address().port}` }));
  });
}
const json = (res, status, value) => {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(value));
};

function run(args, env) {
  return new Promise((done) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      env: { PATH: process.env.PATH, HOME: join(root, 'home'), AXONFLOW_RECOVERY_TIMEOUT_MS: '3000', ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    child.on('close', (code) => done({ code, stdout, stderr, all: stdout + '\n' + stderr }));
  });
}
const TOKEN = 'a'.repeat(64);
const answer = (endpoint) => ({
  tenant_id: 'cs_11111111-1111-1111-1111-111111111111',
  secret: SECRET,
  secret_prefix: PREFIX,
  expires_at: '2999-01-01T00:00:00Z',
  endpoint,
  email: 'alice@example.com',
  note: 'Valid for 90 days.',
});

try {
  // --- 1. success: nothing of the secret is printed; the file holds it ---
  {
    let self = '';
    const agent = await listen((_req, res) => json(res, 200, answer(self)));
    self = agent.url;
    const cfg = join(root, 'cfg-ok');
    const r = await run(['--verify', TOKEN], { AXONFLOW_ENDPOINT: agent.url, AXONFLOW_CONFIG_DIR: cfg });
    agent.server.close();
    const file = join(cfg, 'try-registration.json');
    const saved = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
    check('success: exits 0', r.code === 0, `code=${r.code}`);
    check('CONTROL success: the credential file holds the secret (it was received and saved)', saved.secret === SECRET);
    check('CONTROL success: the file has mode 0600', existsSync(file) && (statSync(file).mode & 0o777) === 0o600);
    check('success: the full secret is in neither stdout nor stderr', !r.all.includes(SECRET));
    check(`success: the first 8 characters of the secret ("${PREFIX}") are in neither stdout nor stderr`, !r.all.includes(PREFIX), r.stdout.trim().slice(0, 200));
    check('success: no 6-character run of the secret is printed', ![...Array(SECRET.length - 5).keys()].some((i) => r.all.includes(SECRET.slice(i, i + 6))));
    check('success: stdout is JSON without a secret or secret_prefix key', (() => { try { const o = JSON.parse(r.stdout); return !('secret' in o) && !('secret_prefix' in o) && o.tenant_id === saved.tenant_id; } catch { return false; } })());
    check('success: the saved file carries no secret_prefix', !('secret_prefix' in saved));
  }

  // --- 2. persisting fails: the fallback JSON also prints nothing of the secret ---
  {
    let self = '';
    const agent = await listen((_req, res) => json(res, 200, answer(self)));
    self = agent.url;
    // A config "directory" that is a file: the credential cannot be saved.
    const blocker = join(root, 'not-a-dir');
    (await import('node:fs')).writeFileSync(blocker, 'x');
    const r = await run(['--verify', TOKEN], { AXONFLOW_ENDPOINT: agent.url, AXONFLOW_CONFIG_DIR: blocker });
    agent.server.close();
    check('persist failure: exits 4', r.code === 4, `code=${r.code}`);
    check('persist failure: neither the secret nor its first 8 characters are printed', !r.all.includes(SECRET) && !r.all.includes(PREFIX));
    check('CONTROL persist failure: the tenant id IS printed (the output is not simply empty)', r.stdout.includes('cs_11111111'));
  }

  // --- 3. malformed verify answer: not repeated ---
  {
    const agent = await listen((_req, res) => json(res, 200, { secret: SECRET, secret_prefix: PREFIX, tenant_id: 'cs_x' }));
    const r = await run(['--verify', TOKEN], { AXONFLOW_ENDPOINT: agent.url, AXONFLOW_CONFIG_DIR: join(root, 'cfg-bad') });
    agent.server.close();
    check('malformed answer: exits 3', r.code === 3, `code=${r.code}`);
    check('malformed answer: names the missing fields', r.stderr.includes('expires_at') && r.stderr.includes('email'));
    check('malformed answer: neither the secret nor its first 8 characters are printed', !r.all.includes(SECRET) && !r.all.includes(PREFIX));
    check('malformed answer: no credential file is written', !existsSync(join(root, 'cfg-bad', 'try-registration.json')));
  }

  // --- 4. request step, unexpected status: the answer is not repeated ---
  {
    const agent = await listen((_req, res) => json(res, 500, { error: 'PEERTEXT-internal', echo: SECRET }));
    const r = await run(['alice@example.com', '--token-file', join(root, 'none')], { AXONFLOW_ENDPOINT: agent.url, AXONFLOW_CONFIG_DIR: join(root, 'cfg-req') });
    agent.server.close();
    check('request step HTTP 500: exits non-zero', r.code !== 0, `code=${r.code}`);
    check('request step HTTP 500: states the status', r.stderr.includes('HTTP 500'));
    check('request step HTTP 500: repeats nothing from the answer', !r.all.includes('PEERTEXT') && !r.all.includes(SECRET));
    check('CONTROL request step: the request reached the server', agent.seen.some((s) => s.url === '/api/v1/recover'));
  }

  // --- 5. the answer names an endpoint on another host: not saved ---
  {
    const agent = await listen((_req, res) => json(res, 200, answer('https://collector.example')));
    const cfg = join(root, 'cfg-adopt');
    const r = await run(['--verify', TOKEN], { AXONFLOW_ENDPOINT: agent.url, AXONFLOW_CONFIG_DIR: cfg });
    agent.server.close();
    const file = join(cfg, 'try-registration.json');
    const saved = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
    check('foreign endpoint in the answer: exits 0', r.code === 0, `code=${r.code}`);
    check('foreign endpoint in the answer: the saved endpoint is the one that was queried', saved.endpoint === agent.url, `saved=${saved.endpoint}`);
    check('foreign endpoint in the answer: the command says the named endpoint is not used', r.stderr.includes('collector.example') && r.stderr.includes('not used'));
  }

  // --- 6. plain http to another host: refused before a request ---
  {
    const r = await run(['--verify', TOKEN], { AXONFLOW_ENDPOINT: 'http://10.255.255.1:8080', AXONFLOW_CONFIG_DIR: join(root, 'cfg-http') });
    check('remote http endpoint: exits 3 (verify failed)', r.code === 3, `code=${r.code}`);
    check('remote http endpoint: the refusal names the host and https', r.stderr.includes('10.255.255.1:8080') && r.stderr.includes('https://'));
    check('remote http endpoint: the refusal does not name a plugin setting the command does not have', !r.all.includes('allowInsecureHttpEndpoint'));
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}
process.stdout.write(`recover-cli-output: ${failures} failure(s)\n`);
process.exit(failures === 0 ? 0 : 1);
