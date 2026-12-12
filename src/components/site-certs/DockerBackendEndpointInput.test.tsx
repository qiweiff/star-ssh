import { isValidElement } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { hookDriver } from "../../test/hookDriver";
import type { ConnectionPayload } from "../../types";
import { DockerBackendEndpointInput } from "./DockerBackendEndpointInput";

const ipc = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("react", async (original) => ({ ...await original<typeof import("react")>(), ...(await import("../../test/hookDriver")).hookDriver.react }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: ipc.invoke }));
vi.mock("antd", () => ({ Select: "port-select", Typography: { Text: "status" } }));
vi.mock("./BackendEndpointInput", () => ({ BackendEndpointInput: "backend-input" }));

afterEach(() => {
  hookDriver.reset();
  ipc.invoke.mockReset();
  vi.useRealTimers();
});

it("looks up ports for a bare container name and keeps a typed port editable", async () => {
  vi.useFakeTimers();
  const connection: ConnectionPayload = {
    host: "example.test", port: 22, username: "root", authType: "password", password: "",
    privateKey: "", autoLoadFileManager: false, installStarSshHelper: true, enableX11Forwarding: false, x11Display: "",
  };
  ipc.invoke.mockResolvedValue([{ port: 8080, listening: true }]);
  const onChange = vi.fn();
  const render = (value: string) => hookDriver.render(() => DockerBackendEndpointInput({ connection, dockerNetwork: "app", onChange, value }));
  render("orders-api");
  await vi.advanceTimersByTimeAsync(350);
  expect(ipc.invoke).toHaveBeenCalledExactlyOnceWith("site_certs_website_docker_ports", {
    request: { connection, container: "orders-api", dockerNetwork: "app" },
  });
  const picker = render("orders-api").props.children[1];
  if (!isValidElement<{ onSelect(port: number): void }>(picker)) throw new Error("Missing port picker");
  picker.props.onSelect(8080);
  expect(onChange).toHaveBeenLastCalledWith("orders-api:8080");

  const [input, suggestions] = render("orders-api:8080").props.children;
  if (!isValidElement<{ probeDisabled: boolean; onChange(event: { target: { value: string } }): void }>(input)) throw new Error("Missing backend input");
  expect(suggestions).toBeFalsy();
  expect(input.props.probeDisabled).toBe(false);
  input.props.onChange({ target: { value: "orders-api:9090" } });
  expect(onChange).toHaveBeenLastCalledWith("orders-api:9090");
  render("orders-api:9090");
  await vi.advanceTimersByTimeAsync(350);
  expect(ipc.invoke).toHaveBeenCalledTimes(1);
});
