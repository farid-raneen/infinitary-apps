import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ANDROID_PARTS, type AndroidPartRow } from "../scripts/android-test-plan.ts";
import { PHONE_PARTS } from "../scripts/phone-test-plan.ts";

// INF-10381 part 12 ends INF-10335’s phase-only exceptions: a new iPhone part needs its Android check.

type LedgerRow = { part: string; iphoneTest: string; android: string };
type IphonePart = { name: string; test?: string; suite?: string };
const iphoneParts: readonly IphonePart[] = PHONE_PARTS;
const androidParts: readonly AndroidPartRow[] = ANDROID_PARTS;

function ledger(text: string): LedgerRow[] {
  const section = text.split("## The parity ledger")[1]?.split(/\n## /)[0] ?? "";
  return Array.from(
    section.matchAll(/^\| `([^`]+)` \| `([^`]+)`[^|]*\| ([^|]+?) \|$/gm),
    ([, part, iphoneTest, android]) => {
      if (!part || !iphoneTest || !android) throw new Error("Unreadable Android parity ledger row");
      return { part, iphoneTest, android };
    },
  );
}

function parityGaps(
  rows: readonly LedgerRow[],
  iphone: readonly IphonePart[],
  android: readonly AndroidPartRow[],
): string[] {
  const gaps: string[] = [];
  for (const part of iphone) {
    const journey = android.find((each) => each.iphone === part.name);
    const row = rows.filter((each) => each.part === part.name);
    if (row.length > 1) gaps.push(`${part.name} has ${row.length} ledger rows`);
    if (!journey) gaps.push(`${part.name} has no Android check`);
    if (row[0] && row[0].iphoneTest !== (part.test ?? part.suite?.split("/")[0]))
      gaps.push(`${part.name}'s row names ${row[0].iphoneTest}`);
    if (journey && row[0] && row[0].android !== `\`${journey.test.split(".").at(-1)}\``)
      gaps.push(`${part.name}'s row says ${row[0].android}, not its journey ${journey.name}`);
  }
  for (const row of rows) {
    if (!iphone.some((part) => part.name === row.part))
      gaps.push(`the ledger names ${row.part}, no iPhone part`);
    if (!android.some((each) => each.iphone === row.part))
      gaps.push(`${row.part}'s row names ${row.android}, which no Android part checks`);
  }
  for (const each of android)
    if (each.iphone && !iphone.some((part) => part.name === each.iphone))
      gaps.push(`${each.name} names ${each.iphone}, no iPhone part`);
  return gaps;
}

const rows = ledger(readFileSync("docs/android.md", "utf8"));

describe("the Android app's parity with the iPhone's check", () => {
  it("maps every iPhone part to an Android check with no pending rows", () => {
    expect(parityGaps(rows, iphoneParts, androidParts)).toEqual([]);
    expect(rows).toEqual([]);
  });

  it("names a part the iPhone gains without an Android check", () => {
    for (const part of iphoneParts) {
      const waiting = androidParts.filter((each) => each.iphone !== part.name);
      expect(parityGaps(rows, iphoneParts, waiting)).toEqual([`${part.name} has no Android check`]);
    }
  });

  it("refuses a phase-only entry whether or not its part already has a check", () => {
    for (const part of iphoneParts) {
      const iphoneTest = part.test ?? part.suite?.split("/")[0];
      const journey = androidParts.find((each) => each.iphone === part.name);
      if (!iphoneTest || !journey) throw new Error(`No test mapping for ${part.name}`);
      const waiting = androidParts.filter((each) => each.iphone !== part.name);
      for (const phase of ["Phase 1", "Phase 2", "Phase 3"]) {
        const pending = [{ part: part.name, iphoneTest, android: phase }];
        expect(parityGaps(pending, iphoneParts, waiting)).toEqual([
          `${part.name} has no Android check`,
          `${part.name}'s row names ${phase}, which no Android part checks`,
        ]);
        expect(parityGaps(pending, iphoneParts, androidParts)).toEqual([
          `${part.name}'s row says ${phase}, not its journey ${journey.name}`,
        ]);
      }
      const test = journey.test.split(".").at(-1);
      const named = [{ part: part.name, iphoneTest, android: `\`${test}\`` }];
      expect(parityGaps(named, iphoneParts, androidParts)).toEqual([]);
      expect(parityGaps(named, iphoneParts, waiting)).toEqual([
        `${part.name} has no Android check`,
        `${part.name}'s row names \`${test}\`, which no Android part checks`,
      ]);
    }
  });
});
