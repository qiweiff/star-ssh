import { Alert, App, Button, Divider, Form, Input, List, Popconfirm, QRCode, Space, Typography } from "antd";
import { ChevronRight, Globe, History, Layers, LogOut, RefreshCw, ShieldCheck, UserRound } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { type ConfigSync, type Credentials, type SyncStatus, serverKey } from "../hooks/useConfigSync";
import { usePanelData } from "../hooks/usePanelData";
import { qrCodeColors } from "../theme/palettes";
import { PanelData } from "./PanelData";
import { SettingsPage } from "./connection-manager/SettingsLayout";
import { ScopedModal } from "../utils/tabScopedModal";

type Version = { revision: number; stamp: number };
type ConflictDetail = {
  version: string;
  currentDeleted: boolean;
  savedDeleted: boolean;
  fields: { field: string; current: string; saved: string }[];
};
type Setup = { ticket: string; uri: string; secret: string };

export function SyncSettingsPanel({ sync, onOpenSecurity, prefill, onPrefilled }: {
  sync: ConfigSync; onOpenSecurity: () => void; prefill?: { url: string }; onPrefilled?: () => void;
}) {
  const { message } = App.useApp();
  const [form] = Form.useForm<Credentials>();
  const [needsCode, setNeedsCode] = useState(false);
  const [working, setWorking] = useState(false);
  const s = sync.status;
  useEffect(() => {
    if (!prefill) return;
    if (!s) {
      // Never forward credentials entered for a different server.
      form.resetFields();
      form.setFieldValue("server", prefill.url);
      setNeedsCode(false);
    }
    onPrefilled?.();
  }, [prefill, s, form, onPrefilled]);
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
      <SettingsPage section="sync">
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
      </SettingsPage>
    );

  return (
    <SignedInSettings key={JSON.stringify([s.server, s.username])} sync={sync} s={s} working={working} perform={perform} onOpenSecurity={onOpenSecurity} />
  );
}

function SignedInSettings({ sync, s, working, perform, onOpenSecurity }: {
  onOpenSecurity: () => void;
  sync: ConfigSync;
  s: SyncStatus;
  working: boolean;
  perform: (task: () => Promise<void>) => Promise<void>;
}) {
  const [showHistory, setShowHistory] = useState(false);
  const [selected, setSelected] = useState<string>();
  const conflict = s.conflicts.find((c) => c.id === selected);
  const readHistory = useCallback(() => sync.action<Version[]>("history"), [sync.action]);
  const versions = usePanelData(showHistory ? String(s.revision) : undefined, readHistory);
  const inspect = useCallback(() => sync.action<ConflictDetail>("inspect", { id: selected }), [sync.action, selected]);
  const detail = usePanelData(conflict ? JSON.stringify([conflict.id, s.revision, sync.changeNumber]) : undefined, inspect);
  const difference = detail.data;
  const busy = working || sync.busy;
  const date = (time: number) => new Date(time * 1000).toLocaleString();
  const error = sync.error || s.localError;
  const status = sync.busy ? "正在同步…" : error ? "同步异常" : s.conflicts.length ? "存在冲突"
    : s.pending ? `待上传 ${s.pending} 项` : s.lastSync ? "已同步" : "等待首次同步";
  const last = new Date(s.lastSync * 1000);
  const stamp = last.toDateString() === new Date().toDateString()
    ? `今天 ${last.toLocaleTimeString("zh-CN", { hour12: false })}`
    : date(s.lastSync);
  return (
    <SettingsPage
      section="sync"
      subtitle={(
        <span className="sync-state" aria-live="polite">
          <span className={`sync-dot ${sync.busy ? "busy" : error ? "failed" : s.conflicts.length || s.pending || !s.lastSync ? "pending" : ""}`} />
          {status}
          {s.lastSync > 0 && <span className="sync-stamp">{status !== "已同步" && "上次成功 "}{stamp}</span>}
        </span>
      )}
      actions={(
        <Button
          type="primary"
          icon={<RefreshCw size={15} />}
          loading={sync.busy}
          disabled={working}
          onClick={() => void sync.run()}
        >
          立即同步
        </Button>
      )}
    >
      <div className="sync-settings-panel">
        {error && <Alert type="error" showIcon title={error} />}
        <section>
          <h2>同步设置</h2>
          <div className="sync-row">
            <span><RefreshCw size={16} />自动同步</span>
            <span>在前台活跃时，每分钟同步一次</span>
            <span className="sync-enabled"><span className="sync-dot" />已开启</span>
          </div>
          <div className="sync-row">
            <span><Layers size={16} />同步内容</span>
            <span>连接、分组、脚本库、服务器指纹、MCP 连接 ID 和自建 CA</span>
          </div>
          <button className="sync-row" type="button" aria-label="版本历史" disabled={busy} onClick={() => setShowHistory(true)}>
            <span><History size={16} />版本历史</span>
            <span>当前版本 {s.revision}</span>
            <ChevronRight size={16} />
          </button>
        </section>
        <section>
          <h2>账号与安全</h2>
          <div className="sync-row">
            <span><UserRound size={16} />同步账号</span>
            <span>{s.username}</span>
            <Popconfirm title="退出同步账号？" description="退出后本机将停止自动同步。" okText="退出账号" cancelText="取消"
              onConfirm={() => perform(async () => { await sync.action("logout"); })}>
              <Button type="text" disabled={busy} icon={<LogOut size={15} />}>退出账号</Button>
            </Popconfirm>
          </div>
          <div className="sync-row">
            <span><Globe size={16} />同步服务器</span>
            <span>{s.server}</span>
          </div>
          <button className="sync-row" type="button" onClick={onOpenSecurity}>
            <span><ShieldCheck size={16} />账号安全</span>
            <span>双重验证（2FA）{s.mfa ? "已开启" : "未开启"}</span>
            <ChevronRight size={16} />
          </button>
        </section>
        <ScopedModal title="版本历史" open={showHistory} footer={null} onCancel={() => setShowHistory(false)} destroyOnHidden>
          <PanelData state={versions} label="正在读取版本历史" layout="list">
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
        </ScopedModal>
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
          <PanelData state={detail} label="正在读取版本详情">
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
    </SettingsPage>
  );
}

export function SyncSecurityDialog({ sync, onClose }: { sync: ConfigSync; onClose: () => void }) {
  const { message } = App.useApp();
  const [form] = Form.useForm<{ password: string; code: string; newPassword: string }>();
  const [setup, setSetup] = useState<Setup | null>(null);
  const [codes, setCodes] = useState<string[]>([]);
  const [working, setWorking] = useState(false);
  const enabled = sync.status?.mfa;
  const canClose = !working && codes.length === 0;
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
    <ScopedModal
      title="账号安全"
      open
      footer={null}
      closable={canClose}
      keyboard={canClose}
      mask={{ closable: canClose }}
      onCancel={() => { if (canClose) onClose(); }}
    >
      <Form form={form} layout="vertical" className="sync-security-form" disabled={working}>
        {codes.length > 0 ? (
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
        ) : (
          <>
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
          </>
        )}
      </Form>
    </ScopedModal>
  );
}
