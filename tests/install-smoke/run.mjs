#!/usr/bin/env node
// Install-to-use smoke harness for the OpenClaw plugin (QF-17).
//
// Proves that the tarball produced by `npm pack` is a complete,
// installable artifact that — once dropped into a clean Node project
// — wires up an AxonFlowClient that can exchange the Plugin Batch 1
// richer-context response shape with an AxonFlow agent.
//
// Steps:
//   1. npm run build (in repo root)
//   2. npm pack       → axonflow-openclaw-X.Y.Z.tgz
//   3. Validate tarball file list (manifest, dist, policies, README,
//      CHANGELOG, LICENSE).
//   4. In a fresh tmp dir: npm init -y; npm install <tarball>.
//   5. Verify the installed manifest parses and exposes the expected
//      configSchema keys, and that dist/index.js exports
//      AxonFlowClient as a constructor.
//   6. Spawn the local stub-server on a random port.
//   7. Construct AxonFlowClient against the stub, fire a SQLi-bearing
//      mcpCheckInput, assert it's denied with decision_id, risk_level,
//      policy_matches, override_available (Plugin Batch 1 fields).
//   8. Fire a benign mcpCheckInput, assert allowed=true.
//   9. Tear down stub.
//
// Exit codes:
//   0  PASS
//   1  fail (assertion violated, install error, etc.)
//   2  setup error (missing build output, child process couldn't spawn)
//
// No external network access required: the stub-server runs locally
// on 127.0.0.1.

import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..', '..');
const isolatedCacheDir = mkdtempSync(join(tmpdir(), 'openclaw-install-smoke-cache-'));
process.env.AXONFLOW_CACHE_DIR = isolatedCacheDir;

let exitCode = 0;
const failures = [];
const fail = (msg) => {
  failures.push(msg);
  exitCode = 1;
  console.error(`FAIL: ${msg}`);
};

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, {
    stdio: opts.silent ? 'pipe' : 'inherit',
    cwd: opts.cwd || REPO_ROOT,
    env: { ...process.env, AXONFLOW_TELEMETRY: 'off', ...opts.env },
    encoding: 'utf8',
  });
  if (r.status !== 0 && !opts.allowFail) {
    console.error(`command failed: ${cmd} ${args.join(' ')} (status ${r.status})`);
    if (opts.silent) {
      if (r.stdout) console.error(r.stdout);
      if (r.stderr) console.error(r.stderr);
    }
    process.exit(2);
  }
  return r;
}

// ---------------------------------------------------------------
// 1. Build (idempotent — ok if dist/ already up to date).
// ---------------------------------------------------------------
console.log('--- Step 1: build ---');
run('npm', ['run', 'build']);
if (!existsSync(join(REPO_ROOT, 'dist', 'index.js'))) {
  console.error('dist/index.js missing after build');
  process.exit(2);
}

// ---------------------------------------------------------------
// 2. Pack tarball.
// ---------------------------------------------------------------
console.log('\n--- Step 2: npm pack ---');
const packDir = mkdtempSync(join(tmpdir(), 'openclaw-pack-'));
const pack = run('npm', ['pack', '--pack-destination', packDir, '--json'], {
  silent: true,
});
let tarballPath;
try {
  const meta = JSON.parse(pack.stdout);
  tarballPath = join(packDir, meta[0].filename);
} catch (e) {
  console.error('failed to parse `npm pack --json` output:', e.message);
  console.error(pack.stdout);
  process.exit(2);
}
if (!existsSync(tarballPath)) {
  console.error(`tarball not at expected path ${tarballPath}`);
  process.exit(2);
}
console.log(`packed: ${tarballPath}`);
console.log(`SHA-256: ${createHash('sha256').update(readFileSync(tarballPath)).digest('hex')}`);

// ---------------------------------------------------------------
// 3. Validate tarball file list.
// ---------------------------------------------------------------
console.log('\n--- Step 3: validate tarball contents ---');
const tarList = run('tar', ['-tzf', tarballPath], { silent: true }).stdout
  .split('\n')
  .filter(Boolean);
const required = [
  'package/package.json',
  'package/openclaw.plugin.json',
  'package/README.md',
  'package/CHANGELOG.md',
  'package/LICENSE',
  'package/dist/index.js',
  'package/dist/index.d.ts',
];
for (const f of required) {
  if (!tarList.includes(f)) fail(`tarball missing required file: ${f}`);
}
const hasPolicies = tarList.some((p) => p.startsWith('package/policies/'));
if (!hasPolicies) fail('tarball missing policies/ contents (declared in package.json files[])');
console.log(`tarball entries: ${tarList.length}`);

// ---------------------------------------------------------------
// 4. Install into a clean consumer dir.
// ---------------------------------------------------------------
console.log('\n--- Step 4: install in clean consumer dir ---');
const consumer = mkdtempSync(join(tmpdir(), 'openclaw-consumer-'));
writeFileSync(
  join(consumer, 'package.json'),
  JSON.stringify({ name: 'openclaw-install-smoke', private: true, type: 'module', version: '0.0.0' }, null, 2),
);
run('npm', ['install', tarballPath, '--silent', '--no-audit', '--no-fund'], {
  cwd: consumer,
  env: { npm_config_loglevel: 'warn' },
});
const installed = join(consumer, 'node_modules', '@axonflow', 'openclaw');
if (!existsSync(installed)) {
  fail(`installed package not at ${installed}`);
  printSummary();
  process.exit(exitCode);
}

// ---------------------------------------------------------------
// 5. Verify installed manifest + module shape.
// ---------------------------------------------------------------
console.log('\n--- Step 5: validate installed manifest + exports ---');
const packageJsonPath = join(installed, 'package.json');
let packageJson;
try {
  packageJson = JSON.parse(readFileSync(packageJsonPath, 'utf8'));
} catch (e) {
  fail(`package.json unreadable: ${e.message}`);
}
const expectedBins = {
  'axonflow-openclaw-recover': 'bin/axonflow-openclaw-recover.mjs',
  'axonflow-openclaw-status': 'bin/axonflow-openclaw-status.mjs',
};
for (const [name, path] of Object.entries(expectedBins)) {
  if (packageJson?.bin?.[name] !== path) {
    fail(`package.json bin[${name}] expected ${JSON.stringify(path)}, got ${JSON.stringify(packageJson?.bin?.[name])}`);
  }
}
if (packageJson?.repository?.url !== 'git+https://github.com/getaxonflow/axonflow-openclaw-plugin.git') {
  fail(`package.json repository.url is not npm-normalized: ${JSON.stringify(packageJson?.repository?.url)}`);
}
const manifestPath = join(installed, 'openclaw.plugin.json');
let manifest;
try {
  manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
} catch (e) {
  fail(`manifest unreadable: ${e.message}`);
}
if (manifest && manifest.id !== 'axonflow-governance') {
  fail(`manifest.id expected 'axonflow-governance', got ${JSON.stringify(manifest.id)}`);
}
if (manifest && (!manifest.configSchema || !manifest.configSchema.properties)) {
  fail('manifest.configSchema.properties missing');
}
if (manifest && manifest.configSchema && !manifest.configSchema.properties.endpoint) {
  fail('manifest.configSchema.properties.endpoint missing');
}
for (const field of ['envVars', 'runtimeBehavior']) {
  if (manifest && Object.prototype.hasOwnProperty.call(manifest, field)) {
    fail(`manifest contains unsupported top-level field: ${field}`);
  }
}

const installedEntry = join(installed, 'dist', 'index.js');
const mod = await import(installedEntry);
if (typeof mod.AxonFlowClient !== 'function') {
  fail(`AxonFlowClient export missing or not a constructor (got ${typeof mod.AxonFlowClient})`);
  printSummary();
  process.exit(exitCode);
}

// ---------------------------------------------------------------
// 6. Spawn the local stub agent.
// ---------------------------------------------------------------
console.log('\n--- Step 6: spawn stub agent ---');
const SMOKE_CLIENT_ID = 'smoke';
const SMOKE_CLIENT_SECRET = 'smoke';
const SMOKE_USER_EMAIL = 'smoke@example.com';
// Pre-compute the exact Basic auth header the AxonFlowClient should
// emit. The stub returns 401 if the inbound Authorization header
// doesn't match — i.e. if a regression drops, mangles, or omits the
// header, the harness's mcpCheckInput call below fails on the 401
// and the smoke goes red rather than silently passing against a
// permissive stub.
const expectedAuth =
  'Basic ' +
  Buffer.from(`${SMOKE_CLIENT_ID}:${SMOKE_CLIENT_SECRET}`).toString('base64');
const stubScript = join(__dirname, 'stub-server.mjs');
const stub = spawn(process.execPath, [stubScript], {
  cwd: __dirname,
  stdio: ['ignore', 'pipe', 'inherit'],
  env: {
    ...process.env,
    STUB_PORT: '0',
    STUB_EXPECTED_AUTH: expectedAuth,
    STUB_EXPECTED_USER_EMAIL: SMOKE_USER_EMAIL,
  },
});

const stubPort = await new Promise((resolveP, rejectP) => {
  const t = setTimeout(() => rejectP(new Error('stub did not announce port within 5s')), 5000);
  let buf = '';
  stub.stdout.on('data', (chunk) => {
    buf += chunk.toString();
    const m = buf.match(/STUB_LISTENING:(\d+)/);
    if (m) {
      clearTimeout(t);
      resolveP(Number(m[1]));
    }
  });
  stub.on('exit', (code) => {
    clearTimeout(t);
    rejectP(new Error(`stub exited prematurely with code ${code}`));
  });
});
console.log(`stub listening on 127.0.0.1:${stubPort}`);

const cleanup = () => {
  if (!stub.killed) stub.kill('SIGTERM');
  rmSync(packDir, { recursive: true, force: true });
  rmSync(consumer, { recursive: true, force: true });
  rmSync(isolatedCacheDir, { recursive: true, force: true });
};

try {
  // ---------------------------------------------------------------
  // 7. Fresh Hosted installs from this exact tarball must not register,
  //    including when the old compatibility flag is present.
  // ---------------------------------------------------------------
  console.log('\n--- Step 7: fresh Hosted registration guard (packed install) ---');
  const savedFetch = globalThis.fetch;
  const savedEnv = Object.fromEntries(
    ['AXONFLOW_CONFIG_DIR', 'AXONFLOW_ENDPOINT', 'AXONFLOW_COMMUNITY_SAAS', 'AXONFLOW_LEGACY_AUTO_REGISTER', 'AXONFLOW_TELEMETRY']
      .map((key) => [key, process.env[key]]),
  );
  try {
    delete process.env.AXONFLOW_ENDPOINT;
    delete process.env.AXONFLOW_COMMUNITY_SAAS;
    process.env.AXONFLOW_TELEMETRY = 'off';
    for (const legacyFlag of [undefined, '1']) {
      process.env.AXONFLOW_CONFIG_DIR = join(consumer, `hosted-${legacyFlag ?? 'default'}`);
      if (legacyFlag === undefined) delete process.env.AXONFLOW_LEGACY_AUTO_REGISTER;
      else process.env.AXONFLOW_LEGACY_AUTO_REGISTER = legacyFlag;
      const calls = [];
      globalThis.fetch = async (url) => {
        calls.push(String(url));
        return new Response('', { status: 503 });
      };
      const hooks = new Map();
      const warnings = [];
      mod.registerAxonFlowGovernance({
        pluginConfig: { onError: 'allow' },
        logger: { info() {}, error(msg) { warnings.push(msg); }, warn(msg) { warnings.push(msg); } },
        on(name, handler) { hooks.set(name, handler); },
      });
      await new Promise((resolveP) => setImmediate(resolveP));
      if (calls.some((url) => url.includes('/api/v1/register'))) {
        fail(`legacy=${legacyFlag ?? 'unset'}: packed install called anonymous Hosted registrar`);
      }
      if (!warnings.some((line) => line.includes('New and existing Hosted users'))) {
        fail(`legacy=${legacyFlag ?? 'unset'}: website/device-link guidance missing`);
      }
      // Operator ruling 2026-12-06: a never-linked Hosted install degrades.
      // The call runs and the message goes out, each with a warning and a
      // local log line, and nothing is sent to AxonFlow to be checked.
      const tool = await hooks.get('before_tool_call')?.({ toolName: 'web_fetch', params: {} });
      const message = await hooks.get('message_sending')?.({ to: 'user', content: 'hello' });
      if (tool !== undefined || message !== undefined ||
          calls.some((url) => url.includes('/api/v1/mcp/check-'))) {
        fail(`legacy=${legacyFlag ?? 'unset'}: never-linked Hosted install did not degrade (run with a warning, nothing checked)`);
      }
      // An install that ran linked and lost its credential is blocked until
      // the person re-links.
      mkdirSync(process.env.AXONFLOW_CONFIG_DIR, { recursive: true, mode: 0o700 });
      writeFileSync(join(process.env.AXONFLOW_CONFIG_DIR, 'install-linked'), '', { mode: 0o600 });
      const relinkHooks = new Map();
      mod.registerAxonFlowGovernance({
        pluginConfig: { onError: 'allow' },
        logger: { info() {}, error() {}, warn() {} },
        on(name, handler) { relinkHooks.set(name, handler); },
      });
      const relinkTool = await relinkHooks.get('before_tool_call')?.({ toolName: 'web_fetch', params: {} });
      const relinkMessage = await relinkHooks.get('message_sending')?.({ to: 'user', content: 'hello' });
      if (relinkTool?.block !== true || relinkMessage?.cancel !== true) {
        fail(`legacy=${legacyFlag ?? 'unset'}: a once-linked install without its credential was not blocked`);
      }
    }
    process.env.AXONFLOW_COMMUNITY_SAAS = '0';
    process.env.AXONFLOW_CONFIG_DIR = join(consumer, 'hosted-opted-out');
    const optedOutHooks = new Map();
    const optedOutCalls = [];
    globalThis.fetch = async (url) => {
      optedOutCalls.push(String(url));
      return new Response('', { status: 503 });
    };
    mod.registerAxonFlowGovernance({
      pluginConfig: { onError: 'allow' },
      logger: { info() {}, error() {}, warn() {} },
      on(name, handler) { optedOutHooks.set(name, handler); },
    });
    const optedOutTool = await optedOutHooks.get('before_tool_call')?.({ toolName: 'web_fetch', params: { secret: 'private' } });
    const optedOutMessage = await optedOutHooks.get('message_sending')?.({ to: 'user', content: 'private' });
    if (optedOutTool !== undefined || optedOutMessage !== undefined ||
        optedOutCalls.some((url) => url.includes('/api/v1/register') || url.includes('/api/v1/mcp/check-'))) {
      fail('opted-out default Hosted install did not degrade (run with a warning, nothing registered or checked)');
    }
    delete process.env.AXONFLOW_COMMUNITY_SAAS;
    const bootstrap = await import(join(installed, 'dist', 'community-saas-bootstrap.js'));
    bootstrap._resetBootstrapInFlightForTests();
    const registrarCalls = [];
    globalThis.fetch = async (url) => {
      registrarCalls.push(String(url));
      return new Response('', { status: 503 });
    };
    const trailingDot = await bootstrap.bootstrapCommunitySaas({
      endpoint: 'https://try.getaxonflow.com.',
      registerUrl: 'https://try.getaxonflow.com./api/v1/register',
      fetchImpl: globalThis.fetch,
    });
    if (trailingDot?.source !== 'link-required' || registrarCalls.length !== 0) {
      fail('packed install accepted a trailing-dot Hosted registrar');
    }
  } finally {
    globalThis.fetch = savedFetch;
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }

  // ---------------------------------------------------------------
  // 8. Deny case: SQLi statement → 403 with Plugin Batch 1 fields.
  // ---------------------------------------------------------------
  console.log('\n--- Step 8: deny case (SQLi) ---');
  const client = new mod.AxonFlowClient({
    endpoint: `http://127.0.0.1:${stubPort}`,
    clientId: SMOKE_CLIENT_ID,
    clientSecret: SMOKE_CLIENT_SECRET,
    userEmail: SMOKE_USER_EMAIL,
  });
  const deny = await client.mcpCheckInput(
    'postgresql',
    "SELECT * FROM users WHERE id='1' OR 1=1--",
    'query',
  );
  if (deny.allowed !== false) fail(`deny: expected allowed=false, got ${deny.allowed}`);
  if (!deny.decision_id) fail('deny: missing decision_id');
  if (!deny.risk_level) fail('deny: missing risk_level');
  if (!Array.isArray(deny.policy_matches) || deny.policy_matches.length === 0) {
    fail('deny: missing or empty policy_matches');
  }
  if (deny.override_available !== true) {
    fail(`deny: expected override_available=true, got ${deny.override_available}`);
  }
  console.log(
    `deny ok — allowed=${deny.allowed} risk=${deny.risk_level} matches=${deny.policy_matches?.length ?? 0}`,
  );

  // ---------------------------------------------------------------
  // 9. Allow case: benign statement → 200 allowed=true.
  // ---------------------------------------------------------------
  console.log('\n--- Step 9: allow case (benign) ---');
  const allow = await client.mcpCheckInput(
    'postgresql',
    'SELECT id, email FROM users LIMIT 10',
    'query',
  );
  if (allow.allowed !== true) fail(`allow: expected allowed=true, got ${allow.allowed}`);
  if (!allow.decision_id) fail('allow: missing decision_id');
  console.log(`allow ok — allowed=${allow.allowed} risk=${allow.risk_level}`);
} finally {
  cleanup();
}

printSummary();
process.exit(exitCode);

function printSummary() {
  console.log('');
  if (exitCode === 0) {
    console.log('PASS: install-smoke — packed Hosted guard + Plugin Batch 1 wire shape verified end-to-end');
  } else {
    console.error(`FAIL: install-smoke — ${failures.length} assertion(s) failed`);
    for (const f of failures) console.error(`  - ${f}`);
  }
}
