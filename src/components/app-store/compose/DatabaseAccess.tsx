import { useCallback, useState } from "react";
import { Alert, App, Button, Input, Space, Table, Tag, Tooltip, Typography } from "antd";
import { Cable, Database, KeyRound, Link2, Plus, Unplug } from "lucide-react";
import { usePanelData } from "../../../hooks/usePanelData";
import { appErrorMessage } from "../../../utils/errors";
import { ScopedModal } from "../../../utils/tabScopedModal";
import { admins, loadForward, toggleForward, validDatabaseName, type DatabaseRow } from "./database";
import type { DatabaseActions } from "./DatabaseConsole";
import css from "./Compose.module.css";

export function useDatabaseForward(sessionId: string | undefined, target: string | undefined, reload: number) {
  const load = useCallback(() => loadForward(sessionId!, target!), [sessionId, target]);
  const state = usePanelData(sessionId && target ? `${sessionId}/${target}` : undefined, load, { pollMs: 5000, refreshKey: reload });
  return { ...state, active: !state.error && state.data?.enabled ? state.data : undefined };
}

export function DatabaseAccess({ engine, locked, ready, run, confirm, data, target, sessionId, address, forward }: DatabaseActions & {
  target?: string; sessionId?: string; address: string; forward: ReturnType<typeof useDatabaseForward>;
}) {
  const { message } = App.useApp();
  const [changing, setChanging] = useState(false);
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
  return <section className={css.box}>
    <div className={css.runHeader}>
      <div className={css.heading}><Cable size={17} />连接信息</div>
      {target && <Button type={active ? "default" : "primary"} icon={active ? <Unplug size={15}/> : <Link2 size={15}/>}
        loading={changing} disabled={!sessionId || forward.loading || (!active && (!ready || locked))} onClick={toggle}>
        {active ? "关闭隧道" : "开启 SSH 隧道"}
      </Button>}
    </div>
    {forward.error && <Alert showIcon type="warning" title={forward.error} />}
    <div className={css.recipe}>
      <Space wrap>
        <Typography.Text type="secondary">{active ? "本机连接地址" : target ? "服务器端地址" : "容器网络地址"}</Typography.Text>
        {active && <Tag color="success">隧道已开启</Tag>}
      </Space>
      <Typography.Text strong copyable>{address}</Typography.Text>
      <Typography.Text type="secondary">{active ? "在本机数据库客户端填写此地址。转发规则也可在「端口转发」中管理。"
        : target ? "开启隧道后可从本机连接，系统会自动分配空闲端口。" : "仅同一 Docker 网络可用。要从本机连接，请先修改监听方式。"}</Typography.Text>
    </div>
    <dl className={css.facts}>
      <dt>管理员</dt><dd>{admins[engine]}</dd>
      <dt>客户端连接</dt><dd>{ready ? data?.connections ?? "—" : "—"}</dd>
      <dt>CPU · 内存</dt><dd>{ready ? data?.resources || "—" : "—"}</dd>
    </dl>
    <Space wrap>
      <Button disabled={locked} icon={<KeyRound size={15} />} onClick={() => void run({ kind: "password" })}>复制密码</Button>
      <Tooltip title="连接串包含管理员密码，请妥善保管">
        <Button disabled={locked || changing} onClick={() => void run({ kind: "password" }, address)}>复制连接串</Button>
      </Tooltip>
      {engine === "redis" && <Button danger type="text" disabled={!ready || locked}
        onClick={() => confirm("重置 Redis 密码？", "将生成新密码并重启服务。原密码立即失效，请更新使用此实例的客户端。", { kind: "rotate" }, true)}>重置密码</Button>}
    </Space>
  </section>;
}

export const nameHint = "使用 1 至 22 位小写字母、数字和下划线，以字母开头，避开系统库名。";

export function DatabaseList({ engine, data, locked, ready, confirm, run }: DatabaseActions) {
  const [name, setName] = useState<string>();
  const account = engine === "postgres" ? "登录角色" : "应用账号";
  const disabled = locked || !ready;
  const valid = !!name && validDatabaseName(name);
  return <section className={css.box}>
    <div className={css.runHeader}>
      <div className={css.heading}><Database size={17} />数据库</div>
      <Button type="primary" icon={<Plus size={15} />} disabled={disabled} onClick={() => setName("")}>创建数据库</Button>
    </div>
    <Typography.Text type="secondary">每个库可创建一个专用{account}。{engine === "postgres"
      ? "授权范围为该库 public 模式的建表、表和序列操作。" : "授权范围为该库的全部权限，不含转授权。"} 仅列出符合命名规则的非系统库。</Typography.Text>
    <Table<DatabaseRow> rowKey="name" size="small" scroll={{ x: 580 }}
      locale={{ emptyText: ready ? "暂无可管理的数据库" : "启动服务后可查看数据库" }}
      dataSource={data?.databases ?? []} pagination={{ hideOnSinglePage: true, pageSize: 10 }}
      columns={[
        { title: "数据库", dataIndex: "name" },
        { title: account, render: (_, row) => row.login
          ? <Space wrap><Typography.Text copyable>{row.login}</Typography.Text>
            {row.enabled ? <Tag color="success">可登录</Tag> : <Tag>已停用</Tag>}</Space> : "未授权" },
        { title: "操作", align: "right", render: (_, row) => <Space>
          <Button size="small" disabled={disabled} onClick={() => row.enabled
            ? confirm(`停用 ${row.login}？`, "禁止该账号后续登录，现有连接不会断开。", { kind: "revoke", name: row.name }, true)
            : confirm(`授权访问 ${row.name}？`, `将${row.login ? "重新启用" : "创建"}专用${account}并生成新密码。密码仅显示一次。`, { kind: "grant", name: row.name })}>
            {row.enabled ? "停用" : row.login ? "重新授权" : "授权"}
          </Button>
          <Tooltip title={row.enabled ? "请先停用应用账号" : "删除数据库和专用账号"}>
            <Button size="small" danger disabled={disabled || row.enabled} onClick={() => confirm(`永久删除 ${row.name}？`,
              "将删除此数据库的全部数据及专用账号，无法撤销。请先确认已备份。", { kind: "drop", name: row.name }, true)}>删除</Button>
          </Tooltip>
        </Space> },
      ]} />
    {name !== undefined && <ScopedModal open title="创建数据库" okText="创建" cancelText="取消"
      onCancel={() => setName(undefined)} okButtonProps={{ disabled: disabled || !valid }}
      onOk={async () => { if (valid && await run({ kind: "create", name })) setName(undefined); }}>
      <div className={css.field}>
        <Input autoFocus value={name} autoComplete="off" placeholder="数据库名称，例如 shop" maxLength={22}
          onChange={e => setName(e.target.value)} />
        <Typography.Text type={name && !valid ? "danger" : "secondary"}>{nameHint}</Typography.Text>
      </div>
    </ScopedModal>}
  </section>;
}
