import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { App, Badge, Button, Tooltip } from "antd";
import { Bell, CheckCircle2, ChevronRight, Download, ShieldCheck, X, XCircle } from "lucide-react";
import { getLocale, localizeMessage, tr } from "../i18n";
import { errorText } from "../utils/errors";
import { listenMcpApprovalClick, notifyMcpApproval } from "../utils/mcpSystemNotification";
import { ManagementContext, McpReviewDialog, states, taskTarget, type Task } from "./McpManagement";
import { approvalSummary, pendingTasks } from "./mcpApprovalSummary";
import "../styles/mcp-approvals.css";

type View = { type: "recent" } | { type: "request"; id: string } |
  { type: "receipt"; task: Task; approved: boolean };
type Snapshot = { account: string; rows?: Task[]; error: string };

export function McpApprovalProvider({ account, children, updateVersion, openUpdate }: {
  account: string; children: ReactNode; updateVersion?: string; openUpdate: () => void;
}) {
  const { message } = App.useApp();
  const [snapshot, setSnapshot] = useState<Snapshot>({ account, error: "" });
  const [view, setView] = useState<View>();
  const [reviewId, setReviewId] = useState<string>();
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const notified = useRef(new Set<string>());
  const sequence = useRef(0);
  const activeAccount = useRef(account);
  activeAccount.current = account;
  const rows = snapshot.account === account ? snapshot.rows : undefined;
  const error = snapshot.account === account ? snapshot.error : "";
  const pending = pendingTasks(rows ?? []);
  const current = pending.find(task => task.taskId === reviewId);
  const reviewing = useRef(current?.taskId);
  reviewing.current = current?.taskId;
  const selected = view?.type === "request" ? pending.find(task => task.taskId === view.id) : undefined;
  const load = useCallback(async () => {
    if (activeAccount.current !== account) return;
    const id = ++sequence.current;
    try {
      const list = await invoke<Task[]>("management_tasks");
      if (sequence.current !== id || activeAccount.current !== account) return;
      setSnapshot({ account, rows: list, error: "" });
      const waiting = pendingTasks(list);
      const fresh = waiting.filter(task => !notified.current.has(task.taskId));
      notified.current = new Set(waiting.map(task => task.taskId));
      if (fresh.length) {
        const taskId = fresh[fresh.length - 1].taskId;
        setView(previous => {
          if (previous?.type === "receipt" || previous?.type === "recent") return previous;
          if (previous && waiting.some(task => task.taskId === previous.id)) return previous;
          return { type: "request", id: taskId };
        });
        void notifyMcpApproval({
          taskId,
          title: tr("有 {0} 项 AI 操作待审批", waiting.length),
          body: tr("打开 StarSSH 查看请求详情并选择同意或拒绝。"),
        }).catch(() => { /* The in-app inbox remains available without OS notifications. */ });
      }
    } catch (e) {
      if (sequence.current === id) setSnapshot({ account, error: errorText(e) });
    }
  }, [account]);

  useEffect(() => {
    setView(undefined);
    setReviewId(undefined);
    const unsubscribe = [
      listen("mcp-approvals-changed", () => void load(), { target: "main" }),
      listenMcpApprovalClick(id => {
        if (activeAccount.current !== account || inFlight.current) return;
        if (reviewing.current && reviewing.current !== id) {
          message.info(tr("正在核对另一项请求。请先完成或关闭当前核对，再从右下角查看。"));
          return;
        }
        setView({ type: "request", id });
        void load();
      }),
    ];
    void load();
    window.addEventListener("focus", load);
    // Recover missed events (for instance after the OS resumes from sleep).
    const timer = window.setInterval(() => { if (!document.hidden) void load(); }, 30000);
    return () => {
      sequence.current++;
      window.clearInterval(timer);
      window.removeEventListener("focus", load);
      for (const stop of unsubscribe) void stop.then(fn => fn()).catch(() => {});
    };
  }, [load, account, message]);

  useEffect(() => {
    const stale = view?.type === "request" && !selected;
    if ((!stale && view?.type !== "receipt") || pending.length) return;
    const timer = window.setTimeout(() => setView(undefined), 5000);
    return () => window.clearTimeout(timer);
  }, [view, pending.length, selected]);

  const openReview = (id: string) => {
    if (!inFlight.current) setReviewId(id);
  };
  async function decide(task: Task, approve: boolean, confirmation = "", local: Record<string, string> = {}) {
    if (inFlight.current || !pending.some(item => item.taskId === task.taskId)) return;
    inFlight.current = true;
    setBusy(true);
    try {
      await invoke("management_review", { taskId: task.taskId, approve, confirmation, local });
      if (activeAccount.current !== account) return;
      setReviewId(undefined);
      setSnapshot(previous => ({ ...previous, rows: previous.rows?.filter(row => row.taskId !== task.taskId) }));
      setView({ type: "receipt", task, approved: approve });
    } catch (e) {
      message.error(localizeMessage(errorText(e)));
    } finally {
      await load();
      inFlight.current = false;
      setBusy(false);
    }
  }

  const openRecent = () => setView({ type: "recent" });
  const close = () => setView(undefined);
  const next = pending.slice().reverse().find(task => view?.type !== "receipt" || task.taskId !== view.task.taskId);
  const history = (rows ?? []).filter(task => task.approval && !["waiting", "planned"].includes(task.state));
  return <ManagementContext.Provider value={{ rows, error, load, openReview }}>
    {children}
    {current && <McpReviewDialog key={current.taskId} current={current} busy={busy}
      decide={decide} dismiss={() => setReviewId(undefined)} />}
    <footer className="mcp-approval-dock">
      {view && !current && snapshot.account === account &&
        <section className="mcp-approval-panel" aria-label={tr("最近的提示")} onKeyDown={event => {
          if (event.key === "Escape") close();
        }}>
          <header>
            <ShieldCheck size={16} />
            <strong>{view.type === "request" && selected ? tr("AI 操作待审批") : tr("最近的提示")}</strong>
            {!!pending.length && <Button size="small" type="text" className="mcp-pending-count"
              onClick={openRecent}>{tr("{0} 项待处理", pending.length)}</Button>}
            <Button size="small" type="text" icon={<X size={15} />} aria-label={tr("关闭提示")} onClick={close} />
          </header>
          {view.type === "recent" ? <div className="mcp-approval-list">
            {!pending.length && !history.length && <span>{error ? localizeMessage(error) : tr("暂无提示")}</span>}
            {[...pending, ...history.slice(0, 10)].map(task => {
              const waiting = task.state === "waiting";
              const info = <>
                <div>
                  <strong>{localizeMessage(task.label)}</strong>
                  <small>{taskTarget(task)}</small>
                  <small>{new Date(task.created * 1000).toLocaleString(getLocale())}</small>
                </div>
                <span>{task.autoApproved && <>{tr("自动同意")} · </>}{states[task.state]}</span>
                {waiting && <ChevronRight size={15} />}
              </>;
              return waiting ? <button type="button" key={task.taskId} onClick={() =>
                setView({ type: "request", id: task.taskId })}>{info}</button> : <div key={task.taskId}>{info}</div>;
            })}
          </div> : view.type === "receipt" ? <div className="mcp-approval-receipt" role="status">
            {view.approved ? <CheckCircle2 size={16} /> : <XCircle size={16} />}
            <span>{view.approved ? tr("已同意") : tr("已拒绝")} · {localizeMessage(view.task.label)}</span>
            {next && <Button size="small" disabled={busy} onClick={() => setView({ type: "request", id: next.taskId })}>{tr("下一项")}</Button>}
          </div> : selected ? <RequestCard key={selected.taskId} task={selected} busy={busy}
            review={() => openReview(selected.taskId)} decide={approve => void decide(selected, approve)} />
            : <div role="status">{error ? localizeMessage(error) : tr("该请求已失效或已处理")}</div>}
        </section>}
      {updateVersion && <Button size="small" type="text" icon={<Download size={14} />} onClick={openUpdate}>{tr("更新")}</Button>}
      <Tooltip title={tr("最近的提示")}>
        <Button className="mcp-approval-bell" type="text" size="small" aria-label={tr("最近的提示")}
          aria-expanded={!!view && !current} onClick={() => {
            if (view?.type === "recent") close();
            else { openRecent(); void load(); }
          }}>
          <Badge count={pending.length} size="small"><Bell size={16} /></Badge>
        </Button>
      </Tooltip>
    </footer>
  </ManagementContext.Provider>;
}

function RequestCard({ task, busy, review, decide }: {
  task: Task; busy: boolean; review: () => void; decide: (approve: boolean) => void;
}) {
  const info = approvalSummary(task);
  return <>
    <div className="mcp-approval-body" aria-live="polite">
      <span>{taskTarget(task)}</span>
      <strong>{info.label}</strong>
      {info.summary && <pre>{info.summary}</pre>}
      {info.warning && <small>{info.warning}</small>}
    </div>
    <div className="mcp-approval-actions">
      {!info.review && <Button type="link" disabled={busy} onClick={review}>{tr("查看详情")}</Button>}
      <Button disabled={busy} onClick={() => decide(false)}>{tr("拒绝")}</Button>
      <Button type="primary" loading={busy} onClick={() => info.review ? review() : decide(true)}>
        {info.review ? tr("去核对") : tr("同意")}
      </Button>
    </div>
  </>;
}
