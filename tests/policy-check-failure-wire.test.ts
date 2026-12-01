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
import { createMessageSendingHandler } from "../src/message-guard.js";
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

// The peer chooses the text of its answer. None of it may move a failure
// from "no decision" to the auth path, under either onError value, and none
// of it may appear in what the user is shown.
const PEER_TEXT_CASES: Array<[string, Handler]> = [
  [
    "302 to https://auth.example.com/login",
    (_req, res) => {
      res.writeHead(302, { Location: "https://auth.example.com/login?PEERTEXT=1" });
      res.end();
    },
  ],
  [
    "302 to a host on port 401",
    (_req, res) => {
      res.writeHead(302, { Location: "https://sso.example.com:401/PEERTEXT" });
      res.end();
    },
  ],
  [
    "200 with the body 'Unauthorized'",
    (_req, res) => {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("Unauthorized PEERTEXT");
    },
  ],
  [
    "200 with the body 'auth proxy error'",
    (_req, res) => {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("auth proxy error PEERTEXT");
    },
  ],
  [
    "503 with the body 'Forbidden by WAF'",
    (_req, res) => {
      res.writeHead(503, { "Content-Type": "text/plain" });
      res.end("Forbidden by WAF PEERTEXT");
    },
  ],
  [
    "503 with a JSON reason that says unauthorized",
    (_req, res) => {
      res.writeHead(503, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "401 unauthorized: invalid credentials PEERTEXT" }));
    },
  ],
  [
    "403 with a plain-text body (a WAF, not a policy decision)",
    (_req, res) => {
      res.writeHead(403, { "Content-Type": "text/plain" });
      res.end("Forbidden PEERTEXT");
    },
  ],
];

describe.each(PEER_TEXT_CASES)("peer-chosen text cannot steer the outcome: %s", (_label, answer) => {
  it.each(["block", "allow"] as const)(
    "tool call: approval with onError=%s, never the auth path, and no peer text in the answer",
    async (onError) => {
      handler = answer;
      const result = await hook(base, { onError })({ toolName: "exec", params: { command: "ls" } });
      expect(result?.block).toBeUndefined();
      expect(result?.requireApproval?.timeoutBehavior).toBe("deny");
      expect(JSON.stringify(result)).not.toContain("PEERTEXT");
      expect(JSON.stringify(result)).not.toContain("example.com");
      expect(warn.mock.calls.map((c) => String(c[0])).join("\n")).not.toContain("PEERTEXT");
    },
  );

  it.each(["block", "allow"] as const)("outbound message: cancelled with onError=%s", async (onError) => {
    handler = answer;
    const config = resolveConfig({
      endpoint: base,
      clientId: "t",
      clientSecret: "s",
      requestTimeoutMs: TIMEOUT_MS,
      onError,
    });
    const send = createMessageSendingHandler({ current: new AxonFlowClient(config) }, config);
    expect(await send({ to: "user", content: "hello" })).toEqual({ cancel: true });
  });

  it("a tool in failOpenTools runs, and the warning repeats nothing the peer wrote", async () => {
    handler = answer;
    const result = await hook(base, { failOpenTools: ["exec"] })({ toolName: "exec", params: {} });
    expect(result).toBeUndefined();
    const text = warn.mock.calls.map((c) => String(c[0])).join("\n");
    expect(text).toContain("UNGOVERNED");
    expect(text).not.toContain("PEERTEXT");
    expect(text).not.toContain("example.com");
  });
});

describe("a real 401 from the endpoint is the auth path, and repeats no body text", () => {
  const unauthorized: Handler = (_req, res) => {
    res.writeHead(401, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "PEERTEXT your credentials were rejected" }));
  };

  it("blocks with onError=block and states the status only", async () => {
    handler = unauthorized;
    const result = await hook(base, { onError: "block" })({ toolName: "exec", params: {} });
    expect(result?.block).toBe(true);
    expect(result?.blockReason).toContain("HTTP 401");
    expect(result?.blockReason).not.toContain("PEERTEXT");
  });

  it("runs with onError=allow (the operator's choice for auth errors)", async () => {
    handler = unauthorized;
    expect(await hook(base, { onError: "allow" })({ toolName: "exec", params: {} })).toBeUndefined();
  });
});

describe("highRiskTools precedence ignores case and whitespace", () => {
  it.each([[" exec"], ["Exec"], ["EXEC "], ["exec"]])(
    "failOpenTools [exec] + highRiskTools [%j]: exec still requires approval, and startup is told",
    async (highRiskName) => {
      const config = resolveConfig({
        endpoint: refused,
        clientId: "t",
        clientSecret: "s",
        requestTimeoutMs: TIMEOUT_MS,
        failOpenTools: ["exec"],
        highRiskTools: [highRiskName],
      });
      expect(config.failOpenTools).toEqual([]);
      expect(config.failOpenToolsOverriddenByHighRisk).toEqual(["exec"]);
      const run = createBeforeToolCallHandler({ current: new AxonFlowClient(config) }, config);
      expect((await run({ toolName: "exec", params: {} }))?.requireApproval).toBeDefined();
    },
  );

  it("highRiskTools is normalised like failOpenTools: strings only, trimmed, de-duplicated", () => {
    const config = resolveConfig({ endpoint: refused, highRiskTools: [" exec ", "exec", 7, "", null, "web_fetch"] });
    expect(config.highRiskTools).toEqual(["exec", "web_fetch"]);
  });

  it("a handler given an un-normalised config object applies the same precedence", async () => {
    const config = {
      ...resolveConfig({ endpoint: refused, clientId: "t", clientSecret: "s", requestTimeoutMs: TIMEOUT_MS }),
      failOpenTools: ["exec"],
      highRiskTools: [" Exec "],
    };
    const run = createBeforeToolCallHandler({ current: new AxonFlowClient(config) }, config);
    expect((await run({ toolName: "exec", params: {} }))?.requireApproval).toBeDefined();
  });
});

describe("failOpenMessages config", () => {
  it("defaults to false and accepts only the boolean true", () => {
    expect(resolveConfig({ endpoint: refused }).failOpenMessages).toBe(false);
    expect(resolveConfig({ endpoint: refused, failOpenMessages: "true" }).failOpenMessages).toBe(false);
    expect(resolveConfig({ endpoint: refused, failOpenMessages: 1 }).failOpenMessages).toBe(false);
    expect(resolveConfig({ endpoint: refused, failOpenMessages: true }).failOpenMessages).toBe(true);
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
