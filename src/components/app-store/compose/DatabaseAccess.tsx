import { tr } from "../../../i18n";
import { useCallback, useState } from "react";
import { useStoreMenuGuard } from "../storeMenu";
import { Alert, App, Button, Input, Space, Table, Tag, Tooltip, Typography } from "antd";
import { Database, KeyRound, Link2, Plus, Unplug } from "lucide-react";
import { usePanelData } from "../../../hooks/usePanelData";
import { appErrorMessage } from "../../../utils/errors";
import { ScopedModal } from "../../../utils/tabScopedModal";
import { admins, loadForward, toggleForward, validDatabaseName, type DatabaseRow } from "./database";
import { SkeletonBar } from "../../Loading";
import { McpForwardTag } from "../../McpForwardTag";
import type { DatabaseActions } from "./DatabaseConsole";
import css from "./Compose.module.css";

export function useDatabaseForward(sessionId: string | undefined, target: string | undefined, reload: number) {
  const load = useCallback(() => loadForward(sessionId!, target!), [sessionId, target]);
  const state = usePanelData(sessionId && target ? `${sessionId}/${target}` : undefined, load, { pollMs: 5000, refreshKey: reload });
  return { ...state, active: !state.error && state.data?.enabled ? state.data : undefined };
}

export function DatabaseAccess({ engine, locked, ready, run, confirm, data, reading, target, sessionId, address, forward }: DatabaseActions & {
  reading: boolean; target?: string; sessionId?: string; address: string; forward: ReturnType<typeof useDatabaseForward>;
}) {
  const { message } = App.useApp();
  const [changing, setChanging] = useState(false);
  useStoreMenuGuard(changing);
  const active = forward.active;
  async function toggle() {
    if (!sessionId || !target) return;
    setChanging(true);
    try {
      await toggleForward(sessionId, target, active?.id);
      await forward.refresh();
    } catch (e) {
      message.error(appErrorMessage(e));
    } finally { setChanging(false); }
  }
  return <>
    {target && <div className={css.runHeader}>
      {active ? <Space wrap>
        <Typography.Text type="secondary">{tr("本机连接地址")}</Typography.Text>
        <Typography.Text strong copyable={{ tooltips: [tr("复制本机连接地址"), tr("已复制")] }}>{address}</Typography.Text>
        <Tooltip title={tr("也可在「端口转发」中管理此隧道")}><Tag color="success">{tr("隧道已开启")}</Tag></Tooltip>
        {active.mcpManaged && <McpForwardTag />}
      </Space> : <Typography.Text type="secondary">{tr("开启 SSH 隧道后，可在本机连接数据库。")}</Typography.Text>}
      <Button type={active ? "default" : "primary"} icon={active ? <Unplug size={15}/> : <Link2 size={15}/>}
        loading={changing} disabled={!sessionId || forward.loading || (!active && (!ready || locked))} onClick={toggle}>
        {active ? tr("关闭隧道") : tr("开启 SSH 隧道")}
      </Button>
    </div>}
    {forward.error && <Alert showIcon type="warning" title={forward.error} />}
    <dl className={css.facts} aria-busy={reading}>
      <dt>{tr("管理员")}</dt><dd>{admins[engine]}</dd>
      <dt>{tr("客户端连接")}</dt><dd>{ready && reading ? <SkeletonBar width={56} /> : ready ? data?.connections ?? "—" : "—"}</dd>
      <dt>{tr("CPU · 内存")}</dt><dd>{ready && reading ? <SkeletonBar width={116} /> : ready ? data?.resources || "—" : "—"}</dd>
    </dl>
    <Space wrap>
      <Button disabled={locked} icon={<KeyRound size={15} />} onClick={() => void run({ kind: "password" })}>{tr("复制密码")}</Button>
      <Tooltip title={tr("连接串使用 {0}，包含管理员密码，请妥善保管", address)}>
        <Button disabled={locked || changing} onClick={() => void run({ kind: "password" }, address)}>{tr("复制连接串")}</Button>
      </Tooltip>
      {engine === "redis" && <Button danger type="text" disabled={!ready || locked}
        onClick={() => confirm(tr("重置 Redis 密码？"), tr("将生成新密码并重启服务。原密码立即失效，请更新使用此实例的客户端。"), { kind: "rotate" }, true)}>{tr("重置密码")}</Button>}
    </Space>
  </>;
}

export const nameHint = () => tr("使用 1 至 22 位小写字母、数字和下划线，以字母开头，避开系统库名。");

export function DatabaseList({ engine, data, locked, ready, confirm, run }: DatabaseActions) {
  const [name, setName] = useState<string>();
  const account = engine === "postgres" ? tr("登录角色") : tr("应用账号");
  const disabled = locked || !ready;
  const valid = !!name && validDatabaseName(name);
  return <section className={css.box}>
    <div className={css.runHeader}>
      <div className={css.heading}><Database size={17} />{tr("数据库")}</div>
      <Button type="primary" icon={<Plus size={15} />} disabled={disabled} onClick={() => setName("")}>{tr("创建数据库")}</Button>
    </div>
    <Typography.Text type="secondary">{engine === "postgres"
      ? tr("每个库可创建一个专用登录角色。") : tr("每个库可创建一个专用应用账号。")} {engine === "postgres"
      ? tr("授权范围为该库 public 模式的建表、表和序列操作。") : tr("授权范围为该库的全部权限，不含转授权。")} {tr("仅列出符合命名规则的非系统库。")}</Typography.Text>
    <Table<DatabaseRow> rowKey="name" size="small" scroll={{ x: 580 }}
      locale={{ emptyText: ready ? tr("暂无可管理的数据库") : tr("启动服务后可查看数据库") }}
      dataSource={data?.databases ?? []} pagination={{ hideOnSinglePage: true, pageSize: 10 }}
      columns={[
        { title: tr("数据库"), dataIndex: "name" },
        { title: account, render: (_, row) => row.login
          ? <Space wrap><Typography.Text copyable>{row.login}</Typography.Text>
            {row.enabled ? <Tag color="success">{tr("可登录")}</Tag> : <Tag>{tr("已停用")}</Tag>}</Space> : tr("未授权") },
        { title: tr("操作"), align: "right", render: (_, row) => <Space>
          <Button size="small" disabled={disabled} onClick={() => row.enabled
            ? confirm(tr("停用 {0}？", row.login), tr("禁止该账号后续登录，现有连接不会断开。"), { kind: "revoke", name: row.name }, true)
            : confirm(tr("授权访问 {0}？", row.name), tr("将{0}专用{1}并生成新密码。密码仅显示一次。", row.login ? tr("重新启用") : tr("创建"), account), { kind: "grant", name: row.name })}>
            {row.enabled ? tr("停用") : row.login ? tr("重新授权") : tr("授权")}
          </Button>
          <Tooltip title={row.enabled ? tr("请先停用应用账号") : tr("删除数据库和专用账号")}>
            <Button size="small" danger disabled={disabled || row.enabled} onClick={() => confirm(tr("永久删除 {0}？", row.name),
              tr("将删除此数据库的全部数据及专用账号，无法撤销。请先确认已备份。"), { kind: "drop", name: row.name }, true)}>{tr("删除")}</Button>
          </Tooltip>
        </Space> },
      ]} />
    {name !== undefined && <ScopedModal open title={tr("创建数据库")} okText={tr("创建")} cancelText={tr("取消")}
      onCancel={() => setName(undefined)} okButtonProps={{ disabled: disabled || !valid }}
      onOk={async () => { if (valid && await run({ kind: "create", name })) setName(undefined); }}>
      <div className={css.field}>
        <Input autoFocus value={name} autoComplete="off" placeholder={tr("数据库名称，例如 shop")} maxLength={22}
          onChange={e => setName(e.target.value)} />
        <Typography.Text type={name && !valid ? "danger" : "secondary"}>{nameHint()}</Typography.Text>
      </div>
    </ScopedModal>}
  </section>;
}
