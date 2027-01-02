import { tr } from "../i18n";
import { useState } from "react";
import { Alert, App as AntApp, Button, Input, Modal, Space, Typography } from "antd";
import type { KeyboardInteractiveRequest } from "../types";

type KeyboardInteractiveModalProps = {
  request: KeyboardInteractiveRequest;
  initialResponses?: string[];
  onDefer?: (responses: string[]) => void;
  onRespond: (responses: string[], cancelled: boolean) => Promise<void>;
};

export function KeyboardInteractiveModal({
  request,
  initialResponses,
  onDefer,
  onRespond,
}: KeyboardInteractiveModalProps) {
  const { message } = AntApp.useApp();
  const [responses, setResponses] = useState(() => initialResponses ?? request.prompts.map(() => ""));
  const [submitting, setSubmitting] = useState(false);
  const key = request.hostKey;
  const mismatch = Boolean(key && (
    (key.previousFingerprint && key.previousFingerprint !== key.fingerprint)
    || (key.expectedFingerprint && key.expectedFingerprint !== key.fingerprint)
  ));
  const complete = responses.every((value) => value.length > 0);

  function onResponseChange(index: number, value: string) {
    setResponses((current) => current.map((answer, i) => i === index ? value : answer));
  }

  async function respond(cancelled: boolean) {
    if (submitting) return;
    if (!cancelled && !complete) {
      message.warning(tr("请填写所有认证响应"));
      return;
    }
    setSubmitting(true);
    try {
      await onRespond(cancelled ? [] : responses, cancelled);
    } finally {
      setSubmitting(false);
    }
  }

  const defer = onDefer && !submitting ? () => onDefer(responses) : undefined;
  return (
    <Modal
      title={request.hostKey ? tr("SSH 主机身份确认") : tr("SSH 交互式认证")}
      open
      closable={Boolean(defer)}
      keyboard={Boolean(defer)}
      onCancel={defer}
      maskClosable={false}
      footer={
        <Space>
          <Button danger disabled={submitting} onClick={() => void respond(true)}>
            {tr("拒绝")}
          </Button>
          {onDefer && <Button disabled={submitting} onClick={defer}>{tr("稍后处理")}</Button>}
          <Button
            type="primary"
            loading={submitting}
            danger={mismatch}
            disabled={!complete}
            onClick={() => void respond(false)}
          >
            {request.hostKey ? tr("信任此指纹并继续连接") : tr("继续认证")}
          </Button>
        </Space>
      }
    >
      <div className="keyboard-interactive-modal-body">
        <Alert
          type={
            mismatch ? "error" : request.hostKey || request.source === "mcp" ? "warning" : "info"
          }
          showIcon
          message={
            request.hostKey
              ? mismatch
                ? tr("服务器指纹不一致，请先向管理员核实")
                : request.hostKey.expectedFingerprint
                  ? tr("当前指纹与连接记录一致，请确认是否在本机信任")
                  : tr("首次连接此服务器，请确认指纹")
              : request.source === "mcp"
                ? tr("AI / MCP 正在请求 SSH 认证")
                : tr("SSH 服务器需要额外认证")
          }
          description={`${request.username}@${request.host}`}
        />
        {request.hostKey ? (
          <Space orientation="vertical" className="full-width">
            <Typography.Text>
              {tr("目标：")}{request.host}:{request.hostKey.port}
            </Typography.Text>
            {request.hostKey.previousFingerprint ? (
              <Typography.Text copyable>
                {tr("本机信任的指纹：")}{request.hostKey.previousFingerprint}
              </Typography.Text>
            ) : null}
            {request.hostKey.expectedFingerprint && request.hostKey.expectedFingerprint !== request.hostKey.previousFingerprint && (
              <Typography.Text copyable>
                {request.hostKey.unverified ? tr("导入文件中的指纹") : tr("连接记录中的指纹")}：{request.hostKey.expectedFingerprint}
              </Typography.Text>
            )}
            <Typography.Text copyable>
              {tr("当前指纹：")}{request.hostKey.fingerprint}
            </Typography.Text>
            <Typography.Paragraph>
              {tr("请通过服务商控制台或管理员核对当前指纹。无法确认时请选择「拒绝」。")}
            </Typography.Paragraph>
          </Space>
        ) : null}
        {request.command ? (
          <div className="keyboard-interactive-command">
            <Typography.Text type="secondary">{tr("待执行命令")}</Typography.Text>
            <Typography.Text code>{request.command}</Typography.Text>
          </div>
        ) : null}
        {request.name && !request.hostKey ? (
          <Typography.Text strong>{request.name}</Typography.Text>
        ) : null}
        {request.instructions ? (
          <Typography.Paragraph type="secondary">
            {request.instructions}
          </Typography.Paragraph>
        ) : null}
        {request.prompts.map((prompt, index) => (
          <label
            className="keyboard-interactive-prompt"
            key={`${request.requestId}:${index}`}
          >
            <Typography.Text>
              {prompt.prompt || tr("响应 {0}", index + 1)}
            </Typography.Text>
            {prompt.echo ? (
              <Input
                name={`ssh-challenge-response-${index}`}
                autoComplete="off"
                value={responses[index] ?? ""}
                autoFocus={index === 0}
                onChange={(event) =>
                  onResponseChange(index, event.target.value)
                }
                onPressEnter={() => void respond(false)}
              />
            ) : (
              <Input.Password
                name={`ssh-challenge-secret-${index}`}
                autoComplete="new-password"
                value={responses[index] ?? ""}
                autoFocus={index === 0}
                onChange={(event) =>
                  onResponseChange(index, event.target.value)
                }
                onPressEnter={() => void respond(false)}
              />
            )}
          </label>
        ))}
        <Typography.Text
          type="secondary"
          className="keyboard-interactive-privacy"
        >
          {request.hostKey
            ? tr("信任后，已保存连接的指纹会随配置同步。其他设备需要单独确认。")
            : tr("响应仅用于本次认证，不会保存到连接配置或发送给 AI。")}
        </Typography.Text>
      </div>
    </Modal>
  );
}
