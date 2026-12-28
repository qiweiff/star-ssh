import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { hookDriver } from "../test/hookDriver";
import type { ConnectionPayload } from "../types";
import { InstallProgress, useAppInstaller, type InstallChannel } from "./InstallProgress";

const invoke = vi.hoisted(() => vi.fn());
const connection = { host: "demo.test" } as ConnectionPayload;
const request = { app: "catalog", id: "xray", revision: 4, arch: "amd64", version: "1.0.0", expected: "@stopped" } as const;

vi.mock("react", async (original) => {
  const { react } = (await import("../test/hookDriver")).hookDriver;
  return { ...await original<typeof import("react")>(), useState: react.useState, useRef: react.useRef };
});
vi.mock("@tauri-apps/api/core", () => ({
  invoke,
  Channel: class {
    constructor(public onmessage: InstallChannel["onmessage"]) {}
  },
}));

afterEach(() => hookDriver.reset());

it("distinguishes unknown sizes from a measured zero and clears percentages between stages", () => {
  const render = (step: Parameters<typeof InstallProgress>[0]["step"]) =>
    renderToStaticMarkup(<InstallProgress step={step} version="1.2.3" />);
  expect(render({ stage: "downloading", percent: null })).not.toContain("aria-valuenow");
  expect(render({ stage: "uploading", percent: 0 })).toContain('aria-valuenow="0"');
  const upload = render({ stage: "uploading", percent: 63 });
  expect(upload).toContain("正在上传到服务器");
  expect(upload).toContain("63%");
  expect(render({ stage: "installing" })).not.toContain("aria-valuenow");
  expect(render({ stage: "custom", label: "正在打包验签文件", percent: 36 })).toContain("正在打包验签文件");
});

it("clears failed transfers and ignores late messages after a retry", async () => {
  const render = () => hookDriver.render(useAppInstaller);
  let previous: InstallChannel;
  invoke.mockImplementationOnce(async (_, { progress: channel }) => {
    previous = channel;
    channel.onmessage({ stage: "downloading", percent: 57 });
    expect(render().progress?.percent).toBe(57);
    throw new Error("interrupted");
  });
  const refresh = vi.fn(async () => {
    expect(render().progress?.stage).toBe("refreshing");
  });
  await expect(render().install(connection, request, refresh)).rejects.toThrow("interrupted");
  expect(refresh).toHaveBeenCalledOnce();
  expect(render().progress).toBeUndefined();

  invoke.mockImplementationOnce(async (_, { progress: channel }) => {
    expect(render().progress?.stage).toBe("preparing");
    await expect(render().install(connection, request)).rejects.toThrow("正在安装");
    channel.onmessage({ stage: "verifying" });
    previous.onmessage({ stage: "downloading", percent: 99 });
    expect(render().progress).toEqual({ stage: "verifying" });
  });
  await render().install(connection, request);
  expect(invoke).toHaveBeenCalledWith("app_store_install", { connection, request, progress: expect.anything() });
  expect(render().progress).toBeUndefined();
});
