import { expect, it } from "vitest";
import { packageLabel, newerVersion, requiresStop, serviceIds, serviceLabel, type PackageStatus } from "./store";

const stopped: PackageStatus = {
  version: "26.9.30", state: "stopped", services: { xray: { state: "stopped", configured: false, boot: false } }, arch: "arm64",
  external: false, dir: "/srv/example/star-ssh-apps/xray",
};

it("distinguishes pending, running, external and retained configurations", () => {
  expect(packageLabel(stopped)).toBe("待配置");
  expect(packageLabel({ ...stopped, state: "running" })).toBe("运行中");
  expect(packageLabel({ ...stopped, version: "", services: { xray: { ...stopped.services.xray, configured: true } } })).toBe("已保留配置");
  expect(packageLabel({ ...stopped, external: true })).toBe("外部安装");
});

it("compares release numbers numerically and never suggests a downgrade", () => {
  expect(newerVersion("26.12.22", "26.9.30")).toBe(true);
  expect(newerVersion("26.12.22", "26.12.22")).toBe(false);
  expect(newerVersion("26.12.22", "27.1.1")).toBe(false);
  expect(newerVersion("26.12.22", "")).toBe(false);
});

it("takes service membership and upgrade policy from the packaged manifest", () => {
  expect(serviceIds("frp")).toEqual(["frps", "frpc"]);
  expect(serviceIds("xray")).toEqual(["xray"]);
  expect(serviceIds("tool-example")).toEqual([]);
  expect(requiresStop("frp")).toBe(true);
  expect(requiresStop("xray")).toBe(false);
  expect(requiresStop("tool-example")).toBe(false);
  const client = { configured: false, boot: false, state: "stopped" as const };
  const services = { frpc: client, frps: { ...client, configured: true } };
  expect(packageLabel({ ...stopped, services })).toBe("已停止");
  expect(serviceLabel(client)).toBe("待配置");
});
