// The shipped command-line tools never follow a redirect.
//
// For each CLI that talks to the network (link, recover), a real HTTPS server
// answers the CLI's request with a redirect to a SECOND real HTTPS server.
// The second server records everything it receives. The proof is that it
// receives nothing: not the request, not its body (the link CLI's body is the
// client secret), and that the CLI does not take an answer from it.
//
// Both servers use a throwaway self-signed certificate that the child process
// trusts through NODE_EXTRA_CA_CERTS, so the CLIs run unmodified, with their
// own HTTPS-only checks in force. Run after `npm run build`:
//
//   node tests/e2e/cli-redirect-two-server.mjs
//
// It also runs each case once WITHOUT the redirect (positive control: the CLI
// reaches the first server and completes), and checks that the status CLI
// makes no request at all.
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'axonflow-cli-redirect-'));
const key = join(root, 'key.pem');
const cert = join(root, 'cert.pem');
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert,
  '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'], { stdio: 'ignore' });
const tls = { key: readFileSync(key), cert: readFileSync(cert) };

let failures = 0;
const check = (name, ok, detail = '') => {
  if (!ok) failures += 1;
  process.stdout.write(`${ok ? 'PASS' : 'FAIL'} | ${name}${detail ? ' | ' + detail : ''}\n`);
};

function listen(handler) {
  return new Promise((done) => {
    const seen = [];
    const server = https.createServer(tls, (req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => { seen.push({ method: req.method, url: req.url, body }); handler(req, res, body); });
    });
    server.listen(0, '127.0.0.1', () => done({ server, seen, origin: `https://localhost:${server.address().port}` }));
  });
}

function run(bin, args, env, stdin = '') {
  return new Promise((done) => {
    const child = spawn(process.execPath, [resolve(bin), ...args], {
      env: { ...process.env, NODE_EXTRA_CA_CERTS: cert, AXONFLOW_TELEMETRY: 'off', ...env },
    });
    let out = ''; let err = '';
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { err += c; });
    const timer = setTimeout(() => child.kill('SIGKILL'), 30_000);
    child.on('close', (code) => { clearTimeout(timer); done({ code, out, err }); });
    if (stdin) child.stdin.write(stdin);
    child.stdin.end();
  });
}

const json = (res, status, value) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };

try {
  for (const bin of ['bin/axonflow-openclaw-link.mjs', 'bin/axonflow-openclaw-recover.mjs', 'bin/axonflow-openclaw-status.mjs']) {
    if (!existsSync(bin) || !existsSync('dist/bounded-fetch.js')) throw new Error('run `npm run build` first');
  }

  // The second origin: answers as if it were the real service, so a CLI that
  // followed the redirect would happily complete against it.
  const other = await listen((req, res) => {
    if (req.url.endsWith('/device/start')) return json(res, 201, { device_code: 'b'.repeat(64), user_code: 'ZZZZZZZ234', expires_in: 900 });
    if (req.url.includes('/recover/verify')) return json(res, 200, { tenant_id: 'cs_11111111-1111-4111-8111-111111111111', secret: 'x'.repeat(64), expires_at: '2030-01-01T00:00:00Z', endpoint: 'https://try.getaxonflow.com' });
    return json(res, 202, { message: 'accepted by the WRONG origin' });
  });

  // ---- link CLI ----
  for (const status of [301, 302, 303, 307, 308]) {
    other.seen.length = 0;
    const portal = await listen((req, res) => { res.writeHead(status, { Location: `${other.origin}${req.url}` }); res.end(); });
    const cfg = join(root, `link-${status}`);
    const r = await run('bin/axonflow-openclaw-link.mjs', ['--portal', portal.origin, '--endpoint', portal.origin], { AXONFLOW_CONFIG_DIR: cfg });
    check(`link CLI, HTTP ${status} from the portal: the second origin received nothing`, other.seen.length === 0, `received ${JSON.stringify(other.seen).slice(0, 160)}`);
    check(`link CLI, HTTP ${status}: the portal received the request once, with the secret in its body`, portal.seen.length === 1 && /"secret":"[0-9a-f]{64}"/.test(portal.seen[0].body));
    check(`link CLI, HTTP ${status}: exits non-zero and saves no credential`, r.code === 1 && !existsSync(join(cfg, 'try-registration.json')), `code=${r.code}`);
    check(`link CLI, HTTP ${status}: its error does not repeat the Location`, !r.err.includes(other.origin) && !r.out.includes(other.origin), r.err.trim().slice(0, 140));
    portal.server.close();
  }
  {
    // Positive control: the same portal without a redirect is reached and answers the start call.
    const portal = await listen((req, res) => {
      if (req.url.endsWith('/device/start')) return json(res, 201, { device_code: 'a'.repeat(64), user_code: 'ABCDEFG234', expires_in: 900 });
      return json(res, 200, { status: 'approved', tenant_id: 'cs_00000000-0000-4000-8000-000000000001', expires_at: '2030-01-01T00:00:00Z' });
    });
    other.seen.length = 0;
    const cfg = join(root, 'link-control');
    const r = await run('bin/axonflow-openclaw-link.mjs', ['--portal', portal.origin, '--endpoint', portal.origin], { AXONFLOW_CONFIG_DIR: cfg });
    check('CONTROL link CLI without a redirect: links against the portal (start + poll) and saves the credential',
      r.code === 0 && portal.seen.length === 2 && existsSync(join(cfg, 'try-registration.json')) && other.seen.length === 0, `code=${r.code} portal saw ${portal.seen.length}`);
    portal.server.close();
  }

  // ---- recover CLI: the request step and the verify step ----
  for (const status of [301, 302, 303, 307, 308]) {
    other.seen.length = 0;
    const agent = await listen((req, res) => { res.writeHead(status, { Location: `${other.origin}${req.url}` }); res.end(); });
    const req1 = await run('bin/axonflow-openclaw-recover.mjs', ['someone@example.com'], { AXONFLOW_ENDPOINT: agent.origin, AXONFLOW_CONFIG_DIR: join(root, `rec-${status}`) });
    check(`recover CLI request step, HTTP ${status}: the second origin received nothing`, other.seen.length === 0, `received ${JSON.stringify(other.seen).slice(0, 160)}`);
    check(`recover CLI request step, HTTP ${status}: exits with the request-failed code`, req1.code === 2, `code=${req1.code}`);
    const cfg = join(root, `recv-${status}`);
    const ver = await run('bin/axonflow-openclaw-recover.mjs', ['--verify', 'synth-tok-0123456789abcdef'], { AXONFLOW_ENDPOINT: agent.origin, AXONFLOW_CONFIG_DIR: cfg });
    check(`recover CLI verify step, HTTP ${status}: the second origin received nothing (no token)`, other.seen.length === 0, `received ${JSON.stringify(other.seen).slice(0, 160)}`);
    check(`recover CLI verify step, HTTP ${status}: exits with the verify-failed code and saves no credential`, ver.code === 3 && !existsSync(join(cfg, 'try-registration.json')), `code=${ver.code}`);
    agent.server.close();
  }
  {
    const agent = await listen((_req, res) => json(res, 202, { message: 'If the address is registered, a link was sent.' }));
    other.seen.length = 0;
    const r = await run('bin/axonflow-openclaw-recover.mjs', ['someone@example.com'], { AXONFLOW_ENDPOINT: agent.origin, AXONFLOW_CONFIG_DIR: join(root, 'rec-control') });
    check('CONTROL recover CLI without a redirect: the request step reaches the agent', agent.seen.length === 1 && /someone@example\.com/.test(agent.seen[0].body) && other.seen.length === 0, `agent saw ${agent.seen.length}; code=${r.code}`);
    agent.server.close();
  }

  // ---- status CLI: makes no request ----
  {
    const agent = await listen((_req, res) => json(res, 200, {}));
    other.seen.length = 0;
    const r = await run('bin/axonflow-openclaw-status.mjs', [], { AXONFLOW_ENDPOINT: agent.origin, AXONFLOW_CONFIG_DIR: join(root, 'status') });
    check('status CLI: prints status and makes no network request', agent.seen.length === 0 && other.seen.length === 0 && r.out.length > 0, `agent saw ${agent.seen.length}; code=${r.code}`);
    agent.server.close();
  }

  other.server.close();
  process.stdout.write(`cli-redirect-two-server: ${failures} failure(s)\n`);
} finally {
  rmSync(root, { recursive: true, force: true });
}
process.exit(failures === 0 ? 0 : 1);
