import { listSeparator, localizeMessage, tr, trNode } from "../i18n";
import { useCallback, useEffect, useMemo, useReducer, useState, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Alert, App, Button, Input, Select, Space, Switch, Tag, Tooltip, Typography } from "antd";
import { ChevronRight, FileSearch, History, KeyRound, LockKeyhole, RefreshCw, ScanLine, ShieldCheck } from "lucide-react";
import { usePanelData } from "../hooks/usePanelData";
import type { ConnectionPayload } from "../types";
import { ScopedModal } from "../utils/tabScopedModal";
import { useWorkspaceActive } from "../utils/workspaceActivity";
import { PanelData, PanelDataError, PanelEmpty, PanelLoading } from "./PanelData";
import { useKeyLibrary } from "./ssh-keys/KeyLibraryContext";
import { KeyDetails, KeyWarning } from "./ssh-keys/KeyParts";
import { GrantDetails, GrantDialog, ServerGrants, grantAction, type GrantAction } from "./ssh-keys/ServerGrants";
import { grantRows, shortFingerprint, type AuthorizedKeys, type LocalKey } from "./ssh-keys/keys";
import {
  accountPolicy, scopeChange, scopeDraft, type LoginPolicy, type PolicyStatus, type PublicKeyChange, type PublicKeyScope,
} from "./ssh-keys/loginPolicy";
import styles from "./SshManagementPanel.module.css";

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

type KeyDialog = Extract<GrantAction, { kind: "verify" | "configure" | "revoke" }>
  | { kind: "policy"; disable: boolean }
  | { kind: "scope"; scope: PublicKeyScope; systemEnabled: boolean };
type Dialog = KeyDialog | GrantAction;

type SshManagementPanelProps = {
  sessionId: string;
  connection: ConnectionPayload;
  onChangePassword: () => void;
  onConfigureKey: (id: string, passphrase: string) => void;
  onEditConnection: () => void;
};

function PolicyValue({ status }: { status: PolicyStatus }) {
  const labels = { allowed: tr("允许"), denied: tr("不允许"), combined: tr("需组合认证"), forced: tr("仅限指定命令"), unknown: tr("未知") };
  const color = status === "allowed" ? "success" : status === "combined" || status === "forced" ? "warning" : undefined;
  return <Tag color={color}>{labels[status]}</Tag>;
}

function Section({ icon, title, expanded, onToggle, children }: {
  icon: ReactNode;
  title: string;
  expanded: boolean;
  onToggle: () => void;
  children: ReactNode;
}) {
  return (
    <section className={styles.section}>
      <button type="button" className={styles.sectionHeader} aria-expanded={expanded} onClick={onToggle}>
        {icon}<span>{title}</span><ChevronRight size={16} />
      </button>
      {expanded && <div className={styles.sectionBody}>{children}</div>}
    </section>
  );
}

export function SshManagementPanel({
  sessionId, connection, onChangePassword, onConfigureKey, onEditConnection,
}: SshManagementPanelProps) {
  const { message } = App.useApp();
  const active = useWorkspaceActive();
  const { local, request, handled, openLibrary } = useKeyLibrary(active);
  const [expanded, setExpanded] = useState("grants");
  const [scanOpen, setScanOpen] = useState(false);
  const [policyError, setPolicyError] = useState<PolicyError>();
  const [keyError, setKeyError] = useState<string>();
  const [dialog, setDialog] = useState<Dialog>();
  const [busy, setBusy] = useState(false);
  const [verified, setVerified] = useState(new Set<string>());
  const loadPolicy = useCallback(() => invoke<LoginPolicy>("ssh_management_login_policy", { connection }), [connection]);
  const loadRules = useCallback(() => invoke<LoginRule[]>("ssh_management_scan_login_rules", { connection }), [connection]);
  const loadAuthorized = useCallback(() => invoke<AuthorizedKeys>("ssh_management_authorized_keys", { connection }), [connection]);
  // A write can finish after the user has left this tab and opened it again.
  // Invalidate the current read even when the original request scope is gone.
  const [policyVersion, invalidatePolicy] = useReducer((n: number) => n + 1, 0);
  const [grantVersion, invalidateGrants] = useReducer((n: number) => n + 1, 0);
  const policy = usePanelData(active ? connection : undefined, loadPolicy, { refreshKey: policyVersion });
  const rules = usePanelData(connection, loadRules, { auto: false });
  const remote = usePanelData(active ? connection : undefined, loadAuthorized, { refreshKey: grantVersion });
  const localKeys = local.data?.keys ?? [];
  const authorized = remote.error ? undefined : remote.data;
  const rows = useMemo(() => grantRows(local.error ? [] : local.data?.keys ?? [], authorized), [local.error, local.data, authorized]);
  const count = useMemo(() => new Set(authorized?.keys.map((key) => key.fingerprint)).size, [authorized]);
  const loading = remote.loading || local.loading;
  const settings = policy.error ? undefined : policy.data;
  const currentPolicy = settings && accountPolicy(settings);
  const keyScope = settings?.editable && accountPolicy({ ...settings, publicKey: true }).publicKey === "allowed"
    ? settings.publicKeyScope : null;
  const managed = !!settings?.managed;

  useEffect(() => {
    if (!active) setVerified(new Set());
  }, [active]);

  useEffect(() => {
    if (!active || request?.sessionId !== sessionId || loading) return;
    handled(request);
    setExpanded("grants");
    const row = rows.find(({ local }) => local?.id === request.key.id && local.fingerprint === request.key.fingerprint);
    if (busy || dialog || scanOpen) {
      message.info(tr("请先完成当前操作，再选择要授权的密钥"));
    } else if (!row || local.error) {
      message.warning(tr("无法读取所选密钥，请刷新密钥库"));
    } else if (!remote.error) {
      openKeyAction(grantAction(row));
    }
  }, [active, request, sessionId, loading, handled, rows, busy, dialog, scanOpen, message, local.error, remote.error]);

  function section(id: string) {
    return { expanded: expanded === id, onToggle: () => setExpanded(expanded === id ? "" : id) };
  }

  function refresh() {
    setVerified(new Set());
    void Promise.all([policy.refresh(), local.refresh(), remote.refresh()]);
  }

  async function run(action: () => Promise<void | boolean>, onError: (error: string) => void) {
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

  async function install(local: LocalKey, repair: boolean) {
    setKeyError(undefined);
    if (await run(async () => {
      await invoke("ssh_management_install_key", { connection, id: local.id, repair });
      invalidateGrants();
    }, setKeyError)) {
      setDialog({ kind: "installed", local });
    }
  }

  function openKeyAction(action: Dialog) {
    setKeyError(undefined);
    setDialog(action);
  }

  function scanLoginRules() {
    setScanOpen(true);
    void rules.refresh();
  }

  function completeKeyAction(kind: "verify" | "configure", id: string, passphrase: string) {
    const item = localKeys.find((key) => key.id === id);
    if (item) setVerified((previous) => new Set(previous).add(item.fingerprint));
    if (kind === "configure") {
      onConfigureKey(id, passphrase);
    } else {
      message.success(tr("密钥已通过独立 SSH 登录验证"));
    }
  }

  async function enablePublicKey(kind: "verify" | "configure" | "scope", id: string, passphrase: string, scope: PublicKeyChange) {
    setKeyError(undefined);
    if (await run(async () => {
      try {
        await invoke("ssh_management_enable_public_key", { connection, key: id ? { id, passphrase } : null, scope });
        setVerified(new Set());
        if (kind === "scope") message.success(tr("已更新公钥登录范围，并通过新连接验证"));
        else completeKeyAction(kind, id, passphrase);
      } finally {
        invalidatePolicy();
      }
    }, setKeyError)) setDialog(undefined);
  }

  async function submitKeyAction(action: KeyDialog, id: string, passphrase: string, quickClose: boolean, change?: PublicKeyChange) {
    if (change && (action.kind === "verify" || action.kind === "configure" || action.kind === "scope")) {
      return enablePublicKey(action.kind, id, passphrase, change);
    }
    if (action.kind === "scope") return;
    const key = id ? { id, passphrase } : null;
    if (action.kind === "policy" && !quickClose) setPolicyError(undefined);
    setKeyError(undefined);
    const onError = action.kind === "policy" ? (details: string) => setPolicyError({ details })
      : action.kind === "verify" || action.kind === "configure" ? (details: string) => {
        setKeyError(details);
        setVerified((previous) => {
          const next = new Set(previous);
          next.delete(action.local.fingerprint);
          return next;
        });
        invalidatePolicy();
      } : setKeyError;
    if (await run(async () => {
      switch (action.kind) {
        case "verify":
        case "configure":
          await invoke("ssh_management_verify_key", { connection, key });
          completeKeyAction(action.kind, id, passphrase);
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
            message.success(action.disable ? tr("已关闭 SSH 密码登录") : tr("已恢复原 SSH 登录配置"));
          } finally {
            invalidatePolicy();
          }
          break;
        case "revoke":
          await invoke("ssh_management_revoke_key", {
            connection, key, path: action.remote.path, fingerprint: action.remote.fingerprint,
          });
          setVerified(new Set());
          invalidateGrants();
          message.success(tr("已从所选文件撤销公钥授权"));
          break;
      }
    }, onError)) setDialog(undefined);
  }

  return (
    <section className={styles.panel}>
      <header className={styles.heading}>
        <span className="settings-page-icon"><ShieldCheck size={22} /></span>
        <div className={styles.summary}>
          <h2>{currentPolicy?.heading ?? (policy.error ? tr("登录策略未知") : tr("SSH 登录管理"))}</h2>
          <div>
            <span>{connection.username}@{connection.host}:{connection.port}</span>
            <span>{remote.loading && !authorized ? tr("正在读取授权") : authorized?.installPath ? tr("已授权 {0} 把公钥", count) : tr("授权状态未知")}</span>
          </div>
        </div>
        <div className={styles.tools}>
          <Tooltip title={tr("刷新登录规则和公钥授权")}>
            <Button aria-label={tr("刷新授权状态")} icon={<RefreshCw size={15} />} loading={policy.loading || loading}
              disabled={busy} onClick={refresh} />
          </Tooltip>
          <Button type="primary" icon={<KeyRound size={16} />} disabled={busy} onClick={openLibrary}>{tr("密钥库")}</Button>
        </div>
      </header>
      <Section {...section("grants")} title={tr("公钥授权")} icon={<KeyRound size={16} />}>
        <KeyWarning unreadable={local.data?.unreadable} />
        {local.error && <PanelDataError title={tr("读取本机密钥库失败")} error={local.error} loaded={false} onRetry={refresh} />}
        {remote.error && <PanelDataError title={tr("无法读取远端公钥，授权状态未知")} error={remote.error} loaded={false} onRetry={refresh} />}
        {authorized?.usingDefaultPaths && (
          <Typography.Text type="secondary">{tr("仅检查了标准公钥文件，实际登录权限请通过「验证登录」确认。")}</Typography.Text>
        )}
        {authorized && !authorized.installPath && (
          <Typography.Text type="secondary">{tr("当前账号的主目录中没有可管理的公钥文件。")}</Typography.Text>
        )}
        {loading && !rows.length ? <PanelLoading layout="table" label={tr("正在读取公钥")} /> : rows.length ? (
          <ServerGrants rows={rows} disabled={busy || loading} incomplete={!!local.error || !!local.data?.unreadable}
            verified={verified} onAction={openKeyAction} />
        ) : !local.error && !remote.error && (
          <PanelEmpty action={<Button onClick={openLibrary}>{tr("打开密钥库")}</Button>}>{tr("暂无公钥，请先在密钥库生成密钥对。")}</PanelEmpty>
        )}
      </Section>
      <Section {...section("rules")} title={expanded === "rules" ? tr("收起登录规则") : tr("查看登录规则")} icon={<FileSearch size={16} />}>
        <PanelData state={policy} label={tr("正在读取登录策略")}>
          {currentPolicy && (
            <>
              <dl className={styles.policy}>
                <dt>{tr("密码认证")}</dt><dd><PolicyValue status={currentPolicy.password} /></dd>
                <dt>{tr("键盘交互认证")}</dt><dd><PolicyValue status={currentPolicy.keyboardInteractive} /></dd>
                <dt>{tr("公钥认证")}</dt><dd><PolicyValue status={currentPolicy.publicKey} /></dd>
              </dl>
              {keyScope && (
                <Space wrap>
                  <Typography.Text type="secondary" className={styles.breakable}>
                    {keyScope.kind === "system" ? tr("公钥登录范围由服务器管理")
                      : keyScope.kind === "account" ? tr("已为当前账号启用公钥登录，StarSSH 未限制来源 IP")
                      : (keyScope.kind === "legacy" ? tr("旧版规则仅允许原来源和监听地址，来源 IP 为") + " " : tr("来源 IP 白名单 ·") + " ")
                        + keyScope.addresses.join(listSeparator())}
                  </Typography.Text>
                  <Button size="small" disabled={busy || policy.loading} onClick={() => openKeyAction({
                    kind: "scope", scope: keyScope, systemEnabled: keyScope.kind === "system" && settings?.publicKey === true,
                  })}>{tr("设置公钥登录范围")}</Button>
                </Space>
              )}
              {settings?.editable && !settings.publicKeyScope && (
                <Typography.Text type="secondary">{tr("无法确认公钥规则的管理范围，请扫描规则来源。")}</Typography.Text>
              )}
              {currentPolicy.notes.map((note) => (
                <Typography.Text key={note} type="secondary" className={styles.breakable}>{note}</Typography.Text>
              ))}
            </>
          )}
        </PanelData>
        <Space wrap>
          <Button size="small" icon={<ScanLine size={14} />} onClick={scanLoginRules}>{tr("扫描规则来源")}</Button>
          {settings && !settings.editable && (
            <Typography.Text type="secondary">{tr("修改策略需要可重载的 systemd OpenSSH 服务，以及 root 或免密 sudo 权限。")}</Typography.Text>
          )}
        </Space>
      </Section>
      <Section {...section("password")} title={tr("修改系统密码")} icon={<LockKeyhole size={16} />}>
        <Typography.Text type="secondary">{tr("在终端按系统提示修改 {0} 的密码，不会更改 SSH 登录策略。", connection.username)}</Typography.Text>
        <Space wrap>
          <Button size="small" disabled={busy} onClick={onChangePassword}>{tr("修改密码")}</Button>
          {connection.authType !== "privateKey" && (
            <Button type="link" size="small" onClick={onEditConnection}>{tr("更新已保存的凭据")}</Button>
          )}
        </Space>
      </Section>
      {settings?.editable && (
        <Section {...section("policy")} title={managed ? tr("恢复原登录配置") : tr("关闭服务器默认密码登录")} icon={<History size={16} />}>
          <Typography.Text type="secondary">
            {managed ? tr("撤销 StarSSH 对服务器默认登录策略的更改，可能影响其他账号。") : tr("更改服务器默认登录策略前，请先确认密钥能独立登录。")}
          </Typography.Text>
          <Space>
            <Button size="small" danger={!managed} disabled={busy || policy.loading} onClick={() => {
              setPolicyError(undefined);
              openKeyAction({ kind: "policy", disable: !managed });
            }}>{managed ? tr("恢复登录配置") : tr("关闭密码登录")}</Button>
          </Space>
        </Section>
      )}
      {scanOpen && (
        <ScopedModal
          open title={tr("SSH 登录规则")} onCancel={() => setScanOpen(false)}
          footer={<Space>
            <Button loading={rules.loading} onClick={() => void rules.refresh()}>{tr("重新扫描")}</Button>
            <Button type="primary" onClick={() => setScanOpen(false)}>{tr("关闭")}</Button>
          </Space>}
        >
          <div className={styles.content}>
            <Typography.Text type="secondary">
              {tr("以下是当前连接匹配的 sshd_config 和 Include 配置值。账号能使用的认证方式还受 root 限制、组合认证和启动参数影响。")}
            </Typography.Text>
            <PanelData state={rules} label={tr("正在读取登录规则")} layout="table" empty={rules.data?.length === 0 ? tr("未读取到认证规则") : undefined}>
              <ul className={styles.rows}>
                {rules.data?.map((rule) => (
                  <li className={styles.row} key={rule.directive}>
                    <Typography.Text className={styles.breakable} code>{rule.directive} {rule.value}</Typography.Text>
                    {rule.path && rule.line ? (
                      <Typography.Text className={styles.breakable} type="secondary">{rule.path}:{rule.line}</Typography.Text>
                    ) : <Typography.Text type="secondary">{tr("未定位到配置行")}</Typography.Text>}
                    {rule.conditional && (
                      <Typography.Text className={styles.breakable} type="secondary">
                        {rule.matchCondition ? `Match ${rule.matchCondition}` : tr("命中条件规则")}
                      </Typography.Text>
                    )}
                  </li>
                ))}
              </ul>
            </PanelData>
          </div>
        </ScopedModal>
      )}
      {dialog?.kind === "details" && (
        <GrantDetails row={dialog.row} connection={connection} onClose={() => setDialog(undefined)} onAction={openKeyAction} />
      )}
      {(dialog?.kind === "grant" || dialog?.kind === "repair" || dialog?.kind === "installed") && (
        <GrantDialog key={dialog.kind} action={dialog.kind} local={dialog.local} connection={connection}
          busy={busy} error={keyError && localizeMessage(keyError)} onClose={() => setDialog(undefined)}
          onSubmit={() => dialog.kind === "installed"
            ? openKeyAction({ kind: "verify", local: dialog.local })
            : void install(dialog.local, dialog.kind === "repair")} />
      )}
      {(dialog?.kind === "verify" || dialog?.kind === "configure" || dialog?.kind === "policy" || dialog?.kind === "revoke" || dialog?.kind === "scope") && (
        <KeyActionDialog
          action={dialog}
          keys={(dialog.kind === "revoke" || dialog.kind === "scope") && authorized
            ? rows.flatMap((row) => row.local && row.matches.length ? [row.local] : [])
            : localKeys}
          connection={connection}
          busy={busy}
          error={dialog.kind === "policy" ? policyError : keyError ? { details: keyError } : undefined}
          onCancel={() => setDialog(undefined)}
          onScanRules={() => { setDialog(undefined); scanLoginRules(); }}
          retryScope={keyError && !policy.loading && settings?.publicKey === false ? keyScope : null}
          onSubmit={(id, passphrase, quickClose, change) => submitKeyAction(dialog, id, passphrase, quickClose, change)}
        />
      )}
    </section>
  );
}

function KeyActionDialog({
  action, keys, connection, busy, error, onCancel, onScanRules, retryScope, onSubmit,
}: {
  action: KeyDialog;
  keys: LocalKey[];
  connection: ConnectionPayload;
  busy: boolean;
  error?: PolicyError;
  onCancel: () => void;
  onScanRules: () => void;
  retryScope: PublicKeyScope | null;
  onSubmit: (id: string, passphrase: string, quickClose: boolean, change?: PublicKeyChange) => Promise<void>;
}) {
  const fixedKey = action.kind === "verify" || action.kind === "configure" ? action.local : undefined;
  const alternatives = action.kind === "revoke" ? keys.filter((key) => key.fingerprint !== action.remote.fingerprint) : keys;
  const useCurrent = connection.authType === "privateKey" || (action.kind === "revoke" && connection.authType === "password");
  const [id, setId] = useState<string | undefined>(fixedKey?.id ?? (useCurrent ? "" : alternatives[0]?.id));
  const [passphrase, setPassphrase] = useState("");
  const selected = fixedKey ?? alternatives.find((key) => key.id === id);
  const title = action.kind === "policy" ? (action.disable ? tr("关闭 SSH 密码登录") : tr("恢复原登录配置"))
    : action.kind === "revoke" ? tr("撤销远端公钥授权")
    : action.kind === "configure" ? tr("使用此密钥连接") : tr("验证密钥登录");
  const quickClose = action.kind === "policy" && action.disable && error?.canQuickClose === true;
  const scope = action.kind === "scope" ? action.scope : fixedKey ? retryScope : null;
  const [edited, setEdited] = useState<ReturnType<typeof scopeDraft>>();
  const draft = scope ? edited ?? scopeDraft(scope) : null;
  const change = draft ? scopeChange(draft) : undefined;
  const empty = change?.mode === "allowlist" && !change.addresses.length;
  const unchanged = action.kind === "scope" && (action.systemEnabled || scope?.kind === "account") && !draft?.limited;
  return (
    <ScopedModal
      open title={action.kind === "scope" ? tr("设置公钥登录范围") : title}
      okText={action.kind === "scope" ? tr("保存并验证")
        : quickClose ? tr("快捷关闭密码登录") : action.kind === "configure" ? tr("打开配置中心") : tr("确认")}
      confirmLoading={busy}
      okButtonProps={{ danger: action.kind === "revoke" || (action.kind === "policy" && action.disable),
        disabled: (action.kind === "scope" && (empty || unchanged)) || id === undefined || (!!id && !selected) || (!!selected?.encrypted && !passphrase) }}
      cancelButtonProps={{ disabled: busy }} closable={!busy} mask={{ closable: !busy }} keyboard={!busy}
      onCancel={onCancel} onOk={() => { if (id !== undefined) void onSubmit(id, passphrase, quickClose, action.kind === "scope" ? change : undefined); }}
    >
      <div className={styles.fields}>
        {error && <Alert type="error" showIcon title={quickClose ? tr("当前连接命中了例外规则") : action.kind === "policy" || action.kind === "scope" ? tr("应用登录策略失败") : action.kind === "revoke" ? tr("撤销授权失败") : tr("密钥登录验证失败")}
          description={<div className={styles.ruleError}>{localizeMessage(error.details)}</div>}
        />}
        {scope && draft && (
          <>
            <Typography.Text>
              {trNode("仅影响账号 {0} 的所有授权公钥。新连接验证失败时自动恢复原配置。", <strong>{connection.username}</strong>)}
            </Typography.Text>
            {scope.kind === "legacy" && <Alert type="warning" showIcon title={tr("保存后将移除旧版规则对 SSH 监听地址的限制")} />}
            <Space>
              <Switch aria-label={tr("启用来源 IP 白名单")} checked={draft.limited} disabled={busy}
                onChange={(limited) => setEdited({ ...draft, limited })} />
              <Typography.Text>{tr("启用来源 IP 白名单")}</Typography.Text>
            </Space>
            {draft.limited ? (
              <>
                <label>{tr("允许的来源 IP 或 CIDR 网段")}
                  <Input.TextArea autoSize={{ minRows: 2, maxRows: 5 }} value={draft.text} disabled={busy}
                    placeholder={tr("每行一个地址，或用逗号分隔")} status={empty ? "error" : undefined}
                    onChange={(event) => setEdited({ ...draft, text: event.target.value })} />
                </label>
                <Typography.Text type={empty ? "danger" : "secondary"}>
                  {trNode("请包含当前来源 {0}。切换网络或代理后，新出口 IP 也需在名单内。", <Typography.Text code>{scope.source}</Typography.Text>)}
                </Typography.Text>
              </>
            ) : (
              <Typography.Text type="secondary">
                {scope.kind === "restricted" || (action.kind === "scope" && action.systemEnabled)
                  ? tr("沿用服务器原有公钥登录策略，StarSSH 不额外限制来源 IP。")
                  : tr("不限制来源 IP，换网络或代理也可以登录。服务器已有的限制仍然生效。")}
              </Typography.Text>
            )}
          </>
        )}
        {error && fixedKey && (
          <Space wrap>
            {change && (
              <Button size="small" type="primary" disabled={busy || empty || (fixedKey.encrypted && !passphrase)}
                onClick={() => void onSubmit(fixedKey.id, passphrase, false, change)}>
                {tr("启用公钥认证并重试")}
              </Button>
            )}
            <Button size="small" disabled={busy} onClick={onScanRules}>{tr("查看登录规则")}</Button>
          </Space>
        )}
        {action.kind === "policy" && action.disable && (
          <Alert type="warning" showIcon title={tr("影响这台主机的默认 SSH 登录策略")}
            description={quickClose
              ? tr("关闭默认密码认证和键盘交互认证，并按当前账号、来源 IP 和服务器监听地址覆盖冲突规则。应用前后都会验证私钥登录，可用「恢复原登录配置」撤销。")
              : tr("此操作会关闭默认的密码认证和键盘交互认证，可能影响其他账号与多因素认证。个别账号可能有单独的 Match 规则。请先在配置中心保存可用的私钥。应用前后都会用选定的密钥验证新连接。")}
          />
        )}
        {action.kind === "revoke" && (
          <>
            <KeyDetails connection={connection} name={action.remote.comment || action.remote.algorithm} fingerprint={action.remote.fingerprint} />
            <Typography.Text>{tr("将从 {0} 移除此公钥的所有记录。请提供可独立登录的备用凭据。", action.remote.path)}</Typography.Text>
          </>
        )}
        {fixedKey ? (
          <>
            <KeyDetails connection={connection} name={fixedKey.name} fingerprint={fixedKey.fingerprint} />
            <Typography.Text type="secondary">{action.kind === "configure"
              ? tr("验证后将打开连接编辑器并选中这把密钥。保存时会复制私钥，启用配置同步后副本会随连接同步。")
              : tr("用这把密钥建立一次独立的 SSH 连接，不影响当前会话。")}</Typography.Text>
          </>
        ) : (
          <label>{tr("验证凭据")}
            <Select
              className={styles.select}
              value={id}
              placeholder={tr("先生成并安装另一把密钥")}
              options={[
                ...(useCurrent ? [{ value: "", label: connection.authType === "privateKey" ? tr("当前连接的私钥") : tr("当前连接的密码") }] : []),
                ...alternatives.map((key) => ({ value: key.id, label: `${key.name} · ${shortFingerprint(key.fingerprint)}` })),
              ]}
              onChange={(value) => { setId(value); setPassphrase(""); }}
            />
          </label>
        )}
        {selected?.encrypted && (
          <label>{tr("私钥口令")}<Input.Password value={passphrase} onChange={(event) => setPassphrase(event.target.value)} autoComplete="new-password" /></label>
        )}
      </div>
    </ScopedModal>
  );
}
