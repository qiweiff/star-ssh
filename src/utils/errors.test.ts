import { describe, expect, it } from "vitest";
import { appErrorMessage, parseAppError } from "./errors";

describe("parseAppError", () => {
  it.each([
    ["authentication failed", "SSH 登录失败"],
    ["connection timed out", "连接超时"],
    ["connection refused", "服务器拒绝连接"],
    ["permission denied", "权限不足"],
  ])("maps %s to a user-facing title", (raw, title) => {
    expect(parseAppError(raw).title).toBe(title);
  });

  it("keeps unknown error details visible", () => {
    expect(appErrorMessage("custom failure")).toBe("custom failure");
  });
});
