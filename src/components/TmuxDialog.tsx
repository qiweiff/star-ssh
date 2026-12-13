import { Button, Form, Input } from "antd";
import type { TmuxSessionInfo, TmuxWindowInfo } from "../types";
import { ScopedModal } from "../utils/tabScopedModal";

export type TmuxAction =
  | { kind: "session" }
  | { kind: "window"; session: TmuxSessionInfo }
  | { kind: "select" | "rename" | "close"; session: TmuxSessionInfo; window: TmuxWindowInfo };

export type TmuxFields = { name?: string; command?: string; background?: boolean };

function dialogContent(action: TmuxAction, sessions: TmuxSessionInfo[]) {
  switch (action.kind) {
    case "session": {
      const names = new Set(sessions.map((session) => session.name));
      let name = "work";
      for (let i = 2; names.has(name); i++) name = `work-${i}`;
      return { title: "新建会话", ok: "创建并进入", name };
    }
    case "window":
      return { title: `新建窗口 · ${action.session.name}`, ok: "创建", name: "shell" };
    case "rename":
      return { title: "重命名窗口", ok: "保存", name: action.window.name };
    case "select":
      return {
        title: `切换到「${action.window.name}」？`,
        ok: "切换并进入",
        note: `会话「${action.session.name}」还有其他终端连接。切换窗口也可能改变它们看到的内容。`,
      };
    case "close": {
      const last = action.session.windows.length === 1;
      return {
        title: `关闭窗口「${action.window.name}」？`,
        ok: last ? "关闭并结束会话" : "关闭窗口",
        note: last
          ? `这是最后一个窗口。关闭它也会结束会话「${action.session.name}」和其中的程序。`
          : "窗口中运行的程序可能中断。",
      };
    }
  }
}

export function TmuxDialog({ action, sessions, busy, onCancel, onSubmit }: {
  action: TmuxAction;
  sessions: TmuxSessionInfo[];
  busy: boolean;
  onCancel: () => void;
  onSubmit: (fields: TmuxFields) => void;
}) {
  const [form] = Form.useForm<TmuxFields>();
  const { title, ok, name, note } = dialogContent(action, sessions);
  const session = action.kind === "session";
  const label = session ? "会话名称" : "窗口名称";
  async function submit(background = false) {
    if (busy) return;
    if (note) return onSubmit({});
    const values = await form.validateFields().catch(() => undefined);
    if (values) onSubmit({ ...values, background });
  }
  return (
    <ScopedModal
      title={title}
      open
      width={400}
      focusable={{ focusTriggerAfterClose: action.kind !== "select" && !session }}
      onCancel={busy ? undefined : onCancel}
      onOk={() => void submit()}
      okText={ok}
      cancelText="取消"
      confirmLoading={busy}
      okButtonProps={{ danger: action.kind === "close" }}
      cancelButtonProps={{ disabled: busy }}
      footer={(_, { OkBtn, CancelBtn }) => (
        <>
          <CancelBtn />
          {session && <Button disabled={busy} onClick={() => void submit(true)}>仅后台创建</Button>}
          <OkBtn />
        </>
      )}
    >
      {note ?? (
        <Form form={form} layout="vertical" initialValues={{ name }} disabled={busy} autoComplete="off" onFinish={onSubmit}>
          <Form.Item
            label={label}
            name="name"
            rules={[
              { required: true, whitespace: true, message: `请输入${label}` },
              { pattern: session ? /^[^.:\x00-\x1f\x7f]+$/ : /^[^\x00-\x1f\x7f]+$/, message: session
                ? "会话名称不能包含点号、冒号或控制字符" : "窗口名称不能包含控制字符" },
              { validator: async (_, value: string) => {
                if (session && sessions.some((item) => item.name === value?.trim())) throw new Error("会话名称已存在");
              } },
            ]}
          >
            <Input autoFocus onFocus={(event) => event.target.select()} />
          </Form.Item>
          {action.kind === "window" && (
            <Form.Item label="启动命令（可选）" name="command">
              <Input placeholder="留空使用默认 Shell" />
            </Form.Item>
          )}
          <button type="submit" hidden />
        </Form>
      )}
    </ScopedModal>
  );
}
