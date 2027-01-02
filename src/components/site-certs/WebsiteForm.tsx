import { tr } from "../../i18n";
import { Alert, Form, Input, InputNumber, Radio, Select, Space, Switch, Typography } from "antd";
import type { FormInstance } from "antd";
import { useRef } from "react";
import type { ChangeEvent, ReactNode } from "react";
import type { ConnectionPayload, SiteCertsCertRecord, SiteCertsWebsiteRecord, WebsiteBackendProtocol } from "../../types";
import { defaultNameFromHost, splitCommaList } from "../../utils/siteCerts";
import { RemotePathInput } from "../RemotePathInput";
import { BackendEndpointInput } from "./BackendEndpointInput";
import { DockerBackendEndpointInput, isDockerBackendTarget } from "./DockerBackendEndpointInput";
import { WebsiteRequestFields, WebsiteSecurityFields } from "./WebsiteNginxFields";
import type { WebsiteFormValues } from "./types";
import styles from "./WebsiteForm.module.css";

export function WebsiteForm({
  activePage,
  form,
  connection,
  certRecords,
  upstreamNames,
  upstreamsLoading,
  upstreamsLoaded,
  editingWebsite,
  saving,
}: {
  activePage: string;
  form: FormInstance<WebsiteFormValues>;
  connection?: ConnectionPayload;
  certRecords: SiteCertsCertRecord[];
  upstreamNames: string[];
  upstreamsLoading: boolean;
  upstreamsLoaded: boolean;
  editingWebsite: SiteCertsWebsiteRecord | null;
  saving: boolean;
}) {
  const nameEditedRef = useRef(Boolean(editingWebsite));
  const httpPort = Form.useWatch("httpPort", form);
  const httpEnabled = Form.useWatch("httpEnabled", form);
  const httpsEnabled = Form.useWatch("httpsEnabled", form);
  const httpsPort = Form.useWatch("httpsPort", form);
  const domains = Form.useWatch("domains", form);
  const type = Form.useWatch("type", form) ?? "proxy";
  const backendMode = Form.useWatch("backendMode", form) ?? form.getFieldValue("backendMode") ?? "direct";
  const backendProtocol = Form.useWatch("backendProtocol", form) ?? form.getFieldValue("backendProtocol") ?? "http";
  const grpc = type === "proxy" && backendProtocol === "grpc";
  const showHttpsEntry = activePage === "basic" || activePage === "security";
  const domainList = splitCommaList(domains);
  const sortedCertRecords = sortCertRecordsForDomains(
    certRecords,
    domainList,
  );

  return (
    <Form
      form={form}
      className="site-certs-website-form"
      layout="vertical"
      disabled={saving}
      initialValues={{
        name: defaultNameFromHost(connection?.host ?? ""),
        domains: connection?.host ?? "",
        type: "proxy",
        backendMode: "direct",
        backendProtocol: "http",
        directTarget: "127.0.0.1:3000",
        staticRoot: "",
        httpEnabled: false,
        httpsPort: 8443,
        httpsEnabled: true,
      }}
      onValuesChange={(changed, values) => {
        if (Object.prototype.hasOwnProperty.call(changed, "name")) {
          nameEditedRef.current = true;
        }
        if (
          !editingWebsite &&
          Object.prototype.hasOwnProperty.call(changed, "domains")
        ) {
          syncNameFromHost(form, values.domains, nameEditedRef.current);
        }
      }}
    >
      <div hidden={activePage !== "basic"} className={styles.settingsGroup}>
        <WebsiteBasicFields
          connection={connection}
          editingWebsite={editingWebsite}
          type={type}
          backendFields={<WebsiteBackendFields form={form} connection={connection} website={editingWebsite}
            mode={backendMode} protocol={backendProtocol} upstreamNames={upstreamNames}
            loading={upstreamsLoading} loaded={upstreamsLoaded} />}
        />
        <HttpEntryFields enabled={httpEnabled} httpsEnabled={httpsEnabled} />
      </div>
      <div hidden={!showHttpsEntry}>
        <HttpsEntryFields enabled={httpsEnabled} certRecords={sortedCertRecords} domainList={domainList} />
      </div>
      <div hidden={activePage !== "security"} className={styles.settingsGroup}>
        <WebsiteSecurityFields form={form} httpsEnabled={httpsEnabled} grpc={grpc} />
      </div>
      {showHttpsEntry && (
        <WebsiteRoutingAlerts
          httpEnabled={activePage === "basic" && httpEnabled}
          httpPort={httpPort}
          httpsEnabled={httpsEnabled}
          httpsPort={httpsPort}
        />
      )}
      <div hidden={activePage !== "requests"} className={styles.settingsGroup}>
        <WebsiteRequestFields form={form} proxy={type === "proxy"} grpc={grpc} />
      </div>
    </Form>
  );
}

function WebsiteBasicFields({
  connection,
  editingWebsite,
  type,
  backendFields,
}: {
  connection?: ConnectionPayload;
  editingWebsite: SiteCertsWebsiteRecord | null;
  type: WebsiteFormValues["type"];
  backendFields: ReactNode;
}) {
  return (
    <div className={styles.section}>
      <Typography.Text strong>{tr("基本信息")}</Typography.Text>
      <div className={styles.basicGrid}>
        <Form.Item
          name="name"
          label={tr("网站标识")}
          rules={[{ required: true, message: tr("请输入网站标识") }]}
          extra={tr("用于生成远端 nginx 配置文件名。")}
        >
          <Input disabled={Boolean(editingWebsite)} placeholder="default" />
        </Form.Item>
        <Form.Item
          name="domains"
          label={tr("访问域名/IP")}
          rules={[{ required: true, message: tr("请输入域名/IP") }]}
          extra={tr("多个用逗号分隔，会写入 nginx server_name。")}
        >
          <Input placeholder={connection?.host ?? "example.com, www.example.com"} />
        </Form.Item>
        <Form.Item name="type" label={tr("网站类型")}>
          <Select
            options={[
              { value: "proxy", label: tr("反向代理") },
              { value: "static", label: tr("静态网站") },
            ]}
          />
        </Form.Item>
        {type === "static" ? (
          <Form.Item
            name="staticRoot"
            label={tr("静态目录")}
            rules={[{ required: true, message: tr("请输入静态网站目录") }]}
            extra={tr("远端服务器上的静态文件目录，会写入 nginx root。")}
          >
            <RemotePathInput
              connection={connection}
              mode="directory"
              placeholder="/var/www/example"
            />
          </Form.Item>
        ) : backendFields}
      </div>
    </div>
  );
}

const backendLabels = { get direct() { return tr("直连地址"); }, get upstream() { return tr("负载均衡组"); }, get docker() { return tr("Docker 容器"); } };
const backendProtocols = [
  { value: "http", label: "http" },
  { value: "https", label: "https" },
  { value: "grpc", label: "gRPC" },
];

function WebsiteBackendFields({ form, connection, website, mode, protocol, upstreamNames, loading, loaded }: {
  form: FormInstance<WebsiteFormValues>;
  connection?: ConnectionPayload;
  website: SiteCertsWebsiteRecord | null;
  mode: NonNullable<WebsiteFormValues["backendMode"]>;
  protocol: WebsiteBackendProtocol;
  upstreamNames: string[];
  loading: boolean;
  loaded: boolean;
}) {
  const directTarget = Form.useWatch("directTarget", form) ?? form.getFieldValue("directTarget");
  const upstreamName = Form.useWatch("upstreamName", form) ?? form.getFieldValue("upstreamName");
  const dockerTarget = Form.useWatch("dockerTarget", form) ?? form.getFieldValue("dockerTarget");
  const dockerNetwork = Form.useWatch("dockerNetwork", form) ?? form.getFieldValue("dockerNetwork");
  const savedTarget = website?.target;
  const currentTarget = mode === "upstream" ? upstreamName
    : mode === "docker" ? dockerTarget?.trim() : directTarget?.trim();
  const changed = website?.type === "proxy" && savedTarget &&
    (website.backendMode !== mode || savedTarget !== currentTarget || website.backendProtocol !== protocol);
  const options = upstreamNames.map((name) => ({ value: name, label: name, disabled: false }));
  if (upstreamName && !upstreamNames.includes(upstreamName)) {
    options.push({ value: upstreamName, label: loaded ? tr("{0}（未找到）", upstreamName) : upstreamName, disabled: true });
  }

  function readTarget(value: string) {
    const trimmed = value.trimStart();
    const separator = trimmed.indexOf("://");
    if (separator === -1) return value;
    const prefix = trimmed.slice(0, separator).toLowerCase();
    if (prefix !== "http" && prefix !== "https" && prefix !== "grpc") return value;
    form.setFieldValue("backendProtocol", prefix);
    return trimmed.slice(separator + 3);
  }

  const protocolSelect = (
    <Form.Item name="backendProtocol" noStyle>
      <Select aria-label={tr("后端代理协议")} className={styles.backendProtocol} options={backendProtocols} />
    </Form.Item>
  );

  return (
    <div className={styles.backend}>
      <Form.Item name="backendMode" label={tr("代理后端")}>
        <Radio.Group>
          <Radio.Button value="direct">{tr("直连地址")}</Radio.Button>
          <Radio.Button value="upstream">{tr("负载均衡组")}</Radio.Button>
          <Radio.Button value="docker">{tr("Docker 容器")}</Radio.Button>
        </Radio.Group>
      </Form.Item>
      {mode === "upstream" ? (
        <Form.Item label={tr("负载均衡组")} required>
          <Space.Compact block>
            {protocolSelect}
            <Form.Item
              name="upstreamName"
              noStyle
              rules={[
                { required: true, message: tr("请选择负载均衡组") },
                { validator: (_, name) => !name || !loaded || upstreamNames.includes(name)
                  ? Promise.resolve()
                  : Promise.reject(new Error(tr("该负载均衡组已不存在，请重新选择"))) },
              ]}
            >
              <Select
                aria-label={tr("负载均衡组")}
                className={styles.upstreamSelect}
                loading={loading}
                options={options}
                placeholder={tr("选择负载均衡组")}
              />
            </Form.Item>
          </Space.Compact>
        </Form.Item>
      ) : mode === "docker" ? (
        <>
          <Form.Item key="dockerTarget" name="dockerTarget" label={tr("容器名和内部端口")}
            getValueFromEvent={readTarget}
            validateTrigger={[]}
            rules={[
              { required: true, whitespace: true, message: tr("请输入容器名和内部端口") },
              { validator: (_, value) => !value || isDockerBackendTarget(value)
                ? Promise.resolve()
                : Promise.reject(new Error(tr("请选择或输入容器内部端口，格式为 容器名:端口"))) },
            ]}
            extra={tr("只填容器名可查找候选端口，也可直接填写容器名:端口。")}>
            <DockerBackendEndpointInput
              connection={connection}
              dockerNetwork={dockerNetwork?.trim() ?? ""}
              protocol={protocol}
              protocolSelect={protocolSelect}
            />
          </Form.Item>
          <Form.Item key="dockerNetwork" name="dockerNetwork" label={tr("Docker 网络")}
            extra={tr("容器只有一个可用的桥接网络时，可以留空。")}>
            <Input placeholder={tr("例如 myproject_default")} />
          </Form.Item>
          <Alert type="info" showIcon
            message={tr("该服务器的 Docker 后端共用一个常驻 Helper，用于跟踪容器 IP。移除最后一个 Docker 后端后，Helper 会停止。")}
            description={tr("需要同机 Docker、运行中的 systemd 或 OpenRC，以及有权安装系统服务的 root SSH 连接。")} />
        </>
      ) : (
        <Form.Item
          key="directTarget"
          name="directTarget"
          label={tr("后端代理地址")}
          rules={[{ required: true, whitespace: true, message: tr("请输入后端代理地址") }]}
          extra={protocol === "grpc" ? tr("请输入主机和端口。gRPC 入口会自动启用 HTTP/2。") : undefined}
          getValueFromEvent={(event: ChangeEvent<HTMLInputElement>) => readTarget(event.target.value)}
        >
          <BackendEndpointInput
            connection={connection}
            protocol={protocol}
            protocolSelect={protocolSelect}
            placeholder={protocol === "grpc" ? tr("例如 127.0.0.1:50051") : tr("例如 127.0.0.1:3000")}
          />
        </Form.Item>
      )}
      {changed && (
        <Typography.Text type="secondary" className={styles.savedBackend}>
          {tr("已保存")} {backendLabels[website.backendMode]} · {website.backendProtocol}://{savedTarget}
        </Typography.Text>
      )}
    </div>
  );
}

function HttpEntryFields({
  enabled,
  httpsEnabled,
}: {
  enabled?: boolean;
  httpsEnabled?: boolean;
}) {
  return (
    <div className={styles.entry}>
      <div className={styles.entryHeader}>
        <Typography.Text strong>{tr("HTTP 入口")}</Typography.Text>
        <Form.Item name="httpEnabled" valuePropName="checked">
          <Switch checkedChildren={tr("已开启")} unCheckedChildren={tr("已关闭")} />
        </Form.Item>
      </div>
      {enabled ? (
        <div className={styles.entryFields}>
          <Form.Item
            name="httpPort"
            label={tr("入口端口")}
            dependencies={["httpsPort"]}
            rules={[
              { required: true, message: tr("请输入 HTTP 入口端口") },
              ({ getFieldValue }) => ({
                validator(_, value) {
                  if (!httpsEnabled || !value || value !== getFieldValue("httpsPort")) {
                    return Promise.resolve();
                  }
                  return Promise.reject(
                    new Error(tr("HTTP 和 HTTPS 入口端口不能相同")),
                  );
                },
              }),
            ]}
            extra={tr("系统 nginx/OpenResty 可把入站 80 转发到这里。")}
          >
            <InputNumber min={1} max={65535} placeholder={tr("例如 8080")} />
          </Form.Item>
        </div>
      ) : (
        <Typography.Text type="secondary">{tr("未开启 HTTP 入口。")}</Typography.Text>
      )}
    </div>
  );
}

function HttpsEntryFields({
  enabled,
  certRecords,
  domainList,
}: {
  enabled?: boolean;
  certRecords: SiteCertsCertRecord[];
  domainList: string[];
}) {
  return (
    <div className={styles.entry}>
      <div className={styles.entryHeader}>
        <div>
          <Typography.Text strong>{tr("HTTPS 入口")}</Typography.Text>
          <Typography.Text type="secondary">
            {tr("helper nginx 负责证书终止。")}
          </Typography.Text>
        </div>
        <Form.Item name="httpsEnabled" valuePropName="checked">
          <Switch aria-label={tr("HTTPS 入口")} checkedChildren={tr("已开启")} unCheckedChildren={tr("已关闭")} />
        </Form.Item>
      </div>
      {enabled ? (
        <div className={styles.entryFields}>
          <Form.Item
            name="httpsPort"
            label={tr("入口端口")}
            rules={[{ required: true, message: tr("请输入端口") }]}
            extra={tr("系统 nginx/OpenResty 可把入站 443 TCP 透传到这里。")}
          >
            <InputNumber min={1} max={65535} />
          </Form.Item>
          <Form.Item
            name="certId"
            label={tr("服务端证书")}
            rules={[{ required: true, message: tr("请选择证书") }]}
            extra={tr("HTTPS 入口使用的证书与私钥文件。")}
          >
            <Select
              placeholder={tr("证书")}
              options={certRecords.map((record) => ({
                value: record.id,
                label: `${certMatchesDomains(record, domainList) ? tr("匹配 -") + " " : ""}${record.clusterSource || record.name} [${certKindLabel(record)}]${record.hosts.length ? ` (${record.hosts.join(", ")})` : ""}`,
              }))}
            />
          </Form.Item>
        </div>
      ) : (
        <Typography.Text type="secondary">{tr("未开启 HTTPS 入口。")}</Typography.Text>
      )}
    </div>
  );
}

function WebsiteRoutingAlerts({
  httpEnabled,
  httpPort,
  httpsEnabled,
  httpsPort,
}: {
  httpEnabled?: boolean;
  httpPort?: number;
  httpsEnabled?: boolean;
  httpsPort?: number;
}) {
  return (
    <div className={styles.alerts}>
      {httpsEnabled && httpsPort && httpsPort !== 443 ? (
        <Alert
          className={styles.alert}
          type="warning"
          showIcon
          message={tr("默认 HTTPS 访问需要把入站 443 TCP 透传到 HTTPS 入口端口。")}
          description={tr("请求链路应为：入站 443 -> 系统 nginx/OpenResty stream 转发 -> helper nginx 入口端口 -> 证书终止 -> 程序地址/端口。")}
        />
      ) : null}
      {httpEnabled && httpPort && httpPort !== 80 ? (
        <Alert
          className={styles.alert}
          type="info"
          showIcon
          message={tr("HTTP-01 验证需要把入站 80 转发到 HTTP 入口端口。")}
          description={tr("如果系统 nginx/OpenResty 占用了 80，请按域名把 HTTP 请求转发到这里；否则 CA 无法访问 challenge。")}
        />
      ) : null}
    </div>
  );
}

function syncNameFromHost(
  form: Pick<FormInstance, "setFieldValue">,
  value: string | undefined,
  nameEdited: boolean,
) {
  if (nameEdited) {
    return;
  }
  const nextName = defaultNameFromHost(value || "");
  form.setFieldValue("name", nextName);
}

function sortCertRecordsForDomains(
  records: SiteCertsCertRecord[],
  domains: string[],
) {
  return [...records].sort((left, right) => {
    const leftMatches = certMatchesDomains(left, domains);
    const rightMatches = certMatchesDomains(right, domains);
    if (leftMatches !== rightMatches) {
      return leftMatches ? -1 : 1;
    }
    return right.updatedAt - left.updatedAt;
  });
}

function certMatchesDomains(record: SiteCertsCertRecord, domains: string[]) {
  if (!domains.length) {
    return false;
  }
  return domains.some((domain) =>
    record.hosts.some((host) => certHostMatchesDomain(host, domain)),
  );
}

function certHostMatchesDomain(host: string, domain: string) {
  const normalizedHost = host.toLowerCase();
  const normalizedDomain = domain.toLowerCase();
  if (normalizedHost === normalizedDomain) {
    return true;
  }
  if (!normalizedHost.startsWith("*.")) {
    return false;
  }
  const suffix = normalizedHost.slice(1);
  if (!normalizedDomain.endsWith(suffix)) {
    return false;
  }
  const wildcardLabel = normalizedDomain.slice(0, -suffix.length);
  return wildcardLabel.length > 0 && !wildcardLabel.includes(".");
}

function certKindLabel(record: SiteCertsCertRecord) {
  const kind = record.certType;
  if (kind === "cluster") return tr("集群分发 · {0}", record.name.slice(8, 16));
  if (kind === "external") {
    return tr("外部");
  }
  if (kind === "cloudflareOrigin") {
    return tr("Cloudflare 源站");
  }
  return kind === "public" ? tr("公网") : tr("自签");
}

