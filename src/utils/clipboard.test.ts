import { afterEach, describe, expect, it, vi } from "vitest";

const writeText = vi.fn().mockResolvedValue(undefined);

vi.mock("@tauri-apps/plugin-clipboard-manager", () => ({
  writeText: (...args: unknown[]) => writeText(...args),
}));

import {
  copyTextToClipboard,
  installNativeClipboardBridge,
  textFromCopyEvent,
} from "./clipboard";

const copyListeners = new Set<EventListener>();
const cutListeners = new Set<EventListener>();
const browserWriteText = vi.fn().mockResolvedValue(undefined);

vi.stubGlobal("navigator", {
  clipboard: {
    writeText: browserWriteText,
    write: vi.fn().mockResolvedValue(undefined),
  },
});

vi.stubGlobal("document", {
  addEventListener(type: string, handler: EventListener) {
    if (type === "copy") {
      copyListeners.add(handler);
    }
    if (type === "cut") {
      cutListeners.add(handler);
    }
  },
  removeEventListener(type: string, handler: EventListener) {
    if (type === "copy") {
      copyListeners.delete(handler);
    }
    if (type === "cut") {
      cutListeners.delete(handler);
    }
  },
  getSelection() {
    return { toString: () => "" };
  },
});

describe("copyTextToClipboard", () => {
  afterEach(() => {
    writeText.mockClear();
  });

  it("writes through the native clipboard plugin", async () => {
    await copyTextToClipboard("hello");
    expect(writeText).toHaveBeenCalledWith("hello");
  });

  it("skips empty text", async () => {
    await copyTextToClipboard("");
    expect(writeText).not.toHaveBeenCalled();
  });
});

describe("textFromCopyEvent", () => {
  it("prefers clipboardData text", () => {
    const event = copyEvent({ clipboardText: "from-event" });
    expect(textFromCopyEvent(event)).toBe("from-event");
  });

  it("falls back to input selection", () => {
    const event = copyEvent({
      target: { value: "abcdef", selectionStart: 1, selectionEnd: 4 },
    });
    expect(textFromCopyEvent(event)).toBe("bcd");
  });
});

describe("installNativeClipboardBridge", () => {
  let uninstall: (() => void) | undefined;

  afterEach(() => {
    uninstall?.();
    uninstall = undefined;
    copyListeners.clear();
    cutListeners.clear();
    writeText.mockClear();
  });

  it("rewrites navigator.clipboard.writeText through the native plugin", async () => {
    uninstall = installNativeClipboardBridge();
    await navigator.clipboard.writeText("patched");
    expect(writeText).toHaveBeenCalledWith("patched");
  });

  it("copies copy-event text through the native plugin", async () => {
    uninstall = installNativeClipboardBridge();
    copyListeners.forEach((listener) => listener(copyEvent({ clipboardText: "copied-from-editor" })));
    await Promise.resolve();
    expect(writeText).toHaveBeenCalledWith("copied-from-editor");
  });
});

function copyEvent(options: {
  clipboardText?: string;
  target?: { value: string; selectionStart: number; selectionEnd: number };
}): ClipboardEvent {
  return {
    clipboardData: {
      getData: (type: string) =>
        type === "text/plain" || type === "text" ? options.clipboardText ?? "" : "",
    },
    target: (options.target ?? null) as EventTarget | null,
  } as ClipboardEvent;
}
