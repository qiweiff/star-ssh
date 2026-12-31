import { isValidElement, type ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { hookDriver } from "../test/hookDriver";
import type { ConnectionPayload } from "../types";
import { useRemoteDataDirPrompt } from "./RemoteDataDirBanner";

vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  ...(await import("../test/hookDriver")).hookDriver.react,
}));
vi.mock("antd", () => ({ Button: "button", Tooltip: "span" }));
vi.mock("../components/RemotePathInput", () => ({ RemotePathInput: "input" }));

afterEach(() => hookDriver.reset());

function findAction(node: ReactNode, label: string): (() => void) | undefined {
  if (Array.isArray(node)) {
    for (const child of node) {
      const click = findAction(child, label);
      if (click) return click;
    }
  }
  if (!isValidElement<{ children: ReactNode; onClick?: () => void }>(node)) return;
  return node.props.children === label ? node.props.onClick : findAction(node.props.children, label);
}

it("defers only the current setup and restores the previous prompt when editing is cancelled", () => {
  const setup = {
    connection: { host: "server.test" } as ConnectionPayload,
    serverName: "web-01",
    info: { configured: false, path: "", suggestedPath: "/srv/data", pointerPath: "/srv/pointer" },
    onConfigured: vi.fn(),
  };
  const render = (props?: typeof setup) => hookDriver.render(() => useRemoteDataDirPrompt(props));
  expect(render()).toEqual({});
  findAction(render(setup).banner, "设置目录")!();
  render(setup).banner!.props.onCancel();
  findAction(render(setup).banner, "稍后")!();
  const deferred = render({ ...setup });
  expect(deferred.banner).toBeUndefined();
  findAction(deferred.action, "设置数据目录")!();
  const editing = render(setup);
  expect(editing.action).toBeUndefined();
  expect(editing.banner!.props.info).toBe(setup.info);
  editing.banner!.props.onCancel();
  expect(render(setup).action).toBeDefined();
  expect(setup.onConfigured).not.toHaveBeenCalled();
  expect(render()).toEqual({});
  const fresh = render({ ...setup, info: { ...setup.info } });
  expect(findAction(fresh.banner, "设置目录")).toBeDefined();
  expect(fresh.action).toBeUndefined();
});
