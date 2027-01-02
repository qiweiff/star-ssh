import { tr } from "../i18n";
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
      return { title: tr("新建会话"), ok: tr("创建并进入"), name };
    }
    case "window":
      return { title: tr("新建窗口 · {0}", action.session.name), ok: tr("创建"), name: "shell" };
    case "rename":
      return { title: tr("重命名窗口"), ok: tr("保存"), name: action.window.name };
    case "select":
      return {
        title: tr("切换到「{0}」？", action.window.name),
        ok: tr("切换并进入"),
        note: tr("会话「{0}」还有其他终端连接。切换窗口也可能改变它们看到的内容。", action.session.name),
      };
    case "close": {
      const last = action.session.windows.length === 1;
      return {
        title: tr("关闭窗口「{0}」？", action.window.name),
        ok: last ? tr("关闭并结束会话") : tr("关闭窗口"),
        note: last
          ? tr("这是最后一个窗口。关闭它也会结束会话「{0}」和其中的程序。", action.session.name)
          : tr("窗口中运行的程序可能中断。"),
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
  const label = session ? tr("会话名称") : tr("窗口名称");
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
      cancelText={tr("取消")}
      confirmLoading={busy}
      okButtonProps={{ danger: action.kind === "close" }}
      cancelButtonProps={{ disabled: busy }}
      footer={(_, { OkBtn, CancelBtn }) => (
        <>
          <CancelBtn />
          {session && <Button disabled={busy} onClick={() => void submit(true)}>{tr("仅后台创建")}</Button>}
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
              { required: true, whitespace: true, message: tr("请输入{0}", label) },
              { pattern: session ? /^[^.:\x00-\x1f\x7f]+$/ : /^[^\x00-\x1f\x7f]+$/, message: session
                ? tr("会话名称不能包含点号、冒号或控制字符") : tr("窗口名称不能包含控制字符") },
              { validator: async (_, value: string) => {
                if (session && sessions.some((item) => item.name === value?.trim())) throw new Error(tr("会话名称已存在"));
              } },
            ]}
          >
            <Input autoFocus onFocus={(event) => event.target.select()} />
          </Form.Item>
          {action.kind === "window" && (
            <Form.Item label={tr("启动命令（可选）")} name="command">
              <Input placeholder={tr("留空使用默认 Shell")} />
            </Form.Item>
          )}
          <button type="submit" hidden />
        </Form>
      )}
    </ScopedModal>
  );
}
