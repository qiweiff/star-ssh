import { invoke } from "@tauri-apps/api/core";
import { downloadDir } from "@tauri-apps/api/path";
import { open, save } from "@tauri-apps/plugin-dialog";
import type { ConnectionPayload, FileTransferTask, FileTransferTaskDraft, RemoteFileEntry } from "../types";
import {
  isTransferCancelError,
  localUploadJobs,
  planLocalUploads,
  runQueuedFileTransfers,
  type QueuedTransferJob,
} from "./fileTransferQueue";
import { joinLocalPath } from "./localFiles";
import { parentRemotePath } from "./remoteFiles";

type Options = {
  connection?: ConnectionPayload;
  createTasks: (tasks: FileTransferTaskDraft[]) => string[];
  updateTask: (id: string, patch: Partial<FileTransferTask>) => void;
  message: {
    success: (text: string) => unknown;
    info: (text: string) => unknown;
    error: (text: string) => unknown;
  };
  afterUpload?: (directory: string) => Promise<void>;
  afterDownload?: () => Promise<void>;
  retryDownloads?: boolean;
};

export function fileTransferActions({
  connection,
  createTasks,
  updateTask,
  message,
  afterUpload,
  afterDownload,
  retryDownloads = true,
}: Options) {
  async function run(jobs: QueuedTransferJob[]) {
    if (!connection || !jobs.length) return 0;
    const result = await runQueuedFileTransfers({
      jobs,
      createTasks,
      updateTask,
      runJob: (job, taskId) => {
        const uploading = job.direction === "upload";
        return invoke(uploading ? "file_upload" : "file_download", {
          request: {
            connection,
            taskId,
            localPath: uploading ? job.sourcePath : job.targetPath,
            remotePath: uploading ? job.targetPath : job.sourcePath,
          },
        });
      },
    });
    const action = jobs[0].direction === "upload" ? "上传" : "下载";
    if (result.failed) message.error(`${action}失败`);
    else if (result.cancelled) message.info(`${action}已取消`);
    else message.success(result.completed > 1 ? `已${action} ${result.completed} 项` : `${action}完成`);
    return result.completed;
  }

  async function upload(paths: string[], targetDir: string) {
    if (!connection || !paths.length) return;
    try {
      const entries = await planLocalUploads(paths);
      if (!entries.length) {
        message.info("没有可上传的文件");
        return;
      }
      const jobs = localUploadJobs(
        entries,
        targetDir,
        (entry, path) => void upload([entry.path], parentRemotePath(path)),
      );
      if (await run(jobs)) await afterUpload?.(targetDir);
    } catch (error) {
      if (isTransferCancelError(error)) message.info("上传已取消");
      else message.error(String(error));
    }
  }

  type Download = { file: RemoteFileEntry; targetPath: string };
  async function download(entries: Download[]) {
    try {
      const jobs = entries.map(({ file, targetPath }) => ({
        direction: "download" as const,
        name: file.name,
        kind: file.kind,
        sourcePath: file.path,
        targetPath,
        retry: retryDownloads ? () => void download([{ file, targetPath }]) : undefined,
      }));
      if (await run(jobs)) await afterDownload?.();
    } catch (error) {
      if (isTransferCancelError(error)) message.info("下载已取消");
      else message.error(String(error));
    }
  }

  function downloadToDirectory(files: RemoteFileEntry[], directory: string) {
    return download(files.map((file) => ({ file, targetPath: joinLocalPath(directory, file.name) })));
  }

  async function chooseDownload(files: RemoteFileEntry[]) {
    if (!connection || !files.length) return;
    const [file] = files;
    if (files.length === 1 && file.kind !== "directory") {
      const targetPath = await save({ defaultPath: file.name, title: "保存文件" });
      if (targetPath) await download([{ file, targetPath }]);
      return;
    }
    const directory = await open({ directory: true, multiple: false, title: "选择保存位置" });
    if (directory) await downloadToDirectory(files, directory);
  }

  async function quickDownload(file: RemoteFileEntry) {
    if (connection) await downloadToDirectory([file], await downloadDir());
  }

  return { upload, downloadToDirectory, chooseDownload, quickDownload };
}
