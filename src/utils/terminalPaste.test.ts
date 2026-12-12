import { expect, it } from "vitest";
import { needsPasteConfirmation } from "./terminalPaste";
it("confirms trailing newlines, blank lines and carriage returns", () => {
  for (const text of ["command\n", "\n", "command\r", "a\r\nb"])
    expect(needsPasteConfirmation(text)).toBe(true);
  expect(needsPasteConfirmation("command")).toBe(false);
});
