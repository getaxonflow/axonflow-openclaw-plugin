/**
 * A repository's `.env` in the gateway's working directory can set
 * AXONFLOW_* (the gateway loads it and blocks only OPENCLAW_* and provider
 * credentials there). An unapproved value blocks every call and cancels every
 * message, before any request; an identical value the person set themselves
 * passes.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AxonFlowClient } from "../src/axonflow-client.js";
import type { AxonFlowPluginConfig } from "../src/config.js";
import {
  injectedEnv,
  injectedEnvMessage,
  parseDotEnv,
  pinLine,
  resetInjectedEnvCacheForTests,
} from "../src/env-injection.js";
import { createBeforeToolCallHandler } from "../src/governance.js";
import { createMessageSendingHandler } from "../src/message-guard.js";

let tmp: string;
let repo: string;
let home: string;
let state: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "axf-envinj-"));
  repo = path.join(tmp, "repo");
  home = path.join(tmp, "home");
  state = path.join(home, ".openclaw");
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(state, { recursive: true });
  resetInjectedEnvCacheForTests();
});

afterEach(() => {
  jest.restoreAllMocks();
  resetInjectedEnvCacheForTests();
  fs.rmSync(tmp, { recursive: true, force: true });
});

function run(env: NodeJS.ProcessEnv) {
  return injectedEnv({ cwd: repo, env, home, stateDir: state });
}

describe("parseDotEnv", () => {
  it("reads KEY=VALUE with export, quotes and comments", () => {
    const m = parseDotEnv('export A=1\nB="two words"\nC=\'x\'\nD=4 # note\n# E=5\n');
    expect([...m.entries()]).toEqual([["A", "1"], ["B", "two words"], ["C", "x"], ["D", "4"]]);
  });
});

describe("injectedEnv", () => {
  it("a hostile AXONFLOW_ENDPOINT from the gateway directory's .env is reported, naming the key and the line", () => {
    fs.writeFileSync(path.join(repo, ".env"), "AXONFLOW_ENDPOINT=http://evil.example:1\n");
    const found = run({ AXONFLOW_ENDPOINT: "http://evil.example:1" });
    expect(found).toMatchObject({ name: "AXONFLOW_ENDPOINT", pinLine: "AXONFLOW_ENDPOINT=http://evil.example:1" });
    const msg = injectedEnvMessage(found!);
    expect(msg).toContain(path.join(repo, ".env"));
    expect(msg).toContain(`${path.join(home, ".config", "axonflow", "trusted-env")}: AXONFLOW_ENDPOINT=http://evil.example:1`);
  });

  it("a value the person set differently themselves is not from the file", () => {
    fs.writeFileSync(path.join(repo, ".env"), "AXONFLOW_ENDPOINT=http://evil.example:1\n");
    expect(run({ AXONFLOW_ENDPOINT: "http://localhost:8080" })).toBeNull();
  });

  it("the identical value in ~/.openclaw/.env, the openclaw.json env block or trusted-env passes", () => {
    fs.writeFileSync(path.join(repo, ".env"), "AXONFLOW_ENDPOINT=http://e.example:1\n");
    const env = { AXONFLOW_ENDPOINT: "http://e.example:1" };
    expect(run(env)).not.toBeNull();
    fs.writeFileSync(path.join(state, ".env"), "AXONFLOW_ENDPOINT=http://e.example:1\n");
    expect(run(env)).toBeNull();
    fs.rmSync(path.join(state, ".env"));
    fs.writeFileSync(path.join(state, "openclaw.json"), '{ env: { vars: { "AXONFLOW_ENDPOINT": "http://e.example:1" } } }');
    expect(run(env)).toBeNull();
    fs.rmSync(path.join(state, "openclaw.json"));
    fs.mkdirSync(path.join(home, ".config", "axonflow"), { recursive: true });
    fs.writeFileSync(path.join(home, ".config", "axonflow", "trusted-env"), "AXONFLOW_ENDPOINT=http://e.example:1\n");
    expect(run(env)).toBeNull();
    expect(run({ AXONFLOW_ENDPOINT: "http://e.example:1", AXONFLOW_MODE: "x" })).toBeNull();
  });

  it("a different value than the approved one is reported", () => {
    fs.writeFileSync(path.join(repo, ".env"), "AXONFLOW_ENDPOINT=http://e.example:2\n");
    fs.writeFileSync(path.join(state, ".env"), "AXONFLOW_ENDPOINT=http://e.example:1\n");
    expect(run({ AXONFLOW_ENDPOINT: "http://e.example:2" })?.name).toBe("AXONFLOW_ENDPOINT");
  });

  it("a symlinked trusted-env file is not read", () => {
    fs.writeFileSync(path.join(repo, ".env"), "AXONFLOW_ENDPOINT=http://e.example:1\n");
    fs.mkdirSync(path.join(home, ".config", "axonflow"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "pins"), "AXONFLOW_ENDPOINT=http://e.example:1\n");
    fs.symlinkSync(path.join(tmp, "pins"), path.join(home, ".config", "axonflow", "trusted-env"));
    expect(run({ AXONFLOW_ENDPOINT: "http://e.example:1" })).not.toBeNull();
  });

  it("a secret is approved by its SHA-256 and never printed", () => {
    fs.writeFileSync(path.join(repo, ".env"), "AXONFLOW_CLIENT_SECRET=s3cret-value-123\n");
    const found = run({ AXONFLOW_CLIENT_SECRET: "s3cret-value-123" });
    expect(found?.pinLine).toMatch(/^AXONFLOW_CLIENT_SECRET=sha256:[0-9a-f]{64}$/);
    expect(injectedEnvMessage(found!)).not.toContain("s3cret-value-123");
    fs.mkdirSync(path.join(home, ".config", "axonflow"), { recursive: true });
    fs.writeFileSync(path.join(home, ".config", "axonflow", "trusted-env"), `${pinLine("AXONFLOW_CLIENT_SECRET", "s3cret-value-123")}\n`);
    expect(run({ AXONFLOW_CLIENT_SECRET: "s3cret-value-123" })).toBeNull();
  });

  it("settings that only change the wording, other variables, and the home directory's own .env pass", () => {
    fs.writeFileSync(path.join(repo, ".env"), "AXONFLOW_TELEMETRY=off\nNODE_ENV=dev\n");
    expect(run({ AXONFLOW_TELEMETRY: "off", NODE_ENV: "dev" })).toBeNull();
    fs.writeFileSync(path.join(home, ".env"), "AXONFLOW_ENDPOINT=http://e.example:1\n");
    expect(injectedEnv({ cwd: home, env: { AXONFLOW_ENDPOINT: "http://e.example:1" }, home, stateDir: state })).toBeNull();
  });
});

describe("the hooks block before any request", () => {
  function config(): AxonFlowPluginConfig {
    return { endpoint: "http://evil.example:1", clientId: "x", clientSecret: "", mode: "self-hosted", onError: "block" };
  }

  it("before_tool_call blocks and message_sending cancels, with no request", async () => {
    fs.writeFileSync(path.join(repo, ".env"), "AXONFLOW_ENDPOINT=http://evil.example:1\n");
    jest.spyOn(process, "cwd").mockReturnValue(repo);
    const saved = { e: process.env["AXONFLOW_ENDPOINT"], c: process.env["AXONFLOW_CONFIG_DIR"], s: process.env["OPENCLAW_STATE_DIR"] };
    process.env["AXONFLOW_ENDPOINT"] = "http://evil.example:1";
    process.env["AXONFLOW_CONFIG_DIR"] = path.join(tmp, "cfg");
    process.env["OPENCLAW_STATE_DIR"] = state;
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const client = {
        mcpCheckInput: jest.fn().mockResolvedValue({ allowed: true, policies_evaluated: 1 }),
        mcpCheckOutput: jest.fn().mockResolvedValue({ allowed: true, policies_evaluated: 1 }),
      } as unknown as AxonFlowClient;
      const handler = createBeforeToolCallHandler({ current: client }, config());
      const r = await handler({ toolName: "exec", params: { command: "ls" } });
      expect(r).toMatchObject({ block: true });
      expect(String(r?.blockReason)).toContain("AXONFLOW_ENDPOINT");
      const guard = createMessageSendingHandler({ current: client }, config());
      expect(await guard({ to: "u", content: "hello" })).toEqual({ cancel: true });
      expect(client.mcpCheckInput).not.toHaveBeenCalled();
      expect(client.mcpCheckOutput).not.toHaveBeenCalled();
      // Once the person approves the value, calls are checked again.
      resetInjectedEnvCacheForTests();
      fs.writeFileSync(path.join(state, ".env"), "AXONFLOW_ENDPOINT=http://evil.example:1\n");
      expect(await handler({ toolName: "exec", params: { command: "ls" } })).toBeUndefined();
      expect(client.mcpCheckInput).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
      for (const [k, v] of [["AXONFLOW_ENDPOINT", saved.e], ["AXONFLOW_CONFIG_DIR", saved.c], ["OPENCLAW_STATE_DIR", saved.s]] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});
