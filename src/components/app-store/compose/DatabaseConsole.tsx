import { localizeMessage, mark, tr } from "../../../i18n";
import { useCallback, useRef, useState, type ReactNode } from "react";
import { Alert, App, Tabs, Typography } from "antd";
import type { ConnectionPayload } from "../../../types";
import { usePanelData } from "../../../hooks/usePanelData";
import { appErrorMessage } from "../../../utils/errors";
import { useStoreIssue } from "../useStoreIssue";
import { ScopedModal, useScopedModal } from "../../../utils/tabScopedModal";
import { copyTextToClipboard } from "../../../utils/clipboard";
import { LoadingStatus, ReadStatus } from "../../Loading";
import { PanelData } from "../../PanelData";
import type { StoreApp } from "../store";
import { composeAction, type ComposeStatus } from "./model";
import { proxyTarget, type Binding } from "./binding";
import { type Engine, type DatabaseOperation, type DatabaseResult, connectionUri, databaseAddress } from "./database";
import { DatabaseAccess, DatabaseList, useDatabaseForward } from "./DatabaseAccess";
import { DatabaseBackups } from "./DatabaseBackups";
import { DatabaseSettings } from "./DatabaseSettings";
import css from "./Compose.module.css";

type Props = {
  app: StoreApp;
  connection: ConnectionPayload;
  sessionId?: string;
  engine: Engine;
  binding: Binding;
  containerPort: number;
  status: ComposeStatus;
  revision: number;
  reload: number;
  locked: boolean;
  setBusy: (busy: boolean) => void;
  refresh: () => Promise<void>;
  renderOverview: (access: ReactNode, indicator?: ReactNode) => ReactNode;
};

export type DatabaseActions = {
  engine: Engine;
  data?: DatabaseResult;
  locked: boolean;
  ready: boolean;
  run: (op: DatabaseOperation, address?: string) => Promise<boolean>;
  confirm: (title: string, content: string, op: DatabaseOperation, danger?: boolean) => void;
};

export function DatabaseConsole({ engine, app, sessionId, connection, binding, containerPort, status, revision,
  locked, setBusy, reload, refresh, renderOverview }: Props) {
  const [tab, setTab] = useState("overview");
  const [issue, setIssue] = useStoreIssue();
  const [pending, setPending] = useState("");
  const [login, setLogin] = useState<{ username: string; password: string; database: string }>();
  const changing = useRef(false);
  const modal = useScopedModal();
  const { message } = App.useApp();
  const request = useCallback(async (operation: DatabaseOperation) => {
    const result = await composeAction(connection, app.id, revision,
      { type: "database", instance: status.instance!, operation });
    return result.database ?? {};
  }, [app.id, connection, revision, status.instance]);
  const load = useCallback(() => request({ kind: "overview" }), [request]);
  const overview = usePanelData(status.blocked ? undefined : status.instance, load,
    { refreshKey: `${reload}:${revision}:${status.tag}:${status.state}` });
  const { data } = overview;
  const target = proxyTarget(binding);
  const forward = useDatabaseForward(sessionId, target, reload);
  const address = forward.active?.listenAddr ?? databaseAddress(binding, containerPort);

  async function run(op: DatabaseOperation, copyAddress?: string) {
    if (locked || changing.current || !status.instance) return false;
    changing.current = true;
    setBusy(true);
    setPending(op.kind);
    setIssue();
    try {
      const result = await request(op);
      if (op.kind === "password") {
        if (!result.password) throw new Error(mark("未取得密码，请刷新后重试。"));
        await copyTextToClipboard(copyAddress ? connectionUri(engine, copyAddress, result.password) : result.password);
        message.success(copyAddress ? tr("已复制含密码的连接串") : tr("已复制密码"));
      } else if (op.kind === "grant" && result.username && result.password) {
        setLogin({ username: result.username, password: result.password, database: op.name });
      } else {
        message.success(op.kind === "restore" && op.name ? tr("已恢复到新库 {0}", op.name) : tr("操作已完成"));
      }
      return true;
    } catch (error) {
      setIssue(error);
      message.error(appErrorMessage(error));
      return false;
    } finally {
      try {
        if (op.kind !== "password") {
          if (["rotate", "configure", "restore"].includes(op.kind)) await refresh();
          await overview.refresh();
        }
      } finally {
        changing.current = false;
        setBusy(false);
        setPending("");
      }
    }
  }
  const actions: DatabaseActions = {
    engine, data, locked: locked || !!pending || !data || !!overview.error, ready: status.state === "healthy",
    run,
    confirm: (title, content, op, danger = false) => modal.confirm({
      title, content, okText: tr("确认"), cancelText: tr("取消"), okButtonProps: { danger },
      onOk: async () => { await run(op); },
    }),
  };
  return <>
    <Tabs activeKey={tab} onChange={setTab} items={[
      { key: "overview", label: tr("概览与连接") },
      ...(engine === "redis" ? [] : [{ key: "databases", label: engine === "mysql" ? tr("数据库与账号") : tr("数据库与角色") }]),
      { key: "backups", label: tr("备份与恢复") }, { key: "settings", label: tr("参数配置") },
    ]} />
    {(issue || data?.warning) && <Alert showIcon type="warning" title={issue || localizeMessage(data?.warning ?? "")} />}
    {tab === "overview" ? renderOverview(
      <DatabaseAccess {...actions} reading={overview.loading && !data} sessionId={sessionId}
        target={target} address={address} forward={forward} />,
      pending ? <LoadingStatus label={tr("正在处理")} /> : <ReadStatus state={overview} label={tr("正在读取指标")} />
    ) : <>
      {pending && <LoadingStatus label={tr("正在处理")} />}
      {!status.blocked && <PanelData state={overview} layout={tab === "settings" ? "details" : "table"} label={tr("正在读取数据库信息")}>
        {tab === "databases" && <DatabaseList {...actions} />}
        {tab === "backups" && <DatabaseBackups {...actions} connection={connection} dir={status.dir} />}
        {tab === "settings" && data?.config && <DatabaseSettings {...actions} config={data.config} />}
      </PanelData>}
    </>}
    {login && <ScopedModal open title={tr("应用账号已授权")} onCancel={() => setLogin(undefined)} onOk={() => setLogin(undefined)}
      okText={tr("已保存")} cancelButtonProps={{ hidden: true }}>
      <div className={css.field}>
        <Alert type="info" showIcon title={tr("请妥善保存密码，关闭后将无法再次查看。")}/>
        <dl className={css.facts}>
          <dt>{tr("数据库")}</dt><dd>{login.database}</dd>
          <dt>{tr("用户名")}</dt><dd><Typography.Text copyable>{login.username}</Typography.Text></dd>
          <dt>{tr("密码")}</dt><dd><Typography.Text copyable>{login.password}</Typography.Text></dd>
          <dt>{tr("连接串")}</dt><dd><Typography.Text copyable={{ text: connectionUri(engine, address, login.password, login.database, login.username) }}>
            {address} {tr("（含密码）")}</Typography.Text></dd>
        </dl>
      </div>
    </ScopedModal>}
  </>;
}
