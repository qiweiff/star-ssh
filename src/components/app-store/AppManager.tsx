import { getLocale, tr } from "../../i18n";
import { PanelLoading } from "../Loading";
import { useMemo, useRef, useState } from "react";
import { Alert, Button, Descriptions, Input, Space, Tabs, Tag, Tooltip, Typography } from "antd";
import { ArrowLeft, Braces, CircleCheck, FileClock, FileUp, RefreshCw, ScrollText, ShieldCheck, Trash2 } from "lucide-react";
import { appErrorMessage } from "../../utils/errors";
import { ScopedModal } from "../../utils/tabScopedModal";
import { serviceIds, serviceLabel } from "./store";
import { useAppManager, type AppManagerProps } from "./useAppManager";
import { useStoreMenuGuard } from "./storeMenu";
import { ServiceControls, ServiceLogs } from "./ServiceControls";
import styles from "./AppStorePanel.module.css";

export function AppManager(props: AppManagerProps) {
  const { app, entry, connection, status, loading, close } = props;
  const Icon = entry.icon;
  const Editor = entry.editor?.component;
  const services = serviceIds(app.id);
  const [service, setService] = useState<string | undefined>(services[0]);
  const [page, setPage] = useState(entry.editor?.tabs[0]?.key ?? "json");
  const [draft, setDraft] = useState<string>();
  const [review, setReview] = useState(false);
  const [validated, setValidated] = useState(false);
  const file = useRef<HTMLInputElement>(null);
  const controller = useAppManager(props, service, page === "logs");
  const { info, baseline, busy, locked, editLocked, pending, running, alert, setIssue } = controller;
  const text = draft ?? baseline?.text ?? "";
  const dirty = baseline !== undefined && text !== baseline.text;
  useStoreMenuGuard(!!pending, dirty);
  const locale = getLocale();
  const changes = useMemo(() => dirty && baseline && (review || page !== "json")
    ? entry.editor?.describe(baseline.text, text) ?? [tr("替换配置文件")] : [], [dirty, baseline, entry, text, review, page, locale]);
  const warnings = useMemo(() => baseline && (review || page !== "logs")
    ? entry.editor?.warnings?.(text, { original: baseline.text, review, version: status.version }).map(item =>
      <Alert key={item} showIcon type="warning" title={item} />) : null, [baseline, entry, text, review, page, status.version, locale]);
  const logWarning = page === "logs" && entry.editor?.logWarning?.(controller.logs.data?.text ?? "");
  function change(value?: string) {
    setDraft(value);
    setValidated(false);
    setIssue("");
  }

  function confirmDiscard(action: () => void) {
    controller.confirmDiscard(dirty, action);
  }
  async function importJSON(input: File) {
    if (input.size > 512 * 1024) return setIssue(tr("配置不能超过 512 KiB"));
    try { await controller.perform("import", async () => change(await input.text())); }
    catch { setIssue(tr("文件读取失败，请重新选择。")); }
  }
  async function submit() {
    try {
      await controller.submit(validated ? "apply" : "validate", text);
      if (validated) {
        change();
        setReview(false);
      } else setValidated(true);
    } catch (reason) {
      setValidated(false);
      setIssue(appErrorMessage(reason));
    }
  }
  const reload = () => confirmDiscard(() => { change(); controller.reload(); });
  const showJSON = () => setPage("json");
  return <section className={styles.manager}>
    <div className={styles.line}>
      <Button type="text" icon={<ArrowLeft size={16} />} disabled={!!pending} onClick={() => confirmDiscard(close)}>{tr("应用商店")}</Button>
    </div>
    <div className={styles.header}>
      <div className={styles.line}>
        <span className={styles.icon}><Icon size={24} /></span>
        <Typography.Title level={4} style={{ margin: 0 }}>{app.name}</Typography.Title>
        <span className={styles.meta}>v{status.version}</span>
        <Tag color={running ? "success" : info?.state === "failed" ? "error" : "default"}>{info ? serviceLabel(info) : service ? tr("不可用") : tr("已安装")}</Tag>
      </div>
      <div className={styles.line}>
        {service && <ServiceControls controller={controller} dirty={dirty} title={services.length > 1 ? service : app.name} />}
        <Tooltip title={tr("重新读取服务器状态和配置")}>
          <Button aria-label={tr("重新读取服务器状态和配置")} icon={<RefreshCw size={15} />} loading={loading} disabled={busy} onClick={reload} />
        </Tooltip>
        <Tooltip title={status.state === "running" ? tr("停止服务后可卸载") : tr("卸载")}>
          <Button aria-label={tr("卸载")} danger disabled={controller.removeLocked || dirty} icon={<Trash2 size={15} />} onClick={() => controller.confirmRemove()} />
        </Tooltip>
      </div>
    </div>
    {alert && !review && <Alert type="error" showIcon title={alert} action={!baseline && controller.config.error &&
      <Button size="small" disabled={busy} onClick={controller.reload}>{tr("重试")}</Button>} />}
    {!service ? <Descriptions bordered column={1} items={[
      { key: "source", label: tr("来源"), children: app.repository },
      { key: "arch", label: tr("架构"), children: status.arch },
      { key: "file", label: tr("程序路径"), children: <Typography.Text copyable>{status.dir}/active</Typography.Text> },
    ]} /> : <>
      {services.length > 1 && <Tabs activeKey={service} items={services.map(key => ({ key, label: key, disabled: !!pending }))}
        onChange={key => confirmDiscard(() => { change(); setService(key); })} />}
      <Tabs activeKey={page} onChange={setPage} items={[
        ...(entry.editor?.tabs.map(({ key, label, icon: TabIcon }) => ({
          key, label: <Space><TabIcon size={15} />{label}</Space>,
        })) ?? []),
        { key: "logs", label: <Space><ScrollText size={15} />{tr("运行日志")}</Space> },
        { key: "json", label: <Space><Braces size={15} />{tr("JSON 配置")}</Space> },
      ]} />
      {!review && warnings}
      {logWarning && <Alert showIcon type="warning" title={logWarning} />}
      {page === "logs" ? <ServiceLogs logs={controller.logs} /> : !baseline ? (controller.config.loading && <PanelLoading layout="editor" label={tr("正在读取服务配置")}
      startedAt={controller.config.startedAt} stopWaiting={controller.config.stopWaiting} />) : page === "json" || !Editor ? <>
        <div className={styles.header}>
          <Typography.Text type="secondary">{tr("配置可能包含用户凭据，请勿公开分享。")}</Typography.Text>
          <input hidden type="file" ref={file} accept=".json,application/json" onChange={event => {
            const selected = event.target.files?.[0];
            event.target.value = "";
            if (selected) confirmDiscard(() => void importJSON(selected));
          }} />
          <Button disabled={editLocked} icon={<FileUp size={15} />} onClick={() => file.current?.click()}>{tr("导入 JSON")}</Button>
        </div>
        <Input.TextArea spellCheck={false} className={styles.code} rows={16} value={text} readOnly={editLocked}
          onChange={e => change(e.target.value)} placeholder={tr("粘贴或导入 JSON 配置")} aria-label={tr("JSON 配置")} />
      </> : <Editor connection={connection} version={status.version} text={text} dirty={dirty} locked={editLocked}
        page={page} change={change} navigate={setPage} openJSON={showJSON} />}
      {dirty && <div className={styles.draft}>
        <Space><FileClock size={16} />{page === "json" ? tr("JSON 配置尚未应用") : tr("{0} 项更改尚未应用", changes.length)}</Space>
        <Space wrap>
          <Button type="text" disabled={locked} onClick={() => confirmDiscard(() => change())}>{tr("放弃更改")}</Button>
          <Button type="primary" disabled={editLocked || !text.trim()}
            onClick={() => { setValidated(false); setIssue(""); setReview(true); }}>{tr("查看并应用")}</Button>
        </Space>
      </div>}
      <ScopedModal open={review} title={tr("核对配置变更")} cancelText={tr("返回修改")}
        closable={!pending} cancelButtonProps={{ disabled: !!pending }} onCancel={() => { if (!pending) setReview(false); }}
        confirmLoading={!!pending} okButtonProps={{ icon: validated ? <CircleCheck size={16} /> : <ShieldCheck size={16} />,
          disabled: editLocked || !dirty }}
        okText={!validated ? tr("校验草稿") : running ? tr("应用并重启") : tr("应用配置")}
        onOk={() => void submit()}>
        <div className={styles.dialog}>
          <ul className={styles.changes}>{changes.map((item, i) => <li key={i}>{item}</li>)}</ul>
          {review && warnings}
          {validated && <Alert type="success" showIcon title={tr("服务器已校验草稿")} />}
          <Alert type="info" showIcon title={running ? tr("应用时将重启服务，现有连接会短暂中断。新配置启动失败时会尝试恢复原配置。") : tr("应用后服务保持停止，可手动启动。")} />
          {alert && <Alert type="error" showIcon title={alert} />}
        </div>
      </ScopedModal>
    </>}
  </section>;
}
