import { expect, test } from "vitest";
import { fingerprintStatus, needsReview, reviewableHosts, reviewHint, type FingerprintRecord } from "./connectionFingerprints";

const pending: FingerprintRecord = {
  id: "app", name: "App", endpoint: "[app.example.com]:22", local: null, fingerprint: "key",
  eligible: true, unverified: false, unverifiedAlias: false, conflict: false, synced: true,
};

test("connection status distinguishes missing, imported, mismatched, conflicting and trusted fingerprints", () => {
  const trusted = { ...pending, local: "key", eligible: false };
  const imported = { ...trusted, unverified: true };
  const missing = { ...pending, eligible: false, synced: false, fingerprint: null };
  const mismatch = { ...trusted, conflict: true, local: "previous" };
  const conflict = { ...pending, eligible: false, conflict: true };
  const rows = [missing, pending, trusted, imported, mismatch, conflict];
  expect(rows.map(fingerprintStatus)).toEqual(["未记录", "待核对", "已信任", "待核对", "不一致", "有冲突"]);
  expect(rows.filter(needsReview)).toEqual([pending, imported, mismatch, conflict]);
  expect(reviewHint(imported, true)).toContain("导入");
  expect(reviewHint(mismatch, true)).toContain("不一致");
  expect(reviewHint({ ...pending, eligible: false }, false)).toContain("登录");
  expect(reviewHint({ ...pending, eligible: false }, true)).toContain("等待同步");
});

test("batch review excludes ineligible records and deduplicates host and port, not the host alone", () => {
  const other = { ...pending, id: "alt", endpoint: "[app.example.com]:2222" };
  const unverified = { ...pending, id: "import", endpoint: "[import.example.com]:22", eligible: false, unverified: true };
  const result = reviewableHosts([pending, other, unverified, { ...pending, id: "alias" }]);
  expect(result.map((row) => row.endpoint)).toEqual([pending.endpoint, other.endpoint]);
});
