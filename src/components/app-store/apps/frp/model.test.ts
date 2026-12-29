import { describe, expect, it } from "vitest";
import { clientConfig, clientForm, newToken, preview, saveTunnel, serverConfig, serverForm, tunnelForm } from "./model";

const server = { ...serverForm(), token: "sample-auth-token", http: "8080", https: "8443", allowed: "6000-6999, 8200" };
const client = clientConfig({ host: "frp.example.com", port: "7000", token: server.token });
const form = { ...tunnelForm(), name: "文档", remote: "6100" };

describe("frp manual configuration", () => {
  it("round-trips port entries, generates a fresh secret and masks both previews", () => {
    const config = serverConfig(server);
    expect(config.allowPorts).toEqual([{ start: 6000, end: 6999 }, { single: 8200 }]);
    expect(serverForm(config)).toEqual(server);
    expect(newToken()).toMatch(/^[a-f0-9]{48}$/);
    for (const value of [config, client]) {
      expect(preview(value)).not.toContain(server.token);
      expect(value.auth.token).toBe(server.token);
    }
  });

  it("rejects invalid ranges and duplicate listeners before submission", () => {
    for (const change of [{ port: "0" }, { port: "8080" }, { allowed: "65536" }, { allowed: "99-40" }, { allowed: "8000," }]) {
      expect(() => serverConfig({ ...server, ...change })).toThrow();
    }
    expect(serverConfig({ ...server, allowed: "", http: "", https: "" })).toEqual({ bindPort: 7000, auth: client.auth });
  });

  it("keeps other tunnels when the endpoint changes or a paused proxy changes protocol", () => {
    const config = saveTunnel(client, form, -1);
    config.proxies[0].enabled = false;
    const extra = saveTunnel(config, { ...form, name: "媒体", type: "udp", remote: "6200" }, -1);
    const next = clientConfig({ ...clientForm(extra), host: "new.example.com" }, extra);
    expect(next.proxies).toEqual(extra.proxies);
    for (const type of ["http", "https"] as const) {
      const changed = saveTunnel(next, { ...form, type, domain: "docs.example.com" }, 0);
      expect(changed.proxies[0]).toMatchObject({ type, enabled: false, customDomains: ["docs.example.com"] });
      expect(changed.proxies[0].remotePort).toBeUndefined();
      expect(changed.proxies[1]).toEqual(extra.proxies[1]);
      expect(tunnelForm(changed.proxies[0]).domain).toBe("docs.example.com");
    }
    expect(config.proxies[0].remotePort).toBe(6100);
    expect(client.proxies).toEqual([]);
  });

  it("does not accept duplicate names, missing endpoints or invalid protocol-specific fields", () => {
    const next = saveTunnel(client, form, -1);
    expect(() => saveTunnel(next, form, -1)).toThrow();
    expect(() => clientConfig(clientForm())).toThrow();
    expect(() => clientConfig({ ...clientForm(client), token: "" })).toThrow();
    for (const bad of [{ host: "localhost:22" }, { name: "" }, { remote: "1e2" }, { port: "0" }, { type: "https" as const }]) {
      expect(() => saveTunnel(client, { ...form, ...bad }, -1)).toThrow();
    }
  });
});
