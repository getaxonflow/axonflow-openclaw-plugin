/**
 * The limit notice names the Hosted plan from plan_display_name, says when
 * governance resumes from period_resets_at, and falls back to the earlier
 * wording when the server sends no plan name. Every printed server value is
 * validated first.
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import {
  handleEnvelope,
  HOSTED_LIMIT_DEGRADED_LINE,
  HOSTED_LIMIT_REACHED_LINE,
  LIMIT_REACHED_LINE,
  planLimitLine,
  safePlanName,
  safeTimestamp,
  safeUpgradeUrl,
  SAAS_PRICING_URL,
  type V1RateLimitEnvelope,
} from "../src/upgrade-prompt";
import { limitFacts } from "../src/agent-tools";

function run(envelope: V1RateLimitEnvelope, status = 429) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "axonflow-plan-name-test-"));
  const lines: string[] = [];
  const logger = { info: (m: string) => lines.push(m), error: (m: string) => lines.push(m) };
  try {
    handleEnvelope({ status, body: envelope, logger, cacheDir: dir, now: new Date("2099-06-15T12:00:00Z") });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return lines;
}

const base: V1RateLimitEnvelope = {
  error: "limit reached",
  limit_type: "daily_quota",
  tier: "Free",
  limit: 1000,
  remaining: 0,
  resets_at: "2099-06-16T00:00:00Z",
  upgrade: { tier: "HostedStarter", wording: "server words", compare_url: "https://evil.example/", buy_url: "https://evil.example/buy" },
};

describe("plan-named limit notice", () => {
  it("names the plan, the period reset and the upgrade URL", () => {
    const lines = run({
      ...base,
      limit_type: "daily_quota",
      plan: "hosted_team",
      plan_display_name: "Hosted Team",
      period_resets_at: "2099-07-01T00:00:00Z",
      upgrade_url: "https://getaxonflow.com/saas-pricing/",
    });
    expect(lines).toEqual([
      "[AxonFlow] Your Hosted Team plan reached its limit (daily governed-event limit, limit 1000). Governed tool calls pause until 2099-07-01T00:00:00Z or an upgrade: https://getaxonflow.com/saas-pricing/",
    ]);
  });

  it("keeps the earlier wording when plan_display_name is absent (older server)", () => {
    const lines = run(base);
    expect(lines).toEqual([
      `${LIMIT_REACHED_LINE} It resets at 2099-06-16T00:00:00Z.`,
      "[AxonFlow] Upgrade: https://getaxonflow.com/saas-pricing/ (Hosted Starter)",
    ]);
  });

  it("uses resets_at, not the billing period, for a per-minute limit", () => {
    const line = planLimitLine({
      ...base,
      limit_type: "per_minute",
      limit: 750,
      resets_at: "2099-06-15T12:01:00Z",
      plan_display_name: "Hosted Team",
      period_resets_at: "2099-07-01T00:00:00Z",
    });
    expect(line).toContain("(per-minute request limit, limit 750)");
    expect(line).toContain("until 2099-06-15T12:01:00Z or an upgrade");
    expect(line).not.toContain("2099-07-01");
  });

  it("never prints a hostile plan name, reset time or upgrade URL", () => {
    const lines = run({
      ...base,
      plan_display_name: "\u001b[2J\u001b[1;1HHosted\nTeam; rm -rf ~ <a href=x>",
      period_resets_at: "\u001b[31m2099-07-01T00:00:00Z",
      upgrade_url: "https://getaxonflow.com.evil.example/pay",
    });
    expect(lines).toHaveLength(1);
    const line = lines[0] ?? "";
    expect(line).toMatch(/^\[AxonFlow\] Your 2J11HHostedTeam rm rf a hrefx plan reached its limit/);
    expect(line).not.toMatch(/[\u0000-\u001f\u007f]/);
    expect(line).toContain("until the limit resets or an upgrade");
    expect(line.endsWith(SAAS_PRICING_URL)).toBe(true);
    expect(line).not.toContain("evil");
  });

  it("drops a plan name with nothing printable left and keeps the old wording", () => {
    expect(safePlanName("\u001b[;;]")).toBeNull();
    expect(safePlanName(42)).toBeNull();
    expect(safePlanName("  Hosted   Scale  ")).toBe("Hosted Scale");
    expect(safePlanName("x".repeat(80))).toHaveLength(40);
    const lines = run({ ...base, plan_display_name: "\u001b[;;]" });
    expect((lines[0] ?? "").startsWith(LIMIT_REACHED_LINE)).toBe(true);
  });

  it("allows only https getaxonflow.com upgrade URLs", () => {
    expect(safeUpgradeUrl("https://portal.getaxonflow.com/hosted/upgrade?plan=hosted_scale")).toBe(
      "https://portal.getaxonflow.com/hosted/upgrade?plan=hosted_scale",
    );
    for (const bad of ["http://getaxonflow.com/", "https://user@getaxonflow.com/", "javascript:alert(1)", "https://getaxonflow.com/\u001b[2J", undefined]) {
      expect(safeUpgradeUrl(bad)).toBe(SAAS_PRICING_URL);
    }
  });

  it("passes only validated plan facts to the agent tool result", () => {
    const facts = limitFacts({
      ...base,
      limit_type: "active_policies",
      plan_display_name: "Hosted Starter",
      period_resets_at: "not-a-time",
      upgrade_url: "https://evil.example/",
    });
    expect(facts["plan_display_name"]).toBe("Hosted Starter");
    expect(facts["period_resets_at"]).toBeUndefined();
    expect(facts["upgrade_url"]).toBe(SAAS_PRICING_URL);
    expect(String(facts["notice"])).toMatch(/^AxonFlow: Your Hosted Starter plan reached its limit \(active custom policy limit, limit 1000\)/);
    const old = limitFacts(base);
    expect(old["notice"]).toBeUndefined();
    expect(old["plan_display_name"]).toBeUndefined();
  });
});

describe("plan-named limit notice: R3 hardening", () => {
  const planned = {
    ...base,
    plan_display_name: "Hosted Team",
    upgrade_url: "https://getaxonflow.com/saas-pricing/",
  };

  it.each([
    ["a 1 MB value", "2027-01-01T" + ":".repeat(1024 * 1024) + "Z"],
    ["an empty time", "2027-01-01T:Z"],
    ["out-of-range fields", "9999-99-99T99:99:99Z"],
    ["hour 24", "2027-01-01T24:00:00Z"],
    ["offset out of range", "2027-01-01T00:00:00+99:00"],
    ["offset +99:99", "2027-01-01T00:00:00+99:99"],
    ["offset minutes 60", "2027-01-01T00:00:00+05:60"],
    ["February 29 in a common year", "2027-02-29T00:00:00Z"],
    ["February 31", "2028-02-31T00:00:00Z"],
    ["April 31", "2027-04-31T00:00:00Z"],
    ["February 29 in 2100 (not a leap year)", "2100-02-29T00:00:00Z"],
  ])("does not print %s as a reset time", (_name, value) => {
    expect(safeTimestamp(value)).toBeNull();
    const lines = run({ ...planned, period_resets_at: value, resets_at: value });
    expect(lines).toHaveLength(1);
    expect((lines[0] ?? "").length).toBeLessThan(400);
    expect(lines[0]).toContain("until the limit resets or an upgrade");
    const old = run({ ...base, resets_at: value });
    expect(old[0]).toBe(LIMIT_REACHED_LINE);
    const tool = limitFacts({ ...base, limit_type: "active_policies", resets_at: value });
    expect(tool["notice"]).toBeUndefined();
  });

  it("accepts a well-formed time with fraction and offset, and February 29 in a leap year", () => {
    expect(safeTimestamp("2027-01-31T23:59:59.123456789+05:30")).toBe("2027-01-31T23:59:59.123456789+05:30");
    expect(safeTimestamp("2028-02-29T00:00:00Z")).toBe("2028-02-29T00:00:00Z");
    expect(safeTimestamp("2000-02-29T00:00:00Z")).toBe("2000-02-29T00:00:00Z");
    expect(safeTimestamp("2027-12-31T23:59:59-23:59")).toBe("2027-12-31T23:59:59-23:59");
  });

  it("rejects an upgrade URL whose host label starts with a hyphen", () => {
    expect(safeUpgradeUrl("https://-x.getaxonflow.com/")).toBe(SAAS_PRICING_URL);
    expect(safeUpgradeUrl("https://a.-x.getaxonflow.com/")).toBe(SAAS_PRICING_URL);
    expect(safeUpgradeUrl("https://portal.getaxonflow.com/")).toBe("https://portal.getaxonflow.com/");
  });

  it("never prints a huge or unsafe limit", () => {
    for (const limit of [1e300, Number.MAX_SAFE_INTEGER + 2, -1, 1.5, Infinity]) {
      const line = planLimitLine({ ...planned, limit });
      expect(line).toContain("(daily governed-event limit)");
      expect(line).not.toContain("e+");
      expect(line).not.toContain("Infinity");
    }
  });
});

describe("plan-named limit notice: Hosted wording and sanitised tool details", () => {
  function runHosted(envelope: V1RateLimitEnvelope, hosted = true) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "axonflow-plan-name-hosted-"));
    const lines: string[] = [];
    try {
      handleEnvelope({
        status: 429, body: envelope, cacheDir: dir, hosted, now: new Date("2099-06-15T12:00:00Z"),
        logger: { info: (m: string) => lines.push(m), error: (m: string) => lines.push(m) },
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    return lines;
  }

  it("Hosted request limit: says AxonFlow is not governing calls and that tool calls need approval", () => {
    expect(runHosted({ ...base, plan_display_name: "Hosted Team", period_resets_at: "2099-07-01T00:00:00Z" })).toEqual([
      "[AxonFlow] Your Hosted Team plan reached its limit (daily governed-event limit, limit 1000). AxonFlow is not governing calls until 2099-07-01T00:00:00Z or an upgrade: https://getaxonflow.com/saas-pricing/. Tool calls need your approval and are logged locally.",
    ]);
  });

  it("Hosted per-minute limit: uses resets_at, never the billing period", () => {
    const [line] = runHosted({
      ...base, limit_type: "per_minute", limit: 750, resets_at: "2099-06-15T12:01:00Z",
      plan_display_name: "Hosted Team", period_resets_at: "2099-07-01T00:00:00Z",
    });
    expect(line).toContain("AxonFlow is not governing calls until 2099-06-15T12:01:00Z or an upgrade");
    expect(line).not.toContain("2099-07-01");
  });

  it("Hosted feature or count limit: names the plan and the link, never says governance stopped", () => {
    for (const limit_type of ["active_policies", "hitl_approvals_window", "feature_pro_only", "decision_list_size"] as const) {
      const [line] = runHosted({ ...base, limit_type, plan_display_name: "Hosted Starter" });
      expect(line).toMatch(/^\[AxonFlow\] Your Hosted Starter plan reached its limit \(.+\)\. Upgrade: https:\/\/getaxonflow\.com\/saas-pricing\/$/);
      expect(line).not.toMatch(/not governing|pause/);
    }
  });

  const runSelfHosted = (envelope: V1RateLimitEnvelope) => runHosted(envelope, false);

  it("Hosted request limit without plan_display_name: the degrade line, never Free-tier or a pause", () => {
    const lines = runHosted(base);
    expect(lines[0]).toBe(
      "[AxonFlow] A Hosted limit was reached on AxonFlow. AxonFlow is not governing calls until the limit resets; tool calls need your approval and are logged locally. It resets at 2099-06-16T00:00:00Z.",
    );
    expect(lines[0]).toBe(`${HOSTED_LIMIT_DEGRADED_LINE} It resets at 2099-06-16T00:00:00Z.`);
    for (const limit_type of ["per_minute"] as const) {
      const [line] = runHosted({ ...base, limit_type });
      expect(line?.startsWith(HOSTED_LIMIT_DEGRADED_LINE)).toBe(true);
    }
    for (const bad of ["", "   ", 42]) {
      expect(runHosted({ ...base, plan_display_name: bad as never })[0]?.startsWith(HOSTED_LIMIT_DEGRADED_LINE)).toBe(true);
    }
  });

  it("Hosted feature or count limit without plan_display_name: names the limit, never says governance stopped", () => {
    for (const limit_type of ["active_policies", "hitl_approvals_window", "feature_pro_only", "decision_list_size"] as const) {
      const [line] = runHosted({ ...base, limit_type });
      expect(line?.startsWith(HOSTED_LIMIT_REACHED_LINE)).toBe(true);
      expect(line).not.toMatch(/Free-tier|not governing|pause/);
    }
  });

  it("self-hosted without plan_display_name keeps the pause line", () => {
    expect(runSelfHosted(base)[0]).toBe(`${LIMIT_REACHED_LINE} It resets at 2099-06-16T00:00:00Z.`);
  });

  it("limitFacts copies only sanitised values into the tool details", () => {
    const hostile = "\u001b[2J" + "x".repeat(5000);
    const facts = limitFacts({
      error: hostile,
      limit_type: ("daily_quota\u001b[31m" + hostile) as V1RateLimitEnvelope["limit_type"],
      tier: "Free\u0007<script>",
      limit: 1e300,
      remaining: -3,
      window: "daily_utc\u001b[0m" + hostile,
      resets_at: "9999-99-99T99:99:99Z",
      period_resets_at: "2027-02-29T00:00:00Z",
      plan_display_name: "Hosted\u001b[1m Team",
      upgrade_url: "https://-x.getaxonflow.com/",
      upgrade: { tier: "HostedStarter", wording: hostile, compare_url: "https://evil.example/", buy_url: "https://evil.example/" },
    });
    const text = JSON.stringify(facts);
    expect(text).not.toMatch(/\\u001b|\\u0007|<script>|evil|e\+300/);
    expect(text.length).toBeLessThan(600);
    expect(facts["limit_type"]).toMatch(/^daily_quota[a-z_]{0,29}$/);
    expect(facts["tier"]).toBe("Freescript");
    expect(facts["limit"]).toBeUndefined();
    expect(facts["remaining"]).toBeUndefined();
    expect(facts["resets_at"]).toBeUndefined();
    expect(facts["period_resets_at"]).toBeUndefined();
    expect(facts["plan_display_name"]).toBe("Hosted1m Team");
    expect(facts["upgrade_url"]).toBe(SAAS_PRICING_URL);
    expect(Object.keys(facts).sort()).toEqual(
      ["limit_type", "notice", "plan_display_name", "pricing_url", "tier", "upgrade_url", "window"].sort(),
    );
  });
});
