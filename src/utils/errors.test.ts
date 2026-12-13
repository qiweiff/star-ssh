import { describe, expect, it } from "vitest";
import { appErrorMessage, parseAppError } from "./errors";

describe("parseAppError", () => {
  it.each([
    ["authentication failed", "SSH 登录失败"],
    ["SSH authentication failed", "SSH 登录失败"],
    ["SSH connection failed: SSH host key confirmation timed out", "服务器指纹确认超时"],
    ["SSH authentication prompt timed out", "SSH 交互验证超时"],
    ["SSH connection failed: Authentication bridge token is invalid", "无法打开 SSH 验证窗口"],
    ["SSH authentication prompt unavailable. Open StarSSH to complete authentication.", "无法打开 SSH 验证窗口"],
    ["SSH connection failed: StarSSH must be running to complete Keyboard Interactive authentication", "无法打开 SSH 验证窗口"],
    ["SSH password authentication failed: connection timed out", "连接超时"],
    ["connection timed out", "连接超时"],
    ["connection refused", "服务器拒绝连接"],
    ["permission denied", "权限不足"],
  ])("maps %s to a user-facing title", (raw, title) => {
    expect(parseAppError(raw).title).toBe(title);
  });

  it("keeps unknown error details visible", () => {
    expect(appErrorMessage("custom failure")).toBe("custom failure");
    expect(appErrorMessage("Connection ciphertext authentication failed")).toBe("Connection ciphertext authentication failed");
  });
});
