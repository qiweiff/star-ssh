import { expect, it, vi } from "vitest";
import type { ConnectionPayload, DockerSystemDf } from "../../types";
const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
import { requestDockerStorage } from "./dockerStorage";
const connection = {
  host: "test",
  port: 22,
  username: "user",
} as ConnectionPayload;

it("shares a slow disk scan across remounted views and allows a fresh refresh", async () => {
  let finish!: (value: DockerSystemDf) => void;
  invoke.mockImplementationOnce(
    () =>
      new Promise<DockerSystemDf>((resolve) => {
        finish = resolve;
      }),
  );
  const first = requestDockerStorage(connection);
  expect(requestDockerStorage({ ...connection })).toBe(first);
  expect(invoke).toHaveBeenCalledTimes(1);
  finish({} as DockerSystemDf);
  await first;
  invoke.mockResolvedValueOnce({});
  await requestDockerStorage(connection);
  expect(invoke).toHaveBeenCalledTimes(2);
});

it("releases a failed scan so a manual retry can succeed", async () => {
  invoke.mockRejectedValueOnce(new Error("disk scan timed out"));
  await expect(requestDockerStorage(connection)).rejects.toThrow("timed out");
  invoke.mockResolvedValueOnce({ images: { total: 3 } });
  expect(await requestDockerStorage(connection)).toEqual({
    images: { total: 3 },
  });
});
