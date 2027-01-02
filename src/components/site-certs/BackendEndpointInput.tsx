import { localizeMessage, tr } from "../../i18n";
import { invoke } from "@tauri-apps/api/core";
import { Button, Input, Space, Tooltip, Typography, type InputProps } from "antd";
import { useRef, useState, type ReactNode } from "react";
import type { ConnectionPayload, WebsiteBackendProtocol } from "../../types";
import styles from "./BackendEndpointInput.module.css";

type ProbeResult = {
  address: string;
  reachable: boolean;
  durationMs: number;
  reason?: "refused" | "timeout" | "dns" | "unreachable" | "network";
};

const probeFailures = {
  get refused() { return tr("连接被拒绝"); },
  get timeout() { return tr("连接超时"); },
  get dns() { return tr("无法解析主机名"); },
  get unreachable() { return tr("网络不可达"); },
  get network() { return tr("无法建立 TCP 连接"); },
};

export function BackendEndpointInput({
  connection, protocol, protocolSelect, dockerNetwork, probeLabel, probeDisabled, value, onChange, ...inputProps
}: Omit<InputProps, "value"> & {
  connection?: ConnectionPayload;
  protocol?: WebsiteBackendProtocol;
  protocolSelect?: ReactNode;
  dockerNetwork?: string;
  probeLabel?: string;
  probeDisabled?: boolean;
  value?: string;
}) {
  const target = value?.trim() ?? "";
  const [checking, setChecking] = useState(false);
  const [feedback, setFeedback] = useState<{
    target: string;
    protocol?: WebsiteBackendProtocol;
    dockerNetwork?: string;
  } & ({ result: ProbeResult } | { error: string })>();
  const requestId = useRef(0);

  async function probe() {
    if (!connection || !target || checking || probeDisabled || inputProps.disabled) return;
    const id = ++requestId.current;
    setChecking(true);
    setFeedback(undefined);
    try {
      const result = await invoke<ProbeResult>("site_certs_website_backend_probe", {
        request: { connection, target, backendProtocol: protocol, dockerNetwork },
      });
      if (id === requestId.current) setFeedback({ target, protocol, dockerNetwork, result });
    } catch (error) {
      if (id === requestId.current) setFeedback({ target, protocol, dockerNetwork, error: String(error) });
    } finally {
      setChecking(false);
    }
  }

  const input = (
    <Input
      {...inputProps}
      value={value}
      onChange={(event) => {
        requestId.current++;
        setFeedback(undefined);
        onChange?.(event);
      }}
    />
  );

  return (
    <div className={styles.field}>
      <div className={styles.row}>
        {protocolSelect ? (
          <Space.Compact className={styles.addressWithProtocol}>
            {protocolSelect}
            {input}
          </Space.Compact>
        ) : input}
        <Tooltip title={tr("从当前服务器探测 TCP 端口")}>
          <Button
            aria-label={probeLabel}
            disabled={!connection || !target || probeDisabled || inputProps.disabled || undefined}
            loading={checking}
            onClick={() => void probe()}
          >
            {tr("连通性探测")}
          </Button>
        </Tooltip>
      </div>
      {feedback?.target === target && feedback.protocol === protocol && feedback.dockerNetwork === dockerNetwork && (
        <Typography.Text role="status" type={"result" in feedback && feedback.result.reachable ? "success" : "danger"} className={styles.feedback}>
          {"error" in feedback ? localizeMessage(feedback.error) : <>{feedback.result.address} · {feedback.result.reachable
            ? tr("TCP 可连接 · {0} ms", feedback.result.durationMs)
            : probeFailures[feedback.result.reason ?? "network"]}</>}
        </Typography.Text>
      )}
    </div>
  );
}
