import { useCallback, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { save } from "@tauri-apps/plugin-dialog";
import { Alert, App, Button, Input, Modal, Select, Space, Tag, Tooltip, Typography } from "antd";
import { RefreshCw } from "lucide-react";
import { usePanelData } from "../hooks/usePanelData";
import type { ConnectionPayload } from "../types";
import { PanelData, PanelEmpty } from "./PanelData";
import { PanelTabs } from "./PanelTabs";
import styles from "./SshManagementPanel.module.css";

type LocalKey = { id: string; name: string; fingerprint: string; encrypted: boolean };
type AuthorizedKey = {
  path: string;
  fingerprint: string;
  algorithm: string;
  comment: string;
  permissionIssue: { path: string; repairable: boolean } | null;
};
type AuthorizedKeys = { usingDefaultPaths: boolean; installPath: string | null; keys: AuthorizedKey[] };
type LoginPolicy = {
  password: boolean | null;
  keyboardInteractive: boolean | null;
  publicKey: boolean | null;
  editable: boolean;
  managed: boolean;
};
type LoginRule = {
  directive: string;
  value: string;
  path: string | null;
  line: number | null;
  conditional: boolean;
  matchCondition: string | null;
};
type PasswordPolicyResult = { status: "applied" } | { status: "currentMatchConflict"; details: string };
type PolicyError = { details: string; canQuickClose?: boolean };

type KeyDialog =
  | { kind: "policy"; disable: boolean }
  | { kind: "verify"; local: LocalKey }
  | { kind: "configure"; local: LocalKey }
  | { kind: "revoke"; remote: AuthorizedKey };

type SshManagementPanelProps = {
  connection: ConnectionPayload;
  onChangePassword: () => void;
  onConfigureKey: (privateKey: string, passphrase: string) => void;
  onEditConnection: () => void;
};

function PolicyValue({ enabled }: { enabled: boolean | null }) {
  return <Tag color={enabled === true ? "success" : undefined}>
    {enabled === null ? "未知" : enabled ? "已开启" : "已关闭"}
  </Tag>;
}

export function SshManagementPanel({
  connection, onChangePassword, onConfigureKey, onEditConnection,
}: SshManagementPanelProps) {
  const { message, modal } = App.useApp();
  const [scanOpen, setScanOpen] = useState(false);
  const [policyError, setPolicyError] = useState<PolicyError>();
  const [keyError, setKeyError] = useState<string>();
  const [generating, setGenerating] = useState(false);
  const [dialog, setDialog] = useState<KeyDialog>();
  const [busy, setBusy] = useState(false);
  const loadPolicy = useCallback(() => invoke<LoginPolicy>("ssh_management_login_policy", { connection }), [connection]);
  const loadRules = useCallback(() => invoke<LoginRule[]>("ssh_management_scan_login_rules", { connection }), [connection]);
  const loadLocal = useCallback(() => invoke<LocalKey[]>("ssh_management_local_keys", { connection }), [connection]);
  const loadAuthorized = useCallback(() => invoke<AuthorizedKeys>("ssh_management_authorized_keys", { connection }), [connection]);
  const policy = usePanelData(connection, loadPolicy);
  const rules = usePanelData(connection, loadRules, { auto: false });
  const local = usePanelData(connection, loadLocal);
  const remote = usePanelData(connection, loadAuthorized);
  const localKeys = local.data ?? [];
  const remoteKeys = remote.data?.keys ?? [];

  async function run(action: () => Promise<void | boolean>, onError = (error: string) => { message.error(error); }) {
    setBusy(true);
    try {
      return (await action()) !== false;
    } catch (error) {
      onError(String(error));
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function generate(name: string, passphrase: string) {
    if (await run(async () => {
      await invoke("ssh_management_generate_key", { connection, name, passphrase });
      await local.refresh();
      message.success("已生成 SSH 密钥对");
    })) setGenerating(false);
  }

  function exportKey(item: LocalKey, publicKey: boolean) {
    void run(async () => {
      const name = item.name.replace(/[^a-z\d_-]+/gi, "-").replace(/^-+|-+$/g, "").slice(0, 42);
      const path = await save({
        title: publicKey ? "导出 SSH 公钥" : "导出 SSH 私钥",
        defaultPath: `id_ed25519${name ? `_${name}` : ""}${publicKey ? ".pub" : ""}`,
      });
      if (!path) return;
      await invoke("ssh_management_export_key", { connection, id: item.id, path, public: publicKey });
      message.success(publicKey ? "已导出公钥" : "已导出私钥");
    });
  }

  function install(item: LocalKey, repair = false) {
    void run(async () => {
      await invoke("ssh_management_install_key", { connection, id: item.id, repair });
      await remote.refresh();
      message.success(repair ? "已收紧公钥路径权限，可以验证登录" : "已写入公钥，可以验证登录");
    });
  }

  function openKeyAction(action: KeyDialog) {
    setKeyError(undefined);
    setDialog(action);
  }

  function scanLoginRules() {
    setScanOpen(true);
    void rules.refresh();
  }

  function deleteLocal(item: LocalKey) {
    modal.confirm({
      title: `删除本地密钥「${item.name}」？`,
      content: "请先保存需要的私钥副本。可在远端授权列表中另行撤销这把公钥。",
      okText: "删除",
      okButtonProps: { danger: true },
      onOk: async () => {
        const deleted = await run(async () => {
          await invoke("ssh_management_delete_key", { connection, id: item.id });
          await local.refresh();
          message.success("已删除本地密钥对");
        });
        if (!deleted) return Promise.reject();
      },
    });
  }

  async function completeKeyAction(kind: "verify" | "configure", id: string, passphrase: string) {
    if (kind === "configure") {
      const privateKey = await invoke<string>("ssh_management_connection_key", { connection, id });
      onConfigureKey(privateKey, passphrase);
    } else {
      message.success("密钥已通过独立 SSH 登录验证");
    }
  }

  async function enablePublicKey(kind: "verify" | "configure", id: string, passphrase: string) {
    if (await run(async () => {
      try {
        await invoke("ssh_management_enable_public_key", { connection, key: { id, passphrase } });
        await completeKeyAction(kind, id, passphrase);
      } finally {
        await policy.refresh();
      }
    }, setKeyError)) setDialog(undefined);
  }

  async function submitKeyAction(action: KeyDialog, id: string, passphrase: string, quickClose: boolean) {
    const key = id ? { id, passphrase } : null;
    if (action.kind === "policy" && !quickClose) setPolicyError(undefined);
    setKeyError(undefined);
    const onError = action.kind === "policy" ? (details: string) => setPolicyError({ details })
      : action.kind === "verify" || action.kind === "configure" ? (details: string) => {
        setKeyError(details);
        void policy.refresh();
      } : undefined;
    if (await run(async () => {
      switch (action.kind) {
        case "verify":
        case "configure":
          await invoke("ssh_management_verify_key", { connection, key });
          await completeKeyAction(action.kind, id, passphrase);
          break;
        case "policy":
          try {
            const result = await invoke<PasswordPolicyResult>("ssh_management_set_password_policy", {
              connection, key, disable: action.disable, quickClose,
            });
            if (result.status === "currentMatchConflict") {
              setPolicyError({ details: result.details, canQuickClose: true });
              return false;
            }
            message.success(action.disable ? "已关闭 SSH 密码登录" : "已恢复原 SSH 登录配置");
          } finally {
            await policy.refresh();
          }
          break;
        case "revoke":
          await invoke("ssh_management_revoke_key", {
            connection, key, path: action.remote.path, fingerprint: action.remote.fingerprint,
          });
          await remote.refresh();
          message.success("已撤销远端公钥授权");
          break;
      }
    }, onError)) setDialog(undefined);
  }

  const loginSettings = (
    <div className={styles.content}>
      <div className={styles.card}>
        <Typography.Text strong>远端账号密码</Typography.Text>
        <Typography.Text type="secondary">在终端按系统提示修改 {connection.username} 的密码。</Typography.Text>
        <Space wrap>
          <Button size="small" disabled={busy} onClick={onChangePassword}>修改密码</Button>
          {connection.authType !== "privateKey" && (
            <Button type="link" size="small" onClick={onEditConnection}>更新已保存的凭据</Button>
          )}
        </Space>
      </div>
      <PanelData state={policy}>
        {policy.data && (
          <div className={styles.card}>
            <Typography.Text strong>SSH 登录策略</Typography.Text>
            <dl className={styles.policy}>
              <dt>密码认证</dt><dd><PolicyValue enabled={policy.data.password} /></dd>
              <dt>键盘交互认证</dt><dd><PolicyValue enabled={policy.data.keyboardInteractive} /></dd>
              <dt>公钥认证</dt><dd><PolicyValue enabled={policy.data.publicKey} /></dd>
            </dl>
            <Space wrap>
              <Button size="small" onClick={scanLoginRules}>
                扫描登录规则
              </Button>
              {policy.data.editable && (
                <Button
                  size="small"
                  danger={!policy.data.managed}
                  disabled={busy || !!policy.error}
                  onClick={() => {
                    setPolicyError(undefined);
                    setDialog({ kind: "policy", disable: !policy.data?.managed });
                  }}
                >
                  {policy.data.managed ? "恢复原登录配置" : "关闭密码登录"}
                </Button>
              )}
            </Space>
            {!policy.data.editable && (
              <Typography.Text type="secondary">
                修改策略需要可重载的 systemd OpenSSH 服务，以及 root 或免密 sudo 权限。
              </Typography.Text>
            )}
          </div>
        )}
      </PanelData>
    </div>
  );

  const credentials = (
    <div className={styles.content}>
      <div className={styles.card}>
        <div className={styles.heading}>
          <Typography.Text strong>本地密钥对</Typography.Text>
          <Button size="small" type="primary" disabled={busy} onClick={() => setGenerating(true)}>生成密钥对</Button>
        </div>
        <PanelData state={local} empty={localKeys.length ? undefined : "尚未生成 SSH 密钥"}>
          <ul className={styles.rows}>
            {localKeys.map((item) => {
              const matches = remoteKeys.filter((key) => key.fingerprint === item.fingerprint);
              const installed = matches.length > 0;
              const hasPermissionIssue = installed && matches.every((key) => key.permissionIssue);
              const canRepair = hasPermissionIssue && matches.some((key) => key.permissionIssue?.repairable);
              return (
                <li key={item.id} className={styles.row}>
                  <div className={styles.heading}>
                    <Typography.Text strong>{item.name}</Typography.Text>
                    {installed && <Tag color={hasPermissionIssue ? "warning" : undefined}>
                      {hasPermissionIssue ? "需检查权限" : "已写入公钥文件"}
                    </Tag>}
                  </div>
                  <Typography.Text className={styles.breakable} type="secondary">
                    Ed25519 · {item.fingerprint}
                  </Typography.Text>
                  <Space size={[4, 6]} wrap>
                    {!installed && (
                      <Button size="small" disabled={busy || !remote.data?.installPath || !!remote.error} onClick={() => install(item)}>
                        安装公钥
                      </Button>
                    )}
                    {canRepair && (
                      <Button size="small" disabled={busy || !!remote.error} onClick={() => install(item, true)}>修复公钥权限</Button>
                    )}
                    <Button size="small" disabled={busy} onClick={() => openKeyAction({ kind: "verify", local: item })}>验证登录</Button>
                    <Button size="small" disabled={busy} onClick={() => openKeyAction({ kind: "configure", local: item })}>用于此连接</Button>
                    <Button size="small" disabled={busy} onClick={() => exportKey(item, true)}>下载公钥</Button>
                    <Button size="small" disabled={busy} onClick={() => exportKey(item, false)}>下载私钥</Button>
                    <Button size="small" type="text" danger disabled={busy} onClick={() => deleteLocal(item)}>删除本地密钥</Button>
                  </Space>
                </li>
              );
            })}
          </ul>
        </PanelData>
      </div>
      <div className={styles.card}>
        <Typography.Text strong>远端公钥文件</Typography.Text>
        {remote.data?.usingDefaultPaths && (
          <Typography.Text type="secondary">当前只能读取标准公钥文件。安装后请验证登录。</Typography.Text>
        )}
        {remote.data && !remote.data.installPath && (
          <Typography.Text type="secondary">远端配置未提供可在当前账号主目录中管理的公钥文件。</Typography.Text>
        )}
        <PanelData state={remote}>
          {remoteKeys.length === 0 ? <PanelEmpty>暂无公钥记录</PanelEmpty> : (
            <ul className={styles.rows}>
              {remoteKeys.map((key) => (
                <li key={`${key.path}:${key.fingerprint}`} className={styles.row}>
                  <Typography.Text strong>{key.comment || key.algorithm}</Typography.Text>
                  <Typography.Text className={styles.breakable} type="secondary">{key.fingerprint}</Typography.Text>
                  <Typography.Text className={styles.breakable} type="secondary">{key.path}</Typography.Text>
                  {key.permissionIssue && (
                    <Typography.Text className={styles.breakable} type="warning">
                      路径的所有者或写入权限可能导致 SSH 拒绝此密钥（{key.permissionIssue.path}）
                    </Typography.Text>
                  )}
                  <Button size="small" danger disabled={busy || !!remote.error} onClick={() => openKeyAction({ kind: "revoke", remote: key })}>
                    撤销授权
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </PanelData>
      </div>
    </div>
  );

  return (
    <section className={styles.panel}>
      <div className={styles.heading}>
        <Typography.Text strong ellipsis>{connection.username}@{connection.host}:{connection.port}</Typography.Text>
        <Tooltip title="刷新">
          <Button
            size="small" aria-label="刷新" icon={<RefreshCw size={14} />}
            loading={policy.loading || local.loading || remote.loading}
            disabled={busy}
            onClick={() => void Promise.all([policy.refresh(), local.refresh(), remote.refresh()])}
          />
        </Tooltip>
      </div>
      <PanelTabs
        items={[
          { key: "settings", label: "登录设置", children: loginSettings },
          { key: "keys", label: "登录凭据", children: credentials },
        ]}
      />
      {scanOpen && (
        <Modal
          open title="SSH 登录规则" onCancel={() => setScanOpen(false)}
          footer={<Space>
            <Button loading={rules.loading} onClick={() => void rules.refresh()}>重新扫描</Button>
            <Button type="primary" onClick={() => setScanOpen(false)}>关闭</Button>
          </Space>}
        >
          <div className={styles.content}>
            <Typography.Text type="secondary">
              按当前连接解析 sshd_config 及其 Include 文件，显示生效的认证规则。
            </Typography.Text>
            <PanelData state={rules} empty={rules.data?.length === 0 ? "未读取到认证规则" : undefined}>
              <ul className={styles.rows}>
                {rules.data?.map((rule) => (
                  <li className={styles.row} key={rule.directive}>
                    <Typography.Text className={styles.breakable} code>{rule.directive} {rule.value}</Typography.Text>
                    {rule.path && rule.line ? (
                      <Typography.Text className={styles.breakable} type="secondary">{rule.path}:{rule.line}</Typography.Text>
                    ) : <Typography.Text type="secondary">未定位到配置行</Typography.Text>}
                    {rule.conditional && (
                      <Typography.Text className={styles.breakable} type="secondary">
                        {rule.matchCondition ? `Match ${rule.matchCondition}` : "命中条件规则"}
                      </Typography.Text>
                    )}
                  </li>
                ))}
              </ul>
            </PanelData>
          </div>
        </Modal>
      )}
      {generating && <GenerateKeyDialog busy={busy} onCancel={() => setGenerating(false)} onSubmit={generate} />}
      {dialog && (
        <KeyActionDialog
          action={dialog}
          keys={localKeys}
          connection={connection}
          busy={busy}
          error={dialog.kind === "policy" ? policyError : keyError ? { details: keyError } : undefined}
          onCancel={() => setDialog(undefined)}
          onScanRules={() => { setDialog(undefined); scanLoginRules(); }}
          onEnablePublicKey={
            (dialog.kind === "verify" || dialog.kind === "configure") &&
            policy.data?.publicKey === false && policy.data.editable && !policy.error
              ? (id, passphrase) => enablePublicKey(dialog.kind, id, passphrase) : undefined
          }
          onSubmit={(id, passphrase, quickClose) => submitKeyAction(dialog, id, passphrase, quickClose)}
        />
      )}
    </section>
  );
}

function GenerateKeyDialog({
  busy, onCancel, onSubmit,
}: { busy: boolean; onCancel: () => void; onSubmit: (name: string, passphrase: string) => Promise<void> }) {
  const [name, setName] = useState("");
  const [passphrase, setPassphrase] = useState("");
  const [repeat, setRepeat] = useState("");
  return (
    <Modal
      open title="生成 Ed25519 密钥对" okText="生成" confirmLoading={busy}
      okButtonProps={{ disabled: !name.trim() || (!!passphrase && passphrase !== repeat) }}
      cancelButtonProps={{ disabled: busy }} closable={!busy} mask={{ closable: !busy }} keyboard={!busy}
      onCancel={onCancel} onOk={() => void onSubmit(name.trim(), passphrase)}
    >
      <div className={styles.fields}>
        <label>密钥名称<Input value={name} onChange={(event) => setName(event.target.value)} maxLength={60} autoFocus /></label>
        <label>私钥口令（可选）<Input.Password value={passphrase} onChange={(event) => setPassphrase(event.target.value)} autoComplete="new-password" /></label>
        {passphrase && <label>确认私钥口令<Input.Password value={repeat} onChange={(event) => setRepeat(event.target.value)} autoComplete="new-password" /></label>}
        <Typography.Text type="secondary">私钥保存在本机，安装时只发送公钥。</Typography.Text>
      </div>
    </Modal>
  );
}

function KeyActionDialog({
  action, keys, connection, busy, error, onCancel, onScanRules, onEnablePublicKey, onSubmit,
}: {
  action: KeyDialog;
  keys: LocalKey[];
  connection: ConnectionPayload;
  busy: boolean;
  error?: PolicyError;
  onCancel: () => void;
  onScanRules: () => void;
  onEnablePublicKey?: (id: string, passphrase: string) => Promise<void>;
  onSubmit: (id: string, passphrase: string, quickClose: boolean) => Promise<void>;
}) {
  const fixedKey = action.kind === "verify" || action.kind === "configure" ? action.local : undefined;
  const alternatives = action.kind === "revoke" ? keys.filter((key) => key.fingerprint !== action.remote.fingerprint) : keys;
  const useCurrent = connection.authType === "privateKey" || (action.kind === "revoke" && connection.authType === "password");
  const [id, setId] = useState<string | undefined>(fixedKey?.id ?? (useCurrent ? "" : alternatives[0]?.id));
  const [passphrase, setPassphrase] = useState("");
  const selected = fixedKey ?? alternatives.find((key) => key.id === id);
  const title = action.kind === "policy" ? (action.disable ? "关闭 SSH 密码登录" : "恢复原登录配置")
    : action.kind === "revoke" ? "撤销远端公钥授权"
    : action.kind === "configure" ? "使用此密钥连接" : "验证密钥登录";
  const quickClose = action.kind === "policy" && action.disable && error?.canQuickClose === true;
  return (
    <Modal
      open title={title}
      okText={quickClose ? "快捷关闭密码登录" : action.kind === "configure" ? "打开配置中心" : "确认"}
      confirmLoading={busy}
      okButtonProps={{ danger: action.kind === "revoke" || (action.kind === "policy" && action.disable), disabled: id === undefined || (!!selected?.encrypted && !passphrase) }}
      cancelButtonProps={{ disabled: busy }} closable={!busy} mask={{ closable: !busy }} keyboard={!busy}
      onCancel={onCancel} onOk={() => { if (id !== undefined) void onSubmit(id, passphrase, quickClose); }}
    >
      <div className={styles.fields}>
        {error && <Alert type="error" showIcon title={quickClose ? "当前连接命中了例外规则" : action.kind === "policy" ? "应用登录策略失败" : "密钥登录验证失败"}
          description={<div className={styles.ruleError}>{error.details}</div>}
        />}
        {error && fixedKey && (
          <div className={styles.content}>
            {onEnablePublicKey && (
              <Typography.Text type="secondary">
                为当前账号、来源 IP 和 SSH 监听地址启用公钥认证。新连接验证失败时自动恢复原配置。
              </Typography.Text>
            )}
            <Space wrap>
              {onEnablePublicKey && (
                <Button size="small" type="primary" disabled={busy || (fixedKey.encrypted && !passphrase)}
                  onClick={() => void onEnablePublicKey(fixedKey.id, passphrase)}>
                  启用公钥认证并重试
                </Button>
              )}
              <Button size="small" disabled={busy} onClick={onScanRules}>查看登录规则</Button>
            </Space>
          </div>
        )}
        {action.kind === "policy" && action.disable && (
          <Alert type="warning" showIcon title="影响这台主机的默认 SSH 登录策略"
            description={quickClose
              ? "关闭默认密码认证和键盘交互认证，并按当前账号、来源 IP 和服务器监听地址覆盖冲突规则。应用前后都会验证私钥登录，可用「恢复原登录配置」撤销。"
              : "此操作会关闭默认的密码认证和键盘交互认证，可能影响其他账号与多因素认证。个别账号可能有单独的 Match 规则。请先在配置中心保存可用的私钥。应用前后都会用选定的密钥验证新连接。"}
          />
        )}
        {action.kind === "revoke" && (
          <Typography.Text>将从 {action.remote.path} 移除 {action.remote.comment || action.remote.fingerprint}。请提供可独立登录的备用凭据。</Typography.Text>
        )}
        {fixedKey ? <Typography.Text>{fixedKey.name}</Typography.Text> : (
          <label>验证凭据
            <Select
              className={styles.select}
              value={id}
              placeholder="先生成并安装另一把密钥"
              options={[
                ...(useCurrent ? [{ value: "", label: connection.authType === "privateKey" ? "当前连接的私钥" : "当前连接的密码" }] : []),
                ...alternatives.map((key) => ({ value: key.id, label: key.name })),
              ]}
              onChange={(value) => { setId(value); setPassphrase(""); }}
            />
          </label>
        )}
        {selected?.encrypted && (
          <label>私钥口令<Input.Password value={passphrase} onChange={(event) => setPassphrase(event.target.value)} autoComplete="off" /></label>
        )}
      </div>
    </Modal>
  );
}
