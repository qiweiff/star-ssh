import { describe, expect, it } from "vitest";
import { localizeMessage, selectLanguage } from "../i18n";
import {
  localUploadJobs,
  markTransferCancelled,
  runQueuedFileTransfers,
  type QueuedTransferJob,
} from "./fileTransferQueue";

function job(name: string): QueuedTransferJob {
  return {
    direction: "upload",
    name,
    kind: "file",
    sourcePath: `/local/${name}`,
    targetPath: `/remote/${name}`,
  };
}

describe("runQueuedFileTransfers", () => {
  it("keeps the original failure available for later language changes", async () => {
    let error = "";
    selectLanguage("ru");
    try {
      await runQueuedFileTransfers({
        jobs: [job("example.txt")],
        createTasks: () => ["example"],
        updateTask: (_, patch) => { if (patch.error) error = patch.error; },
        runJob: async () => { throw new Error("example.txt 不是普通文件"); },
      });
      expect(error).toBe("example.txt 不是普通文件");
      selectLanguage("en");
      expect(localizeMessage(error)).toContain("not a regular file");
    } finally {
      selectLanguage("system");
    }
  });

  it("creates every job as queued before the first upload starts", async () => {
    const statuses: string[][] = [];
    const started: string[] = [];
    const created: string[] = [];

    await runQueuedFileTransfers({
      jobs: [job("a.txt"), job("b.txt"), job("c.txt")],
      createTasks: (tasks) => {
        created.push(...tasks.map((task) => `${task.name}:${task.status}`));
        return tasks.map((task) => task.name ?? "");
      },
      updateTask: (id, patch) => {
        statuses.push([id, String(patch.status)]);
      },
      runJob: async (item) => {
        started.push(item.name);
      },
    });

    expect(created).toEqual(["a.txt:queued", "b.txt:queued", "c.txt:queued"]);
    expect(started).toEqual(["a.txt", "b.txt", "c.txt"]);
    expect(statuses.filter((item) => item[1] === "running").map((item) => item[0])).toEqual([
      "a.txt",
      "b.txt",
      "c.txt",
    ]);
  });

  it("leaves later jobs queued until the current upload finishes", async () => {
    const visible: string[] = [];
    let releaseFirst: (() => void) | undefined;
    const firstStarted = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const running = runQueuedFileTransfers({
      jobs: [job("a.txt"), job("b.txt")],
      createTasks: (tasks) => tasks.map((task) => task.name),
      updateTask: (id, patch) => {
        if (patch.status) {
          visible.push(`${id}:${patch.status}`);
        }
      },
      runJob: async (item) => {
        if (item.name === "a.txt") {
          await firstStarted;
        }
      },
    });

    await Promise.resolve();
    expect(visible).toEqual(["a.txt:running"]);

    releaseFirst?.();
    await running;
    expect(visible).toEqual(["a.txt:running", "a.txt:completed", "b.txt:running", "b.txt:completed"]);
  });

  it("skips a queued task that was cancelled from the task tab", async () => {
    const started: string[] = [];

    const result = await runQueuedFileTransfers({
      jobs: [job("a.txt"), job("b.txt"), job("c.txt")],
      createTasks: (tasks) => tasks.map((task) => task.name),
      updateTask: () => {},
      runJob: async (item) => {
        started.push(item.name);
        if (item.name === "a.txt") markTransferCancelled("b.txt");
      },
    });

    expect(started).toEqual(["a.txt", "c.txt"]);
    expect(result).toEqual({ completed: 2, failed: false, cancelled: true });
  });

  it("cancels remaining queued jobs when the current upload is cancelled", async () => {
    const statuses: Record<string, string> = {};

    const result = await runQueuedFileTransfers({
      jobs: [job("a.txt"), job("b.txt"), job("c.txt")],
      createTasks: (tasks) => tasks.map((task) => task.name),
      updateTask: (id, patch) => {
        if (patch.status) {
          statuses[id] = patch.status;
        }
      },
      runJob: async (item) => {
        if (item.name === "a.txt") {
          throw new Error("Transfer cancelled");
        }
      },
    });

    expect(result).toEqual({ completed: 0, failed: false, cancelled: true });
    expect(statuses).toEqual({
      "a.txt": "cancelled",
      "b.txt": "cancelled",
      "c.txt": "cancelled",
    });
  });
});

describe("localUploadJobs", () => {
  it("keeps nested folder paths when expanding a dropped directory", () => {
    const jobs = localUploadJobs(
      [
        {
          path: "C:\\photos\\vacation\\a.jpg",
          relativePath: "photos/vacation/a.jpg",
          name: "a.jpg",
          size: 12,
        },
      ],
      "/home/user",
      () => {},
    );

    expect(jobs[0]).toMatchObject({
      name: "a.jpg",
      kind: "file",
      sourcePath: "C:\\photos\\vacation\\a.jpg",
      targetPath: "/home/user/photos/vacation/a.jpg",
      totalBytes: 12,
    });
  });
});
