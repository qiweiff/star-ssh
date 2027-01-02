import patterns from "./nativePatterns.json";

// Only match complete messages from StarSSH. Never evaluate placeholders in values.
const formats = Object.entries(patterns).map(([key, fields]) => ({
  key, fields, parts: key.split(/\{\d+\}/),
})).sort((a, b) => b.key.length - a.key.length);

const constraints: Record<string, RegExp> = {
  number: /^\d+$/,
  httpStatus: /^\d{3}(?: [\x20-\x7e]+)?$/,
  github: /^GitHub 返回 HTTP \d+$/,
  package: /^(?:docker-ce(?:-cli)?|containerd\.io|docker-(?:buildx|compose)-plugin)$/,
  privateField: /^(?:cloudflareToken|localPath|certPath|keyPath|targetPath)$/,
  acmeHint: /^(?:，或改选 (?:Let's Encrypt|ZeroSSL))?$/,
  preflight: /^(?:本机|公网)验证预检$/,
  fileKind: /^(?:证书|私钥)$/,
  nginxChannel: /^(?:稳定版|主线版)$/,
};

type Translate = (key: string, ...values: string[]) => string;

export function translateNative(source: string, translate: Translate, depth = 0): string {
  const exact = translate(source);
  if (exact !== source || depth >= 3 || !/\p{Script=Han}/u.test(source) || /[\r\n]/.test(source)) return exact;

  // Literal separators avoid backtracking through long paths or nested errors.
  next: for (const { key, fields, parts } of formats) {
    if (!source.startsWith(parts[0]) || !source.endsWith(parts[fields.length])) continue;
    let start = parts[0].length;
    const values: string[] = [];
    for (const [i, field] of fields.entries()) {
      const separator = parts[i + 1];
      const end = i + 1 === fields.length ? source.length - separator.length : source.indexOf(separator, start);
      if (end < start || (end === start && field !== "acmeHint")) continue next;
      const value = source.slice(start, end);
      if (field !== "text" && field !== "message" && !constraints[field]?.test(value)) continue next;
      values.push(value);
      start = end + separator.length;
    }
    return translate(key, ...values.map((value, i) => {
      const field = fields[i];
      if (field === "text" || field === "number" || field === "httpStatus" || field === "package" || field === "privateField") return value;
      return translateNative(value, translate, depth + 1);
    }));
  }
  return source;
}
