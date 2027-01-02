import { localizeMessage, tr } from "../i18n";
export type AppErrorInfo = {
  title: string;
  description: string;
  details: string;
  retryable: boolean;
};

export function errorText(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

export function parseAppError(error: unknown): AppErrorInfo {
  const raw = errorText(error);
  const normalized = raw.toLowerCase();
  const details = localizeMessage(raw);
  const timedOut = normalized.includes("timed out") || normalized.includes("timeout");

  // Host-key verification runs before SSH login. A missing prompt must not
  // send users to change working credentials or bypass fingerprint checks.
  if (normalized.includes("ssh host key confirmation")) {
    return {
      title: timedOut ? tr("服务器指纹确认超时") : tr("无法打开服务器指纹确认窗口"),
      description: timedOut
        ? tr("请重新连接，在本机核对服务器指纹后再继续。")
        : tr("请重新打开 StarSSH 后重试。也可在「连接管理 → 服务器指纹」中点击对应连接的状态进行核对。"),
      details,
      retryable: true,
    };
  }
  if (
    normalized.includes("ssh authentication prompt") ||
    normalized.includes("authentication bridge") ||
    normalized.includes("starssh must be running to complete keyboard interactive authentication")
  ) {
    return {
      title: timedOut ? tr("SSH 交互验证超时") : tr("无法打开 SSH 验证窗口"),
      description: timedOut
        ? tr("请重新连接并在 StarSSH 中完成验证。")
        : tr("请重新打开本机的 StarSSH，再次连接并完成验证。"),
      details,
      retryable: true,
    };
  }
  if (/^(?:ssh )?(?:authentication|auth) failed$/.test(normalized)) {
    return {
      title: tr("SSH 登录失败"),
      description: tr("请检查用户名、密码、私钥或私钥口令。"),
      details,
      retryable: true,
    };
  }
  if (timedOut) {
    return {
      title: tr("连接超时"),
      description: tr("请检查服务器地址、端口、防火墙和网络状态。"),
      details,
      retryable: true,
    };
  }
  if (normalized.includes("connection refused")) {
    return {
      title: tr("服务器拒绝连接"),
      description: tr("目标端口没有可用的 SSH 服务，或被防火墙拒绝。"),
      details,
      retryable: true,
    };
  }
  if (normalized.includes("permission denied")) {
    return {
      title: tr("权限不足"),
      description: tr("当前远程用户没有执行此操作所需的权限。"),
      details,
      retryable: false,
    };
  }
  return {
    title: tr("操作失败"),
    description: details || tr("发生未知错误，请重试。"),
    details,
    retryable: true,
  };
}

export function appErrorMessage(error: unknown) {
  const info = parseAppError(error);
  return info.title === tr("操作失败")
    ? info.description
    : tr("{0}：{1}", info.title, info.description);
}
