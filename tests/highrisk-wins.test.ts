/**
 * 2.13.0-rc.2 review (ClawHub verdict "suspicious"): during a 401/403 the
 * read-only exemption let `read`, `ls`, `find` and `grep` run even when the
 * operator listed them in highRiskTools. Ruling: an explicit restrictive
 * setting beats every convenience default or exemption.
 *
 * 1. The read-only exemption does not apply to a tool in highRiskTools, at the
 *    three sites that otherwise block (auth error, self-hosted back-off stamp,
 *    self-hosted 402). The call gets that path's block; the local log says why.
 * 2. highRiskTools implies governed: it wins over excludedTools and over a
 *    non-empty governedTools that leaves the tool out. A tool in both
 *    highRiskTools and excludedTools is named in one startup warning.
 *
 * Every case asserts its reason; every rule has a control.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { AxonFlowHttpError } from "../src/axonflow-client.js";
import { resolveConfig, shouldGovernTool, type AxonFlowPluginConfig } from "../src/config.js";
import { createBeforeToolCallHandler } from "../src/governance.js";
import { registerAxonFlowGovernance } from "../src/index.js";
import { degradedLogPath, resetDegradedNoticesForTests } from "../src/degraded-mode.js";
import { stampThrottle } from "../src/upgrade-prompt.js";

const SELF: AxonFlowPluginConfig = {
  endpoint: "https://axonflow.example.com",
  clientId: "c",
  clientSecret: "s",
  mode: "self-hosted",
  onError: "block",
};
const READ = { toolName: "read", params: { path: "README.md" } };

type Answer = { reject?: () => Error; resolve?: Record<string, unknown> };
function handler(answer: Answer, config: AxonFlowPluginConfig) {
  const mcpCheckInput = jest.fn(() => (answer.reject ? Promise.reject(answer.reject()) : Promise.resolve(answer.resolve)));
  return { run: createBeforeToolCallHandler({ current: { mcpCheckInput } } as any, config), mcpCheckInput };
}
function logLines(): Array<Record<string, unknown>> {
  const f = degradedLogPath();
  return fs.existsSync(f) ? fs.readFileSync(f, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
}

describe("rc.2 review: highRiskTools wins over every exemption", () => {
  const saved: Record<string, string | undefined> = {};
  let tmp: string;
  let warn: jest.SpyInstance;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "axonflow-rc2-review-"));
    for (const k of ["AXONFLOW_CONFIG_DIR", "AXONFLOW_CACHE_DIR"]) saved[k] = process.env[k];
    process.env["AXONFLOW_CONFIG_DIR"] = path.join(tmp, "cfg");
    process.env["AXONFLOW_CACHE_DIR"] = path.join(tmp, "cache");
    fs.mkdirSync(process.env["AXONFLOW_CACHE_DIR"], { recursive: true });
    resetDegradedNoticesForTests();
    warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
  });
  afterEach(() => {
    warn.mockRestore();
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  describe("the read-only exemption does not cover a tool in highRiskTools", () => {
    const sites: Array<[string, () => Answer, RegExp, () => void]> = [
      ["an auth error (401)", () => ({ reject: () => new AxonFlowHttpError(401, "Unauthorized", {}, "check-input") }),
        /^AxonFlow auth error \(HTTP 401\): the endpoint rejected this client's credentials\./, () => undefined],
      ["an auth error (403)", () => ({ reject: () => new AxonFlowHttpError(403, "Forbidden", {}, "check-input") }),
        /^AxonFlow auth error \(HTTP 403\): the endpoint rejected this client's credentials\./, () => undefined],
      ["a self-hosted per-minute back-off stamp", () => ({ resolve: { allowed: true, policies_evaluated: 1 } }),
        /^AxonFlow governance blocked: the AxonFlow agent reported a limit \(per_minute\), so this tool call is blocked\./,
        () => {
          const dir = process.env["AXONFLOW_CACHE_DIR"] as string;
          stampThrottle(dir, Date.now() + 60_000, "per_minute");
          // Written one second ago: a stamp read in the same millisecond has a
          // sub-millisecond mtime just after Date.now() and reads as "from the future".
          const t = new Date(Date.now() - 1000);
          fs.utimesSync(path.join(dir, "throttle-until"), t, t);
        }],
      ["a self-hosted 402", () => ({ reject: () => new AxonFlowHttpError(402, "Payment Required", {}, "check-input") }),
        /^AxonFlow Hosted governance needs an active paid plan\./, () => undefined],
    ];

    it.each(sites)("%s: a high-risk read is BLOCKED with that path's reason, and the log says why", async (_n, answer, reason, pre) => {
      pre();
      const result = await handler(answer(), { ...SELF, highRiskTools: ["read"] }).run(READ);
      expect(result?.block).toBe(true);
      expect(result?.blockReason).toMatch(reason);
      expect(logLines()).toEqual([
        expect.objectContaining({ kind: "read_only", tool_name: "read", detail: expect.stringMatching(/ Not exempt: read is in highRiskTools\.$/) }),
      ]);
    });

    it.each(sites)("%s (control): a plain read still runs, logged as read-only", async (_n, answer, _reason, pre) => {
      pre();
      const result = await handler(answer(), SELF).run(READ);
      expect(result).toBeUndefined();
      expect(logLines()).toEqual([expect.objectContaining({ kind: "read_only", tool_name: "read" })]);
      expect(String(logLines()[0]?.["detail"])).not.toMatch(/Not exempt/);
    });

    it("(control) a high-risk tool that is not read-only keeps its own answer: the auth block", async () => {
      const result = await handler({ reject: () => new AxonFlowHttpError(401, "Unauthorized", {}, "check-input") }, { ...SELF, highRiskTools: ["exec"] })
        .run({ toolName: "exec", params: { command: "ls" } });
      expect(result?.blockReason).toMatch(/^AxonFlow auth error \(HTTP 401\)/);
      expect(logLines()).toEqual([]);
    });
  });

  describe("highRiskTools implies governed", () => {
    it("excluded AND high-risk: governed: checked by AxonFlow and held for approval", async () => {
      const config = resolveConfig({ ...SELF, highRiskTools: ["exec"], excludedTools: ["exec", "get_time"] });
      expect(shouldGovernTool("exec", config)).toBe(true);
      const h = handler({ resolve: { allowed: true, policies_evaluated: 1 } }, config);
      const result = await h.run({ toolName: "exec", params: { command: "ls" } });
      expect(h.mcpCheckInput).toHaveBeenCalledTimes(1);
      expect(result?.requireApproval).toMatchObject({ title: "AxonFlow: exec requires approval", timeoutBehavior: "deny" });
    });

    it("a non-empty governedTools that leaves a high-risk tool out: governed anyway", async () => {
      const config = resolveConfig({ ...SELF, highRiskTools: ["exec"], governedTools: ["web_fetch"] });
      expect(shouldGovernTool("exec", config)).toBe(true);
      const h = handler({ resolve: { allowed: true, policies_evaluated: 1 } }, config);
      const result = await h.run({ toolName: "exec", params: { command: "ls" } });
      expect(h.mcpCheckInput).toHaveBeenCalledTimes(1);
      expect(result?.requireApproval?.title).toBe("AxonFlow: exec requires approval");
    });

    it("(control) excluded only: not governed, never checked", async () => {
      const config = resolveConfig({ ...SELF, highRiskTools: ["exec"], excludedTools: ["get_time"] });
      expect(shouldGovernTool("get_time", config)).toBe(false);
      const h = handler({ resolve: { allowed: false, block_reason: "would block" } }, config);
      expect(await h.run({ toolName: "get_time", params: {} })).toBeUndefined();
      expect(h.mcpCheckInput).not.toHaveBeenCalled();
      expect(config.highRiskExcludedConflict).toBeUndefined();
    });

    it("(control) governedTools only: unchanged (listed governed, unlisted not)", () => {
      const config = resolveConfig({ ...SELF, governedTools: ["web_fetch"] });
      expect(shouldGovernTool("web_fetch", config)).toBe(true);
      expect(shouldGovernTool("exec", config)).toBe(false);
    });

    it("startup warns once, naming each tool in both highRiskTools and excludedTools", () => {
      const realFetch = globalThis.fetch;
      globalThis.fetch = jest.fn().mockResolvedValue(Response.json({})) as typeof fetch;
      try {
        const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
        registerAxonFlowGovernance({
          pluginConfig: { ...SELF, highRiskTools: ["exec", "web_fetch", "write"], excludedTools: ["exec", "write", "get_time"] },
          logger,
          on: jest.fn(),
        } as never);
        const lines = logger.warn.mock.calls.map((c) => String(c[0])).filter((l) => l.includes("excludedTools"));
        expect(lines).toEqual([
          "[AxonFlow] highRiskTools and excludedTools both name: exec, write. highRiskTools wins: those tools are governed and require approval.",
        ]);
        // (control) no conflict, no warning
        const quiet = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
        registerAxonFlowGovernance({ pluginConfig: { ...SELF, highRiskTools: ["exec"], excludedTools: ["get_time"] }, logger: quiet, on: jest.fn() } as never);
        expect(quiet.warn.mock.calls.map((c) => String(c[0])).filter((l) => l.includes("excludedTools"))).toEqual([]);
      } finally {
        globalThis.fetch = realFetch;
      }
    });
  });
});
