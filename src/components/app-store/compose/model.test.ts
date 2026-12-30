import { expect, it } from "vitest";
import type { SiteCertsWebsiteRecord } from "../../../types";
import { composeCard, publicOrigin, retainedVolume, websitesForTarget, type ComposeStatus } from "./model";
import { bindingFromDraft, draftBinding, endpoint, externalBinding, proxyTarget, sameBinding } from "./binding";

const base: ComposeStatus = {
  state: "missing", installed: false, retained: false, dir: "", volume: "",
  engine: { state: "running", version: "29", compose: "5", platform: "Debian", arch: "amd64" },
};

it("routes missing dependencies to Docker before offering a Compose installation", () => {
  const engine = { ...base.engine, compose: "" };
  expect(composeCard({ ...base, engine: { ...engine, state: "missing", action: "install" } }).button).toBe("安装 Docker");
  expect(composeCard({ ...base, engine: { ...engine, state: "stopped", action: "start" } }).button).toBe("启动 Docker");
  expect(composeCard({ ...base, engine: { ...engine, action: "compose" } }).button).toBe("补装 Compose");
  expect(composeCard({ ...base, engine: { ...engine, blocked: "unknown" } }).button).toBe("检查 Docker");
  expect(composeCard(base).button).toBe("安装");
  expect(composeCard({ ...base, retained: true }).button).toBe("重新安装");
  expect(composeCard({ ...base, installed: true, state: "healthy" })).toMatchObject({ button: "管理", label: "运行中" });
});

it("only offers deletion for a retained volume on a ready Docker host", () => {
  const saved = { ...base, retained: true, volume: "starssh-compose-demo_data", instance: "a".repeat(32) };
  expect(retainedVolume(saved)).toEqual({ type: "deleteVolume", instance: saved.instance, volume: saved.volume });
  for (const change of [
    { retained: false }, { instance: "" }, { volume: "" }, { installed: true }, { state: "stopped" },
    { blocked: "root required" }, { engine: { ...base.engine, state: "stopped" } },
  ] as const) {
    expect(retainedVolume({ ...saved, ...change })).toBeUndefined();
  }
  const missing = { ...saved, state: "volumeMissing" } as const;
  expect(composeCard(missing)).toMatchObject({ label: "数据卷缺失", button: "清理记录" });
  expect(retainedVolume(missing)?.type).toBe("clearVolumeRecord");
});

it("accepts remote HTTPS root addresses and keeps custom ports", () => {
  expect(publicOrigin(" SYNC.example.com:8443/ ")).toBe("https://sync.example.com:8443");
  expect(publicOrigin("https://localhost.example.com:443")).toBe("https://localhost.example.com");
  expect(publicOrigin("https://[2001:db8::1]:8443")).toBe("https://[2001:db8::1]:8443");
  for (const input of ["", "http://sync.example.com", "https://user@host", "hostname?token", "hostname/path", "hostname#test",
    "localhost", "localhost.", "sync.localhost", "127.1", "127.0.0.1:14403", "0.0.0.0", "[::]", "[::1]:14403",
    "[::ffff:127.0.0.1]", "[::ffff:0.0.0.0]", "x.example.com:0", "x.example.com:65536", "*.example.com"]) {
    expect(publicOrigin(input), input).toBeUndefined();
  }
});

it("matches only enabled HTTPS sites targeting this exact binding", () => {
  const proxy = { type: "proxy", enabled: true, target: "127.0.0.1:14403", domains: ["sync.example.com"],
    backendMode: "direct", backendProtocol: "http", httpsEnabled: true, httpsPort: 8443 } as SiteCertsWebsiteRecord;
  expect(websitesForTarget([proxy], "127.0.0.1:14403")).toEqual(["https://sync.example.com:8443"]);
  expect(websitesForTarget([proxy], "127.0.0.1:15555")).toEqual([]);
  expect(websitesForTarget([proxy], "10.0.0.1:14403")).toEqual([]);
  expect(websitesForTarget([{ ...proxy, target: "10.0.0.1:14403" }], "10.0.0.1:14403")).toEqual(["https://sync.example.com:8443"]);
  for (const changes of [{ enabled: false }, { httpsEnabled: false }, { domains: ["localhost"] },
    { target: "other:14403" }, { backendProtocol: "https" }, { backendMode: "upstream" }, { type: "static" }]) {
    expect(websitesForTarget([{ ...proxy, ...changes } as SiteCertsWebsiteRecord], "127.0.0.1:14403")).toEqual([]);
  }
});

it("keeps host options local to the deployment and drops hidden fields", () => {
  const draft = draftBinding(8800);
  expect(bindingFromDraft(draft)).toEqual({ mode: "local", port: 8800 });
  const all = bindingFromDraft({ ...draft, mode: "all", ip: "10.0.0.5" })!;
  expect(all).toEqual({ mode: "all", port: 8800 });
  expect(endpoint(all)).toBe("0.0.0.0:8800");
  expect(proxyTarget(all)).toBe("127.0.0.1:8800");
  expect(externalBinding(all)).toBe(true);
  const none = bindingFromDraft({ ...draft, mode: "none", ip: "10.0.0.5" })!;
  expect(none).toEqual({ mode: "none" });
  expect(proxyTarget(none)).toBeUndefined();
  expect(sameBinding(none, all)).toBe(false);
  const custom = { mode: "ip" as const, port: 9900, ip: "2001:db8::5" };
  expect(bindingFromDraft(draftBinding(8800, custom))).toEqual(custom);
  expect(proxyTarget(custom)).toBe("[2001:db8::5]:9900");
  expect(proxyTarget({ ...custom, ip: "10.1.0.3" })).toBe("10.1.0.3:9900");
  expect(externalBinding({ ...custom, ip: "::1" })).toBe(false);
  for (const ip of ["", "localhost", "127.1", "0.0.0.0", "::", "01.0.0.1", "10.0.0.256", "224.0.0.1",
    "10.0.0.1:44", "192.168.1.5/24", "[::1]", "ff00::1", "::ffff:10.0.0.1", "fe80::1%eth0"]) {
    expect(bindingFromDraft({ ...custom, ip }), ip).toBeUndefined();
  }
  for (const port of [null, 0, 1.2, 65536]) expect(bindingFromDraft({ ...draft, port })).toBeUndefined();
});
