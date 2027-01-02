import { tr } from "../i18n";
import { appErrorMessage } from "../utils/errors";
import { useState, type ReactNode } from "react";
import { Button, Tooltip } from "antd";
import type { HelperSetup } from "../types";
import { ScopedModal } from "../utils/tabScopedModal";
import { ProgressTrack } from "./TaskProgress";

const setupLabels: Record<HelperSetup["status"], string> = {
  get installing() { return tr("正在准备 star-ssh-helper"); },
  get "checking-directory"() { return tr("正在检查远端数据目录"); },
  get "needs-directory"() { return tr("请先在工作区顶部设置远端数据目录。"); },
  get stopped() { return tr("已停止等待 helper"); },
  get incompatible() { return tr("版本不兼容，helper 已禁用"); },
  get failed() { return tr("helper 准备失败"); },
  get ready() { return tr("helper 已就绪"); },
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
      {isPreparing(setup) && <ProgressTrack label={label} />}
    </div>
  );
}

type IncompatibleHelper = Extract<HelperSetup, { status: "incompatible" }>;

function helperVersionDetail(setup: IncompatibleHelper) {
  return tr("远端 helper 协议版本为 {0}，当前 StarSSH 支持 {1}。", setup.remoteSchemaVersion, setup.localSchemaVersion);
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
      title={tr("当前 StarSSH 版本过低")}
      open={active && !dismissed}
      maskClosable={false}
      onCancel={dismiss}
      footer={<Button type="primary" onClick={dismiss}>{tr("知道了")}</Button>}
    >
      <p>{helperVersionDetail(setup)}</p>
      <p>{tr("本标签页的 helper 功能已禁用。SSH 终端和文件管理仍可使用。请升级 StarSSH 后重新连接。")}</p>
    </ScopedModal>
  );
}

export function WorkspaceHelperStatus({
  setup,
  onStop,
  onRetry,
}: {
  setup: Exclude<HelperSetup, { status: "needs-directory" }>;
  onStop: () => void;
  onRetry: () => void;
}) {
  if (setup.status === "ready") return null;

  const preparing = isPreparing(setup);
  const detail = setup.status === "failed" ? appErrorMessage(setup.message)
    : setup.status === "incompatible" ? helperVersionDetail(setup) : setupLabels[setup.status];
  return (
    <div className="workspace-helper-status">
      <HelperSetupLabel setup={setup} detail={detail} />
      {preparing && <Button size="small" onClick={onStop}>{tr("停止等待")}</Button>}
      {(setup.status === "failed" || setup.status === "stopped") && (
        <Button size="small" onClick={onRetry}>{tr("重试")}</Button>
      )}
    </div>
  );
}

export function WorkspaceHelperWaiting({ setup, inline, children }: {
  setup: HelperSetup;
  inline: boolean;
  children?: ReactNode;
}) {
  const detail = setup.status === "failed" ? appErrorMessage(setup.message)
    : setup.status === "incompatible" ? tr("{0}请升级 StarSSH。", helperVersionDetail(setup)) : undefined;
  return (
    <div className={inline ? "workspace-inline-notice" : "workspace-helper-waiting"}>
      {children || <HelperSetupLabel setup={setup} />}
      {detail && <span className="workspace-helper-detail">{detail}</span>}
    </div>
  );
}
