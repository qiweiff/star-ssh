import { useState, type ReactNode } from "react";
import { Button, Spin, Tooltip } from "antd";
import type { ConnectionPayload, HelperSetup } from "../types";
import { ScopedModal } from "../utils/tabScopedModal";
import { RemoteDataDirModal } from "./RemoteDataDirModal";

const setupLabels: Record<HelperSetup["status"], string> = {
  installing: "正在准备 star-ssh-helper",
  "checking-directory": "正在检查远端数据目录",
  "needs-directory": "等待设置远端数据目录",
  stopped: "已停止等待 helper",
  incompatible: "版本不兼容，helper 已禁用",
  failed: "helper 准备失败",
  ready: "helper 已就绪",
};

function isPreparing(setup: HelperSetup) {
  return setup.status === "installing" || setup.status === "checking-directory";
}

function HelperSetupLabel({ setup, detail }: { setup: HelperSetup; detail?: string }) {
  const label = setupLabels[setup.status];
  return (
    <div className="workspace-helper-status-message">
      <Tooltip title={detail}>
        <span role="status" className="workspace-helper-status-label">{label}</span>
      </Tooltip>
      {setup.status === "installing" && (
        <div className="workspace-helper-progress" role="progressbar" aria-label={label} />
      )}
    </div>
  );
}

type IncompatibleHelper = Extract<HelperSetup, { status: "incompatible" }>;

function helperVersionDetail(setup: IncompatibleHelper) {
  return `远端 helper 协议版本为 ${setup.remoteSchemaVersion}，当前 StarSSH 支持 ${setup.localSchemaVersion}。`;
}

export function WorkspaceHelperIncompatibleModal({
  setup,
  active,
}: {
  setup: IncompatibleHelper;
  active: boolean;
}) {
  const [dismissed, setDismissed] = useState(false);
  const dismiss = () => setDismissed(true);
  return (
    <ScopedModal
      title="当前 StarSSH 版本过低"
      open={active && !dismissed}
      maskClosable={false}
      onCancel={dismiss}
      footer={<Button type="primary" onClick={dismiss}>知道了</Button>}
    >
      <p>{helperVersionDetail(setup)}</p>
      <p>本标签页的 helper 功能已禁用。SSH 终端和文件管理仍可使用。请升级 StarSSH 后重新连接。</p>
    </ScopedModal>
  );
}

export function WorkspaceHelperStatus({
  connection,
  setup,
  onStop,
  onRetry,
  onConfigured,
}: {
  connection: ConnectionPayload;
  setup: HelperSetup;
  onStop: () => void;
  onRetry: () => void;
  onConfigured: () => void;
}) {
  const [editingSetup, setEditingSetup] = useState<HelperSetup>();
  if (setup.status === "ready") return null;

  const preparing = isPreparing(setup);
  const detail = setup.status === "failed" ? setup.message
    : setup.status === "incompatible" ? helperVersionDetail(setup) : setupLabels[setup.status];
  return (
    <div className="workspace-helper-status">
      {setup.status === "checking-directory" && <Spin size="small" />}
      <HelperSetupLabel setup={setup} detail={detail} />
      {preparing && <Button size="small" onClick={onStop}>停止等待</Button>}
      {(setup.status === "failed" || setup.status === "stopped") && (
        <Button size="small" onClick={onRetry}>重试</Button>
      )}
      {setup.status === "needs-directory" && (
        <Button size="small" onClick={() => setEditingSetup(setup)}>设置目录</Button>
      )}
      {setup.status === "needs-directory" && editingSetup === setup && (
        <RemoteDataDirModal
          connection={connection}
          info={setup.info}
          onConfigured={() => {
            setEditingSetup(undefined);
            onConfigured();
          }}
          onCancel={() => setEditingSetup(undefined)}
        />
      )}
    </div>
  );
}

export function WorkspaceHelperWaiting({ setup, inline, children }: {
  setup: HelperSetup;
  inline: boolean;
  children?: ReactNode;
}) {
  const detail = setup.status === "failed" ? setup.message
    : setup.status === "incompatible" ? `${helperVersionDetail(setup)}请升级 StarSSH。` : undefined;
  return (
    <div className={inline ? "workspace-inline-notice" : "workspace-helper-waiting"}>
      {children || (
        <>
          {setup.status === "checking-directory" && <Spin size="small" />}
          <HelperSetupLabel setup={setup} />
        </>
      )}
      {detail && <span className="workspace-helper-detail">{detail}</span>}
    </div>
  );
}
