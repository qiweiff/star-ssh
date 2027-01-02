import { localizeMessage, tr } from "../../i18n";
import { invoke } from "@tauri-apps/api/core";
import { Alert, App, Button, Input, Select, Switch, Tag } from "antd";
import { Check, ChevronDown, Container, Download, Play, RefreshCw, Settings2 } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { ConnectionPayload } from "../../types";
import { usePanelData } from "../../hooks/usePanelData";
import { InstallProgress, useAppInstaller } from "../InstallProgress";
import { dockerRequirement, dockerSettings, type DockerEngine, type EngineAction } from "./engine";
import styles from "./DockerSetup.module.css";

type Step = { label: string; percent: number };

export function useDockerSetup(connection: ConnectionPayload, onSuccess: (state: DockerEngine) => void) {
  const { message } = App.useApp();
  const { run, progress, busy } = useAppInstaller();
  const [lines, setLines] = useState<{ time: string; label: string }[]>([]);
  const [error, setError] = useState("");
  async function apply(request: EngineAction) {
    setError("");
    setLines([]);
    try {
      const state = await run<DockerEngine, Step>(
        channel => invoke("docker_engine_apply", { connection, request, progress: channel }),
        event => {
          const time = new Date().toTimeString().slice(0, 8);
          setLines(old => [...old.slice(-49), { time, label: event.label }]);
          return { stage: "custom", ...event };
        }, undefined, { stage: "checking" },
      );
      setLines([]);
      onSuccess(state);
      message.success({ install: tr("Docker 已安装并启动"), start: tr("Docker 已启动"), compose: tr("Compose 已安装") }[request.action]);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }
  return { progress, busy, lines, error, apply, clear: () => { setError(""); setLines([]); } };
}

type Props = {
  connection: ConnectionPayload;
  engine: DockerEngine;
  setup: ReturnType<typeof useDockerSetup>;
  refresh: () => Promise<void>;
  loading: boolean;
};

export function DockerSetup({ connection, engine, setup, refresh, loading }: Props) {
  const requirement = dockerRequirement(engine, "compose");
  const install = requirement === "install";
  const start = requirement === "start";
  const [expanded, setExpanded] = useState(false);
  const [version, setVersion] = useState("");
  const [dataRoot, setRoot] = useState("");
  const [mirrors, setMirrors] = useState("");
  const [boot, setBoot] = useState(true);
  const [hint, setHint] = useState("");
  const log = useRef<HTMLDivElement>(null);
  useEffect(() => { if (log.current) log.current.scrollTop = log.current.scrollHeight; }, [setup.lines]);
  const read = useCallback(() => invoke<string[]>("docker_engine_versions", { connection }), [connection]);
  const [showVersions, setShowVersions] = useState(false);
  const versions = usePanelData(install && showVersions ? connection : undefined, read);
  const title = engine.state === "running" ? tr("缺少 Compose 插件")
    : engine.state === "missing" ? tr("安装 Docker")
    : engine.state === "stopped" ? tr("Docker 已停止")
    : engine.state === "permission" ? tr("没有 Docker 访问权限") : tr("无法连接 Docker 引擎");
  const disabled = setup.busy || loading;
  function submit() {
    if (disabled) return;
    if (requirement === "compose" || requirement === "start") return void setup.apply({ action: requirement });
    if (!install) return;
    try {
      const settings = dockerSettings(dataRoot, mirrors);
      setHint("");
      setExpanded(false);
      void setup.apply({ action: "install", version, boot, ...settings });
    } catch (error) {
      setHint((error as Error).message);
    }
  }
  return (
    <div className={styles.page}>
      <section className={styles.content}>
        <header className={styles.header}>
          <span className={styles.icon}><Container size={25} /></span>
          <div className={styles.heading}>
            <h2>{title}</h2>
            <span>{engine.platform || "Linux"} · {engine.arch}</span>
          </div>
          <Button disabled={setup.busy} loading={loading} icon={<RefreshCw size={14} />}
            onClick={() => { setup.clear(); void refresh(); }}>{tr("重新检测")}</Button>
        </header>
        {install ? <div className={styles.card}>
          <div className={styles.row}>
            <div className={styles.heading}>
              <strong>Docker Engine</strong>
              <span>{tr("从 Docker 官方 APT 源安装")}</span>
            </div>
            <Select className={styles.select} aria-label={tr("Docker 版本")} value={version} disabled={disabled}
              loading={versions.loading} onChange={setVersion}
              onOpenChange={open => { if (open) setShowVersions(true); }}
              options={[{ label: tr("最新稳定版"), value: "" },
                ...(versions.data ?? []).map(v => ({ value: v, label: "v" + v }))]} />
          </div>
          {versions.error && <Alert type="warning" showIcon title={tr("无法获取版本列表")} description={versions.error}
            action={<Button size="small" loading={versions.loading} onClick={() => void versions.refresh()}>{tr("重试")}</Button>} />}
          <div className={styles.includes}>
            <span>{tr("一并安装")}</span>
            <span><Check size={15} /> Compose</span><span><Check size={15} /> Buildx</span>
          </div>
          <div className={styles.row}>
            <div className={styles.heading}>
              <strong>{tr("开机自启")}</strong><span>{tr("服务器重启后自动启动 Docker")}</span>
            </div>
            <Switch aria-label={tr("开机自启")} checked={boot} disabled={disabled} onChange={setBoot} />
          </div>
          <button type="button" className={styles.toggle} aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
            <Settings2 size={16} />{tr("更多设置")}
            <span>{expanded ? "" : dataRoot || mirrors ? tr("已自定义") : tr("数据目录、镜像加速")}</span>
            <ChevronDown size={16} />
          </button>
          {expanded && <div className={styles.fields}>
            <label>{tr("数据目录")}
              <Input value={dataRoot} disabled={disabled} placeholder="/var/lib/docker" maxLength={512}
                onChange={e => { setRoot(e.target.value); setHint(""); }} />
              <span>{tr("留空沿用默认配置。请选择空目录，containerd 管理的镜像和快照仍使用其自身目录。")}</span>
            </label>
            <label>{tr("镜像加速地址")}
              <Input.TextArea autoSize={{ minRows: 2, maxRows: 4 }} disabled={disabled} value={mirrors}
                placeholder="https://mirror.example.com" onChange={e => { setMirrors(e.target.value); setHint(""); }} />
              <span>{tr("可选，每行一个 HTTPS 地址，仅用于拉取 Docker Hub 镜像。")}</span>
            </label>
          </div>}
        </div> : <div className={styles.notice}>
          {engine.state === "running" && engine.version && <Tag color="success">Docker {engine.version} {tr("运行中")}</Tag>}
          <span>{engine.blocked ? localizeMessage(engine.blocked) : (start ? tr("启动 Docker 服务后，即可管理已有的容器、镜像和编排。")
            : tr("从 Docker 官方 APT 源补装 Compose 插件，保留现有引擎和容器配置。"))}</span>
        </div>}
        {setup.lines.length > 0 && <div className={styles.logs} role="log" ref={log} aria-label={tr("操作日志")}>
          {setup.lines.map(({ label, time }, i) => <div key={i}><span>{time}</span>{localizeMessage(label)}</div>)}
        </div>}
        {setup.progress && <InstallProgress step={setup.progress} />}
        {(hint || setup.error) && <Alert type="error" showIcon title={localizeMessage(hint || setup.error)} />}
        {requirement !== "blocked" && requirement !== "ready" && !setup.busy && (
          <footer className={styles.footer}>
            {install && <span>{tr("安装会配置软件源、启动服务，并由 Docker 创建网络与防火墙规则。")}</span>}
            <Button type="primary" onClick={submit} disabled={disabled}
              icon={start ? <Play size={15} /> : <Download size={15} />}>
              {install ? tr("安装并启动") : start ? tr("启动服务") : tr("安装 Compose")}
            </Button>
          </footer>
        )}
      </section>
    </div>
  );
}
