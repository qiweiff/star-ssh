import { writeText } from "@tauri-apps/plugin-clipboard-manager";

/**
 * Copy plain text through Tauri's native clipboard implementation.
 *
 * WebView2's navigator.clipboard.writeText() and document copy/cut events
 * write to the active clipboard, but Windows clipboard history (Win+V)
 * often misses content written that way. Native clipboard writes are
 * recorded reliably by Windows.
 */
export async function copyTextToClipboard(text: string): Promise<void> {
  if (!text) {
    return;
  }

  await writeText(text);
}

export function textFromCopyEvent(event: ClipboardEvent): string {
  const fromData = readPlainText(event.clipboardData);
  if (fromData) {
    return fromData;
  }

  const fromInput = selectedInputText(event.target);
  if (fromInput) {
    return fromInput;
  }

  const ownerDocument =
    event.target && typeof event.target === "object" && "ownerDocument" in event.target
      ? (event.target as { ownerDocument?: Document | null }).ownerDocument
      : undefined;
  const fallbackDocument = ownerDocument ?? (typeof document === "undefined" ? undefined : document);
  return fallbackDocument?.getSelection()?.toString() || "";
}

let uninstallNativeClipboardBridge: (() => void) | null = null;

export function installNativeClipboardBridge(): () => void {
  if (uninstallNativeClipboardBridge) {
    return uninstallNativeClipboardBridge;
  }

  const handleCopyOrCut = (event: ClipboardEvent) => {
    const text = textFromCopyEvent(event);
    if (text) {
      void copyTextToClipboard(text);
    }
  };

  document.addEventListener("copy", handleCopyOrCut);
  document.addEventListener("cut", handleCopyOrCut);

  const clipboard = navigator.clipboard;
  if (!clipboard) {
    uninstallNativeClipboardBridge = () => {
      document.removeEventListener("copy", handleCopyOrCut);
      document.removeEventListener("cut", handleCopyOrCut);
      uninstallNativeClipboardBridge = null;
    };
    return uninstallNativeClipboardBridge;
  }

  const originalWriteText = clipboard.writeText.bind(clipboard);
  const originalWrite = clipboard.write.bind(clipboard);

  clipboard.writeText = async (data: string) => {
    await copyTextToClipboard(data);
  };

  clipboard.write = async (items: ClipboardItems) => {
    for (const item of items) {
      if (!item.types.includes("text/plain")) {
        continue;
      }
      const text = await (await item.getType("text/plain")).text();
      await copyTextToClipboard(text);
      return;
    }
    await originalWrite(items);
  };

  uninstallNativeClipboardBridge = () => {
    document.removeEventListener("copy", handleCopyOrCut);
    document.removeEventListener("cut", handleCopyOrCut);
    clipboard.writeText = originalWriteText;
    clipboard.write = originalWrite;
    uninstallNativeClipboardBridge = null;
  };

  return uninstallNativeClipboardBridge;
}

function readPlainText(clipboardData: DataTransfer | null): string {
  if (!clipboardData) {
    return "";
  }

  try {
    return clipboardData.getData("text/plain") || clipboardData.getData("text") || "";
  } catch {
    return "";
  }
}

function selectedInputText(target: EventTarget | null): string {
  if (!target || typeof target !== "object") {
    return "";
  }

  const input = target as {
    value?: unknown;
    selectionStart?: unknown;
    selectionEnd?: unknown;
  };
  if (
    typeof input.value !== "string" ||
    typeof input.selectionStart !== "number" ||
    typeof input.selectionEnd !== "number"
  ) {
    return "";
  }
  if (input.selectionEnd <= input.selectionStart) {
    return "";
  }
  return input.value.slice(input.selectionStart, input.selectionEnd);
}
