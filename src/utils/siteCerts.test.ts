import { describe, expect, it } from "vitest";
import {
  applyCertIssueProgress,
  CLOUDFLARE_DNS_CA,
  createPublicCertIssueSteps,
  publicCertAcmeCA,
  sanitizeCertIssueError,
  sanitizeWebsiteName,
} from "./siteCerts";

describe("sanitizeWebsiteName", () => {
  it("matches the helper website record name normalization", () => {
    expect(sanitizeWebsiteName(" demo site ")).toBe("demo_site");
    expect(sanitizeWebsiteName(".example.com.")).toBe("example.com");
  });

  it("uses the helper default for an empty normalized name", () => {
    expect(sanitizeWebsiteName("...")).toBe("default");
  });
});

describe("sanitizeCertIssueError", () => {
  it("keeps the ACME failure and drops progress JSON", () => {
    expect(
      sanitizeCertIssueError(
        'starssh-progress:{"detail":"远端 helper 已开始执行 issue-public","step":"lock","title":"启动申请进程"} starssh-progress:{"detail":"正在创建订单","step":"create-order","title":"创建证书订单"}\ncreate ACME order: timeout',
      ),
    ).toBe("create ACME order: timeout");
  });
});

describe("publicCertAcmeCA", () => {
  it("keeps Let's Encrypt and ZeroSSL as no-credential CAs", () => {
    expect(publicCertAcmeCA("letsencrypt")).toMatchObject({
      needsEab: false,
      needsEmail: false,
    });
    expect(publicCertAcmeCA("zerossl")).toMatchObject({
      id: "zerossl",
      needsEab: false,
      needsEmail: false,
    });
  });

  it("does not advertise automatic CA switching", () => {
    expect(publicCertAcmeCA("letsencrypt").extra).toContain("不会改用其他颁发机构");
    expect(publicCertAcmeCA("letsencrypt").extra).not.toContain("自动");
  });
});

describe("applyCertIssueProgress", () => {
  it("tracks DNS verification and deploys after registering the renewal task", () => {
    const steps = createPublicCertIssueSteps(CLOUDFLARE_DNS_CA);
    const ids = steps.map((item) => item.step);
    expect(ids).toContain("wait-dns");
    expect(ids).not.toContain("prepare-nginx");
    expect(ids.indexOf("auto-renew")).toBeLessThan(ids.indexOf("save"));
  });

  it("marks the current ACME step running and previous steps done", () => {
    const started = applyCertIssueProgress(
      createPublicCertIssueSteps(),
      { step: "starting", title: "开始申请" },
    );
    const next = applyCertIssueProgress(started, {
      step: "verify-public",
      title: "公网验证预检",
      detail: "正在从公网访问 example.org",
    });

    expect(next.find((item) => item.step === "starting")?.status).toBe("done");
    expect(next.find((item) => item.step === "prepare-nginx")?.status).toBe("done");
    expect(next.find((item) => item.step === "verify-public")).toMatchObject({
      status: "running",
      detail: "正在从公网访问 example.org",
    });
    expect(next.find((item) => item.step === "wait-auth")?.status).toBe("pending");
  });

  it("records a failed step without completing later ones", () => {
    const running = applyCertIssueProgress(createPublicCertIssueSteps(), {
      step: "verify-public",
      title: "公网验证预检",
    });
    const failed = applyCertIssueProgress(
      running,
      { step: "verify-public", title: "公网验证预检", detail: "公网 80 无法访问" },
      "error",
    );

    expect(failed.find((item) => item.step === "verify-public")?.status).toBe("error");
    expect(failed.find((item) => item.step === "submit-challenge")?.status).toBe("pending");
  });
});
