import { Button, Tooltip } from "antd";
import { PanelLeft, PanelRight, SquarePen, SquareTerminal } from "lucide-react";
import { showWorkspaceEditor, type WorkspaceLayout } from "./layout";

export type EditorSummary = { count: number; dirty: boolean };

type Props = {
  summary: EditorSummary;
  layout: WorkspaceLayout;
  fileLabel: string;
  lowerLabel: string;
  update: (change: (state: WorkspaceLayout) => WorkspaceLayout) => void;
};

export function WorkspaceEditorControls({ summary, layout, fileLabel, lowerLabel, update }: Props) {
  const { count, dirty } = summary;
  const { fileSide, navigation, fullscreen } = layout;
  const workspace = navigation.view === "workspace";
  if (!workspace && !count) return null;

  const otherSide = fileSide === "left" ? "right" : "left";
  const mode = count ? navigation.editor : undefined;
  const files = fullscreen !== otherSide && mode !== "focus";
  const editor = workspace && Boolean(mode) && fullscreen !== fileSide;
  const lower = fullscreen !== fileSide && mode !== "expanded" && mode !== "focus";
  const FileIcon = fileSide === "left" ? PanelLeft : PanelRight;
  const fileAction = (files ? "收起" : "显示") + fileLabel;
  const lowerAction = (lower ? "收起" : "显示") + lowerLabel;
  const editorAction = editor ? "收起编辑器" : "显示编辑器";
  const editorTip = count
    ? editorAction + " · " + count + " 个文件" + (dirty ? " · 有未保存修改" : "")
    : "双击远程文件打开编辑器";

  return (
    <div className="workspace-view-controls" role="group" aria-label="工作区布局">
      {workspace && (
        <Tooltip title={fileAction} placement="bottom">
          <Button type="text" size="small" aria-label={fileAction} aria-pressed={files}
            disabled={files && !editor && !lower}
            icon={<FileIcon size={15} />} onClick={() => update((state) => ({
              ...state,
              fullscreen: files && fullscreen !== fileSide ? otherSide : undefined,
              navigation: mode === "focus" ? { ...state.navigation, editor: "expanded" } : state.navigation,
            }))}>
            <span>{fileLabel}</span>
          </Button>
        </Tooltip>
      )}
      <Tooltip title={editorTip} placement="bottom">
        <Button type="text" size="small" aria-label={editorAction} aria-pressed={editor} disabled={!count}
          icon={<SquarePen size={15} />} onClick={() => update((state) => editor
            ? { ...state, navigation: { ...state.navigation, editor: undefined } }
            : showWorkspaceEditor(state, mode))}>
          <span>编辑器</span>
          {dirty && <i className="workspace-draft-dot" aria-label="有未保存修改" />}
        </Button>
      </Tooltip>
      {workspace && (
        <Tooltip title={lowerAction} placement="bottom">
          <Button type="text" size="small" aria-label={lowerAction} aria-pressed={lower}
            disabled={lower && !editor && !files}
            icon={<SquareTerminal size={15} />} onClick={() => update((state) => {
              if (mode) return showWorkspaceEditor(state, lower ? "expanded" : "split");
              return { ...state, fullscreen: lower && fullscreen !== otherSide ? fileSide : undefined };
            })}>
            <span>{lowerLabel}</span>
          </Button>
        </Tooltip>
      )}
    </div>
  );
}
