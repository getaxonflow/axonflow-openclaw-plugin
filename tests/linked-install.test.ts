/**
 * Once this installation ran linked, a lost credential blocks every call and
 * cancels every message (it never degrades to "governance OFF") until the
 * person unlinks. Either copy of the marker (config or cache directory) is
 * enough.
 */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AxonFlowClient } from "../src/axonflow-client.js";
import type { AxonFlowPluginConfig } from "../src/config.js";
import { resetInjectedEnvCacheForTests } from "../src/env-injection.js";
import { createBeforeToolCallHandler } from "../src/governance.js";
import { installMarkers, installWasLinked, markLinkedInstall } from "../src/linked-install.js";
import { createMessageSendingHandler } from "../src/message-guard.js";

let tmp: string;
const saved: Record<string, string | undefined> = {};
const KEYS = ["AXONFLOW_CONFIG_DIR", "AXONFLOW_CACHE_DIR"] as const;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "axf-linked-"));
  for (const k of KEYS) saved[k] = process.env[k];
  process.env["AXONFLOW_CONFIG_DIR"] = path.join(tmp, "config");
  process.env["AXONFLOW_CACHE_DIR"] = path.join(tmp, "cache");
  resetInjectedEnvCacheForTests();
});

afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  jest.restoreAllMocks();
  fs.rmSync(tmp, { recursive: true, force: true });
});

function config(): AxonFlowPluginConfig {
  return { endpoint: "https://try.getaxonflow.com", clientId: "", clientSecret: "", mode: "community-saas", onError: "block" };
}

function client() {
  return {
    mcpCheckInput: jest.fn().mockResolvedValue({ allowed: true, policies_evaluated: 1 }),
    mcpCheckOutput: jest.fn().mockResolvedValue({ allowed: true, policies_evaluated: 1 }),
  } as unknown as AxonFlowClient;
}

describe("linked-install marker", () => {
  it("is written in the config and the cache directory", () => {
    expect(installWasLinked()).toBe(false);
    markLinkedInstall();
    expect(installMarkers()).toEqual([path.join(tmp, "config", "linked-install"), path.join(tmp, "cache", "linked-install")]);
    for (const m of installMarkers()) expect(fs.existsSync(m)).toBe(true);
    expect(installWasLinked()).toBe(true);
  });

  it.each(["config", "cache"])("only the %s copy left still counts", (keep) => {
    markLinkedInstall();
    fs.rmSync(path.join(tmp, keep === "config" ? "cache" : "config"), { recursive: true, force: true });
    expect(installWasLinked()).toBe(true);
  });
});

describe("an unlinked Hosted call", () => {
  it("degrades when this installation never ran linked", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    const ref = { current: client(), hostedLinkRequired: true };
    expect(await createBeforeToolCallHandler(ref, config())({ toolName: "exec", params: { command: "ls" } })).toBeUndefined();
    expect(await createMessageSendingHandler(ref, config())({ to: "u", content: "hi" })).toBeUndefined();
    warn.mockRestore();
  });

  it("is blocked, and a message cancelled, once the installation ran linked: re-link yourself", async () => {
    markLinkedInstall();
    fs.rmSync(path.join(tmp, "config"), { recursive: true, force: true });
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    const ref = { current: client(), hostedLinkRequired: true };
    const r = await createBeforeToolCallHandler(ref, config())({ toolName: "exec", params: { command: "ls" } });
    expect(r).toMatchObject({ block: true });
    expect(String(r?.blockReason)).toContain("Re-link it yourself (not the agent)");
    expect(String(r?.blockReason)).toContain("--unlink");
    expect(await createMessageSendingHandler(ref, config())({ to: "u", content: "hi" })).toEqual({ cancel: true });
    expect(ref.current.mcpCheckInput).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe("axonflow-openclaw-link --unlink (the person's command)", () => {
  const bin = path.join(__dirname, "..", "bin", "axonflow-openclaw-link.mjs");
  const dist = path.join(__dirname, "..", "dist", "linked-install.js");
  (fs.existsSync(dist) ? it : it.skip)("removes the credential and both markers", () => {
    markLinkedInstall();
    fs.writeFileSync(path.join(tmp, "config", "try-registration.json"), "{}", { mode: 0o600 });
    execFileSync(process.execPath, [bin, "--unlink"], { env: { ...process.env }, stdio: "pipe" });
    expect(installWasLinked()).toBe(false);
    expect(fs.existsSync(path.join(tmp, "config", "try-registration.json"))).toBe(false);
  });
});
