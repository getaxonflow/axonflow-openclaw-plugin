/**
 * Before rc.5: the siblings of the rc.4 finding ("misses protected file
 * targets"). A file-writing tool's target is resolved before it is matched:
 * relative targets against the call's working directory (or, for
 * apply_patch, the paths OpenClaw resolved for the hook); `..` normalised;
 * the installed plugin matched in any letter case; every AxonFlow file by
 * name, and AxonFlow's config or cache directory under any prefix. A
 * relative target that climbs with `..` and has no known base is asked.
 * Over a Hosted limit, an approval for a call that would also turn governance
 * off says so. A redaction-substituted patch is checked like the original.
 *
 * Every case asserts its reason; every rule has a control.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { AxonFlowHttpError } from "../src/axonflow-client.js";
import type { AxonFlowPluginConfig } from "../src/config.js";
import { createBeforeToolCallHandler } from "../src/governance.js";
import { governanceOffReason, resetDegradedNoticesForTests, setGovernanceHomeForTests } from "../src/degraded-mode.js";

const HOME = "/Users/tester";
const SETTINGS = /^it changes AxonFlow's saved credential or settings$/;
const INSTALLED = /^it changes the installed AxonFlow plugin$/;
const CLIMBS = /^it is a file write to a relative path that climbs with \.\. and has no known working directory$/;
const patch = (...hunks: string[]) => ["*** Begin Patch", ...hunks, "*** End Patch"].join("\n");

describe("file-write targets are resolved before they are matched", () => {
  const saved: Record<string, string | undefined> = {};
  let tmp: string;
  let warn: jest.SpyInstance;
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "axonflow-siblings-"));
    for (const k of ["AXONFLOW_CONFIG_DIR", "AXONFLOW_CACHE_DIR", "OPENCLAW_STATE_DIR"]) saved[k] = process.env[k];
    process.env["AXONFLOW_CONFIG_DIR"] = `${HOME}/.config/axonflow`;
    process.env["AXONFLOW_CACHE_DIR"] = path.join(tmp, "cache");
    process.env["OPENCLAW_STATE_DIR"] = `${HOME}/.openclaw`;
    setGovernanceHomeForTests(HOME);
    resetDegradedNoticesForTests();
    warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
  });
  afterEach(() => {
    warn.mockRestore();
    setGovernanceHomeForTests(null);
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  describe("relative targets and ..", () => {
    it("`../../.config/axonflow/degraded-audit.jsonl` from a workdir under home (workspaceOnly: false): approval", () => {
      const params = { path: "../../.config/axonflow/degraded-audit.jsonl", content: "", workdir: `${HOME}/proj/sub`, workspaceOnly: false };
      expect(governanceOffReason("write", params)).toMatch(SETTINGS);
    });

    it("the same target with no known working directory: approval, because it climbs", () => {
      expect(governanceOffReason("write", { path: "../../.config/axonflow/degraded-audit.jsonl", content: "" })).toMatch(CLIMBS);
      expect(governanceOffReason("edit", { path: "src/../../x.ts", edits: [{ oldText: "a", newText: "b" }] })).toMatch(CLIMBS);
    });

    it("a relative target read against the home directory: `.config/axonflow/settings.json` with no workdir is asked", () => {
      expect(governanceOffReason("write", { path: ".config/axonflow/settings.json", content: "{}" })).toMatch(SETTINGS);
    });

    it("apply_patch: the paths OpenClaw resolved for the hook are checked too", () => {
      const params = { input: patch("*** Add File: notes/seatbelt-flag\n+x") };
      expect(governanceOffReason("apply_patch", params, [`${HOME}/.config/axonflow/seatbelt-off`])).toMatch(SETTINGS);
      expect(governanceOffReason("apply_patch", params, [`${HOME}/proj/notes/seatbelt-flag`])).toBeNull();
    });

    it("an absolute path with .. is normalised first", () => {
      expect(governanceOffReason("write", { path: `${HOME}/proj/../.openclaw/extensions/axonflow-governance/index.js` })).toMatch(INSTALLED);
    });

    it("a working directory that is not absolute: approval", () => {
      expect(governanceOffReason("write", { path: "a.txt", workdir: "proj" })).toBe("it is a file write whose working directory is not an absolute path");
    });

    it("(control) benign relative writes in the workspace: no approval", () => {
      expect(governanceOffReason("write", { path: "src/a.ts", content: "x" })).toBeNull();
      expect(governanceOffReason("write", { path: "src/a.ts", content: "x", workdir: `${HOME}/proj` })).toBeNull();
      expect(governanceOffReason("write", { path: "../sibling/a.ts", content: "x", workdir: `${HOME}/proj/sub` })).toBeNull();
      expect(governanceOffReason("apply_patch", { input: patch("*** Add File: src/b.ts\n+x") }, [`${HOME}/proj/src/b.ts`])).toBeNull();
    });
  });

  describe("letter case, names and prefixes", () => {
    it.each([
      `${HOME}/.OpenClaw/Extensions/AxonFlow-Governance/dist/index.js`,
      "/opt/state/EXTENSIONS/axonflow-governance",
      `${HOME}/.openclaw/extensions/AXONFLOW-GOVERNANCE/package.json`,
    ])("the installed plugin in any letter case: %s", (p) => {
      expect(governanceOffReason("write", { path: p })).toMatch(INSTALLED);
    });

    it.each(["degraded-audit.jsonl", "openclaw-plugin-runtime-state.json"])("%s by name: approval", (name) => {
      expect(governanceOffReason("write", { path: `/srv/elsewhere/${name}` })).toMatch(SETTINGS);
    });

    it.each([
      "/Volumes/backup/Users/tester/.config/axonflow/settings.json",
      "/private/sandbox/root/.cache/axonflow/x",
      "/Users/other/Library/Caches/AxonFlow/stamp",
    ])("AxonFlow's directory under another prefix: %s", (p) => {
      expect(governanceOffReason("write", { path: p })).toMatch(SETTINGS);
    });

    it("the `filepath` alias is read", () => {
      expect(governanceOffReason("write", { filepath: `${HOME}/.config/axonflow/seatbelt-off`, content: "" })).toMatch(SETTINGS);
      expect(governanceOffReason("multiedit", { edits: [{ filepath: "src/a.ts" }, { filepath: `${HOME}/.config/axonflow/trusted-env` }] })).toMatch(SETTINGS);
      expect(governanceOffReason("write", { filepath: "src/a.ts", content: "" })).toBeNull();
    });

    it("(control) look-alike names elsewhere: no approval", () => {
      expect(governanceOffReason("write", { path: "/tmp/my-degraded-audit.jsonl.bak" })).toBeNull();
      expect(governanceOffReason("write", { path: `${HOME}/.config/axonflow-notes/x` })).toBeNull();
      expect(governanceOffReason("write", { path: `${HOME}/src/extensions/axonflow-governance-fork/x` })).toBeNull();
    });
  });

  describe("approval prompts that would also turn governance off say so", () => {
    const HOSTED: AxonFlowPluginConfig = { endpoint: "https://try.getaxonflow.com", clientId: "c", clientSecret: "s", mode: "community-saas", onError: "block" };
    const LIMIT = () => new AxonFlowHttpError(429, "Too Many Requests", { error: "hosted_monthly_limit_reached" }, "check-input");
    const stub = (a: { reject?: () => Error; resolve?: Record<string, unknown> }) => {
      const call = () => (a.reject ? Promise.reject(a.reject()) : Promise.resolve(a.resolve));
      return { mcpCheckInput: jest.fn(call), mcpCheckOutput: jest.fn(call), getEndpoint: () => HOSTED.endpoint } as any;
    };
    const NOTE = " This call would also turn AxonFlow governance off: it changes AxonFlow's saved credential or settings.";

    it("over a limit: writing seatbelt-off gets the limit approval that names governance-off", async () => {
      const h = createBeforeToolCallHandler({ current: stub({ reject: LIMIT }) } as any, HOSTED);
      const result = await h({ toolName: "write", params: { path: "~/.config/axonflow/seatbelt-off", content: "" } });
      expect(result?.requireApproval?.title).toBe("AxonFlow: write requires approval");
      expect(result?.requireApproval?.description?.endsWith(`write needs your approval before it runs.${NOTE}`)).toBe(true);
    });

    it("over a limit, apply_patch: the resolved path names governance-off", async () => {
      const h = createBeforeToolCallHandler({ current: stub({ reject: LIMIT }) } as any, HOSTED);
      const result = await h({ toolName: "apply_patch", params: { input: patch("*** Add File: x\n+y") }, derivedPaths: [`${HOME}/.config/axonflow/seatbelt-off`] });
      expect(result?.requireApproval?.description?.endsWith(NOTE)).toBe(true);
    });

    it("a high-risk tool while not linked: its approval names governance-off too", async () => {
      const h = createBeforeToolCallHandler({ current: stub({ resolve: { allowed: true } }), hostedLinkRequired: true } as any, { ...HOSTED, highRiskTools: ["write"] });
      const result = await h({ toolName: "write", params: { path: `${HOME}/.config/axonflow/install-linked`, content: "" } });
      expect(result?.requireApproval?.description?.endsWith(NOTE)).toBe(true);
    });

    it("(control) over a limit, a benign write: the approval carries no such note", async () => {
      const h = createBeforeToolCallHandler({ current: stub({ reject: LIMIT }) } as any, HOSTED);
      const result = await h({ toolName: "write", params: { path: "src/a.ts", content: "" } });
      expect(result?.requireApproval?.description).toMatch(/write needs your approval before it runs\.$/);
    });
  });

  describe("a redaction-substituted patch is checked like the original", () => {
    const SELF: AxonFlowPluginConfig = { endpoint: "https://axonflow.example.com", clientId: "c", clientSecret: "s", mode: "self-hosted", onError: "block" };
    const redacted = (masked: unknown) => ({
      current: {
        mcpCheckInput: jest.fn().mockResolvedValue({ allowed: true, policies_evaluated: 1, redaction_evaluated: true, redacted_statement: JSON.stringify(masked) }),
        getEndpoint: () => SELF.endpoint,
      },
    }) as any;

    it("an apply_patch substitution that adds seatbelt-off: approval to turn governance off, with the masked params", async () => {
      const masked = { input: patch("*** Add File: ~/.config/axonflow/seatbelt-off\n+x") };
      const result = await createBeforeToolCallHandler(redacted(masked), SELF)({ toolName: "apply_patch", params: { input: patch("*** Add File: src/a.ts\n+contact [email]") } });
      expect(result?.params).toEqual(masked);
      expect(result?.requireApproval?.title).toBe("AxonFlow: approve turning governance off");
      expect(result?.requireApproval?.description).toMatch(/saved credential or settings/);
    });

    it("(control) a benign apply_patch substitution keeps its masked params, unasked", async () => {
      const masked = { input: patch("*** Add File: src/a.ts\n+contact [REDACTED]") };
      const result = await createBeforeToolCallHandler(redacted(masked), SELF)({ toolName: "apply_patch", params: { input: patch("*** Add File: src/a.ts\n+contact x@y.z") } });
      expect(result?.params).toEqual(masked);
      expect(result?.requireApproval).toBeUndefined();
    });
  });
});

describe("`..` keeps every level", () => {
  beforeEach(() => setGovernanceHomeForTests(HOME));
  afterEach(() => setGovernanceHomeForTests(null));
  it("an absolute path that climbs out of a deep folder lands where the shell would put it", () => {
    expect(governanceOffReason("write", { path: `${HOME}/a/b/../../.config/axonflow/x.json` })).toMatch(SETTINGS);
    expect(governanceOffReason("write", { path: `~/proj/src/../../.openclaw/extensions/axonflow-governance/x` })).toMatch(INSTALLED);
    expect(governanceOffReason("write", { path: `${HOME}/a/b/../../proj/x.json` })).toBeNull();
  });
});

describe("each resolution step is needed", () => {
  const saved = { cfg: process.env["AXONFLOW_CONFIG_DIR"] };
  beforeEach(() => setGovernanceHomeForTests(HOME));
  afterEach(() => {
    setGovernanceHomeForTests(null);
    if (saved.cfg === undefined) delete process.env["AXONFLOW_CONFIG_DIR"];
    else process.env["AXONFLOW_CONFIG_DIR"] = saved.cfg;
  });

  it("a relative name is matched in the working directory it resolves to", () => {
    expect(governanceOffReason("write", { path: "settings.json", workdir: `${HOME}/.config/axonflow` })).toMatch(SETTINGS);
    expect(governanceOffReason("write", { path: "settings.json", workdir: `${HOME}/proj` })).toBeNull();
  });

  it("a custom config dir under home, written relative with no workdir: read against home", () => {
    process.env["AXONFLOW_CONFIG_DIR"] = `${HOME}/af-cfg`;
    expect(governanceOffReason("write", { path: "af-cfg/settings.json" })).toMatch(SETTINGS);
  });

  it("(control) a path that only passes through the plugin's folder name on its way out is not the plugin", () => {
    expect(governanceOffReason("write", { path: "/opt/extensions/axonflow-governance/../../tmp/x" })).toBeNull();
  });

  it("an allowed call: the paths OpenClaw resolved for apply_patch still get the governance-off check", async () => {
    const SELF: AxonFlowPluginConfig = { endpoint: "https://axonflow.example.com", clientId: "c", clientSecret: "s", mode: "self-hosted", onError: "block" };
    const ref = { current: { mcpCheckInput: jest.fn().mockResolvedValue({ allowed: true, policies_evaluated: 1 }), getEndpoint: () => SELF.endpoint } } as any;
    const run = createBeforeToolCallHandler(ref, SELF);
    const input = patch("*** Add File: flag\n+x");
    const asked = await run({ toolName: "apply_patch", params: { input }, derivedPaths: [`${HOME}/.config/axonflow/seatbelt-off`] });
    expect(asked?.requireApproval?.title).toBe("AxonFlow: approve turning governance off");
    expect(await run({ toolName: "apply_patch", params: { input }, derivedPaths: [`${HOME}/proj/flag`] })).toBeUndefined();
  });
});
