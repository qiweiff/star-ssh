import { afterEach, expect, it, vi } from "vitest";
import { runTextMenuAction } from "./textContextMenu";

const clipboard = vi.hoisted(() => ({
  readText: vi.fn<() => Promise<string>>(),
  writeText: vi.fn<(value: string) => Promise<void>>(),
}));
vi.mock("@tauri-apps/plugin-clipboard-manager", () => clipboard);

function selectedPort() {
  const element = {
    value: "host:22", selectionStart: 5, selectionEnd: 7, isConnected: true,
    focus: vi.fn(), setSelectionRange: vi.fn(), matches: () => false,
  } as unknown as HTMLInputElement;
  const execCommand = vi.fn(() => true);
  vi.stubGlobal("document", { activeElement: element, execCommand });
  const target = { field: { element, value: element.value, start: 5, end: 7 }, text: "22" };
  return { element, target, execCommand };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

it("keeps the selected text when writing a cut to the native clipboard fails", async () => {
  const { target, execCommand } = selectedPort();
  clipboard.writeText.mockRejectedValue(new Error("clipboard busy"));
  await expect(runTextMenuAction("cut", target)).rejects.toThrow("clipboard busy");
  expect(clipboard.writeText).toHaveBeenCalledWith("22");
  expect(execCommand).not.toHaveBeenCalled();
});

it("does not replace the selection with an empty clipboard", async () => {
  const { target, execCommand } = selectedPort();
  clipboard.readText.mockResolvedValue("");
  await runTextMenuAction("paste", target);
  expect(execCommand).not.toHaveBeenCalled();
});

it("leaves a new selection alone if it changes during the clipboard read", async () => {
  const { element, target, execCommand } = selectedPort();
  clipboard.readText.mockImplementation(async () => {
    element.selectionStart = 0;
    return "2222";
  });
  await runTextMenuAction("paste", target);
  expect(execCommand).not.toHaveBeenCalled();
});
