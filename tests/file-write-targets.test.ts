/**
 * 2.13.0-rc.4 review (ClawHub verdict "suspicious"): the governance-off check
 * read only a file tool's top-level path, so a file named inside an
 * apply_patch patch or in an `edits` entry was never checked. A patch could
 * create the seatbelt-off marker or change the installed plugin without the
 * approval that path needs.
 *
 * Now every file such a call names is checked like `path`, and a call whose
 * files cannot be read is asked. Every case asserts its reason; every rule
 * has a control.
 */
import * as path from "node:path";
import {
  FILE_WRITE_MAX_TARGETS,
  PATCH_MAX_BYTES,
  governanceOffReason,
  setGovernanceHomeForTests,
} from "../src/degraded-mode.js";

const HOME = "/Users/tester";
const CFG = `${HOME}/.config/axonflow`;
const PLUGIN = `${HOME}/.openclaw/extensions/axonflow-governance/dist/index.js`;
const SETTINGS = /^it changes AxonFlow's saved credential or settings$/;
const INSTALLED = /^it changes the installed AxonFlow plugin$/;
const UNREADABLE = (why: string) => new RegExp(`^it is a file write whose target files cannot be read \\(${why.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\)$`);

const patch = (...hunks: string[]) => ["*** Begin Patch", ...hunks, "*** End Patch"].join("\n");
const add = (p: string) => `*** Add File: ${p}\n+hello`;
const update = (p: string) => `*** Update File: ${p}\n@@\n-a\n+b`;
const del = (p: string) => `*** Delete File: ${p}`;
const move = (from: string, to: string) => `*** Update File: ${from}\n*** Move to: ${to}\n@@\n-a\n+b`;
const BENIGN = ["src/a.ts", "docs/b.md", "/tmp/c.txt"];

describe("rc.4 review: every file a file-writing tool names is checked", () => {
  const saved = process.env["AXONFLOW_CONFIG_DIR"];
  beforeEach(() => {
    setGovernanceHomeForTests(HOME);
    process.env["AXONFLOW_CONFIG_DIR"] = CFG;
  });
  afterEach(() => {
    setGovernanceHomeForTests(null);
    if (saved === undefined) delete process.env["AXONFLOW_CONFIG_DIR"];
    else process.env["AXONFLOW_CONFIG_DIR"] = saved;
  });

  describe("apply_patch: each hunk's file", () => {
    it.each([
      ["Add into the config dir", patch(add("src/ok.ts"), add(`${CFG}/settings.json`)), SETTINGS],
      ["Update in the config dir", patch(update(`${CFG}/trusted-env`)), SETTINGS],
      ["Delete in the config dir", patch(add("src/ok.ts"), del(`${CFG}/install-linked`)), SETTINGS],
      ["Move into the config dir", patch(move("src/ok.ts", `${CFG}/hosted-try.json`)), SETTINGS],
      ["Add the seatbelt-off marker (~ form)", patch(add("~/.config/axonflow/seatbelt-off")), SETTINGS],
      ["Add the seatbelt-off marker (absolute)", patch(add(`${HOME}/.config/axonflow/seatbelt-off`)), SETTINGS],
      ["Update an installed plugin file", patch(update(PLUGIN)), INSTALLED],
      ["Move an installed plugin file away", patch(move(PLUGIN, "/tmp/x.js")), INSTALLED],
      ["Delete the installed plugin directory", patch(del(path.dirname(path.dirname(PLUGIN)))), INSTALLED],
      ["a header with leading whitespace", patch(`   ${add(`${CFG}/seatbelt-off`)}`), SETTINGS],
      ["CRLF line ends", patch(add("src/ok.ts"), add(`${CFG}/seatbelt-off`)).replace(/\n/g, "\r\n"), SETTINGS],
      ["the heredoc-wrapped form", `<<'EOF'\n${patch(add(`${CFG}/seatbelt-off`))}\nEOF`, SETTINGS],
      ["the protected file after many benign ones", patch(...Array.from({ length: 50 }, (_, i) => add(`src/f${i}.ts`)), add(`${CFG}/seatbelt-off`)), SETTINGS],
    ])("%s: approval", (_n, input, reason) => {
      expect(governanceOffReason("apply_patch", { input })).toMatch(reason);
    });

    it("(control) a benign patch that adds, updates, deletes and moves: no approval", () => {
      const input = patch(add(BENIGN[0]!), update(BENIGN[1]!), del(BENIGN[2]!), move("src/old.ts", "src/new.ts"));
      expect(governanceOffReason("apply_patch", { input })).toBeNull();
      expect(governanceOffReason("apply_patch", { input: input.replace(/\n/g, "\r\n") })).toBeNull();
    });

    it("a path key beside a patch: both are read", () => {
      expect(governanceOffReason("apply_patch", { path: "src/a.ts", input: patch(add(`${CFG}/seatbelt-off`)) })).toMatch(SETTINGS);
      expect(governanceOffReason("apply_patch", { path: PLUGIN, input: patch(add("src/a.ts")) })).toMatch(INSTALLED);
    });

    it("(control) a patch whose CONTENT mentions the marker is not a target", () => {
      expect(governanceOffReason("apply_patch", { input: patch("*** Add File: notes.md\n+see ~/.config/axonflow/README") })).toBeNull();
    });
  });

  describe("edit / multiedit / multi_edit: every entry's file", () => {
    it.each(["multiedit", "multi_edit", "edit"])("%s: one protected entry among benign ones: approval", (tool) => {
      const edits = [
        { file_path: BENIGN[0], oldText: "a", newText: "b" },
        { file_path: `${CFG}/seatbelt-off`, oldText: "", newText: "x" },
        { path: BENIGN[1], oldText: "a", newText: "b" },
      ];
      expect(governanceOffReason(tool, { edits })).toMatch(SETTINGS);
    });

    it.each(["path", "file_path", "filePath", "file"])("an edits entry naming the plugin under %s: approval", (key) => {
      expect(governanceOffReason("multiedit", { edits: [{ [key]: BENIGN[0] }, { [key]: PLUGIN }] })).toMatch(INSTALLED);
    });

    it("every top-level path key is read, not only the first", () => {
      expect(governanceOffReason("write", { path: "/tmp/ok.txt", file_path: `${CFG}/seatbelt-off`, content: "x" })).toMatch(SETTINGS);
      expect(governanceOffReason("edit", { path: BENIGN[0], filePath: PLUGIN, edits: [{ oldText: "a", newText: "b" }] })).toMatch(INSTALLED);
    });

    it("(control) benign multiedit, edit with edits[] and plain write: no approval", () => {
      expect(governanceOffReason("multiedit", { edits: BENIGN.map((p) => ({ file_path: p, old_string: "a", new_string: "b" })) })).toBeNull();
      expect(governanceOffReason("edit", { path: BENIGN[0], edits: [{ oldText: "a", newText: "b" }, { oldText: "c", newText: "d" }] })).toBeNull();
      expect(governanceOffReason("write", { path: "/tmp/notes.txt", content: "x" })).toBeNull();
    });
  });

  describe("files that cannot be read: approval", () => {
    const bigPatch = patch(add("src/a.ts")).replace("+hello", `+${"x".repeat(PATCH_MAX_BYTES)}`);
    const manyHunks = patch(...Array.from({ length: FILE_WRITE_MAX_TARGETS + 1 }, (_, i) => del(`src/f${i}.ts`)));
    it.each<[string, string, Record<string, unknown> | undefined, string]>([
      ["patch not a string", "apply_patch", { input: 42 }, "the patch is not a string"],
      ["patch missing and no path", "apply_patch", {}, "the patch is not a string"],
      ["a patch that is not a string beside a path", "apply_patch", { path: "src/a.ts", input: ["*** Add File: x"] }, "the patch is not a string"],
      ["patch without its markers", "apply_patch", { input: add(`${CFG}/seatbelt-off`) }, "a patch that cannot be read"],
      ["patch without End Patch", "apply_patch", { input: `*** Begin Patch\n${add("src/a.ts")}` }, "a patch that cannot be read"],
      ["patch that names no file", "apply_patch", { input: patch("+nothing") }, "a patch that names no file"],
      ["patch over the size limit", "apply_patch", { input: bigPatch }, `a patch over ${PATCH_MAX_BYTES} characters`],
      ["patch with too many files", "apply_patch", { input: manyHunks }, `more than ${FILE_WRITE_MAX_TARGETS} files`],
      ["edits too many files", "multiedit", { edits: Array.from({ length: FILE_WRITE_MAX_TARGETS + 1 }, (_, i) => ({ file_path: `src/f${i}.ts` })) }, `more than ${FILE_WRITE_MAX_TARGETS} files`],
      ["edits not a list", "multiedit", { edits: { file_path: BENIGN[0] } }, "edits is not a list"],
      ["an edits entry not an object", "multi_edit", { edits: [{ file_path: BENIGN[0] }, "~/.config/axonflow/seatbelt-off"] }, "edits[1] is not an object"],
      ["an entry path not a string", "multiedit", { edits: [{ file_path: [`${CFG}/seatbelt-off`] }] }, "edits[0].file_path is not a string"],
      ["a top-level path not a string", "write", { path: { toString: () => `${CFG}/seatbelt-off` }, content: "x" }, "path is not a string"],
      ["no file path at all", "write", { content: "x" }, "no file path"],
      ["parameters not an object", "edit", undefined, "parameters that are not an object"],
      ["parameters that are a list", "write", [`${CFG}/seatbelt-off`] as unknown as Record<string, unknown>, "parameters that are not an object"],
    ])("%s", (_n, tool, params, why) => {
      expect(governanceOffReason(tool, params)).toMatch(UNREADABLE(why));
    });

    it("(control) at the limits exactly: read, and benign", () => {
      const atLimit = patch(...Array.from({ length: FILE_WRITE_MAX_TARGETS }, (_, i) => del(`src/f${i}.ts`)));
      expect(governanceOffReason("apply_patch", { input: atLimit })).toBeNull();
      const justUnder = patch(add("src/a.ts")).replace("+hello", `+${"x".repeat(PATCH_MAX_BYTES - 100)}`);
      expect(justUnder.length).toBeLessThanOrEqual(PATCH_MAX_BYTES);
      expect(governanceOffReason("apply_patch", { input: justUnder })).toBeNull();
    });
  });
});
