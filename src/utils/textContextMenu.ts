import { tr } from "../i18n";
import { readText } from "@tauri-apps/plugin-clipboard-manager";
import { copyTextToClipboard } from "./clipboard";

type TextField = HTMLInputElement | HTMLTextAreaElement;
type FieldSelection = {
  element: TextField;
  value: string;
  start: number | null;
  end: number | null;
};

export type TextMenuTarget = { text: string; field?: FieldSelection };
export type TextMenuAction = "cut" | "copy" | "paste" | "selectAll";

const textInputTypes = new Set(["text", "search", "tel", "url", "email", "number", "password"]);

function selectedFieldText(field: TextField) {
  if (field.type === "password") return "";
  if (field.selectionStart !== null && field.selectionEnd !== null) {
    return field.value.slice(field.selectionStart, field.selectionEnd);
  }
  // Email and number inputs do not expose selection offsets.
  return document.activeElement === field ? document.getSelection()?.toString() ?? "" : "";
}

export function textMenuTarget(event: MouseEvent): TextMenuTarget | null {
  const target = event.target;
  if (!(target instanceof Element) || target.closest(".terminal-output, .monaco-editor")) return null;

  if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
    if (
      target.matches(":disabled") ||
      (target instanceof HTMLInputElement && !textInputTypes.has(target.type))
    ) {
      return null;
    }
    return {
      text: selectedFieldText(target),
      field: { element: target, value: target.value, start: target.selectionStart, end: target.selectionEnd },
    };
  }

  // File lists, tab headers and dropdown triggers own their object menus.
  if (
    target.closest(".local-exchange-file-list, .ant-tabs-tab, .ant-dropdown-trigger, .ant-dropdown") ||
    (target.closest(".file-manager") && !target.closest(".file-toolbar, .file-manager-directory-error"))
  ) {
    return null;
  }

  const selection = document.getSelection();
  if (!selection || selection.isCollapsed || !selection.rangeCount) return null;
  const range = selection.getRangeAt(0);
  if (!range.intersectsNode(target)) return null;
  const inside = Array.from(range.getClientRects()).some(
    (rect) =>
      event.clientX >= rect.left && event.clientX < rect.right &&
      event.clientY >= rect.top && event.clientY < rect.bottom,
  );
  const text = inside ? selection.toString() : "";
  return text ? { text } : null;
}

export async function runTextMenuAction(action: TextMenuAction, { field, text }: TextMenuTarget) {
  if (action === "copy") return copyTextToClipboard(text);
  if (!field) return;

  const { element, value, start, end } = field;
  if (!element.isConnected || element.matches(":disabled") || element.value !== value) return;
  element.focus({ preventScroll: true });
  if (action === "selectAll") {
    element.select();
    return;
  }
  if (element.readOnly || (action === "cut" && !text)) return;
  if (start !== null && end !== null) element.setSelectionRange(start, end);

  let replacement = "";
  if (action === "cut") {
    await copyTextToClipboard(text);
  } else {
    replacement = await readText();
    if (!replacement) return;
  }

  // Clipboard IPC can finish after the user has switched fields or edited the selection.
  if (
    document.activeElement !== element ||
    element.value !== value ||
    element.readOnly ||
    element.matches(":disabled") ||
    element.selectionStart !== start || element.selectionEnd !== end ||
    (start === null && selectedFieldText(element) !== text)
  ) {
    return;
  }

  // Use the WebView's editor so React receives an input event and Ctrl+Z can undo the edit.
  const edited = action === "cut"
    ? document.execCommand("delete")
    : document.execCommand("insertText", false, replacement);
  if (!edited) throw new Error(tr("无法编辑当前输入框"));
}
