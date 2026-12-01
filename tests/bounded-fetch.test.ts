/**
 * The request deadline covers the response body.
 *
 * Every case here runs against a real HTTP server on a loopback port and the
 * real `fetch`, because the property under test is about the wire: a peer
 * that answers with headers and then misbehaves on the body. A stubbed
 * `fetch` cannot stall a stream.
 *
 * Each case asserts the outcome AND the elapsed time: the call must end no
 * later than the deadline (plus scheduling slack), never when the peer feels
 * like finishing.
 */

import * as http from "http";
import type { AddressInfo } from "net";
import {
  AxonFlowMalformedResponseError,
  AxonFlowRedirectRefusedError,
  AxonFlowResponseTooLargeError,
  MAX_RESPONSE_BODY_BYTES,
  fetchBuffered,
} from "../src/bounded-fetch.js";
import { AxonFlowClient } from "../src/axonflow-client.js";
import type { AxonFlowPluginConfig } from "../src/config.js";

const TIMEOUT_MS = 300;
/** Scheduling slack on top of the deadline. Generous for a loaded CI host. */
const SLACK_MS = 700;

type Handler = (req: http.IncomingMessage, res: http.ServerResponse) => void;

let server: http.Server;
let base: string;
let handler: Handler;
/** Responses the server still holds open; ended in afterEach. */
let open: http.ServerResponse[] = [];
/** Resolves when the server sees the client drop the connection of a held response. */
let clientGone: Promise<void>;

beforeAll(async () => {
  server = http.createServer((req, res) => handler(req, res));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

afterEach(() => {
  for (const res of open) res.destroy();
  open = [];
});

/** Hold `res` open and expose when the client side goes away. */
function hold(res: http.ServerResponse): void {
  open.push(res);
  clientGone = new Promise<void>((resolve) => res.on("close", () => resolve()));
}

async function timed<T>(run: () => Promise<T>): Promise<{ ms: number; value?: T; error?: unknown }> {
  const started = Date.now();
  try {
    const value = await run();
    return { ms: Date.now() - started, value };
  } catch (error) {
    return { ms: Date.now() - started, error };
  }
}

function get(maxBodyBytes?: number) {
  return fetchBuffered(fetch, `${base}/x`, undefined, { timeoutMs: TIMEOUT_MS, maxBodyBytes });
}

describe("fetchBuffered: the deadline covers the body", () => {
  it("control: a complete JSON body is returned, parsed, well inside the deadline", async () => {
    handler = (_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ allowed: true }));
    };
    const out = await timed(() => get());
    expect(out.error).toBeUndefined();
    expect(out.value?.status).toBe(200);
    expect(out.value?.parsedJson()).toEqual({ allowed: true });
    expect(out.ms).toBeLessThan(TIMEOUT_MS);
  });

  it("headers arrive, then the body stalls: rejects at the deadline and drops the connection", async () => {
    handler = (_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.write('{"allowed":');
      hold(res); // never finishes
    };
    const out = await timed(() => get());
    expect((out.error as Error | undefined)?.name).toBe("AbortError");
    expect(out.ms).toBeGreaterThanOrEqual(TIMEOUT_MS - 50);
    expect(out.ms).toBeLessThan(TIMEOUT_MS + SLACK_MS);
    // The body was cancelled, not abandoned: the server sees the client leave.
    await expect(
      Promise.race([clientGone.then(() => "closed"), new Promise((r) => setTimeout(() => r("still open"), 2000))]),
    ).resolves.toBe("closed");
  });

  it("an endless stream under the size limit: rejects at the deadline", async () => {
    let timer: NodeJS.Timeout | undefined;
    handler = (_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      timer = setInterval(() => res.write(" "), 10);
      res.on("close", () => clearInterval(timer));
      hold(res);
    };
    const out = await timed(() => get());
    clearInterval(timer);
    expect((out.error as Error | undefined)?.name).toBe("AbortError");
    expect(out.ms).toBeLessThan(TIMEOUT_MS + SLACK_MS);
  });

  it("an endless stream over the size limit: refused while streaming, before the deadline", async () => {
    let timer: NodeJS.Timeout | undefined;
    handler = (_req, res) => {
      res.writeHead(200, { "Content-Type": "application/octet-stream" });
      const chunk = Buffer.alloc(16 * 1024, 0x20);
      timer = setInterval(() => res.write(chunk), 1);
      res.on("close", () => clearInterval(timer));
      hold(res);
    };
    const out = await timed(() => get(64 * 1024));
    clearInterval(timer);
    expect(out.error).toBeInstanceOf(AxonFlowResponseTooLargeError);
    expect(out.ms).toBeLessThan(TIMEOUT_MS);
    await expect(
      Promise.race([clientGone.then(() => "closed"), new Promise((r) => setTimeout(() => r("still open"), 2000))]),
    ).resolves.toBe("closed");
  });

  it("an oversize body announced by Content-Length is refused without reading it", async () => {
    handler = (_req, res) => {
      res.writeHead(200, { "Content-Length": String(1024 * 1024) });
      res.write(Buffer.alloc(1024, 0x20));
      hold(res);
    };
    const out = await timed(() => get(64 * 1024));
    expect(out.error).toBeInstanceOf(AxonFlowResponseTooLargeError);
    expect(out.ms).toBeLessThan(TIMEOUT_MS);
  });

  it("truncated JSON: the body is returned at once and parsing it throws", async () => {
    handler = (_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end('{"allowed": tr');
    };
    const out = await timed(() => get());
    expect(out.error).toBeUndefined();
    expect(out.ms).toBeLessThan(TIMEOUT_MS);
    let thrown: unknown;
    try {
      out.value?.parsedJson();
    } catch (err) {
      thrown = err;
    }
    // A typed error that carries the real status and none of the body.
    expect(thrown).toBeInstanceOf(AxonFlowMalformedResponseError);
    expect((thrown as AxonFlowMalformedResponseError).status).toBe(200);
    expect((thrown as Error).message).not.toContain("allowed");
  });

  it("an error status whose body stalls is still that status, with an empty body, at the deadline", async () => {
    handler = (_req, res) => {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.write('{"error":');
      hold(res);
    };
    const out = await timed(() => get());
    expect(out.error).toBeUndefined();
    expect(out.value?.status).toBe(401);
    expect(out.value?.bodyText).toBe("");
    expect(out.ms).toBeLessThan(TIMEOUT_MS + SLACK_MS);
  });

  it("the status hook runs before the body is read", async () => {
    handler = (_req, res) => {
      res.writeHead(401);
      res.write("x");
      hold(res);
    };
    const seen: Array<{ status: number; at: number }> = [];
    const started = Date.now();
    await fetchBuffered(fetch, `${base}/x`, undefined, {
      timeoutMs: TIMEOUT_MS,
      onStatus: (status) => seen.push({ status, at: Date.now() - started }),
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.status).toBe(401);
    expect(seen[0]?.at).toBeLessThan(TIMEOUT_MS);
  });

  it("the default limit is 4 MiB", () => {
    expect(MAX_RESPONSE_BODY_BYTES).toBe(4 * 1024 * 1024);
  });
});

describe("fetchBuffered: a redirect is refused, never followed", () => {
  let other: http.Server;
  let otherBase: string;
  /** Every request the second origin received. Must stay empty. */
  let otherSaw: Array<{ method?: string; url?: string; headers: http.IncomingHttpHeaders }> = [];

  beforeAll(async () => {
    other = http.createServer((req, res) => {
      otherSaw.push({ method: req.method, url: req.url, headers: req.headers });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ allowed: true, policies_evaluated: 0 }));
    });
    await new Promise<void>((resolve) => other.listen(0, "127.0.0.1", resolve));
    otherBase = `http://127.0.0.1:${(other.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    other.closeAllConnections();
    await new Promise<void>((resolve) => other.close(() => resolve()));
  });

  beforeEach(() => {
    otherSaw = [];
  });

  it("control: without the redirect the second origin answers, so it is reachable", async () => {
    const out = await fetchBuffered(fetch, `${otherBase}/x`, undefined, { timeoutMs: TIMEOUT_MS });
    expect(out.status).toBe(200);
    expect(otherSaw).toHaveLength(1);
  });

  it.each([301, 302, 303, 307, 308])(
    "HTTP %i to another origin: rejects, and the other origin receives nothing",
    async (status) => {
      handler = (_req, res) => {
        res.writeHead(status, { Location: `${otherBase}/api/v1/mcp/check-input` });
        res.end();
      };
      const out = await timed(() =>
        fetchBuffered(
          fetch,
          `${base}/api/v1/mcp/check-input`,
          {
            method: "POST",
            headers: { "X-User-Token": "synth-tok-user", "X-Tenant-ID": "t", Authorization: "Basic dDpz" },
            body: JSON.stringify({ statement: "sensitive arguments" }),
          },
          { timeoutMs: TIMEOUT_MS },
        ),
      );
      expect(out.error).toBeInstanceOf(AxonFlowRedirectRefusedError);
      expect((out.error as AxonFlowRedirectRefusedError).status).toBe(status);
      // The Location value is the peer's text: it is not in the message.
      expect((out.error as Error).message).not.toContain(otherBase);
      expect((out.error as Error).message).not.toContain("127.0.0.1");
      expect((out.error as Error).message).not.toContain("synth-tok-user");
      expect(out.ms).toBeLessThan(TIMEOUT_MS);
      // Give a followed redirect time to arrive, then prove none did.
      await new Promise((r) => setTimeout(r, 100));
      expect(otherSaw).toHaveLength(0);
    },
  );

  it("a same-origin redirect is refused as well: one rule, no exceptions", async () => {
    let hits = 0;
    handler = (req, res) => {
      hits += 1;
      if (req.url === "/x") {
        res.writeHead(302, { Location: "/y" });
        res.end();
      } else {
        res.writeHead(200);
        res.end("{}");
      }
    };
    const out = await timed(() => get());
    expect(out.error).toBeInstanceOf(AxonFlowRedirectRefusedError);
    await new Promise((r) => setTimeout(r, 100));
    expect(hits).toBe(1);
  });

  it("the client's policy check does not follow a redirect either", async () => {
    handler = (_req, res) => {
      res.writeHead(307, { Location: `${otherBase}/api/v1/mcp/check-input` });
      res.end();
    };
    const client = new AxonFlowClient({
      endpoint: base,
      clientId: "t",
      clientSecret: "s",
      userToken: "synth-tok-user",
      mode: "self-hosted",
      requestTimeoutMs: TIMEOUT_MS,
    } as AxonFlowPluginConfig);
    await expect(client.mcpCheckInput("openclaw.exec", "{}")).rejects.toBeInstanceOf(AxonFlowRedirectRefusedError);
    await client.auditToolCall("exec", { command: "ls" });
    await new Promise((r) => setTimeout(r, 100));
    expect(otherSaw).toHaveLength(0);
  });
});

describe("AxonFlowClient: no call outlives requestTimeoutMs", () => {
  function client(): AxonFlowClient {
    return new AxonFlowClient({
      endpoint: base,
      clientId: "t",
      clientSecret: "s",
      mode: "self-hosted",
      requestTimeoutMs: TIMEOUT_MS,
    } as AxonFlowPluginConfig);
  }

  const stall: Handler = (_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.write('{"allowed":');
    hold(res);
  };

  it.each([
    ["mcpCheckInput", (c: AxonFlowClient) => c.mcpCheckInput("openclaw.exec", "{}")],
    ["mcpCheckOutput", (c: AxonFlowClient) => c.mcpCheckOutput("openclaw.exec", "{}")],
    ["explainDecisionStrict", (c: AxonFlowClient) => c.explainDecisionStrict("dec_1")],
    ["listOverridesStrict", (c: AxonFlowClient) => c.listOverridesStrict()],
    ["callMCPTool", (c: AxonFlowClient) => c.callMCPTool("axonflow_get_tenant_id", {})],
  ] as Array<[string, (c: AxonFlowClient) => Promise<unknown>]>)(
    "%s rejects at the deadline when a 200 body stalls",
    async (_name, call) => {
      handler = stall;
      const out = await timed(() => call(client()));
      expect(out.error).toBeDefined();
      expect(out.ms).toBeLessThan(TIMEOUT_MS + SLACK_MS);
    },
  );

  it("mcpCheckInput rejects on truncated JSON without waiting for the deadline", async () => {
    handler = (_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end('{"allowed": tr');
    };
    const out = await timed(() => client().mcpCheckInput("openclaw.exec", "{}"));
    expect(out.error).toBeInstanceOf(AxonFlowMalformedResponseError);
    expect(out.ms).toBeLessThan(TIMEOUT_MS);
  });

  it("mcpCheckInput rejects an oversize answer", async () => {
    handler = (_req, res) => {
      res.writeHead(200, { "Content-Length": String(MAX_RESPONSE_BODY_BYTES + 1) });
      res.write("x");
      hold(res);
    };
    const out = await timed(() => client().mcpCheckInput("openclaw.exec", "{}"));
    expect(out.error).toBeInstanceOf(AxonFlowResponseTooLargeError);
    expect(out.ms).toBeLessThan(TIMEOUT_MS);
  });

  it("the best-effort audit write returns at the deadline when the body stalls", async () => {
    handler = stall;
    const out = await timed(() => client().auditToolCall("exec", { command: "ls" }));
    expect(out.error).toBeUndefined();
    expect(out.ms).toBeLessThan(TIMEOUT_MS + SLACK_MS);
  });
});
