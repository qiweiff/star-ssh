import { tr } from "../i18n";
import { Alert, Modal, Typography } from "antd";
import type { AppUpdate } from "../hooks/useAppUpdate";

export function AppUpdateDialog({ updater }: { updater: AppUpdate }) {
  const { state, prompt, blocked, install, defer } = updater;
  if (!prompt) return null;
  if (state.status === "error") {
    return (
      <Modal
        key="error"
        open
        title={tr("安装未完成")}
        onCancel={defer}
        cancelText={tr("稍后")}
        okText={tr("重新检查")}
        onOk={() => { defer(); void updater.check(); }}
      >
        <Alert showIcon type="error" title={state.message} />
      </Modal>
    );
  }
  if (state.status !== "ready" && state.status !== "installing") return null;

  const installing = state.status === "installing";
  return (
    <Modal
      open
      title={installing ? tr("正在安装 StarSSH v{0}", state.version) : tr("StarSSH v{0} 已准备就绪", state.version)}
      okText={installing ? tr("正在安装") : tr("安装并重启")}
      cancelText={tr("稍后")}
      onOk={install}
      onCancel={defer}
      confirmLoading={installing}
      okButtonProps={{ disabled: Boolean(blocked) }}
      cancelButtonProps={{ disabled: installing }}
      closable={!installing}
      keyboard={!installing}
      mask={{ closable: false }}
    >
      {installing ? (
        <Typography.Text>{tr("请在系统提示时确认安装权限。安装完成后，StarSSH 会自动重启。")}</Typography.Text>
      ) : (
        <>
          <Typography.Paragraph>
            {tr("安装包已通过签名验证。重启会断开 SSH 会话，也可能中断其他窗口和 MCP 任务，请先保存工作。")}
          </Typography.Paragraph>
          {blocked ? <Alert showIcon type="warning" title={blocked} /> : (
            <Typography.Text type="secondary">{tr("选择「稍后」可从「配置中心 → 关于」继续安装。")}</Typography.Text>
          )}
        </>
      )}
    </Modal>
  );
}
