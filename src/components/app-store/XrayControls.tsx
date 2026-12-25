import { useState } from "react";
import { Alert, App, Button, Descriptions, Input, Select, Space, Switch, Typography } from "antd";
import { Download, FileCog, FileText, Play, Square, Trash2 } from "lucide-react";
import type { ConnectionPayload } from "../../types";
import { appErrorMessage } from "../../utils/errors";
import { ScopedModal, useScopedModal } from "../../utils/tabScopedModal";
import { newerVersion, storeAction, type StoreAction, type StoreApp, type XrayStatus } from "./store";
import styles from "./AppStorePanel.module.css";

type Props = {
  connection: ConnectionPayload;
  status: XrayStatus;
  releases: StoreApp["releases"];
  revision: number;
  locked: boolean;
  refresh: () => Promise<void>;
  onBusy: (value: boolean) => void;
};

export function XrayControls({ connection, status, releases, revision, locked, refresh, onBusy }: Props) {
  const { message } = App.useApp();
  const modal = useScopedModal();
  const [dialog, setDialog] = useState<"install" | "config" | "logs">();
  const [pending, setPending] = useState<StoreAction["type"]>();
  const [text, setText] = useState("");
  const [error, setError] = useState("");
  const [selection, setSelection] = useState({ version: "", revision: 0 });
  const { version, configured, state } = status;
  const latest = releases[0].version;
  const upgrade = newerVersion(latest, version);
  const running = state === "running";
  const disabled = locked || state === "starting" || state === "stopping";

  function close() {
    setDialog(undefined);
    setError("");
    setText("");
  }

  async function act(action: StoreAction) {
    if (pending) return;
    setError("");
    setPending(action.type);
    onBusy(true);
    try {
      if (action.type === "logs" || action.type === "read") {
        const result = await storeAction<{ text: string }>(connection, action);
        setText(result.text);
        setDialog(action.type === "logs" ? "logs" : "config");
      } else {
        await storeAction(connection, action);
        close();
        if (action.type === "install") message.success(configured ? "Xray-core 版本已更新" : "安装成功，请先配置 Xray-core");
        if (action.type === "config") message.success("配置已通过校验并保存");
        if (action.type === "uninstall") message.success("Xray-core 已卸载，原配置已保留");
      }
    } catch (reason) {
      if (dialog) setError(appErrorMessage(reason));
      else message.error(appErrorMessage(reason));
    } finally {
      if (action.type !== "logs" && action.type !== "read") await refresh();
      setPending(undefined);
      onBusy(false);
    }
  }

  function chooseVersion() {
    setSelection({ version: latest, revision });
    setDialog("install");
  }

  async function importFile(file: File) {
    if (file.size > 512 * 1024) return setError("配置不能超过 512 KiB");
    try {
      setText(await file.text());
      setError("");
    } catch {
      setError("文件读取失败，请重新选择。");
    }
  }

  if (status.blocked) return <Alert type="warning" title={status.blocked} showIcon />;
  return (
    <>
      <div className={styles.foot}>
        <Space wrap>
          <Typography.Text type="secondary">{version ? `v${version}` : `推荐 v${latest}`}</Typography.Text>
          {upgrade && <Typography.Text type="success">可更新至 v{latest}</Typography.Text>}
        </Space>
        <Button type={!version || upgrade ? "primary" : "default"} disabled={disabled} onClick={chooseVersion}
          icon={<Download size={15} />}>{!version ? "安装" : upgrade ? "更新" : "切换版本"}</Button>
      </div>
      {version && <>
        <div className={styles.line}>
          <Button disabled={disabled || (!running && !configured)} type="primary" danger={running}
            loading={pending === "start" || pending === "stop"} icon={running ? <Square size={14} /> : <Play size={14} />}
            onClick={() => void act({ type: running ? "stop" : "start" })}>{running ? "停止" : "启动"}</Button>
          <Button disabled={disabled} loading={pending === "read"} icon={<FileCog size={15} />}
            onClick={() => configured ? void act({ type: "read" }) : setDialog("config")}>配置</Button>
          <Button disabled={disabled} loading={pending === "logs"} icon={<FileText size={15} />}
            onClick={() => void act({ type: "logs" })}>日志</Button>
          <Button danger disabled={disabled || running} icon={<Trash2 size={15} />}
            onClick={() => modal.confirm({
              title: "卸载 Xray-core？",
              content: "将移除程序、地理数据及系统服务，保留配置文件以便重新安装。",
              okText: "卸载", okButtonProps: { danger: true }, cancelText: "取消",
              onOk: () => act({ type: "uninstall" }),
            })}>卸载</Button>
        </div>
        <div className={styles.line}>
          <Switch size="small" checked={status.boot} disabled={disabled || (!configured && !status.boot)}
            aria-label="Xray-core 开机启动" onChange={checked => void act({ type: checked ? "enable" : "disable" })} />
          <span className={styles.meta}>开机启动</span>
          {running && <span className={styles.meta}>停止后可编辑配置或卸载</span>}
        </div>
      </>}

      <ScopedModal open={dialog === "install"} title={version ? "切换 Xray-core 版本" : "安装 Xray-core"}
        onCancel={close} closable={!pending} cancelButtonProps={{ disabled: !!pending }}
        confirmLoading={pending === "install"} okText={version ? "确认切换" : "确认安装"} cancelText="取消"
        okButtonProps={{ disabled: selection.version === version || selection.revision !== revision || disabled }}
        onOk={() => void act({ type: "install", arch: status.arch, expected: `${version}@${state}`, ...selection })}>
        <div className={styles.dialog}>
          <Descriptions column={1} size="small" items={[
            { key: "host", label: "服务器", children: `${connection.host} · Linux ${status.arch}` },
            { key: "source", label: "来源", children: "XTLS / Xray-core · 本机校验后上传" },
            { key: "version", label: "选择版本", children: <Select aria-label="Xray-core 版本" value={selection.version}
              disabled={!!pending} onChange={next => setSelection({ version: next, revision })}
              options={releases.map(item => ({ value: item.version, label: `v${item.version}${version === item.version ? "（当前）" : ""}` }))} /> },
            { key: "dir", label: "安装目录", children: status.dir },
            { key: "service", label: "系统服务", children: "star-ssh-xray.service · systemd 临时用户" },
          ]} />
          <Alert showIcon type={running ? "warning" : "info"} title={running
            ? "切换版本会重启服务并中断现有连接。新版本启动失败时将尝试恢复旧版本。"
            : "安装后保持停止，不修改防火墙。已有配置会先校验并保留。"} />
          {selection.revision !== revision && <Alert showIcon type="warning" title="应用目录已更新，请重新选择版本。" />}
          {pending === "install" && <Typography.Text>正在校验安装包并部署，请稍候…</Typography.Text>}
          {error && <Alert showIcon type="error" title={error} />}
        </div>
      </ScopedModal>

      <ScopedModal open={dialog === "config"} title="Xray-core 配置" width={720} onCancel={close}
        closable={!pending} cancelButtonProps={{ disabled: !!pending }} cancelText="关闭" okText="校验并保存"
        okButtonProps={{ disabled: running || !text.trim() || disabled }} confirmLoading={pending === "config"}
        onOk={() => void act({ type: "config", text })}>
        <div className={styles.dialog}>
          {running ? <Typography.Text type="secondary">运行中仅可查看。停止服务后可修改配置。</Typography.Text> :
            <label className={styles.line}>导入 JSON
              <input type="file" accept=".json,application/json" disabled={!!pending}
                onChange={event => {
                  const file = event.target.files?.[0];
                  event.target.value = "";
                  if (file) void importFile(file);
                }} />
            </label>}
          <Input.TextArea className={styles.code} rows={13} spellCheck={false} aria-label="JSON 配置"
            placeholder="粘贴或导入 Xray-core 的 JSON 配置" readOnly={running || !!pending}
            value={text} onChange={e => setText(e.target.value)} />
          {error && <Alert showIcon type="error" title={error} />}
        </div>
      </ScopedModal>
      <ScopedModal open={dialog === "logs"} title="Xray-core 日志 · 最近 100 条" width={760}
        onCancel={close} footer={<Button loading={pending === "logs"} onClick={() => void act({ type: "logs" })}>刷新</Button>}>
        <pre className={styles.log}>{text || "暂无日志"}</pre>
      </ScopedModal>
    </>
  );
}
