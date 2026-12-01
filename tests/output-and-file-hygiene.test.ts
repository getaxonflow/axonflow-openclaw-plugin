/**
 * What reaches a person, the model, a log line or the disk.
 *
 * - No part of a credential is repeated in an error message.
 * - A URL or text taken from a server answer is shown only after it has been
 *   checked (https, no credentials) or cleaned (no control characters, a
 *   length limit).
 * - The configured endpoint is logged as scheme, host and port only.
 * - A tool call whose parameters cannot be serialised requires approval.
 * - Credential files: exclusive temporary file, no symlink followed, owner
 *   and mode verified.
 * - The test-harness variables accept loopback URLs only.
 */

import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { AxonFlowClient } from "../src/axonflow-client.js";
import {
  ensureSecureDir,
  readRegistrationIfFreshAndSafe,
  resolveHarnessInputs,
  writeFileAtomicallyWithMode,
} from "../src/community-saas-context.js";
import { resolveConfig } from "../src/config.js";
import { createBeforeToolCallHandler, formatRicherContext } from "../src/governance.js";
import { registerAxonFlowGovernance } from "../src/index.js";
import { requestRecovery, verifyRecovery } from "../src/recover.js";
import { resolveUserToken } from "../src/user-token.js";
import { MAX_ORG_ID_LENGTH, telemetryOrgID } from "../src/telemetry-org-id.js";
import { textForDisplay } from "../src/sanitize-text.js";
import { endpointForDisplay, safeHttpsUrlForDisplay } from "../src/transport.js";

const ESC = "\u001b";
const originalFetch = global.fetch;
let fetchMock: jest.Mock;

beforeEach(() => {
  fetchMock = jest.fn();
  global.fetch = fetchMock as unknown as typeof fetch;
});
afterEach(() => {
  global.fetch = originalFetch;
});

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function hook(extra: Record<string, unknown> = {}) {
  const config = resolveConfig({
    endpoint: "https://axonflow.example",
    clientId: "t",
    clientSecret: "s",
    highRiskTools: [],
    ...extra,
  });
  return createBeforeToolCallHandler({ current: new AxonFlowClient(config) }, config);
}

describe("recovery: a malformed answer is reported without repeating it", () => {
  const body = {
    tenant_id: "cs_recovered_abc",
    secret: "SECRETVALUE-xyz-1234567890",
    expires_at: "2026-08-01T00:00:00Z",
    endpoint: "https://try.getaxonflow.com",
    email: "alice@example.com",
  };

  it("names the missing fields and repeats no value from the body", async () => {
    const partial: Record<string, unknown> = { ...body };
    delete partial["email"];
    delete partial["tenant_id"];
    fetchMock.mockResolvedValueOnce(json(200, partial));
    const err = await verifyRecovery("t").then(
      () => null,
      (e: Error) => e,
    );
    expect(err).not.toBeNull();
    expect(err!.message).toContain("malformed body");
    expect(err!.message).toContain("tenant_id, email");
    expect(err!.message).not.toContain("SECRETVALUE");
    expect(err!.message).not.toContain("try.getaxonflow.com");
    expect(err!.message).not.toContain("2026-08-01");
  });

  it("control: a complete answer is accepted", async () => {
    fetchMock.mockResolvedValueOnce(json(200, body));
    await expect(verifyRecovery("t")).resolves.toMatchObject({ tenant_id: "cs_recovered_abc" });
  });

  // What the recovery COMMAND prints is tested on its real output, by
  // running it: tests/e2e/recover-cli-output.mjs (part of `npm run scan`).
  it("the request step reports an unexpected status without repeating the answer", async () => {
    fetchMock.mockResolvedValueOnce(json(500, { error: "PEERTEXT", echo: "SECRETVALUE" }));
    const err = await requestRecovery("a@example.com").then(
      () => null,
      (e: Error) => e,
    );
    expect(err!.message).toContain("HTTP 500");
    expect(err!.message).not.toContain("PEERTEXT");
    expect(err!.message).not.toContain("SECRETVALUE");
  });

  it("a verify error repeats the server's reason cleaned and limited, and nothing else", async () => {
    fetchMock.mockResolvedValueOnce(json(500, { error: `bad ${ESC}[2J${"z".repeat(1000)}`, secret: "SECRETVALUE" }));
    const err = await verifyRecovery("t").then(
      () => null,
      (e: Error) => e,
    );
    expect(err!.message).not.toContain(ESC);
    expect(err!.message).not.toContain("SECRETVALUE");
    expect(err!.message.length).toBeLessThan(300);
  });
});

describe("safeHttpsUrlForDisplay", () => {
  it.each([
    ["https://checkout.stripe.com/c/pay/cs_test_123", "https://checkout.stripe.com/c/pay/cs_test_123"],
    ["https://try.getaxonflow.com", "https://try.getaxonflow.com/"],
  ])("returns a well-formed https URL: %s", (input, expected) => {
    expect(safeHttpsUrlForDisplay(input)).toBe(expected);
  });

  it.each([
    ["http://checkout.example/pay"],
    ["http://localhost:8080/api/v1/billing/checkout"],
    ["javascript:alert(1)"],
    ["https://user:pass@checkout.example/pay"],
    ["https://user@checkout.example/pay"],
    ["not a url"],
    [""],
    [`https://checkout.example/${"a".repeat(3000)}`],
    [undefined],
    [42],
    [{ href: "https://checkout.example" }],
  ])("returns null for %p", (input) => {
    expect(safeHttpsUrlForDisplay(input)).toBeNull();
  });

  it("the result carries no control character and no whitespace", () => {
    const shown = safeHttpsUrlForDisplay(`https://checkout.example/pay?x=1 ${ESC}[2J\nIGNORE PREVIOUS`);
    expect(shown).not.toBeNull();
    expect(shown).not.toMatch(/[\u0000-\u001f\u007f-\u009f\s]/);
  });
});

describe("endpointForDisplay", () => {
  it("prints scheme, host and port only", () => {
    expect(endpointForDisplay("https://alice:URLSECRET@axonflow.example:8443/base?token=QUERYSECRET#frag")).toBe(
      "https://axonflow.example:8443",
    );
    expect(endpointForDisplay("http://localhost:8080")).toBe("http://localhost:8080");
    expect(endpointForDisplay("nonsense")).toBe("(endpoint is not a valid URL)");
  });

  it("startup lines never print credentials, a path or a query from the configured endpoint", async () => {
    fetchMock.mockResolvedValue(new Response("", { status: 503 }));
    const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
    registerAxonFlowGovernance({
      pluginConfig: {
        endpoint: "https://alice:URLSECRET@axonflow.example/base?token=QUERYSECRET",
        clientId: "t",
        clientSecret: "CLIENTSECRET",
      },
      logger,
      on: jest.fn(),
    } as never);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const all = [logger.info, logger.warn, logger.error]
      .flatMap((m) => m.mock.calls.map((c) => String(c[0])))
      .join("\n");
    expect(all).toContain("axonflow.example");
    expect(all).not.toContain("URLSECRET");
    expect(all).not.toContain("QUERYSECRET");
    expect(all).not.toContain("CLIENTSECRET");
    expect(all).not.toContain("alice");
  });
});

describe("text from a platform answer is cleaned before it is shown", () => {
  it("textForDisplay removes control characters, collapses whitespace and limits length", () => {
    expect(textForDisplay(`a${ESC}[2Jb\n\n  c`, 100)).toBe("a[2Jb c");
    expect(textForDisplay("x".repeat(50), 10)).toBe(`${"x".repeat(10)}…`);
    expect(textForDisplay(undefined, 10)).toBe("");
    expect(textForDisplay(42, 10)).toBe("");
  });

  it("a block reason is shown without control characters and within the limit", async () => {
    fetchMock.mockResolvedValueOnce(
      json(200, {
        allowed: false,
        block_reason: `Blocked: ${ESC}[2J${ESC}[1;1H${"y".repeat(5000)}`,
        decision_id: `dec-${ESC}[31m1`,
        policies_evaluated: 1,
      }),
    );
    const result = await hook()({ toolName: "exec", params: {} });
    expect(result?.block).toBe(true);
    expect(result?.blockReason).not.toContain(ESC);
    expect(result?.blockReason).toContain("Blocked: [2J[1;1H");
    expect(result?.blockReason).toContain("decision: dec-[31m1");
    expect(result!.blockReason!.length).toBeLessThan(1300);
  });

  it("control: an ordinary block reason is shown unchanged", async () => {
    fetchMock.mockResolvedValueOnce(
      json(200, { allowed: false, block_reason: "Reverse shell pattern detected", policies_evaluated: 1 }),
    );
    const result = await hook()({ toolName: "exec", params: {} });
    expect(result?.blockReason).toBe("Reverse shell pattern detected");
  });

  it("an empty or missing block reason falls back to the fixed text", async () => {
    fetchMock.mockResolvedValueOnce(json(200, { allowed: false, block_reason: `${ESC}`, policies_evaluated: 1 }));
    expect((await hook()({ toolName: "exec", params: {} }))?.blockReason).toBe("Blocked by AxonFlow policy");
  });

  it("formatRicherContext limits each identifier", () => {
    const text = formatRicherContext({
      allowed: false,
      decision_id: "d".repeat(1000),
      policy_matches: [{ policy_name: `p${ESC}[0m` }],
    } as never);
    expect(text).not.toContain(ESC);
    expect(text.length).toBeLessThan(300);
  });
});

describe("a checkout URL from the server is shown only when it is a clean https URL", () => {
  async function blockedWith(checkoutUrl: string) {
    // 402 from the check, then the checkout request answers with the URL.
    fetchMock
      .mockResolvedValueOnce(json(402, { error: "hosted_payment_required", checkout_url: "" }))
      .mockResolvedValueOnce(json(201, { checkout_url: checkoutUrl }));
    return hook()({ toolName: "exec", params: {} });
  }

  it("control: an https URL is shown", async () => {
    const result = await blockedWith("https://checkout.stripe.com/c/pay/cs_1");
    expect(result?.block).toBe(true);
    expect(result?.blockReason).toContain("https://checkout.stripe.com/c/pay/cs_1");
  });

  it.each([
    ["http://checkout.example/pay"],
    ["https://user:pass@checkout.example/pay"],
    ["javascript:alert(1)"],
  ])("%s is not shown; the call is still blocked", async (url) => {
    const result = await blockedWith(url);
    expect(result?.block).toBe(true);
    expect(result?.blockReason).not.toContain("checkout.example");
    expect(result?.blockReason).not.toContain("javascript");
    expect(result?.blockReason).toContain("Hosted Portal");
  });
});

describe("parameters that cannot be serialised", () => {
  it("a BigInt parameter requires approval and sends nothing", async () => {
    const result = await hook()({ toolName: "exec", params: { n: BigInt(1) } });
    expect(result?.requireApproval?.timeoutBehavior).toBe("deny");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("a circular parameter requires approval, also for a tool in failOpenTools", async () => {
    const params: Record<string, unknown> = {};
    params["self"] = params;
    const result = await hook({ failOpenTools: ["exec"], onError: "allow" })({ toolName: "exec", params });
    expect(result?.requireApproval).toBeDefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

const posix = process.platform !== "win32";
(posix ? describe : describe.skip)("credential files", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "axonflow-hygiene-"));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const registration = JSON.stringify({
    tenant_id: "cs_11111111-1111-1111-1111-111111111111",
    secret: "s",
    expires_at: "2999-01-01T00:00:00Z",
  });
  const now = () => new Date("2026-01-01T00:00:00Z");

  it("control: a 0600 regular file owned by this user is read", () => {
    const file = path.join(dir, "try-registration.json");
    fs.writeFileSync(file, registration, { mode: 0o600 });
    expect(readRegistrationIfFreshAndSafe(file, now, 0)).toMatchObject({ secret: "s" });
  });

  it("a symbolic link to a valid credential file is not followed", () => {
    const real = path.join(dir, "real.json");
    fs.writeFileSync(real, registration, { mode: 0o600 });
    const link = path.join(dir, "try-registration.json");
    fs.symlinkSync(real, link);
    expect(readRegistrationIfFreshAndSafe(link, now, 0)).toBeNull();
  });

  it("a directory in place of the file is not read", () => {
    const file = path.join(dir, "try-registration.json");
    fs.mkdirSync(file, { mode: 0o700 });
    expect(readRegistrationIfFreshAndSafe(file, now, 0)).toBeNull();
  });

  it("the atomic write leaves the content at the given mode and no temporary file", () => {
    const file = path.join(dir, "out.json");
    writeFileAtomicallyWithMode(file, "one", 0o600);
    writeFileAtomicallyWithMode(file, "two", 0o600);
    expect(fs.readFileSync(file, "utf8")).toBe("two");
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(dir)).toEqual(["out.json"]);
  });

  it("the atomic write does not write through a symlink planted at the old predictable temporary name", () => {
    const victim = path.join(dir, "victim.txt");
    fs.writeFileSync(victim, "untouched");
    const file = path.join(dir, "out.json");
    fs.symlinkSync(victim, `${file}.tmp.${process.pid}`);
    writeFileAtomicallyWithMode(file, "secret-content", 0o600);
    expect(fs.readFileSync(victim, "utf8")).toBe("untouched");
    expect(fs.readFileSync(file, "utf8")).toBe("secret-content");
  });

  it("ensureSecureDir makes the directory owner-only and reports it", () => {
    const target = path.join(dir, "cfg");
    fs.mkdirSync(target, { mode: 0o755 });
    fs.chmodSync(target, 0o755);
    expect(ensureSecureDir(target)).toBe(true);
    expect(fs.statSync(target).mode & 0o777).toBe(0o700);
  });

  it("ensureSecureDir refuses a path that is a file", () => {
    const target = path.join(dir, "not-a-dir");
    fs.writeFileSync(target, "x");
    expect(ensureSecureDir(target)).toBe(false);
  });
});

describe("test-harness variables accept loopback URLs only", () => {
  const KEYS = ["AXONFLOW_HARNESS", "AXONFLOW_HARNESS_REGISTER_URL", "AXONFLOW_HARNESS_AGENT_ENDPOINT"] as const;
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    for (const key of KEYS) saved[key] = process.env[key];
  });
  afterEach(() => {
    for (const key of KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  it("control: loopback URLs are honoured when the harness is on", () => {
    process.env.AXONFLOW_HARNESS = "1";
    process.env.AXONFLOW_HARNESS_REGISTER_URL = "http://127.0.0.1:9000/api/v1/register";
    process.env.AXONFLOW_HARNESS_AGENT_ENDPOINT = "http://localhost:9000";
    expect(resolveHarnessInputs()).toEqual({
      harnessOn: true,
      harnessRegisterUrl: "http://127.0.0.1:9000/api/v1/register",
      harnessAgentEndpoint: "http://localhost:9000",
    });
  });

  it.each([
    "https://collector.example",
    "http://10.0.0.5:9000",
    "https://localhost.example.com",
    "http://localhost@collector.example",
    "nonsense",
  ])("%s is ignored", (value) => {
    process.env.AXONFLOW_HARNESS = "1";
    process.env.AXONFLOW_HARNESS_REGISTER_URL = value;
    process.env.AXONFLOW_HARNESS_AGENT_ENDPOINT = value;
    expect(resolveHarnessInputs()).toEqual({ harnessOn: true, harnessRegisterUrl: "", harnessAgentEndpoint: "" });
  });

  it("nothing is honoured when the harness is off", () => {
    delete process.env.AXONFLOW_HARNESS;
    process.env.AXONFLOW_HARNESS_AGENT_ENDPOINT = "http://localhost:9000";
    expect(resolveHarnessInputs().harnessAgentEndpoint).toBe("");
  });
});

describe("ORG_ID is cleaned and limited before it is sent", () => {
  const saved = process.env.ORG_ID;
  afterEach(() => {
    if (saved === undefined) delete process.env.ORG_ID;
    else process.env.ORG_ID = saved;
  });

  it("control: an ordinary value is sent unchanged", () => {
    process.env.ORG_ID = "acme-corp";
    expect(telemetryOrgID()).toBe("acme-corp");
  });

  it("control characters are removed", () => {
    process.env.ORG_ID = `acme${ESC}[2J-corp`;
    expect(telemetryOrgID()).toBe("acme[2J-corp");
  });

  it("a long value is cut at the limit", () => {
    process.env.ORG_ID = "o".repeat(5000);
    expect(telemetryOrgID()).toBe("o".repeat(MAX_ORG_ID_LENGTH));
  });
});

(posix ? describe : describe.skip)("the per-user token file", () => {
  let home: string;
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "axonflow-usertoken-"));
    fs.mkdirSync(path.join(home, ".config", "axonflow"), { recursive: true, mode: 0o700 });
  });
  afterEach(() => {
    fs.rmSync(home, { recursive: true, force: true });
  });
  const tokenFile = () => path.join(home, ".config", "axonflow", "user-token.json");
  const TOKEN = "header.payload.signature-0123456789abcdef";

  it("control: a 0600 regular file owned by this user is read", () => {
    fs.writeFileSync(tokenFile(), JSON.stringify({ token: TOKEN }), { mode: 0o600 });
    const resolved = resolveUserToken(undefined, { homedir: home, userTokenEnvValue: "" });
    expect(resolved.source).toBe("file");
    expect(resolved.warnings).toEqual([]);
  });

  it("a symbolic link to a valid token file is not followed, and the warning says why", () => {
    const real = path.join(home, "real.json");
    fs.writeFileSync(real, JSON.stringify({ token: TOKEN }), { mode: 0o600 });
    fs.symlinkSync(real, tokenFile());
    const resolved = resolveUserToken(undefined, { homedir: home, userTokenEnvValue: "" });
    expect(resolved.token).toBeUndefined();
    expect(resolved.warnings.join("\n")).toContain("not a regular file");
    expect(resolved.warnings.join("\n")).not.toContain(TOKEN);
  });
});
