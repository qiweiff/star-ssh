import { useEffect, useRef, useState, type ReactNode } from "react";
import { Button, Tooltip } from "antd";
import { Minimize2, PanelLeftOpen } from "lucide-react";
import { FileTransferDock } from "./FileTransferDock";
import {
  RemoteFileManager,
  type RemoteFileManagerSnapshot,
} from "./RemoteFileManager";
import { LocalFileExchangePanel } from "./LocalFileExchangePanel";
import type {
  ConnectionPayload,
  FileTransferTask,
  FileTransferTaskDraft,
  RemoteFileEntry,
  RemoteFileList,
} from "../types";

type FileWorkspaceTabsProps = {
  connected: boolean;
  connection?: ConnectionPayload;
  connectionNotice?: ReactNode;
  openPathRequest?: { id: number; path: string };
  onOpenPathRequestHandled?: (id: number) => void;
  fileManagerSnapshot?: RemoteFileManagerSnapshot;
  onFileManagerSnapshotChange?: (snapshot: RemoteFileManagerSnapshot) => void;
  persistConnectionPath?: boolean;
  expanded: boolean;
  onExpandedChange: (expanded: boolean) => void;
  onCreateTransferTasks: (tasks: FileTransferTaskDraft[]) => string[];
  onUpdateTransferTask: (id: string, patch: Partial<FileTransferTask>) => void;
  transferTasks: FileTransferTask[];
  onClearFinishedTransferTasks: () => void;
  onRemoveTransferTask: (id: string) => void;
  onCancelTransferTask: (id: string) => void;
  onOpenTerminal: (path: string) => void;
  onOpenFile: (file: RemoteFileEntry, directory?: RemoteFileList) => void;
};

export function FileWorkspaceTabs({
  connected,
  connection,
  connectionNotice,
  openPathRequest,
  onOpenPathRequestHandled,
  fileManagerSnapshot,
  onFileManagerSnapshotChange,
  persistConnectionPath,
  expanded,
  onExpandedChange,
  onCreateTransferTasks,
  onUpdateTransferTask,
  transferTasks,
  onClearFinishedTransferTasks,
  onRemoveTransferTask,
  onCancelTransferTask,
  onOpenTerminal,
  onOpenFile,
}: FileWorkspaceTabsProps) {
  const lastOpenPathRequestIdRef = useRef<number | null>(null);
  const [transferDockOpen, setTransferDockOpen] = useState(false);
  const [transferDockCollapsed, setTransferDockCollapsed] = useState(false);
  const knownTransferTaskIdsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    const knownIds = knownTransferTaskIdsRef.current;
    if (transferTasks.length === 0) {
      knownIds.clear();
      return;
    }
    const hasNewTask = transferTasks.some((task) => !knownIds.has(task.id));
    transferTasks.forEach((task) => knownIds.add(task.id));
    if (hasNewTask) {
      setTransferDockOpen(true);
      setTransferDockCollapsed(false);
    }
  }, [transferTasks]);

  useEffect(() => {
    if (!openPathRequest) {
      return;
    }
    if (lastOpenPathRequestIdRef.current === openPathRequest.id) {
      return;
    }
    lastOpenPathRequestIdRef.current = openPathRequest.id;
    onExpandedChange(false);
  }, [openPathRequest, onExpandedChange]);

  const exchangeAction = (
    <Tooltip title={expanded ? "收起文件交换" : "展开文件交换"}>
      <Button
        className="file-workspace-expand"
        size="small"
        type={expanded ? "primary" : "default"}
        icon={
          expanded ? <Minimize2 size={15} /> : <PanelLeftOpen size={15} />
        }
        aria-label={expanded ? "收起文件交换" : "展开文件交换"}
        onClick={() => onExpandedChange(!expanded)}
      />
    </Tooltip>
  );

  return (
    <div className="file-workspace-file-view">
      <div
        className={`file-workspace-file-mode${expanded ? " is-hidden" : " is-visible"}`}
        aria-hidden={expanded}
      >
        <RemoteFileManager
          connected={connected}
          connection={connection}
          connectionNotice={connectionNotice}
          autoLoad={connection?.autoLoadFileManager ?? false}
          openPathRequest={openPathRequest}
          onOpenPathRequestHandled={onOpenPathRequestHandled}
          stateSnapshot={fileManagerSnapshot}
          onStateSnapshotChange={onFileManagerSnapshotChange}
          persistConnectionPath={persistConnectionPath}
          onOpenTerminal={onOpenTerminal}
          onOpenFile={onOpenFile}
          onCreateTransferTasks={onCreateTransferTasks}
          onUpdateTransferTask={onUpdateTransferTask}
          extraToolbarActions={exchangeAction}
        />
      </div>
      <div
        className={`file-workspace-exchange-mode${expanded ? " is-visible" : " is-hidden"}`}
        aria-hidden={!expanded}
      >
        {expanded ? (
          <LocalFileExchangePanel
            connected={connected}
            connection={connection}
            connectionNotice={connectionNotice}
            onOpenTerminal={onOpenTerminal}
            onOpenFile={onOpenFile}
            onCreateTransferTasks={onCreateTransferTasks}
            onUpdateTransferTask={onUpdateTransferTask}
            toolbarAction={exchangeAction}
          />
        ) : null}
      </div>
      <FileTransferDock
        tasks={transferTasks}
        open={transferDockOpen}
        collapsed={transferDockCollapsed}
        onOpen={() => {
          setTransferDockOpen(true);
          setTransferDockCollapsed(false);
        }}
        onClose={() => setTransferDockOpen(false)}
        onCollapsedChange={setTransferDockCollapsed}
        onClearFinished={onClearFinishedTransferTasks}
        onRemoveTask={onRemoveTransferTask}
        onCancelTask={onCancelTransferTask}
      />
    </div>
  );
}
