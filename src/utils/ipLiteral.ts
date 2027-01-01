export function ipLiteral(input: string) {
  const ip = input.trim();
  if (ip.includes(":")) {
    if (!/^[a-f\d:.]+$/i.test(ip)) return;
    try {
      const host = new URL(`http://[${ip}]`).hostname.slice(1, -1);
      if (host !== "::" && !host.startsWith("::ffff:") && !/^ff[\da-f]{2}:/.test(host)) return host;
    } catch { /* Not an IPv6 literal. */ }
    return;
  }
  const octets = ip.split(".");
  if (octets.length !== 4 || octets.some(s => !/^(0|[1-9]\d{0,2})$/.test(s) || Number(s) > 255)) return;
  if (ip !== "0.0.0.0" && ip !== "255.255.255.255" && (Number(octets[0]) & 240) !== 224) return ip;
}
