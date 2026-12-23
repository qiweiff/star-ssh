import { describe, expect, it } from "vitest";
import { mainlineVersion, newer, pinnedVersion, updatedSources, verifiedHash, verifyNotice } from "./nginx-update.mjs";

const url = "https://nginx.org/download/nginx-";
const hash = "7".repeat(64);
const original = "nginx " + "a".repeat(64) + " " + url + "1.31.9.tar.gz";
const rest = "\nnjs " + "b".repeat(64) + " https://example.test/njs.tar.gz\n";
const signed = '<a href="/download/nginx-1.31.11.tar.gz">nginx</a><a href="/download/nginx-1.31.11.tar.gz.asc">pgp</a>';
const page = "<h4>Mainline version</h4></center><table>" + signed + "</table>" +
  "<h4>Stable version</h4><table>" + signed.replaceAll("1.31.11", "1.30.9") + "</table>";

describe("Nginx daily source update", () => {
  it("takes a signed mainline source and ignores stable and Windows downloads", () => {
    expect(mainlineVersion(page.replace(signed, signed + signed.replaceAll("tar.gz", "zip")))).toBe("1.31.11");
    for (const invalid of [page.replace("Mainline version", "Legacy"), page.replace(".asc", ".txt"),
      page.replace(signed, signed + signed), page.replace('href="/download', 'href="https://example.test/download')]) {
      expect(() => mainlineVersion(invalid)).toThrow();
    }
  });

  it("compares version components numerically and never downgrades or repins", () => {
    expect(newer("1.31.11", "1.31.9")).toBe(true);
    expect(newer("1.33.0", "1.31.11")).toBe(true);
    for (const version of ["1.31.9", "1.31.8", "1.30.11"]) {
      expect(newer(version, "1.31.9")).toBe(false);
      expect(() => updatedSources(original, version, hash)).toThrow();
    }
  });

  it("only changes the pinned source, keeping all modules byte-identical", () => {
    const next = updatedSources(original + rest, "1.31.11", hash);
    expect(next).toBe("nginx " + hash + " " + url + "1.31.11.tar.gz" + rest);
    expect(pinnedVersion(next)).toBe("1.31.11");
    for (const invalid of [original + "\n" + original, original.replace("nginx.org", "example.test"), rest]) {
      expect(() => updatedSources(invalid, "1.31.11", hash)).toThrow();
    }
  });

  it("stops for a changed or missing upstream Nginx notice", () => {
    const notices = "Licenses\n\nnginx\n=====\n\nTerms\nLine 2\n\nnjs\n===\nOther";
    expect(() => verifyNotice("Terms\r\nLine 2\r\n", notices)).not.toThrow();
    for (const license of ["", "Terms", "Terms\nLine 3", "Other"]) {
      expect(() => verifyNotice(license, notices)).toThrow("license");
    }
    expect(() => verifyNotice("Terms", "missing")).toThrow("license");
  });

  it("rejects malformed job outputs before any download or write", () => {
    for (const invalid of ["1.31.11-beta", "../1.31.11", "1.31.11\nx", "01.31.11"]) {
      expect(() => updatedSources(original, invalid, hash)).toThrow();
      expect(() => verifiedHash(invalid, () => { throw new Error("unexpected network"); })).toThrow("Invalid version");
    }
    expect(() => updatedSources(original, "1.31.11", hash + "\n")).toThrow();
    expect(() => updatedSources(original, "1.31.11", "g".repeat(64))).toThrow();
  });
});
