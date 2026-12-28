import { expect, it } from "vitest";
import { serviceLabel, newerVersion, type ServiceStatus } from "./store";

const stopped: ServiceStatus = {
  version: "26.9.30", state: "stopped", configured: false, arch: "arm64",
  boot: false, external: false, dir: "/srv/example/star-ssh-apps/xray",
};

it("distinguishes pending, running, external and retained configurations", () => {
  expect(serviceLabel(stopped)).toBe("待配置");
  expect(serviceLabel({ ...stopped, state: "running" })).toBe("运行中");
  expect(serviceLabel({ ...stopped, version: "", configured: true })).toBe("已保留配置");
  expect(serviceLabel({ ...stopped, external: true })).toBe("外部安装");
});

it("compares release numbers numerically and never suggests a downgrade", () => {
  expect(newerVersion("26.12.22", "26.9.30")).toBe(true);
  expect(newerVersion("26.12.22", "26.12.22")).toBe(false);
  expect(newerVersion("26.12.22", "27.1.1")).toBe(false);
  expect(newerVersion("26.12.22", "")).toBe(false);
});
