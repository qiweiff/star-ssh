import { useCallback, useMemo, useRef, useState } from "react";
import { Alert, App, Button, Descriptions, Input, Space, Spin, Switch, Tabs, Tag, Tooltip, Typography } from "antd";
import { ArrowLeft, Braces, CircleCheck, FileClock, FileUp, Play, RefreshCw, ScrollText, ShieldCheck, Square, Trash2 } from "lucide-react";
import type { ConnectionPayload } from "../../types";
import { usePanelData } from "../../hooks/usePanelData";
import { appErrorMessage } from "../../utils/errors";
import { connectionTarget } from "../../utils/terminalSessions";
import { ScopedModal, useScopedModal } from "../../utils/tabScopedModal";
import { serviceLabel, storeAction, type CatalogAppId, type ConfigSnapshot, type ServiceStatus, type StoreAction, type StoreApp } from "./store";
import type { ServiceDefinition } from "./registry";
import styles from "./AppStorePanel.module.css";

type Props = {
  app: StoreApp & { id: CatalogAppId };
  entry: ServiceDefinition;
  connection: ConnectionPayload;
  status: ServiceStatus;
  loading: boolean;
  error?: string;
  refresh: () => Promise<void>;
  close: () => void;
};

export function AppManager({ app, entry, connection, status, loading, error, refresh, close }: Props) {
  const modal = useScopedModal();
  const { message } = App.useApp();
  const Icon = entry.icon;
  const Editor = entry.editor?.component;
  const service = entry.kind === "service";
  const running = status.state === "running";
  const [page, setPage] = useState(entry.editor?.tabs[0]?.key ?? "json");
  const [draft, setDraft] = useState<string>();
  const [issue, setIssue] = useState("");
  const [pending, setPending] = useState<StoreAction["type"] | "import">();
  const [review, setReview] = useState(false);
  const [validated, setValidated] = useState(false);
  const file = useRef<HTMLInputElement>(null);
  const read = useCallback(() => storeAction<ConfigSnapshot>(connection, app.id, { type: "read" }), [connection, app.id]);
  // Switching terminal panes may produce a new connection object for the
  // same server. Keep the draft tied to the revision it was edited against.
  const target = connectionTarget(connection);
  const config = usePanelData(service ? target : undefined, read);
  const logs = usePanelData(target, useCallback(() =>
    storeAction<{ text: string }>(connection, app.id, { type: "logs" }), [connection, app.id]), { auto: false });
  const baseline = config.data;
  const text = draft ?? baseline?.text ?? "";
  const dirty = baseline !== undefined && text !== baseline.text;
  const busy = !!pending || loading || (service && config.loading);
  const locked = busy || status.state === "starting" || status.state === "stopping";
  const blocked = locked || !!error || !!status.blocked || !status.version;
  const changes = useMemo(() => dirty && baseline && (review || page !== "json")
    ? entry.editor?.describe(baseline.text, text) ?? ["替换配置文件"] : [], [dirty, baseline, entry, text, review, page]);
  function change(value?: string) {
    setDraft(value);
    setValidated(false);
    setIssue("");
  }
  function confirmDiscard(action: () => void) {
    if (!dirty) return action();
    modal.confirm({ title: "放弃尚未应用的更改？", content: "当前草稿将丢失，服务器配置不变。",
      okText: "放弃更改", okButtonProps: { danger: true }, cancelText: "继续编辑", onOk: action });
  }
  async function importJSON(input: File) {
    if (input.size > 512 * 1024) return setIssue("配置不能超过 512 KiB");
    setPending("import");
    try { change(await input.text()); }
    catch { setIssue("文件读取失败，请重新选择。"); }
    finally { setPending(undefined); }
  }
  async function run(action: StoreAction) {
    if (pending) return;
    setIssue("");
    setPending(action.type);
    try {
      if (action.type === "validate") {
        await storeAction(connection, app.id, action);
        setValidated(true);
        return;
      }
      if (action.type === "apply") {
        const saved = await storeAction<ConfigSnapshot>(connection, app.id, action);
        config.setData(saved);
        change();
        setReview(false);
        message.success(saved.state === "running" ? "配置已应用，服务已重启" : "配置已保存，可手动启动服务");
      } else {
        await storeAction(connection, app.id, action);
        if (action.type === "uninstall") {
          message.success(service ? "已卸载，原配置已保留" : "工具已卸载");
          close();
        } else if (service && (action.type === "start" || action.type === "stop")) {
          await config.refresh();
        }
      }
      if (page === "logs" && action.type !== "uninstall") await logs.refresh();
    } catch (reason) {
      setValidated(false);
      setIssue(appErrorMessage(reason));
    } finally {
      if (action.type !== "validate") await refresh();
      setPending(undefined);
    }
  }
  const confirmStop = () => modal.confirm({ title: `停止 ${app.name}？`, content: "现有连接会断开，配置将保留。",
    okText: "停止", okButtonProps: { danger: true }, cancelText: "取消", onOk: () => run({ type: "stop" }) });
  const confirmRemove = () => modal.confirm({ title: `卸载 ${app.name}？`,
    content: service ? "将移除程序及系统服务，保留配置文件以便重新安装。" : "将删除此商店安装的可执行文件。",
    okText: "卸载", okButtonProps: { danger: true }, cancelText: "取消", onOk: () => run({ type: "uninstall" }) });
  const reload = () => confirmDiscard(() => { change(); void refresh(); if (service) void config.refresh(); });
  const alert = issue || error || status.blocked || config.error;
  const showJSON = () => setPage("json");
  return <section className={styles.manager}>
    <div className={styles.line}>
      <Button type="text" icon={<ArrowLeft size={16} />} disabled={!!pending} onClick={() => confirmDiscard(close)}>应用商店</Button>
    </div>
    <div className={styles.header}>
      <div className={styles.line}>
        <span className={styles.icon}><Icon size={24} /></span>
        <Typography.Title level={4} style={{ margin: 0 }}>{app.name}</Typography.Title>
        <span className={styles.meta}>v{status.version}</span>
        <Tag color={running ? "success" : status.state === "failed" ? "error" : "default"}>{service ? serviceLabel(status) : "已安装"}</Tag>
      </div>
      <div className={styles.line}>
        {service && <>
          <span className={styles.descriptionText}>开机启动</span>
          <Switch size="small" checked={status.boot} aria-label="开机启动"
            disabled={blocked || (!status.configured && !status.boot)}
            onChange={value => void run({ type: value ? "enable" : "disable" })} />
          <Button disabled={blocked || dirty || (!running && !status.configured)} loading={pending === "stop" || pending === "start"}
            type={running ? "default" : "primary"} icon={running ? <Square size={14} /> : <Play size={14} />}
            onClick={() => running ? confirmStop() : void run({ type: "start" })}>{running ? "停止" : "启动"}</Button>
        </>}
        <Tooltip title="重新读取服务器状态和配置">
          <Button aria-label="重新读取服务器状态和配置" icon={<RefreshCw size={15} />} loading={loading} disabled={busy} onClick={reload} />
        </Tooltip>
        <Tooltip title={running ? "停止服务后可卸载" : "卸载"}>
          <Button aria-label="卸载" danger disabled={blocked || dirty || running} icon={<Trash2 size={15} />} onClick={confirmRemove} />
        </Tooltip>
      </div>
    </div>
    {alert && !review && <Alert type="error" showIcon title={alert} />}
    {!service ? <Descriptions bordered column={1} items={[
      { key: "source", label: "来源", children: app.repository },
      { key: "arch", label: "架构", children: status.arch },
      { key: "file", label: "程序路径", children: <Typography.Text copyable>{status.dir}/active</Typography.Text> },
    ]} /> : <>
      <Tabs activeKey={page} onChange={key => {
        setPage(key);
        if (key === "logs") void logs.refresh();
      }} items={[
        ...(entry.editor?.tabs.map(({ key, label, icon: TabIcon }) => ({
          key, label: <Space><TabIcon size={15} />{label}</Space>,
        })) ?? []),
        { key: "logs", label: <Space><ScrollText size={15} />运行日志</Space> },
        { key: "json", label: <Space><Braces size={15} />JSON 配置</Space> },
      ]} />
      {page === "logs" ? <>
        <div className={styles.header}><span className={styles.meta}>最近 100 条</span>
          <Button loading={logs.loading} icon={<RefreshCw size={15} />} onClick={() => void logs.refresh()}>刷新</Button>
        </div>
        {logs.error && <Alert type="error" showIcon title={logs.error} />}
        <pre className={styles.log}>{logs.data?.text || (logs.loading ? "正在读取…" : "暂无日志")}</pre>
      </> : !baseline ? (config.loading && <Spin />) : page === "json" || !Editor ? <>
        <div className={styles.header}>
          <Typography.Text type="secondary">配置可能包含用户凭据，请勿公开分享。</Typography.Text>
          <input hidden type="file" ref={file} accept=".json,application/json" onChange={event => {
            const selected = event.target.files?.[0];
            event.target.value = "";
            if (selected) confirmDiscard(() => void importJSON(selected));
          }} />
          <Button disabled={blocked} icon={<FileUp size={15} />} onClick={() => file.current?.click()}>导入 JSON</Button>
        </div>
        <Input.TextArea spellCheck={false} className={styles.code} rows={16} value={text} readOnly={blocked}
          onChange={e => change(e.target.value)} placeholder="粘贴或导入 JSON 配置" aria-label="JSON 配置" />
      </> : <Editor connection={connection} text={text} dirty={dirty} locked={blocked || !!config.error}
        page={page} change={change} navigate={setPage} openJSON={showJSON} />}
      {dirty && <div className={styles.draft}>
        <Space><FileClock size={16} />{page === "json" ? "JSON 配置尚未应用" : `${changes.length} 项更改尚未应用`}</Space>
        <Space wrap>
          <Button type="text" disabled={locked} onClick={() => confirmDiscard(() => change())}>放弃更改</Button>
          <Button type="primary" disabled={blocked || !text.trim() || !!config.error}
            onClick={() => { setValidated(false); setIssue(""); setReview(true); }}>查看并应用</Button>
        </Space>
      </div>}
      <ScopedModal open={review} title="核对配置变更" cancelText="返回修改"
        closable={!pending} cancelButtonProps={{ disabled: !!pending }} onCancel={() => { if (!pending) setReview(false); }}
        confirmLoading={!!pending} okButtonProps={{ icon: validated ? <CircleCheck size={16} /> : <ShieldCheck size={16} />,
          disabled: blocked || !baseline || !dirty || baseline.state !== status.state }}
        okText={!validated ? "校验草稿" : running ? "应用并重启" : "应用配置"}
        onOk={() => baseline && void run({ type: validated ? "apply" : "validate", text, expected: baseline.revision })}>
        <div className={styles.dialog}>
          <ul className={styles.changes}>{changes.map((item, i) => <li key={i}>{item}</li>)}</ul>
          {review && entry.editor?.warnings?.(text).map(item => <Alert key={item} showIcon type="warning" title={item} />)}
          {validated && <Alert type="success" showIcon title="服务器已校验草稿" />}
          <Alert type="info" showIcon title={running ? "应用时将重启服务，现有连接会短暂中断。新配置启动失败时会尝试恢复原配置。" : "应用后服务保持停止，可手动启动。"} />
          {(alert || baseline?.state !== status.state) && <Alert type="error" showIcon title={alert || "服务状态已改变，请重新读取后再试。"} />}
        </div>
      </ScopedModal>
    </>}
  </section>;
}
