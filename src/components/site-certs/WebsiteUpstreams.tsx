import { invoke } from "@tauri-apps/api/core";
import { App, Button, Form, Input, InputNumber, Select, Tag, Typography } from "antd";
import { Plus, RefreshCw, Trash2 } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { ConnectionPayload } from "../../types";
import { useScopedModal } from "../../utils/tabScopedModal";
import { BackendEndpointInput } from "./BackendEndpointInput";
import { SiteCertList, SiteCertListText } from "./SiteCertList";
import styles from "./WebsiteUpstreams.module.css";

const algorithms = {
  round_robin: "轮询",
  least_conn: "最少连接",
  ip_hash: "IP 哈希",
};

type Algorithm = keyof typeof algorithms;

type UpstreamGroup = {
  name: string;
  revision: string;
  algorithm: Algorithm;
  servers: string[];
};

type UpstreamValues = {
  name: string;
  algorithm: Algorithm;
  nodes: Array<{ address: string; weight: number }>;
};

export function useWebsiteUpstreams(connection?: ConnectionPayload) {
  const { message } = App.useApp();
  const [groups, setGroups] = useState<UpstreamGroup[]>([]);
  const [loading, setLoading] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const requestId = useRef(0);

  const refresh = useCallback(async () => {
    if (!connection) return;
    const id = ++requestId.current;
    setLoading(true);
    try {
      const result = await invoke<UpstreamGroup[]>("site_certs_nginx_upstream_list", { request: { connection } });
      if (id === requestId.current) {
        setGroups(result);
        setLoaded(true);
      }
    } catch (error) {
      if (id === requestId.current) message.error(String(error));
    } finally {
      if (id === requestId.current) setLoading(false);
    }
  }, [connection, message]);

  useEffect(() => {
    setGroups([]);
    setLoaded(false);
    setLoading(false);
    void refresh();
    return () => { requestId.current++; };
  }, [refresh]);

  async function save(values: UpstreamValues, previous?: UpstreamGroup) {
    if (!connection) return false;
    setBusy(true);
    try {
      const { current, reloadRequested } = await invoke<{ current: UpstreamGroup; reloadRequested: boolean }>(
        "site_certs_nginx_upstream_save",
        { request: {
          connection,
          name: values.name.trim(),
          algorithm: values.algorithm,
          servers: values.nodes.map(({ address, weight }) => weight === 1 ? address.trim() : `${address.trim()},${weight}`),
          expectedRevision: previous?.revision ?? "absent",
        } },
      );
      setGroups((items) => [...items.filter((item) => item.name !== current.name), current]
        .sort((a, b) => a.name.localeCompare(b.name)));
      message.success(reloadRequested ? "负载均衡已保存并重载" : "负载均衡已保存，启动 Nginx 后生效");
      return true;
    } catch (error) {
      message.error(String(error));
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function remove(group: UpstreamGroup) {
    if (!connection) return;
    setBusy(true);
    try {
      await invoke("site_certs_nginx_upstream_delete", {
        request: { connection, name: group.name, expectedRevision: group.revision },
      });
      setGroups((items) => items.filter((item) => item.name !== group.name));
      message.success("负载均衡组已删除");
    } catch (error) {
      message.error(String(error));
    } finally {
      setBusy(false);
    }
  }

  return { groups, loading, loaded, busy, refresh, save, remove };
}

export function WebsiteUpstreams({ connection, groups, loading, busy, refresh, save, remove }: ReturnType<typeof useWebsiteUpstreams> & {
  connection?: ConnectionPayload;
}) {
  const modal = useScopedModal();
  const [editing, setEditing] = useState<UpstreamGroup | "new" | null>(null);
  const locked = loading || busy;

  async function confirmDelete(group: UpstreamGroup) {
    if (await modal.confirm({
      title: `删除负载均衡组「${group.name}」？`,
      okText: "删除",
      cancelText: "取消",
      okButtonProps: { danger: true },
    })) {
      await remove(group);
    }
  }

  return (
    <div className={styles.panel}>
      <Typography.Text type="secondary">
        在「基础」将代理后端设为「负载均衡组」，再选择要使用的组。同一 Nginx 实例的站点可以共享这些组。
      </Typography.Text>
      <SiteCertList<UpstreamGroup>
        title="负载均衡组"
        rowKey="name"
        dataSource={groups}
        emptyText={loading ? "正在读取负载均衡组" : "还没有负载均衡组"}
        toolbar={(
          <>
            <Button size="small" icon={<RefreshCw size={14} />} disabled={locked} onClick={() => void refresh()}>刷新</Button>
            <Button size="small" type="primary" icon={<Plus size={14} />} disabled={locked || Boolean(editing)} onClick={() => setEditing("new")}>创建</Button>
          </>
        )}
        columns={[
          { title: "名称", key: "name", render: (_, group) => <SiteCertListText>{group.name}</SiteCertListText> },
          { title: "算法", key: "algorithm", render: (_, group) => algorithms[group.algorithm] },
          {
            title: "节点", key: "nodes", render: (_, group) => (
              <div className={styles.nodes}>
                {group.servers.map((server) => {
                  const { address, weight } = decodeNode(server);
                  return <Tag key={address}>{address}{weight > 1 ? ` · 权重 ${weight}` : ""}</Tag>;
                })}
              </div>
            ),
          },
        ]}
        actionWidth={124}
        actions={(group) => (
          <>
            <Button size="small" disabled={locked || Boolean(editing)} onClick={() => setEditing(group)}>编辑</Button>
            <Button size="small" danger disabled={locked || Boolean(editing)} onClick={() => void confirmDelete(group)}>删除</Button>
          </>
        )}
      />
      {editing && (
        <UpstreamForm
          connection={connection}
          group={editing === "new" ? undefined : editing}
          disabled={locked}
          saving={busy}
          onCancel={() => setEditing(null)}
          onSave={async (values) => {
            if (await save(values, editing === "new" ? undefined : editing)) setEditing(null);
          }}
        />
      )}
    </div>
  );
}

function decodeNode(server: string) {
  const [address, weight = "1"] = server.split(",");
  return { address, weight: Number(weight) };
}

function UpstreamForm({ connection, group, disabled, saving, onSave, onCancel }: {
  connection?: ConnectionPayload;
  group?: UpstreamGroup;
  disabled: boolean;
  saving: boolean;
  onSave: (values: UpstreamValues) => void;
  onCancel: () => void;
}) {
  return (
    <Form<UpstreamValues>
      name="website-upstream"
      layout="vertical"
      className={styles.form}
      disabled={disabled}
      initialValues={{
        name: group?.name,
        algorithm: group?.algorithm ?? "round_robin",
        nodes: group?.servers.map(decodeNode) ?? [{ address: "", weight: 1 }],
      }}
      onFinish={onSave}
    >
      <Typography.Text strong>{group ? "编辑负载均衡组" : "创建负载均衡组"}</Typography.Text>
      <div className={styles.fields}>
        <Form.Item name="name" label="名称" rules={[
          { required: true, message: "请输入名称" },
          { pattern: /^[a-z][a-z0-9_-]{0,62}$/, message: "以小写字母开头，可用小写字母、数字、下划线和连字符，最长 63 字符" },
        ]}>
          <Input readOnly={Boolean(group)} placeholder="例如 gateway_pool" />
        </Form.Item>
        <Form.Item name="algorithm" label="算法" rules={[{ required: true }]}>
          <Select options={Object.entries(algorithms).map(([value, label]) => ({ value, label }))} />
        </Form.Item>
      </div>
      <Form.List name="nodes">
        {(fields, { add, remove }) => (
          <>
            {fields.map(({ key, name }) => (
              <div key={key} className={styles.node}>
                <Form.Item name={[name, "address"]} label={`节点 ${name + 1}`} rules={[{ required: true, whitespace: true, message: "请输入后端地址" }]}>
                  <BackendEndpointInput connection={connection} probeLabel={`探测节点 ${name + 1}`} placeholder="例如 127.0.0.1:8080 或 [::1]:8080" />
                </Form.Item>
                <Form.Item name={[name, "weight"]} label="权重" rules={[{ required: true, type: "integer", min: 1, max: 65535, message: "请输入 1–65535 的整数" }]}>
                  <InputNumber min={1} max={65535} precision={0} />
                </Form.Item>
                <Button
                  type="text"
                  danger
                  aria-label={`移除节点 ${name + 1}`}
                  icon={<Trash2 size={15} />}
                  disabled={disabled || fields.length === 1}
                  onClick={() => remove(name)}
                />
              </div>
            ))}
            <Button icon={<Plus size={14} />} onClick={() => add({ address: "", weight: 1 })}>添加节点</Button>
          </>
        )}
      </Form.List>
      <div className="site-certs-issue-footer">
        <Button onClick={onCancel}>取消</Button>
        <Button type="primary" htmlType="submit" loading={saving}>保存负载均衡</Button>
      </div>
    </Form>
  );
}
