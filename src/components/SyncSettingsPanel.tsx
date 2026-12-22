import { Alert, App, Button, Divider, Form, Input, List, Popconfirm, QRCode, Space, Typography } from "antd";
import { Fingerprint, History, RefreshCw, ShieldCheck } from "lucide-react";
import { useCallback, useState } from "react";
import { type ConfigSync, type Credentials, type SyncStatus, serverKey } from "../hooks/useConfigSync";
import { usePanelData } from "../hooks/usePanelData";
import { qrCodeColors } from "../theme/palettes";
import { PanelData } from "./PanelData";

type Version = { revision: number; stamp: number };
type HostKeyReport = {
  count: number;
  rows: {
    id: string; name: string; endpoint: string; fingerprint: string;
    local: string | null; conflict: boolean; eligible: boolean; unverified: boolean;
  }[];
};
type ConflictDetail = {
  version: string;
  currentDeleted: boolean;
  savedDeleted: boolean;
  fields: { field: string; current: string; saved: string }[];
};
type Setup = { ticket: string; uri: string; secret: string };

export function SyncSettingsPanel({ sync }: { sync: ConfigSync }) {
  const { message } = App.useApp();
  const [form] = Form.useForm<Credentials>();
  const [needsCode, setNeedsCode] = useState(false);
  const [working, setWorking] = useState(false);
  const s = sync.status;
  async function perform(task: () => Promise<void>) {
    setWorking(true);
    try {
      await task();
    } catch (e) {
      message.error(String(e));
    } finally {
      setWorking(false);
    }
  }
  async function authenticate(register: boolean) {
    const values = await form.validateFields();
    await perform(async () => {
      const ok = await sync.authenticate({ ...values, code: values.code?.trim() || "" }, register);
      setNeedsCode(!ok);
      if (ok) form.resetFields(["password", "code"]);
    });
  }
  if (!s)
    return (
      <Form
        form={form}
        layout="vertical"
        className="sync-settings-form"
        initialValues={{ server: localStorage.getItem(serverKey) ?? "" }}
        onValuesChange={(v) => {
          if ("server" in v || "username" in v) setNeedsCode(false);
        }}
        onFinish={() => void authenticate(false)}
      >
        <Form.Item name="server" label="同步服务器" extra="请填写你信任的自建同步服务地址。无需同步时可留空。" rules={[{ required: true, whitespace: true }]}>
          <Input placeholder="https://sync.example.com" />
        </Form.Item>
        <div className="sync-account-row">
          <Form.Item name="username" label="用户名 / 邮箱" rules={[{ required: true }]}>
            <Input autoComplete="username" />
          </Form.Item>
          <Form.Item name="password" label="账号密码" rules={[{ required: true }]}>
            <Input.Password autoComplete="current-password" />
          </Form.Item>
        </div>
        {needsCode && (
          <Form.Item name="code" label="动态验证码或恢复码" rules={[{ required: true }]}>
            <Input autoComplete="one-time-code" autoFocus />
          </Form.Item>
        )}
        <Typography.Paragraph type="secondary">
          首次启用会合并本机配置。SSH 凭据、服务器指纹、MCP 连接 ID、脚本和 CA 私钥均在本机加密后上传。新设备需单独授权 MCP。
        </Typography.Paragraph>
        {sync.error && <Alert type="error" showIcon title={sync.error} />}
        <Space wrap>
          <Button type="primary" htmlType="submit" loading={working}>
            登录并启用同步
          </Button>
          <Button disabled={working} onClick={() => void authenticate(true).catch(() => {})}>
            注册并启用
          </Button>
        </Space>
      </Form>
    );

  return (
    <SignedInSettings key={JSON.stringify([s.server, s.username])} sync={sync} s={s} working={working} perform={perform} />
  );
}

function SignedInSettings({ sync, s, working, perform }: {
  sync: ConfigSync;
  s: SyncStatus;
  working: boolean;
  perform: (task: () => Promise<void>) => Promise<void>;
}) {
  const [security, setSecurity] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const [showKeys, setShowKeys] = useState(false);
  const readKeys = useCallback(() => sync.action<HostKeyReport>("hostKeys"), [sync.action]);
  const keys = usePanelData(showKeys ? JSON.stringify([s.revision, sync.changeNumber]) : undefined, readKeys);
  const report = keys.data;
  const [selected, setSelected] = useState<string>();
  const conflict = s.conflicts.find((c) => c.id === selected);
  const readHistory = useCallback(() => sync.action<Version[]>("history"), [sync.action]);
  const versions = usePanelData(showHistory ? String(s.revision) : undefined, readHistory);
  const inspect = useCallback(() => sync.action<ConflictDetail>("inspect", { id: selected }), [sync.action, selected]);
  const detail = usePanelData(conflict ? JSON.stringify([conflict.id, s.revision, sync.changeNumber]) : undefined, inspect);
  const difference = detail.data;
  const busy = working || sync.busy;
  const date = (time: number) => new Date(time * 1000).toLocaleString();
  return (
    <div className="sync-settings-panel sync-settings-form">
      <div className="sync-remote-status">
        <div>
          <Typography.Text strong>{s.username}</Typography.Text>
          <br />
          <Typography.Text type="secondary">{s.server}</Typography.Text>
        </div>
        <Button
          disabled={busy}
          onClick={() =>
            void perform(async () => {
              await sync.action("logout");
            })
          }
        >
          退出账号
        </Button>
      </div>
      <div className="sync-remote-status">
        <div>
          <Typography.Text strong>
            {sync.busy ? "正在同步…" : s.pending ? `待上传 ${s.pending} 项` : "已启用自动同步"}
          </Typography.Text>
          <br />
          <Typography.Text type="secondary">
            {s.lastSync ? `上次成功 ${date(s.lastSync)} · 版本 ${s.revision}` : "等待首次同步"}
          </Typography.Text>
        </div>
        <Button
          type="primary"
          icon={<RefreshCw size={15} />}
          loading={sync.busy}
          disabled={working}
          onClick={() => void sync.run()}
        >
          立即同步
        </Button>
      </div>
      {(sync.error || s.localError) && <Alert type="error" showIcon title={sync.error || s.localError} />}
      <Space wrap>
        <Button icon={<Fingerprint size={15} />} onClick={() => setShowKeys(!showKeys)}>
          核对服务器指纹
        </Button>
        <Button icon={<ShieldCheck size={15} />} onClick={() => setSecurity(!security)}>
          账号安全 · 2FA {s.mfa ? "已开启" : "未开启"}
        </Button>
        <Button
          icon={<History size={15} />}
          disabled={busy}
          onClick={() => setShowHistory(!showHistory)}
        >
          版本历史
        </Button>
      </Space>
      {showKeys && (
        <PanelData state={keys}>
          {report && (
            <List
              size="small"
              header="仅信任你已在其他设备核验过的指纹。连接时是否自动确认匹配的同步指纹，可在「偏好设置 → 服务器指纹」中调整。"
              dataSource={report.rows}
              locale={{ emptyText: "暂无待确认的服务器指纹" }}
              renderItem={(row) => (
                <List.Item key={row.id}>
                  <Space orientation="vertical" size={2}>
                    <Typography.Text strong>{row.name} · {row.endpoint}</Typography.Text>
                    <Typography.Text code copyable>{row.fingerprint}</Typography.Text>
                    {row.local && <Typography.Text type="secondary">本机信任的指纹　{row.local}</Typography.Text>}
                    {!row.eligible && (
                      <Typography.Text type="warning">
                        {row.conflict ? "存在冲突，请在连接时单独核对" : row.unverified ? "来自导入文件，请在连接时单独核对" : "等待同步完成"}
                      </Typography.Text>
                    )}
                  </Space>
                </List.Item>
              )}
              footer={report.count > 0 && (
                <Popconfirm
                  title={`在本机信任 ${report.count} 台服务器的指纹？`}
                  description="仅对本次核对过且无冲突的同步指纹生效。指纹变化时会再次询问。"
                  okText="确认信任" cancelText="取消"
                  onConfirm={() => perform(async () => {
                    try {
                      await sync.action("trustHostKeys", { report });
                    } finally {
                      await keys.refresh();
                    }
                  })}
                >
                  <Button disabled={busy || keys.loading || Boolean(keys.error)}>信任已同步的指纹（{report.count}）</Button>
                </Popconfirm>
              )}
            />
          )}
        </PanelData>
      )}
      {security && <SecuritySettings sync={sync} />}
      {showHistory && (
        <PanelData state={versions}>
          <List
            size="small"
            header="最近五个版本"
            dataSource={versions.data}
            locale={{ emptyText: "尚无提交记录" }}
            renderItem={(v) => (
              <List.Item
                actions={[
                  <Popconfirm
                    key="restore"
                    title={`恢复版本 ${v.revision}？`}
                    description="恢复结果会作为新版本同步到其他设备。已删除的 MCP 连接 ID 不会恢复。"
                    onConfirm={() =>
                      perform(async () => {
                        await sync.action("restore", { revision: v.revision });
                      })
                    }
                  >
                    <Button size="small" disabled={busy || v.revision === s.revision}>
                      恢复
                    </Button>
                  </Popconfirm>,
                ]}
              >
                版本 {v.revision} · {date(v.stamp)}
              </List.Item>
            )}
          />
        </PanelData>
      )}
      {s.conflicts.length > 0 && (
        <List
          size="small"
          header={`待处理冲突（${s.conflicts.length}）`}
          dataSource={s.conflicts}
          renderItem={(c) => (
            <List.Item
              actions={[
                <Button
                  key="inspect"
                  size="small"
                  disabled={busy}
                  onClick={() => setSelected(c.id)}
                >
                  查看差异
                </Button>,
              ]}
            >
              {c.name}
            </List.Item>
          )}
        />
      )}
      {conflict && (
        <PanelData state={detail}>
          {difference && (
            <section aria-label="冲突差异">
              <Typography.Text strong>
                当前版本{difference.currentDeleted && "（已删除）"} / 冲突版本
                {difference.savedDeleted && "（已删除）"}
              </Typography.Text>
              <List
                size="small"
                dataSource={difference.fields}
                renderItem={(row) => (
                  <List.Item>
                    <List.Item.Meta
                      title={row.field}
                      description={
                        <div className="sync-difference">
                          <pre>{row.current}</pre>
                          <pre>{row.saved}</pre>
                        </div>
                      }
                    />
                  </List.Item>
                )}
              />
              <Space key={difference.version}>
                {[false, true].map((useSaved) => (
                  <Popconfirm
                    key={String(useSaved)}
                    title={useSaved ? "将保留的版本应用到当前配置？" : "保留当前配置并移除此冲突记录？"}
                    onConfirm={() => perform(async () => {
                      try {
                        await sync.action("resolve", { id: conflict.id, useSaved, version: difference.version });
                        setSelected(undefined);
                      } catch (error) {
                        await detail.refresh();
                        throw error;
                      }
                    })}
                  >
                    <Button size="small" disabled={busy || detail.loading || Boolean(detail.error)}>
                      {useSaved ? "使用冲突版本" : "保留当前"}
                    </Button>
                  </Popconfirm>
                ))}
              </Space>
            </section>
          )}
        </PanelData>
      )}
    </div>
  );
}

function SecuritySettings({ sync }: { sync: ConfigSync }) {
  const { message } = App.useApp();
  const [form] = Form.useForm<{ password: string; code: string; newPassword: string }>();
  const [setup, setSetup] = useState<Setup | null>(null);
  const [codes, setCodes] = useState<string[]>([]);
  const [working, setWorking] = useState(false);
  const enabled = sync.status?.mfa;
  async function submit(action: "setup" | "enable" | "disable" | "password") {
    const fields: ("code" | "password" | "newPassword")[] = action === "enable" ? ["code"] : ["password"];
    if (enabled) fields.push("code");
    if (action === "password") fields.push("newPassword");
    const values = await form.validateFields(fields);
    setWorking(true);
    try {
      if (action === "setup") {
        setSetup(await sync.action<Setup>(action, values));
        form.resetFields(["code", "password"]);
      } else {
        const result = await sync.action<{ codes?: string[] }>(action, { ...values, ticket: setup?.ticket });
        setCodes(result.codes ?? []);
        setSetup(null);
        form.resetFields();
        message.success(action === "password" ? "账号密码已更新" : "双重验证设置已更新");
      }
    } catch (error) {
      if (action === "enable") setSetup(null);
      message.error(String(error));
    } finally {
      setWorking(false);
    }
  }
  const act = (name: Parameters<typeof submit>[0]) => () => void submit(name).catch(() => {});
  return (
    <Form form={form} layout="vertical" className="sync-security-form">
      <Divider>账号安全</Divider>
      {codes.length > 0 && (
        <Alert
          type="success"
          title="请离线保存这些一次性恢复码"
          description={
            <>
              <Typography.Paragraph copyable={{ text: codes.join("\n") }}>
                <code>{codes.join("  ")}</code>
              </Typography.Paragraph>
              <Button size="small" onClick={() => setCodes([])}>
                已保存
              </Button>
            </>
          }
        />
      )}
      {setup ? (
        <>
          <Typography.Paragraph>用验证器扫描二维码，或手动输入密钥。</Typography.Paragraph>
          <QRCode
            value={setup.uri}
            type="svg"
            style={{ width: "min(288px, 100%)", height: "auto" }}
            {...qrCodeColors}
            marginSize={4}
            bordered={false}
          />
          <Typography.Text code copyable>
            {setup.secret}
          </Typography.Text>
        </>
      ) : (
        <Form.Item name="password" label="当前账号密码" rules={[{ required: true }]}>
          <Input.Password autoComplete="current-password" />
        </Form.Item>
      )}
      {(setup || enabled) && (
        <Form.Item
          name="code"
          label={setup ? "验证器动态码" : "动态验证码或恢复码"}
          rules={[{ required: true }]}
        >
          <Input autoComplete="one-time-code" />
        </Form.Item>
      )}
      <Space>
        {setup ? (
          <>
            <Button loading={working} onClick={act("enable")}>
              验证并开启
            </Button>
            <Button onClick={() => setSetup(null)}>取消绑定</Button>
          </>
        ) : (
          <Button loading={working} onClick={act(enabled ? "disable" : "setup")}>
            {enabled ? "关闭双重验证" : "绑定验证器"}
          </Button>
        )}
      </Space>
      {!setup && (
        <>
          <Divider />
          <Form.Item name="newPassword" label="新账号密码" rules={[{ required: true, min: 8 }]}>
            <Input.Password autoComplete="new-password" />
          </Form.Item>
          <Button loading={working} onClick={act("password")}>
            修改账号密码
          </Button>
          <Typography.Paragraph type="secondary">
            恢复码用于找回第二步验证。忘记账号密码后，请从仍保有配置的设备恢复数据。
          </Typography.Paragraph>
        </>
      )}
    </Form>
  );
}
