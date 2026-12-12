export function joinLocalPath(path: string, name: string) {
  const separator = path.includes("\\") ? "\\" : "/";
  return path.endsWith("\\") || path.endsWith("/") ? `${path}${name}` : `${path}${separator}${name}`;
}
