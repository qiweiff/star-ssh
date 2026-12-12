export type AppErrorInfo = {
  title: string;
  description: string;
  details: string;
  retryable: boolean;
};

export function parseAppError(error: unknown): AppErrorInfo {
  const details = error instanceof Error ? error.message : String(error);
  const normalized = details.toLowerCase();

  if (normalized.includes("authentication") || normalized.includes("auth failed")) {
    return {
      title: "SSH 登录失败",
      description: "请检查用户名、密码、私钥或私钥口令。",
      details,
      retryable: true,
    };
  }
  if (normalized.includes("timed out") || normalized.includes("timeout")) {
    return {
      title: "连接超时",
      description: "请检查服务器地址、端口、防火墙和网络状态。",
      details,
      retryable: true,
    };
  }
  if (normalized.includes("connection refused")) {
    return {
      title: "服务器拒绝连接",
      description: "目标端口没有可用的 SSH 服务，或被防火墙拒绝。",
      details,
      retryable: true,
    };
  }
  if (normalized.includes("permission denied")) {
    return {
      title: "权限不足",
      description: "当前远程用户没有执行此操作所需的权限。",
      details,
      retryable: false,
    };
  }
  return {
    title: "操作失败",
    description: details || "发生未知错误，请重试。",
    details,
    retryable: true,
  };
}

export function appErrorMessage(error: unknown) {
  const info = parseAppError(error);
  return info.title === "操作失败"
    ? info.description
    : `${info.title}：${info.description}`;
}
