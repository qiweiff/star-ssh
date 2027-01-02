import { tr } from "../../i18n";
import { Form, Input, InputNumber, Switch, Typography } from "antd";
import type { FormInstance } from "antd";
import type { WebsiteFormValues } from "./types";
import styles from "./WebsiteForm.module.css";

export function WebsiteSecurityFields({
  form,
  httpsEnabled,
  grpc,
}: {
  form: FormInstance<WebsiteFormValues>;
  httpsEnabled?: boolean;
  grpc: boolean;
}) {
  const hsts = Form.useWatch(["nginxOptions", "hsts"], form);

  return (
    <section className={styles.section} aria-label={tr("HTTPS 与安全")}>
      <Typography.Text strong>{tr("HTTPS 与安全")}</Typography.Text>
      <Form.Item name={["nginxOptions", "http2"]} label={tr("HTTP/2 支持")} valuePropName="checked"
        hidden={grpc} extra={tr("为 HTTPS 入口启用 HTTP/2。")}>
        <Switch disabled={!httpsEnabled} />
      </Form.Item>
      {grpc && (
        <Form.Item label={tr("HTTP/2 支持")} extra={tr("gRPC 会为已开启的入口启用 HTTP/2。")}>
          <Switch checked disabled />
        </Form.Item>
      )}
      <Form.Item name={["nginxOptions", "hsts"]} label={tr("启用 HSTS")} valuePropName="checked"
        extra={tr("让浏览器在 180 天内仅通过 HTTPS 访问此域名。关闭开关后，浏览器仍会遵守已缓存的策略，直到过期。")}>
        <Switch disabled={!httpsEnabled} />
      </Form.Item>
      <Form.Item name={["nginxOptions", "hstsSubdomains"]} label={tr("HSTS 覆盖子域名")} valuePropName="checked"
        extra={tr("仅在此域名下的所有子域名均能通过 HTTPS 访问时开启。")}>
        <Switch disabled={!httpsEnabled || !hsts} />
      </Form.Item>
    </section>
  );
}

export function WebsiteRequestFields({ form, proxy, grpc }: {
  form: FormInstance<WebsiteFormValues>;
  proxy: boolean;
  grpc: boolean;
}) {
  const trustForwardedProto = Form.useWatch(["nginxOptions", "trustForwardedProto"], form);

  return (
    <>
      <section className={styles.section} aria-label={tr("请求限制")}>
        <Typography.Text strong>{tr("请求限制")}</Typography.Text>
        <Form.Item name={["nginxOptions", "maxBodyMiB"]} label={tr("请求体大小上限（MiB）")}
          rules={[{ type: "integer", min: 1, max: 1048576, message: tr("请输入 1 到 1048576 之间的整数") }]}
          extra={tr("适用于表单提交和文件上传。留空时继承 Nginx 配置。")}>
          <InputNumber min={1} max={1048576} step={1} placeholder={tr("继承配置")} />
        </Form.Item>
      </section>
      {proxy && (
        <>
          <section className={styles.section} aria-label={tr("后端连接")}>
            <Typography.Text strong>{tr("后端连接")}</Typography.Text>
            <Form.Item name={["nginxOptions", "proxyReadTimeoutSeconds"]} label={tr("后端读取超时（秒）")}
              rules={[{ type: "integer", min: 1, max: 86400, message: tr("请输入 1 到 86400 之间的整数") }]}
              extra={tr("允许后端两次发送数据之间的最长等待时间。留空时继承 Nginx 配置。")}>
              <InputNumber min={1} max={86400} step={1} placeholder={tr("继承配置")} />
            </Form.Item>
            <Form.Item name={["nginxOptions", "websocket"]} label={tr("WebSocket 支持")} valuePropName="checked" hidden={grpc}>
              <Switch />
            </Form.Item>
            <Form.Item name={["nginxOptions", "disableProxyBuffering"]} label={tr("关闭响应缓冲")} valuePropName="checked" hidden={grpc}
              extra={tr("后端数据到达后立即发给客户端，适用于 SSE 等流式响应。")}>
              <Switch />
            </Form.Item>
          </section>
          <section className={styles.section} aria-label={tr("转发头")}>
            <Typography.Text strong>{tr("转发头")}</Typography.Text>
            <Form.Item name={["nginxOptions", "trustForwardedProto"]} label={tr("信任前置代理的协议头")} valuePropName="checked"
              extra={tr("当前置代理终止 HTTPS 并将请求转给本站的 HTTP 入口时，可把它发送的 X-Forwarded-Proto 传给后端。")}>
              <Switch />
            </Form.Item>
            {trustForwardedProto && (
              <Form.Item name={["nginxOptions", "trustedProxies"]} label={tr("可信代理地址")}
                rules={[{ required: true, whitespace: true, message: tr("请输入至少一个可信代理的 IP 地址或 CIDR") }]}
                extra={tr("填写直接连接到本站的代理 IP 或 CIDR，可填多个，用逗号分隔。前置代理应覆盖客户端发来的协议头。")}>
                <Input placeholder="127.0.0.1, 192.168.10.0/24" />
              </Form.Item>
            )}
          </section>
        </>
      )}
    </>
  );
}
