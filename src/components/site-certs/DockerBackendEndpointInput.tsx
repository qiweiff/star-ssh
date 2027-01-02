import { localizeMessage, tr } from "../../i18n";
import { invoke } from "@tauri-apps/api/core";
import { Select, Typography } from "antd";
import { useEffect, useState, type ReactNode } from "react";
import type { ConnectionPayload, WebsiteBackendProtocol } from "../../types";
import { BackendEndpointInput } from "./BackendEndpointInput";
import styles from "./BackendEndpointInput.module.css";

type DockerPort = { port: number; listening: boolean };

export function isDockerBackendTarget(value: string | undefined) {
  const match = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*:(\d+)$/.exec(value?.trim() ?? "");
  return Boolean(match && Number(match[1]) >= 1 && Number(match[1]) <= 65535);
}

export function DockerBackendEndpointInput({ connection, dockerNetwork, protocol, protocolSelect, id, value, onChange }: {
  connection?: ConnectionPayload;
  dockerNetwork: string;
  protocol?: WebsiteBackendProtocol;
  protocolSelect?: ReactNode;
  id?: string;
  value?: string;
  onChange?: (value: string) => void;
}) {
  const container = /^([a-zA-Z0-9][a-zA-Z0-9_.-]*):?$/.exec(value?.trim() ?? "")?.[1];
  const [lookup, setLookup] = useState<{
    container: string;
    network: string;
    connection: ConnectionPayload;
    ports?: DockerPort[];
    error?: string;
  }>();
  const result = lookup && lookup.connection === connection && lookup.container === container && lookup.network === dockerNetwork
    ? lookup : undefined;

  useEffect(() => {
    if (!connection || !container) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      const scope = { container, network: dockerNetwork, connection };
      void invoke<DockerPort[]>("site_certs_website_docker_ports", {
        request: { connection, container, dockerNetwork },
      }).then((ports) => {
        if (!cancelled) setLookup({ ...scope, ports });
      }, (error) => {
        if (!cancelled) setLookup({ ...scope, error: String(error) });
      });
    }, 350);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [connection, container, dockerNetwork]);

  return (
    <div className={styles.field}>
      <BackendEndpointInput
        id={id}
        value={value}
        onChange={(event) => onChange?.(event.target.value)}
        connection={connection}
        dockerNetwork={dockerNetwork}
        protocol={protocol}
        protocolSelect={protocolSelect}
        probeDisabled={!isDockerBackendTarget(value)}
        probeLabel={tr("探测 Docker 容器连通性")}
        placeholder={tr("例如 orders-api:8080")}
      />
      {container && connection && (result?.ports?.length ? (
        <Select<number>
          aria-label={tr("选择容器内部端口")}
          placeholder={tr("选择容器内部端口")}
          options={result.ports.map(({ port, listening }) => ({
            value: port,
            label: `${port} · ${listening ? tr("正在监听") : tr("Docker 已声明")}`,
          }))}
          onSelect={(port) => onChange?.(`${container}:${port}`)}
        />
      ) : (
        <Typography.Text role="status" type={result?.error ? "danger" : "secondary"} className={styles.feedback}>
          {result?.error ? localizeMessage(result.error) : result ? tr("没有找到候选端口，请手动填写。") : tr("正在查找容器内部端口…")}
        </Typography.Text>
      ))}
    </div>
  );
}
