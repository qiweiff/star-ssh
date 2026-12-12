# star-ssh Tmux 管理器需求规格文档

## 功能清单

| 编号 | 功能 | 说明 |
|------|------|------|
| T1 | **会话列表** | 展示所有 tmux 会话：名称、窗口数、创建时间、Attach 状态 |
| T2 | **一键 Attach** | 在当前终端 pane 中执行 `tmux attach -t <name>` |
| T3 | **发送按键** | Ctrl+C / Enter / 自定义文本到指定会话 |
| T4 | **实时输出** | capture-pane 获取 pane 内容，支持增量拉取 + 自动刷新 |
| T5 | **窗口管理** | 展开会话查看窗口列表，创建/切换/关闭/重命名窗口 |
| T6 | **输出搜索** | 在捕获的输出中搜索关键词 |

## 核心设计

面板通过 SSH 查询远端默认 tmux socket。用户从面板、终端或其他工具创建的会话都会出现在列表中。

```
tmux list-sessions -F "#{session_name}:#{session_created}:#{session_windows}:#{?session_attached,1,0}"
```

桌面端通过 SSH 执行远端的 tmux 原生命令。

| 用户操作 | 实际命令 |
|---------|---------|
| 查看会话列表 | `tmux list-sessions -F ...` |
| Attach | `tmux attach-session -t <name>` (在终端 pane 中执行) |
| 发送 Ctrl+C | `tmux send-keys -t <name> C-c` |
| 获取输出 | `tmux capture-pane -t <name> -p -S -200` |
| 创建窗口 | `tmux new-window -t <session> -n <name> <cmd>` |
| 关闭窗口 | `tmux kill-window -t <session>:<index>` |

## 前端布局

```
┌─ Tmux ───────────────────────────────────┐
│                                           │
│  📺 5 个会话                               │
│                                           │
│  ┌───────────────────────────────────────┐│
│  │ ⚡ api-server                 2 窗口   ││
│  │   [Attach] [输出] [Ctrl+C]             ││
│  │                                        ││
│  │   ┌ 最近输出 ───────────────────────┐  ││
│  │   │ Server listening on :3000...    │  ││
│  │   │ GET /api/health 200 (2ms)      │  ││
│  │   └──── [刷新] [自动: 3s] ─────────┘  ││
│  ├───────────────────────────────────────┤│
│  │ 🔵 nginx-log               1 窗口     ││
│  │   [Attach] [输出] [Ctrl+C]             ││
│  ├───────────────────────────────────────┤│
│  │ ⚪ backup-task (有人 attached) 1 窗口  ││
│  │   [输出] [Ctrl+C]                      ││
│  └───────────────────────────────────────┘│
└──────────────────────────────────────────┘
```

## 数据模型

```typescript
export type TmuxSessionInfo = {
  name: string;
  windows: number;
  attached: boolean;
  createdAt: string;
  lastActivity: string;
  size: { cols: number; rows: number };
};

export type TmuxWindowInfo = {
  index: number;
  name: string;
  active: boolean;
  command: string;
};

export type TmuxSessionOutput = {
  lines: string[];
  totalLines: number;
};
```

## 桌面端实现

| 入口 | 职责 |
| --- | --- |
| `src/components/TmuxPanel.tsx` | 展示并刷新会话和窗口，提供安装、创建会话和 Attach 入口。 |
| `src-tauri/src/tmux.rs` | 通过 SSH 执行远端 tmux 命令，查询安装状态和会话列表，创建、选择、重命名或关闭窗口。 |
| `src/workspace/WorkspaceDockPanel.tsx` | 在终端中安装 tmux、创建会话或 Attach 到所选会话。 |
