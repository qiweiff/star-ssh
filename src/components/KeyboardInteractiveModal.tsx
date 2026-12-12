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
  const complete = responses.every((value) => value.length > 0);

  function onResponseChange(index: number, value: string) {
    setResponses((current) => current.map((answer, i) => i === index ? value : answer));
  }

  async function respond(cancelled: boolean) {
    if (submitting) return;
    if (!cancelled && !complete) {
      message.warning("请填写所有认证响应");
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
      title={request.hostKey ? "SSH 主机身份确认" : "SSH 交互式认证"}
      open
      closable={Boolean(defer)}
      keyboard={Boolean(defer)}
      onCancel={defer}
      maskClosable={false}
      footer={
        <Space>
          <Button danger disabled={submitting} onClick={() => void respond(true)}>
            拒绝
          </Button>
          {onDefer && <Button disabled={submitting} onClick={defer}>稍后处理</Button>}
          <Button
            type="primary"
            loading={submitting}
            disabled={!complete}
            onClick={() => void respond(false)}
          >
            {request.hostKey ? "信任此指纹并继续连接" : "继续认证"}
          </Button>
        </Space>
      }
    >
      <div className="keyboard-interactive-modal-body">
        <Alert
          type={
            request.hostKey || request.source === "mcp" ? "warning" : "info"
          }
          showIcon
          message={
            request.hostKey
              ? request.hostKey.previousFingerprint
                ? "服务器指纹已变化，请再次确认"
                : "首次连接此服务器，请确认指纹"
              : request.source === "mcp"
                ? "AI / MCP 正在请求 SSH 认证"
                : "SSH 服务器需要额外认证"
          }
          description={`${request.username}@${request.host}`}
        />
        {request.hostKey ? (
          <Space orientation="vertical" className="full-width">
            <Typography.Text>
              目标：{request.host}:{request.hostKey.port}
            </Typography.Text>
            {request.hostKey.previousFingerprint ? (
              <Typography.Text copyable>
                原指纹：{request.hostKey.previousFingerprint}
              </Typography.Text>
            ) : null}
            <Typography.Text copyable>
              当前指纹：{request.hostKey.fingerprint}
            </Typography.Text>
            <Typography.Paragraph>
              请核对服务器身份。选择「信任此指纹并继续连接」后才会保存当前指纹。
            </Typography.Paragraph>
          </Space>
        ) : null}
        {request.command ? (
          <div className="keyboard-interactive-command">
            <Typography.Text type="secondary">待执行命令</Typography.Text>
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
              {prompt.prompt || `响应 ${index + 1}`}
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
            ? "主机指纹只保存在本机，用于后续连接核验。"
            : "响应仅用于本次认证，不会保存到连接配置或发送给 AI。"}
        </Typography.Text>
      </div>
    </Modal>
  );
}
