import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { ConnectionPayload } from "../../../types";
import type { StoreApp } from "../store";
import type { Binding } from "./binding";
import { ComposeManager } from "./ComposeManager";
import { ComposeConnectionInfo } from "./ComposeConnectionInfo";
import { syncId } from "./model";

const template = { image: "demo", tag: "1", digest: "", port: 8000, dataPath: "/data", environment: {} };
const demo: StoreApp = { id: "compose-demo", name: "Demo", description: "", releases: [], compose: template };

function overview(app: StoreApp, binding: Binding) {
  const noop = () => {};
  return renderToStaticMarkup(<ComposeManager app={app} revision={1} refreshKey={0} preview={false} loading={false}
    connection={{ host: "example.test" } as ConnectionPayload} meta="" hidden={false}
    refresh={async () => {}} reloadCatalog={async () => {}} report={noop} manage={noop} openWorkspace={noop} setInstalling={noop}
    status={{
      engine: { state: "running", version: "29", compose: "5", platform: "Debian", arch: "amd64" },
      state: "healthy", installed: true, retained: false, instance: "demo", dir: "/demo", volume: "data",
      binding, containerPort: 8080, network: "deployed_network",
    }} />);
}

it("uses the deployed port and network for any Compose template, including mapped web and database apps", () => {
  for (const app of [demo, { ...demo, id: syncId }, { ...demo, compose: { ...template, database: "redis" } }] as const) {
    const html = overview(app, { mode: "local", port: 18080 });
    expect(html).toContain("app:8080");
    expect(html).not.toContain("app:8000");
    expect(html).toContain("127.0.0.1:18080");
    expect(html.match(/deployed_network/g)).toHaveLength(1);
    expect(html).toContain("复制 Docker 网络名称");
    expect(html).toContain("复制宿主机映射地址");
    expect(html).toContain("复制容器地址");
  }
});

it("keeps container access without inventing a host mapping or a network name", () => {
  const html = overview(demo, { mode: "none" });
  expect(html).toContain("app:8080");
  expect(html).toContain("deployed_network");
  expect(html).not.toContain("复制宿主机映射地址");
  const missing = renderToStaticMarkup(<ComposeConnectionInfo binding={{ mode: "none" }} containerPort={8080} network=" " />);
  expect(missing).not.toContain("复制 Docker 网络名称");
});

it("distinguishes the wildcard listener from the host address and brackets explicit IPv6 addresses", () => {
  const all = overview(demo, { mode: "all", port: 9000 });
  expect(all).toContain("0.0.0.0:9000");
  expect(all).toContain("127.0.0.1:9000");
  const ip = overview(demo, { mode: "ip", ip: "2001:db8::42", port: 9001 });
  expect(ip).toContain("[2001:db8::42]:9001");
  expect(ip).toContain("其他设备请使用指定 IP");
  expect(ip).not.toContain("127.0.0.1");
});

it.each(["127.0.0.2", "::1"])("describes explicit loopback address %s as host-only", ip => {
  const html = overview(demo, { mode: "ip", ip, port: 9001 });
  expect(html).toContain("仅限服务器本机访问");
  expect(html).not.toContain("其他设备请使用指定 IP");
});
