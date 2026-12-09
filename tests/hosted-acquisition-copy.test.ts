import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const repoRoot = process.cwd();
const readRepoFile = (relativePath: string): string =>
  readFileSync(resolve(repoRoot, relativePath), "utf8");

const staleClosedEnrollmentClaims = [
  /paid enrollment and checkout are (?:not yet open|currently closed)/i,
  /when enrollment opens/i,
  /once paid enrollment opens/i,
  /checkout is currently closed/i,
];

const staleLegacyOfferClaims = [
  /\$9\.99(?:\s+USD)?[^\n]{0,80}\bone[- ]time\b/i,
  /\$9\.99(?:\s+USD)?[^\n]{0,80}\b90[- ]day\s+license\b/i,
  /\$9\.99(?:\s+USD)?[^\n]{0,80}\bno auto[- ]renewal\b/i,
];

const staleAcquisitionClaims = [
  ...staleClosedEnrollmentClaims,
  ...staleLegacyOfferClaims,
];

/** The Hosted plans and their monthly prices in USD, as a table row each. */
const HOSTED_PLANS: Array<[string, string]> = [
  ["Free", "$0"],
  ["Hosted Starter", "$9.99"],
  ["Hosted Team", "$99.99"],
  ["Hosted Scale", "$499.99"],
];

/** The plan table's rows: plan name to the price cell, under a USD-per-month header. */
const planTable = (copy: string): Map<string, string> => {
  const rows = new Map<string, string>();
  const lines = copy.split("\n");
  const head = lines.findIndex((l) => /^\|\s*Plan\s*\|\s*Price \(USD per month\)\s*\|/.test(l));
  if (head === -1) return rows;
  for (const line of lines.slice(head + 2)) {
    if (!line.startsWith("|")) break;
    const cells = line.split("|").map((c) => c.trim());
    rows.set(cells[1] ?? "", cells[2] ?? "");
  }
  return rows;
};

const expectNoStaleAcquisitionClaims = (copy: string): void => {
  for (const staleClaim of staleAcquisitionClaims) {
    expect(copy).not.toMatch(staleClaim);
  }
};

describe("Hosted Starter acquisition copy", () => {
  const readme = readRepoFile("README.md");
  const skill = readRepoFile("clawhub/2.7.0/SKILL.md");
  const publishRunbook = readRepoFile("clawhub/PUBLISH-2.7.0.md");

  it.each([
    ["plugin README", readme],
    ["ClawHub skill", skill],
  ])("keeps %s on the live verified purchase and link journey", (_name, copy) => {
    expect(copy).toContain("https://getaxonflow.com/saas-pricing/");
    expect([...planTable(copy)]).toEqual(HOSTED_PLANS);
    expect(copy).toMatch(/verify your email/i);
    expect(copy).toMatch(/secure Checkout/i);
    expect(copy).toMatch(/axonflow-openclaw-link\.mjs/);
  });

  it.each([
    ["plugin README", readme],
    ["ClawHub skill", skill],
  ])("does not regress %s to a stale acquisition offer", (_name, copy) => {
    expectNoStaleAcquisitionClaims(copy);
  });

  it("reads a plan table only under its USD-per-month header", () => {
    const table = "| Plan | Price (USD per month) | Events |\n|---|---|---|\n| Free | $0 | 1 |\n| Hosted Starter | $9.99 | 2 |\n\nafter";
    expect([...planTable(table)]).toEqual([["Free", "$0"], ["Hosted Starter", "$9.99"]]);
    expect(planTable(table.replace("Price (USD per month)", "Price")).size).toBe(0);
    expect([...planTable(table.replace("$9.99", "$19.99"))]).not.toEqual(HOSTED_PLANS.slice(0, 2));
  });

  it("rejects the obsolete one-time 90-day offer", () => {
    const plantedLegacyOffer =
      "$9.99 one-time, 90-day license, no auto-renewal.";

    for (const staleClaim of staleLegacyOfferClaims) {
      expect(plantedLegacyOffer).toMatch(staleClaim);
    }
    expect(() => expectNoStaleAcquisitionClaims(plantedLegacyOffer)).toThrow();
  });

  it("pins the manually published skill to the reviewed runtime floor", () => {
    expect(skill).toContain(
      "openclaw plugins install @axonflow/openclaw@2.13.0",
    );
    expect(skill).toContain(
      "Requires OpenClaw 2026.6.6+ and `@axonflow/openclaw` 2.13.0+.",
    );
  });

  it("admits the skill as a candidate and withdraws a non-clean version", () => {
    expect(publishRunbook).toContain("--tags candidate");
    expect(publishRunbook).not.toContain("--tags latest");
    expect(publishRunbook).toContain(
      "clawhub delete @axonflow/governance-policies",
    );
    const versions = [...publishRunbook.matchAll(/--version (\S+)/g)].map((m) => m[1]);
    expect(versions.length).toBeGreaterThan(3);
    expect(new Set(versions)).toEqual(new Set(["2.7.0"]));
    expect(publishRunbook).toContain(`- SHA-256: \`${createHash("sha256").update(skill).digest("hex")}\``);
    expect(publishRunbook).toContain(
      "! clawhub inspect @axonflow/governance-policies --tag candidate --json",
    );
    expect(publishRunbook).toContain(
      "clawhub hide @axonflow/governance-policies",
    );
    expect(publishRunbook).not.toMatch(/has no\s+hide, delete, or withdraw/i);
  });
});
