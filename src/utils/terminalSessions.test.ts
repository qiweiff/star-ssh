import { describe, expect, it } from "vitest";
import {
  cancelledConnectionError,
  connectedTerminalSessionId,
  isSshConnectionCancellation,
  raceAbort,
} from "./terminalSessions";

describe("terminal session state", () => {
  it("keeps the workspace connected when a non-primary terminal is connected", () => {
    expect(
      connectedTerminalSessionId([
        { sessionId: null },
        { sessionId: "secondary-session" },
        { sessionId: null },
      ]),
    ).toBe("secondary-session");
  });

  it("reports no workspace session when every terminal is disconnected", () => {
    expect(
      connectedTerminalSessionId([{ sessionId: null }, { sessionId: null }]),
    ).toBeNull();
  });

  it("distinguishes user cancellation from an incorrect OTP", () => {
    expect(
      isSshConnectionCancellation("SSH authentication was cancelled by the user"),
    ).toBe(true);
    expect(
      isSshConnectionCancellation(
        "Error: SSH authentication was cancelled by the user",
      ),
    ).toBe(true);
    expect(isSshConnectionCancellation("SSH authentication failed")).toBe(false);
    expect(isSshConnectionCancellation(cancelledConnectionError().message)).toBe(
      true,
    );
  });

  it("rejects immediately when the abort signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(raceAbort(Promise.resolve("ok"), controller.signal)).rejects.toThrow(
      cancelledConnectionError().message,
    );
  });

  it("unblocks a hanging promise when aborted", async () => {
    const controller = new AbortController();
    const hanging = new Promise<string>(() => undefined);
    const pending = raceAbort(hanging, controller.signal);
    controller.abort();
    await expect(pending).rejects.toThrow(cancelledConnectionError().message);
  });

  it("resolves the original value when the work finishes first", async () => {
    const controller = new AbortController();
    await expect(raceAbort(Promise.resolve("ready"), controller.signal)).resolves.toBe(
      "ready",
    );
  });
});
