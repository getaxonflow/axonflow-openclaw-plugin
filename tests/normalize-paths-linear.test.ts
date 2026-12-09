/**
 * Before rc.5: normalizePaths rewrote the whole text in a loop, one `seg/..`
 * per pass, so 64 KB of `~/x/../y` words took about 4 s per call and the
 * governance-off check (several calls) about 19 s: past the 6-second budget
 * a check promises. It now resolves each word once, with a stack. Same
 * answers (a 1,000,000-input differential against the old loop found none);
 * linear time.
 */
import { governanceOffReason, normalizePaths, setGovernanceHomeForTests } from "../src/degraded-mode.js";

const pad = (n: number, unit: string) => unit.repeat(Math.ceil(n / unit.length)).slice(0, n);

describe("normalizePaths is linear", () => {
  it("64 KB of climbing path words: well under a second", () => {
    const text = "ls " + pad(65000, "~/x/../y ");
    const t0 = Date.now();
    const out = normalizePaths(text, "/H");
    expect(Date.now() - t0).toBeLessThan(500);
    expect(out.startsWith("ls /H/y /H/y ")).toBe(true);
  });

  it("deep nesting (a/a/a/.../../../..) is linear too", () => {
    const depth = 8000;
    const text = "/" + "a/".repeat(depth) + "../".repeat(depth) + "z";
    const t0 = Date.now();
    expect(normalizePaths(text, "/H")).toBe("/z");
    expect(Date.now() - t0).toBeLessThan(500);
  });

  it("the governance-off check on that 64 KB command answers inside the 6-second budget", () => {
    setGovernanceHomeForTests("/Users/tester");
    try {
      const t0 = Date.now();
      governanceOffReason("exec", { command: "ls " + pad(65000, "~/x/../y ") + "＂" });
      expect(Date.now() - t0).toBeLessThan(6000);
    } finally {
      setGovernanceHomeForTests(null);
    }
  });

  it.each([
    ["/a/. x", "/a/. x"],
    ["/a/.", "/a/"],
    ["/a/b/.. x", "/a/ x"],
    ["src/../../x", "src/../../x"],
    ["/a/../../x", "/../x"],
    ["x=/a/b/../c '/d/../e'", "x=/a/c '/e'"],
    ["//a//./b", "/a/b"],
  ])("same answer as before: %j -> %j", (text, want) => {
    expect(normalizePaths(text, "/H")).toBe(want);
  });
});
