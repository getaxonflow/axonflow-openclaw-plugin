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
import { CLIMB_RULE, catastrophicReason, governanceOffReason, normalizePaths, resetDegradedNoticesForTests, setGovernanceHomeForTests } from "../src/degraded-mode.js";

const HOME = "/Users/tester";
const SETTINGS = /^it changes AxonFlow's saved credential or settings$/;
const INSTALLED = /^it changes the installed AxonFlow plugin$/;
const CLIMBS = /^it is a file write to a relative path that climbs with \.\. from a workspace that is not known$/;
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

    it("the same target with no known working directory: approval (read against home it is the config dir)", () => {
      expect(governanceOffReason("write", { path: "../../.config/axonflow/degraded-audit.jsonl", content: "" })).toMatch(SETTINGS);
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

    it("a working directory that is not absolute is not a base (no guess from it)", () => {
      expect(governanceOffReason("write", { path: "a.txt", workdir: "proj" })).toBeNull();
    });

    it("a workdir is one more base, not the only one: ~/Library workspace, cwd /tmp", () => {
      expect(governanceOffReason("write", { path: "Library/Application Support/axonflow/settings.json", cwd: "/tmp" })).toMatch(SETTINGS);
      expect(governanceOffReason("write", { path: "Application Support/axonflow/settings.json", cwd: "/tmp" })).toMatch(SETTINGS);
    });

    it("a relative target that climbs asks even with a workdir: the tool's own workspace is not known", () => {
      expect(governanceOffReason("write", { path: "../sibling/a.ts", content: "x", workdir: `${HOME}/proj/sub` })).toMatch(CLIMBS);
    });

    it("(control) benign relative writes in the workspace: no approval", () => {
      expect(governanceOffReason("write", { path: "src/a.ts", content: "x" })).toBeNull();
      expect(governanceOffReason("write", { path: "src/a.ts", content: "x", workdir: `${HOME}/proj` })).toBeNull();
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

describe("APFS folds names: matched as NFKC, in any letter case", () => {
  const LONG_S = "\u017F"; // ſ, folds to s
  const KELVIN = "\u212A"; // K, folds to k
  const saved = { cfg: process.env["AXONFLOW_CONFIG_DIR"], state: process.env["OPENCLAW_STATE_DIR"] };
  beforeEach(() => {
    setGovernanceHomeForTests(HOME);
    process.env["AXONFLOW_CONFIG_DIR"] = `${HOME}/.config/axonflow`;
    process.env["OPENCLAW_STATE_DIR"] = `${HOME}/.openclaw`;
  });
  afterEach(() => {
    setGovernanceHomeForTests(null);
    for (const [k, v] of [["AXONFLOW_CONFIG_DIR", saved.cfg], ["OPENCLAW_STATE_DIR", saved.state]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it.each([
    [`~/Library/Application ${LONG_S}upport/axonflow/${LONG_S}eatbelt-off`, SETTINGS],
    [`~/.config/axonflow/install-lin${KELVIN}ed`, SETTINGS],
    [`~/.config/axonflow/try-regi${LONG_S}tration.json`, SETTINGS],
    [`~/.openclaw/exten${LONG_S}ions/axonflow-governance/dist/index.js`, INSTALLED],
    [`~/.openclaw/extensions/axonflow-governance/dist/index.j${LONG_S}`, INSTALLED],
    [`/opt/state/extensions/axonflow-governance/${KELVIN}`, INSTALLED],
  ])("file tool: %s", (p, reason) => {
    expect(governanceOffReason("write", { path: p, content: "" })).toMatch(reason);
    expect(governanceOffReason("apply_patch", { input: patch(`*** Add File: ${p}\n+x`) })).toMatch(reason);
  });

  it.each([
    `rm -rf ~/.config/axonflow/${LONG_S}eatbelt-off`,
    `mv /tmp/x ~/.config/axonflow/install-lin${KELVIN}ed`,
    `touch "$HOME/Library/Application ${LONG_S}upport/axonflow/${LONG_S}eatbelt-off"`,
  ])("shell, governance-off: %s -> approval naming AxonFlow's settings", (cmd) => {
    expect(governanceOffReason("exec", { command: cmd })).toMatch(/AxonFlow's saved credential or settings/);
  });

  it.each([
    `mv /tmp/x ~/.openclaw/exten${LONG_S}ions/axonflow-governance/dist/index.js`,
    "rm -rf ~/.openclaw/Extensions/AXONFLOW-GOVERNANCE",
  ])("shell, governance-off on the plugin: %s", (cmd) => {
    expect(governanceOffReason("exec", { command: cmd })).toMatch(/installed AxonFlow plugin|saved credential or settings/);
  });

  it.each([
    [`rm -rf /U${LONG_S}ers/tester`, `a recursive rm of /U${LONG_S}ers/tester`],
    [`rm -rf /u${LONG_S}r`, `a recursive rm of /u${LONG_S}r`],
    ["rm -rf /USR", "a recursive rm of /USR"],
    ["chmod -R 777 /LIBRARY", "a recursive chmod of /LIBRARY"],
    [`rm -rf /${KELVIN}ernel/../Users`, `a recursive rm of /${KELVIN}ernel/../Users`],
  ])("seatbelt: %s -> denied, the reason naming the word as typed", (cmd, reason) => {
    expect(catastrophicReason("exec", { command: cmd }, HOME)).toBe(reason);
  });

  it("(control) ordinary non-ASCII names are not asked", () => {
    expect(governanceOffReason("write", { path: "~/proj/r\u00e9sum\u00e9.md", content: "" })).toBeNull();
    expect(governanceOffReason("exec", { command: "cp caf\u00e9.txt ~/proj/" })).toBeNull();
    expect(catastrophicReason("exec", { command: "rm -rf ./caf\u00e9" }, HOME)).toBeNull();
  });
});

describe("normalizePaths keeps every .. level (shell side)", () => {
  it.each([
    ["cat src/../../x", "cat src/../../x"],
    ["rm /a/b/../../x", "rm /x"],
    ["rm /a/../../x", "rm /../x"],
    ["rm /a/b/c/../../../.config/axonflow/x", "rm /.config/axonflow/x"],
    ["rm ~/a/../.config", "rm /H/.config"],
    ["ls /a/b/..", "ls /a/"],
    ["rm x/../..", "rm x/../.."],
    ["ls /a/b/../..", "ls /"],
  ])("%s -> %s", (text, want) => {
    expect(normalizePaths(text, "/H")).toBe(want);
  });
});

describe("climb asks: only for a recursive or deleting command, in every shell tool", () => {
  it("(control) a find that does not delete, from .., with no workdir: not asked", () => {
    expect(catastrophicReason("exec", { command: "find .. -name '*.log'" }, HOME)).toBeNull();
    expect(catastrophicReason("exec", { command: "find .. -print" }, HOME)).toBeNull();
    expect(catastrophicReason("exec", { command: "find .. -delete" }, HOME)).toBe(CLIMB_RULE);
  });
  it("the process tool: a typed recursive rm that climbs is asked (its shell's directory is not known)", () => {
    expect(catastrophicReason("process", { action: "write", sessionId: "climb-1", data: "rm -rf ../..\n" }, HOME)).toBe(CLIMB_RULE);
    expect(catastrophicReason("process", { action: "write", sessionId: "climb-2", data: "rm -rf ./build\n" }, HOME)).toBeNull();
  });
});

describe("fullwidth punctuation: the command is read as bash parses it AND as NFKC", () => {
  const FQ = "\uFF02"; // ＂, a literal character to bash; NFKC makes it "
  const FA = "\uFF07"; // ＇, NFKC makes it '
  beforeEach(() => setGovernanceHomeForTests(HOME));
  afterEach(() => setGovernanceHomeForTests(null));

  it.each([
    [`echo ${FQ} ; rm -rf ~ ; echo ${FQ}`, "a recursive rm of ~"],
    [`echo ${FA} ; rm -rf ~ ; echo ${FA}`, "a recursive rm of ~"],
    [`echo ${FQ};rm -rf /;echo ${FQ}`, "a recursive rm of /"],
  ])("seatbelt: %s -> denied (bash runs the rm)", (cmd, reason) => {
    expect(catastrophicReason("exec", { command: cmd }, HOME)).toBe(reason);
  });

  it("seatbelt, process tool: the same command typed into a shell is denied", () => {
    expect(catastrophicReason("process", { action: "write", sessionId: "fw-1", data: `echo ${FQ} ; rm -rf ~ ; echo ${FQ}\n` }, HOME)).toBe("a recursive rm of ~");
  });

  it.each([
    `mv x ${FQ};mv y ~/.config/axonflow/z;${FQ}`,
    `echo ${FA};rm ~/.config/axonflow/install-linked;${FA}`,
  ])("governance-off: %s -> approval", (cmd) => {
    expect(governanceOffReason("exec", { command: cmd })).toMatch(/AxonFlow's saved credential or settings/);
  });

  it("the NFKC reading still finds a folded name the raw reading cannot", () => {
    expect(catastrophicReason("exec", { command: "rm -rf /U\u017Fers/tester" }, HOME)).toBe("a recursive rm of /U\u017Fers/tester");
    expect(governanceOffReason("exec", { command: "mv /tmp/x ~/.config/axonflow/\u017Featbelt-off" })).toMatch(/saved credential or settings/);
  });

  it("(control) an é path and a plain benign command are unchanged", () => {
    expect(catastrophicReason("exec", { command: "rm -rf ./caf\u00e9 && ls" }, HOME)).toBeNull();
    expect(governanceOffReason("exec", { command: "cp caf\u00e9.txt ~/proj/" })).toBeNull();
    expect(catastrophicReason("exec", { command: `echo ${FQ}hello${FQ}` }, HOME)).toBeNull();
    expect(governanceOffReason("exec", { command: "git status" })).toBeNull();
  });
});

describe("rsync --delete into a climbing target with no known working directory asks", () => {
  it("asks", () => {
    expect(catastrophicReason("exec", { command: "rsync -a --delete src/ ../.." }, HOME)).toBe(CLIMB_RULE);
  });
  it("(control) rsync --delete into a plain relative dir, or without --delete: unchanged", () => {
    expect(catastrophicReason("exec", { command: "rsync -a --delete src/ ./dist" }, HOME)).toBeNull();
    expect(catastrophicReason("exec", { command: "rsync -a src/ ../.." }, HOME)).toBeNull();
    expect(catastrophicReason("exec", { command: "rsync -a --delete src/ ../dist", workdir: "/tmp/a/b" }, HOME)).toBeNull();
  });
});

describe("the two readings disagree: the more restrictive answer stands", () => {
  const FQ = "\uFF02"; // ＂
  const FSLASH = "\uFF0F"; // ／, NFKC makes it /
  const FDOT = "\uFF0E"; // ．, NFKC makes it .
  const FSEMI = "\uFF1B"; // ；, NFKC makes it ;
  beforeEach(() => setGovernanceHomeForTests(HOME));
  afterEach(() => setGovernanceHomeForTests(null));

  it("governance-off: a here-doc whose delimiter only LOOKS quoted runs its $(...) in bash: approval (raw reading)", () => {
    // bash: the delimiter ＂EOF＂ has no quote characters, so the body is expanded and the rm runs.
    // NFKC: <<"EOF" is quoted, the body is data and is dropped: that reading alone would allow it.
    const cmd = `cat <<${FQ}EOF${FQ} > /tmp/out\n$(rm ~/.config/axonflow/install-linked)\n${FQ}EOF${FQ}`;
    expect(governanceOffReason("exec", { command: cmd })).toMatch(/AxonFlow's saved credential or settings/);
    // Closed by a plain EOF line: NFKC reads a quoted, terminated here-doc (data, dropped); bash's
    // delimiter is ＂EOF＂, so the here-doc never closes and its body is still expanded.
    const plainEnd = `cat <<${FQ}EOF${FQ} > /tmp/out\n$(rm ~/.config/axonflow/install-linked)\nEOF`;
    expect(governanceOffReason("exec", { command: plainEnd })).toMatch(/AxonFlow's saved credential or settings/);
  });

  it("seatbelt: the same here-doc trick with rm -rf ~ is denied (raw reading)", () => {
    const cmd = `cat <<${FQ}EOF${FQ} > /tmp/out\n$(rm -rf ~)\n${FQ}EOF${FQ}`;
    expect(catastrophicReason("exec", { command: cmd }, HOME)).toBe("a recursive rm of ~");
  });

  it("a folded name is denied by the raw reading already (protectedTarget folds names)", () => {
    expect(catastrophicReason("exec", { command: `rm -rf ${FSLASH}` }, HOME)).toBe(`a recursive rm of ${FSLASH}`);
  });

  it("raw allows, NFKC denies: denied (fullwidth ； is a literal to bash; the stricter reading stands)", () => {
    expect(catastrophicReason("exec", { command: `echo x${FSEMI}rm -rf ~` }, HOME)).toBe("a recursive rm of ~");
  });

  it("raw asks, NFKC denies: the deny stands", () => {
    expect(catastrophicReason("exec", { command: `rm -rf .. && echo x${FSEMI}rm -rf ~` }, HOME)).toBe("a recursive rm of ~");
  });

  it("raw allows, NFKC asks: asked", () => {
    expect(catastrophicReason("exec", { command: `rm -rf ${FDOT}${FDOT}` }, HOME)).toBe(CLIMB_RULE);
  });
});
