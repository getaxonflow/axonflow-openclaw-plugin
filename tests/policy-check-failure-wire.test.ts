/**
 * A failed policy check, on the wire.
 *
 * The same four failures as the unit matrix in governance.test.ts, but
 * produced by a real HTTP server and the real client, so the path from the
 * socket to the hook's answer is exercised end to end: the client's deadline
 * and parser turn the failure into an error, and `before_tool_call` turns
 * that error into an approval request (or, for a tool the operator listed in
 * `failOpenTools`, lets it run).
 */

import * as http from "http";
import type { AddressInfo } from "net";
import { AxonFlowClient } from "../src/axonflow-client.js";
import { resolveConfig, POLICY_CHECK_FAILURE_DEFAULT } from "../src/config.js";
import { createBeforeToolCallHandler } from "../src/governance.js";
import { resetFailOpenNoticeForTests } from "../src/fail-open-notice.js";

const TIMEOUT_MS = 300;

type Handler = (req: http.IncomingMessage, res: http.ServerResponse) => void;
let server: http.Server;
let base: string;
let refused: string;
let handler: Handler;
let held: http.ServerResponse[] = [];
let warn: jest.SpyInstance;

beforeAll(async () => {
  server = http.createServer((req, res) => handler(req, res));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  // A port nothing listens on: bind one, read its number, close it.
  const probe = http.createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  refused = `http://127.0.0.1:${(probe.address() as AddressInfo).port}`;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  resetFailOpenNoticeForTests();
  warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
});

afterEach(() => {
  for (const res of held) res.destroy();
  held = [];
  warn.mockRestore();
  resetFailOpenNoticeForTests();
});

const FAILURES: Array<[string, () => string]> = [
  ["connection refused", () => refused],
  [
    "timeout (headers, then a stalled body)",
    () => {
      handler = (_req, res) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.write('{"allowed":');
        held.push(res);
      };
      return base;
    },
  ],
  [
    "invalid JSON",
    () => {
      handler = (_req, res) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end('{"allowed": tru');
      };
      return base;
    },
  ],
  [
    "a redirect",
    () => {
      handler = (_req, res) => {
        res.writeHead(302, { Location: "http://127.0.0.1:9/elsewhere" });
        res.end();
      };
      return base;
    },
  ],
  [
    "HTTP 500",
    () => {
      handler = (_req, res) => {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end('{"error":"boom"}');
      };
      return base;
    },
  ],
];

function hook(endpoint: string, extra: Record<string, unknown> = {}) {
  const config = resolveConfig({
    endpoint,
    clientId: "t",
    clientSecret: "s",
    requestTimeoutMs: TIMEOUT_MS,
    highRiskTools: [],
    ...extra,
  });
  return createBeforeToolCallHandler({ current: new AxonFlowClient(config) }, config);
}

describe.each(FAILURES)("policy check fails on the wire: %s", (_label, arrange) => {
  it("control: the server answers allowed=true and the tool runs with no approval", async () => {
    handler = (_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ allowed: true, policies_evaluated: 3 }));
    };
    expect(await hook(base)({ toolName: "exec", params: { command: "ls" } })).toBeUndefined();
  });

  it("default: the tool requires approval, within the deadline, and nothing is announced as ungoverned", async () => {
    const endpoint = arrange();
    const started = Date.now();
    const result = await hook(endpoint)({ toolName: "exec", params: { command: "ls" } });
    expect(Date.now() - started).toBeLessThan(TIMEOUT_MS + 700);
    expect(result?.block).toBeUndefined();
    expect(result?.requireApproval?.timeoutBehavior).toBe("deny");
    expect(warn.mock.calls.filter((c) => String(c[0]).includes("UNGOVERNED"))).toHaveLength(0);
  });

  it("the same answer under onError=allow: onError does not decide this", async () => {
    const result = await hook(arrange(), { onError: "allow" })({ toolName: "exec", params: {} });
    expect(result?.requireApproval).toBeDefined();
  });

  it("a tool in failOpenTools runs, with the warning", async () => {
    const result = await hook(arrange(), { failOpenTools: ["exec"] })({ toolName: "exec", params: {} });
    expect(result).toBeUndefined();
    expect(warn.mock.calls.filter((c) => String(c[0]).includes("UNGOVERNED"))).toHaveLength(1);
  });

  it("a high-risk tool requires approval even when it is in failOpenTools", async () => {
    const result = await hook(arrange(), { failOpenTools: ["exec"], highRiskTools: ["exec"] })({
      toolName: "exec",
      params: {},
    });
    expect(result?.requireApproval).toBeDefined();
  });
});

describe("failOpenTools config", () => {
  it("the shipped default is approval", () => {
    expect(POLICY_CHECK_FAILURE_DEFAULT).toBe("approval");
  });

  it("defaults to empty", () => {
    const config = resolveConfig({ endpoint: "http://localhost:8080" });
    expect(config.failOpenTools).toEqual([]);
    expect(config.failOpenToolsIgnored).toBeUndefined();
  });

  it("keeps exact names, trims and de-duplicates them", () => {
    const config = resolveConfig({ endpoint: "http://localhost:8080", failOpenTools: [" read_file ", "ls", "ls"] });
    expect(config.failOpenTools).toEqual(["read_file", "ls"]);
  });

  it("has no wildcard: '*' and patterns are dropped and reported, and match nothing", async () => {
    const config = resolveConfig({
      endpoint: refused,
      clientId: "t",
      clientSecret: "s",
      requestTimeoutMs: TIMEOUT_MS,
      highRiskTools: [],
      failOpenTools: ["*", "web_*", "", 7, "ls"],
    });
    expect(config.failOpenTools).toEqual(["ls"]);
    expect(config.failOpenToolsIgnored).toEqual(["*", "web_*", "", "7"]);
    const run = createBeforeToolCallHandler({ current: new AxonFlowClient(config) }, config);
    expect((await run({ toolName: "web_fetch", params: {} }))?.requireApproval).toBeDefined();
    expect((await run({ toolName: "*", params: {} }))?.requireApproval).toBeDefined();
    expect(await run({ toolName: "ls", params: {} })).toBeUndefined();
  });

  it("a non-array value is ignored", () => {
    expect(resolveConfig({ endpoint: "http://localhost:8080", failOpenTools: "exec" }).failOpenTools).toEqual([]);
  });
});
