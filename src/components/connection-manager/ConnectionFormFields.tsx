import { errorText } from "../../utils/errors";
import { listSeparator, localizeMessage, tr } from "../../i18n";
import { useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  Button,
  Collapse,
  Form,
  Input,
  type InputProps,
  InputNumber,
  Radio,
  Select,
  Switch,
  Tooltip,
  Typography,
} from "antd";
import { FolderOpen } from "lucide-react";
import type { ConnectionForm } from "../../types";
import { useKeyLibrary } from "../ssh-keys/KeyLibraryContext";
import { shortFingerprint } from "../ssh-keys/keys";
import { connectionGroupLabel, connectionGroupOptions, normalizeGroupNames } from "../../utils/connections";

type ConnectionFieldsProps = {
  authType: ConnectionForm["authType"];
  groupNames: string[];
  mcpGroups: ReadonlySet<string>;
  onSelectPrivateKey: () => void;
};

export function ConnectionFields({ authType, groupNames, mcpGroups, onSelectPrivateKey }: ConnectionFieldsProps) {
  const form = Form.useFormInstance<ConnectionForm>();
  const privateKeySource = Form.useWatch("privateKeySource");
  const sshTotpEnabled = Form.useWatch("sshTotpEnabled");
  const selected: string[] = Form.useWatch("groups") ?? [];
  const shared = selected.filter((name) => mcpGroups.has(name));
  const [search, setSearch] = useState("");
  const options = connectionGroupOptions(groupNames, selected, search);

  return (
    <>
      <Form.Item name="name" label={tr("名称")}>
        <Input name="ssh-connection-label" placeholder={tr("可选，例如：生产服务器")} autoComplete="off" />
      </Form.Item>
      <Form.Item
        name="groups"
        label={tr("分组")}
        required
        normalize={normalizeGroupNames}
        tooltip={tr("每条连接至少属于一个分组。可同时选择默认分组和其他分组，清空后自动回到默认分组。")}
        extra={shared.length > 0 && (
          <Typography.Text type="warning">
            {tr("已授权的 AI 可通过「{0}」的分组 ID 访问此连接。", shared.map(connectionGroupLabel).join(listSeparator()))}
          </Typography.Text>
        )}
      >
        <Select
          mode="multiple"
          showSearch={{ searchValue: search, onSearch: setSearch, filterOption: false }}
          onOpenChange={(open) => { if (!open) setSearch(""); }}
          onChange={() => setSearch("")}
          options={options.map((item) => ({ ...item, title: "" }))}
          optionRender={({ data }) => (
            <Typography.Text ellipsis={{ tooltip: true }}>
              {data.create ? tr("新建分组「{0}」", data.value) : data.label}
            </Typography.Text>
          )}
          allowClear={selected.some(Boolean)}
          notFoundContent={tr("输入组名后按回车创建")}
          placeholder={tr("可多选，输入新组名后按回车")}
        />
      </Form.Item>
      <Form.Item name="notes" label={tr("备注")}>
        <Input.TextArea
          name="ssh-connection-notes"
          placeholder={tr("可选，最多 1000 字")}
          rows={3}
          maxLength={1000}
          showCount
          autoComplete="off"
        />
      </Form.Item>
      <Form.Item name="host" label={tr("IP / 主机名")} rules={[{ required: true, message: tr("请输入 IP 或主机名") }]}>
        <Input name="ssh-target-host" placeholder={tr("IP / 主机名")} autoComplete="off" className="connection-field-input" />
      </Form.Item>
      <Form.Item name="port" label={tr("端口")} rules={[{ required: true, message: tr("请输入端口") }]}>
        <InputNumber
          name="ssh-target-port"
          min={1}
          max={65535}
          controls={false}
          autoComplete="off"
          className="connection-field-input"
        />
      </Form.Item>
      <Form.Item name="sshUser" label={tr("账号")} rules={[{ required: true, message: tr("请输入账号") }]}>
        <Input name="ssh-login-identity" placeholder={tr("账号")} autoComplete="off" className="connection-field-input" />
      </Form.Item>
      <Form.Item name="authType" label={tr("认证方式")}>
        <Radio.Group
          options={[
            { label: tr("密码"), value: "password" },
            { label: tr("私钥"), value: "privateKey" },
            { label: tr("键盘交互认证"), value: "keyboardInteractive" },
          ]}
          optionType="button"
          buttonStyle="solid"
        />
      </Form.Item>
      {authType !== "privateKey" ? (
        <Form.Item
          name="sshSecret"
          label={tr("密码")}
          extra={
            authType === "keyboardInteractive"
              ? tr("已填写的固定密码会自动提交。")
              : undefined
          }
          rules={authType === "keyboardInteractive" ? [] : [{ required: true, message: tr("请输入密码") }]}
        >
          <Input.Password
            name="ssh-login-secret"
            placeholder={authType === "keyboardInteractive" ? tr("固定密码（可选）") : tr("密码")}
            autoComplete="new-password"
            className="connection-field-input"
          />
        </Form.Item>
      ) : (
        <>
          <Form.Item name="privateKeySource" label={tr("私钥来源")}>
            <Radio.Group
              onChange={() => form.setFieldValue("privateKeyPassphrase", "")}
              options={[
                { label: tr("选择文件"), value: "file" },
                { label: tr("粘贴内容"), value: "paste" },
                { label: tr("密钥库"), value: "library" },
              ]}
              optionType="button"
              buttonStyle="solid"
            />
          </Form.Item>
          {privateKeySource === "library" ? (
            <LibraryKeyField />
          ) : privateKeySource === "paste" ? (
            <Form.Item
              key="paste"
              name="pastedPrivateKey"
              label={tr("私钥内容")}
              rules={[{ required: true, whitespace: true, message: tr("请粘贴私钥内容") }]}
            >
              <Input.TextArea
                name="ssh-private-key-content"
                placeholder={tr("粘贴完整的私钥文件内容")}
                rows={5}
                autoComplete="off"
                spellCheck={false}
                className="monospace-field"
              />
            </Form.Item>
          ) : (
            <Form.Item
              key="file"
              name="privateKeyFile"
              label={tr("私钥文件")}
              rules={[
                {
                  required: true,
                  validator: async (_, value: ConnectionForm["privateKeyFile"]) => {
                    if (!value?.content.trim()) {
                      throw new Error(tr("请选择私钥文件"));
                    }
                  },
                },
              ]}
            >
              <PrivateKeyFileInput onSelectFile={onSelectPrivateKey} />
            </Form.Item>
          )}
          <Form.Item name="privateKeyPassphrase" label={tr("私钥口令")}>
            <Input.Password
              name="ssh-private-key-passphrase"
              placeholder={tr("可选")}
              autoComplete="new-password"
              className="connection-field-input"
            />
          </Form.Item>
        </>
      )}
      {authType === "keyboardInteractive" && (
        <>
          <Form.Item name="sshTotpEnabled" label={tr("自动填写 2FA 验证码")} valuePropName="checked">
            <Switch />
          </Form.Item>
          {sshTotpEnabled && (
            <Form.Item
              name="sshTotpSeed"
              label={tr("TOTP 密钥")}
              extra={tr("仅在服务器要求 TOTP 验证码时自动提交。")}
              rules={[{
                validator: async (_, input?: string) => {
                  const value = input?.trim();
                  if (!value) throw new Error(tr("请输入 TOTP 密钥或 otpauth 链接"));
                  try {
                    await invoke("validate_ssh_totp", { value });
                  } catch (error) {
                    throw new Error(localizeMessage(errorText(error)));
                  }
                },
              }]}
            >
              <Input.Password
                name="ssh-totp-seed"
                placeholder={tr("Base32 密钥或 otpauth://totp/ 链接")}
                autoComplete="new-password"
                spellCheck={false}
                maxLength={4096}
                className="connection-field-input"
              />
            </Form.Item>
          )}
        </>
      )}
    </>
  );
}

function LibraryKeyField() {
  const { local } = useKeyLibrary(true);
  const form = Form.useFormInstance<ConnectionForm>();
  const keys = local.data?.keys ?? [];
  return (
    <Form.Item
      name="libraryKeyId"
      label={tr("本机密钥")}
      extra={tr("保存连接会复制私钥。启用配置同步后，副本会随连接同步。")}
      rules={[{ required: true, validator: async (_, id: string) => {
        if (!id) throw new Error(tr("请选择本机密钥"));
        if (local.error || !keys.some((key) => key.id === id)) throw new Error(tr("无法读取所选密钥，请重新选择"));
      } }]}
    >
      <Select
        loading={local.loading} placeholder={tr("选择本机密钥")} notFoundContent={local.error || tr("请先在密钥库生成密钥对")}
        options={keys.map((key) => ({ value: key.id, label: `${key.name} · ${shortFingerprint(key.fingerprint)}` }))}
        onChange={() => form.setFieldValue("privateKeyPassphrase", "")}
      />
    </Form.Item>
  );
}

function PrivateKeyFileInput({
  value,
  onSelectFile,
  ...inputProps
}: Omit<InputProps, "value"> & {
  value?: ConnectionForm["privateKeyFile"];
  onSelectFile: () => void;
}) {
  return (
    <Input
      {...inputProps}
      name="ssh-private-key-path"
      value={value?.path ?? ""}
      placeholder={value?.content ? tr("已保存私钥") : tr("私钥文件路径")}
      autoComplete="off"
      readOnly
      addonAfter={
        <Tooltip title={tr("选择私钥文件并保存内容")}>
          <Button
            type="text"
            size="small"
            aria-label={tr("选择私钥文件")}
            icon={<FolderOpen size={14} />}
            onClick={onSelectFile}
          />
        </Tooltip>
      }
    />
  );
}

export function AdvancedConnectionOptions() {
  return (
    <Collapse
      className="connection-advanced-collapse"
      defaultActiveKey={["advanced"]}
      ghost
      items={[
        {
          key: "advanced",
          label: tr("高级功能"),
          children: (
            <>
              <Form.Item
                name="autoLoadFileManager"
                valuePropName="checked"
                label={tr("自动加载文件管理器")}
                extra={tr("关闭后，连接成功不会自动读取远端目录，需要在文件管理器中手动加载。")}
              >
                <Switch />
              </Form.Item>
              <Form.Item
                name="installStarSshHelper"
                valuePropName="checked"
                label={tr("传输 star-ssh-helper")}
                extra={tr("开启后，连接时会按需上传、更新并运行 /var/lib/star-ssh/star-ssh-helper。仅支持 Linux amd64 和 arm64，需要远端目录写入权限。")}
              >
                <Switch />
              </Form.Item>
              <Form.Item
                name="enableX11Forwarding"
                valuePropName="checked"
                label={tr("启用 X11 转发")}
                extra={tr("需要本机运行 X Server，且远端 sshd 允许 X11Forwarding。Windows 通常使用 VcXsrv/Xming。")}
              >
                <Switch />
              </Form.Item>
              <Form.Item
                name="x11Display"
                label="X11 DISPLAY"
                extra={tr("本机 X Server 地址，例如 localhost:0 或 127.0.0.1:0。")}
              >
                <Input placeholder="localhost:0" />
              </Form.Item>
            </>
          ),
        },
      ]}
    />
  );
}
