import { beforeEach, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import {
  connectionUri, databaseAddress, databaseForward, parseSettings, toggleForward, validDatabaseName,
} from "./database";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
const call = vi.mocked(invoke);
const target = "127.0.0.1:5432";
const active = { id: "local", forwardType: "local" as const, listenAddr: "127.0.0.1:50801", targetAddr: target, enabled: true };
beforeEach(() => { call.mockReset(); });

it("creates a local dynamic tunnel without reusing a public, remote or different target listener", async () => {
  const other = [
    { ...active, listenAddr: "0.0.0.0:5432" }, { ...active, forwardType: "remote" as const },
    { ...active, targetAddr: "127.0.0.1:3306" }, { ...active, enabled: false },
  ];
  expect(databaseForward(other, target)).toBeUndefined();
  call.mockResolvedValueOnce(other);
  await toggleForward("ssh", target);
  expect(call).toHaveBeenNthCalledWith(1, "list_ssh_port_forwards", { sessionId: "ssh" });
  expect(call).toHaveBeenNthCalledWith(2, "create_ssh_port_forward", {
    sessionId: "ssh", request: { forwardType: "local", listenAddr: "127.0.0.1:0", targetAddr: target },
  });
});

it("reuses an active MCP tunnel and keeps its owner visible when connecting from the database panel", async () => {
  const managed = { ...active, mcpManaged: true };
  expect(databaseForward([managed], target)).toEqual(managed);
  call.mockResolvedValueOnce([managed]);
  await toggleForward("ssh", target);
  expect(call).toHaveBeenCalledTimes(1);
  call.mockResolvedValueOnce([managed]);
  await toggleForward("ssh", target, managed.id);
  expect(call).toHaveBeenLastCalledWith("set_ssh_port_forward_enabled", { sessionId: "ssh", id: managed.id, enabled: false });
});

it("reuses a disabled dynamic rule, and closes only the previously observed active tunnel", async () => {
  const stopped = { ...active, enabled: false, listenAddr: "127.0.0.1:0" };
  expect(databaseForward([stopped, active], target)?.listenAddr).toBe(active.listenAddr);
  call.mockResolvedValueOnce([stopped]);
  await toggleForward("ssh", target);
  expect(call).toHaveBeenLastCalledWith("set_ssh_port_forward_enabled", { sessionId: "ssh", id: "local", enabled: true });
  call.mockResolvedValueOnce([active]);
  await toggleForward("ssh", target, active.id);
  expect(call).toHaveBeenLastCalledWith("set_ssh_port_forward_enabled", { sessionId: "ssh", id: "local", enabled: false });
  call.mockResolvedValueOnce([active]);
  await expect(toggleForward("ssh", target, "changed")).rejects.toThrow(/已变化/);
  expect(call).toHaveBeenCalledTimes(5);
});

it("formats database credentials for each network scope and engine", () => {
  expect(databaseAddress({ mode: "none" }, 6379)).toBe("app:6379");
  expect(databaseAddress({ mode: "all", port: 5432 }, 5432)).toBe(target);
  const ip = databaseAddress({ mode: "ip", ip: "::1", port: 3307 }, 3306);
  expect(connectionUri("mysql", ip, "a#b", "shop_db", "client")).toBe("mysql://client:a%23b@[::1]:3307/shop_db");
  expect(connectionUri("postgres", target, "secret")).toBe("postgresql://postgres:secret@127.0.0.1:5432/postgres");
  expect(connectionUri("redis", "app:6379", "/@")).toBe("redis://default:%2F%40@app:6379/0");
});

it("limits SQL identifiers and native settings to the supported operations", () => {
  expect(validDatabaseName("shop_db2")).toBe(true);
  for (const value of ["postgres", "sys", "mysql", "template1", "pg_internal", "a".repeat(23), "2", "shop;"]) {
    expect(validDatabaseName(value)).toBe(false);
  }
  expect(parseSettings("redis", "maxmemory 0mb\nsave 60 1\n")).toEqual([0, 60]);
  expect(parseSettings("mysql", "max_connections=151\r\ninnodb_buffer_pool_size=128M")).toEqual([151, 128]);
  expect(parseSettings("postgres", "max_connections = 100\nshared_buffers = 128MB")).toEqual([100, 128]);
  for (const text of ["maxmemory 1mb\nsave 0 1", "maxmemory 12mb\nsave 10 1\ninclude /tmp/other", "port 80"]) {
    expect(parseSettings("redis", text)).toBeUndefined();
  }
});
