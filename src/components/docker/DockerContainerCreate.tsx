import { tr } from "../../i18n";
import { useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { App as AntApp, AutoComplete, Button, Form, Input, Select, Space, Switch, Typography } from "antd";
import type { ConnectionPayload } from "../../types";
import { formatDockerError, RESTART_POLICIES, toCreateRequest } from "./dockerShared";
import { DockerPage, DockerToolbar } from "./dockerUi";

type CreateFormValues = {
  image: string;
  name?: string;
  hostname?: string;
  restartPolicy: "no" | "always" | "unless-stopped" | "on-failure";
  command?: string;
  entrypoint?: string;
  workingDir?: string;
  network?: string;
  cpus?: string;
  memory?: string;
  ports?: Array<{ host?: string; container?: string; protocol?: string }>;
  env?: Array<{ key?: string; value?: string }>;
  volumes?: Array<{ source?: string; destination?: string; readOnly?: boolean }>;
};

type DockerContainerCreateProps = {
  connection?: ConnectionPayload;
  localImageTags: string[];
  onBack: () => void;
  onCreated: () => void;
  onNeedPull: (reference: string, values: CreateFormValues) => void;
};

export function DockerContainerCreate({
  connection,
  localImageTags,
  onBack,
  onCreated,
  onNeedPull,
}: DockerContainerCreateProps) {
  const { message } = AntApp.useApp();
  const [form] = Form.useForm<CreateFormValues>();
  const [creating, setCreating] = useState(false);

  async function submit() {
    if (!connection) {
      return;
    }
    const values = await form.validateFields();
    const request = toCreateRequest(values);
    const hasLocalImage = localImageTags.includes(request.image);
    if (!hasLocalImage) {
      onNeedPull(request.image, values);
      return;
    }
    setCreating(true);
    try {
      await invoke("docker_container_run", { request: { connection, container: request } });
      message.success(tr("容器已创建"));
      onCreated();
    } catch (error) {
      message.error(formatDockerError(error));
    } finally {
      setCreating(false);
    }
  }

  return (
    <DockerPage>
      <DockerToolbar
        title={tr("创建容器")}
        subtitle={tr("常用字段，镜像可直接输入")}
        onBack={onBack}
        extra={
          <Button type="primary" size="small" loading={creating} onClick={() => void submit()}>
            {tr("创建")}
          </Button>
        }
      />
      <Form<CreateFormValues>
        className="docker-create-form"
        form={form}
        layout="vertical"
        initialValues={{
          restartPolicy: "unless-stopped",
          ports: [{ protocol: "tcp" }],
          env: [{}],
          volumes: [{}],
        }}
      >
        <Typography.Text strong>{tr("基础")}</Typography.Text>
        <Form.Item name="image" label={tr("镜像")} rules={[{ required: true, message: tr("请输入镜像") }]}>
          <AutoComplete
            options={localImageTags.map((tag) => ({ value: tag }))}
            placeholder={tr("nginx:alpine，可输入后自动拉取")}
            filterOption={(input, option) =>
              (option?.value ?? "").toLowerCase().includes(input.toLowerCase())
            }
          />
        </Form.Item>
        <div className="docker-form-grid">
          <Form.Item name="name" label={tr("容器名称")}>
            <Input placeholder={tr("可选")} />
          </Form.Item>
          <Form.Item name="hostname" label={tr("主机名")}>
            <Input placeholder={tr("可选")} />
          </Form.Item>
          <Form.Item name="restartPolicy" label={tr("重启策略")}>
            <Select options={RESTART_POLICIES} />
          </Form.Item>
        </div>

        <Typography.Text strong>{tr("命令")}</Typography.Text>
        <Form.Item name="entrypoint" label={tr("入口点")}>
          <Input placeholder={tr("可选，例如 /bin/sh")} />
        </Form.Item>
        <Form.Item name="command" label={tr("命令")}>
          <Input placeholder={tr("可选，空格分隔")} />
        </Form.Item>
        <Form.Item name="workingDir" label={tr("工作目录")}>
          <Input placeholder="/app" />
        </Form.Item>

        <Typography.Text strong>{tr("网络")}</Typography.Text>
        <Form.Item name="network" label={tr("网络")}>
          <Input placeholder={tr("bridge，或已有网络名")} />
        </Form.Item>
        <Form.List name="ports">
          {(fields, { add, remove }) => (
            <Form.Item label={tr("端口映射")}>
              <Space direction="vertical" className="docker-form-list">
                {fields.map(({ key, ...field }) => (
                  <Space.Compact block key={key}>
                    <Form.Item {...field} name={[field.name, "host"]} noStyle>
                      <Input placeholder={tr("主机端口")} />
                    </Form.Item>
                    <Form.Item {...field} name={[field.name, "container"]} noStyle>
                      <Input placeholder={tr("容器端口")} />
                    </Form.Item>
                    <Form.Item {...field} name={[field.name, "protocol"]} noStyle>
                      <Select
                        options={[
                          { label: "tcp", value: "tcp" },
                          { label: "udp", value: "udp" },
                        ]}
                      />
                    </Form.Item>
                    <Button onClick={() => remove(field.name)}>{tr("删除")}</Button>
                  </Space.Compact>
                ))}
                <Button size="small" type="dashed" onClick={() => add({ protocol: "tcp" })}>
                  {tr("添加端口")}
                </Button>
              </Space>
            </Form.Item>
          )}
        </Form.List>

        <Typography.Text strong>{tr("存储")}</Typography.Text>
        <Form.List name="volumes">
          {(fields, { add, remove }) => (
            <Form.Item label={tr("挂载")}>
              <Space direction="vertical" className="docker-form-list">
                {fields.map(({ key, ...field }) => (
                  <div className="docker-volume-row" key={key}>
                    <Form.Item {...field} name={[field.name, "source"]} noStyle>
                      <Input placeholder={tr("主机路径或卷名")} />
                    </Form.Item>
                    <Form.Item {...field} name={[field.name, "destination"]} noStyle>
                      <Input placeholder={tr("容器路径")} />
                    </Form.Item>
                    <Form.Item {...field} name={[field.name, "readOnly"]} valuePropName="checked" noStyle>
                      <Switch checkedChildren={tr("只读")} unCheckedChildren={tr("读写")} />
                    </Form.Item>
                    <Button onClick={() => remove(field.name)}>{tr("删除")}</Button>
                  </div>
                ))}
                <Button size="small" type="dashed" onClick={() => add({})}>
                  {tr("添加挂载")}
                </Button>
              </Space>
            </Form.Item>
          )}
        </Form.List>

        <Typography.Text strong>{tr("环境 / 资源")}</Typography.Text>
        <Form.List name="env">
          {(fields, { add, remove }) => (
            <Form.Item label={tr("环境变量")}>
              <Space direction="vertical" className="docker-form-list">
                {fields.map(({ key, ...field }) => (
                  <Space.Compact block key={key}>
                    <Form.Item {...field} name={[field.name, "key"]} noStyle>
                      <Input placeholder={tr("变量名")} />
                    </Form.Item>
                    <Form.Item {...field} name={[field.name, "value"]} noStyle>
                      <Input placeholder={tr("变量值")} />
                    </Form.Item>
                    <Button onClick={() => remove(field.name)}>{tr("删除")}</Button>
                  </Space.Compact>
                ))}
                <Button size="small" type="dashed" onClick={() => add({})}>
                  {tr("添加变量")}
                </Button>
              </Space>
            </Form.Item>
          )}
        </Form.List>
        <div className="docker-form-grid">
          <Form.Item name="cpus" label="CPU">
            <Input placeholder={tr("例如 0.5")} />
          </Form.Item>
          <Form.Item name="memory" label={tr("内存")}>
            <Input placeholder={tr("例如 512m")} />
          </Form.Item>
        </div>
      </Form>
    </DockerPage>
  );
}
