import { expect, it } from "vitest";
import { dockerCard, dockerRequirement, dockerSettings, type DockerEngine } from "./engine";

const running: DockerEngine = {
  state: "running", version: "29.10.1", compose: "5.8.1", platform: "Debian", arch: "amd64",
};

it("offers a single appropriate next step without installing dependencies implicitly", () => {
  expect(dockerRequirement(running, "compose")).toBe("ready");
  const bare: DockerEngine = { ...running, compose: "", action: "compose" };
  expect(dockerRequirement(bare, "engine")).toBe("ready");
  expect(dockerRequirement(bare, "compose")).toBe("compose");
  expect(dockerRequirement({ ...bare, blocked: "Use the existing package source" }, "compose")).toBe("blocked");
  expect(dockerRequirement({ ...bare, state: "missing", action: "install" }, "compose")).toBe("install");
  expect(dockerRequirement({ ...bare, state: "stopped", action: "start" }, "engine")).toBe("start");
  for (const state of ["permission", "unreachable"] as const) {
    const unavailable = { ...bare, state, action: undefined };
    expect(dockerCard(unavailable).installed).toBe(true);
    expect(dockerRequirement(unavailable, "engine")).toBe("blocked");
  }
});

it("uses the actual engine and plugin versions on the store card", () => {
  expect(dockerCard(running)).toMatchObject({ version: "v29.10.1 · Compose v5.8.1", installed: true, running: true });
  expect(dockerCard({ ...running, compose: "" }).version).toContain("缺少 Compose");
  expect(dockerCard({ ...running, state: "missing" }).installed).toBe(false);
});

it("accepts empty defaults and normalizes HTTPS mirror origins", () => {
  expect(dockerSettings(" ", "")).toEqual({ dataRoot: "", mirrors: [] });
  expect(dockerSettings("/srv/docker", " https://a.example/\nhttps://a.example\n\nhttps://b.example:8443"))
    .toEqual({ dataRoot: "/srv/docker", mirrors: ["https://a.example", "https://b.example:8443"] });
  for (const path of ["/", "/srv/../opt", "/srv//data", "relative", "/srv/."]) {
    expect(() => dockerSettings(path, "")).toThrow();
  }
  for (const host of ["http://mirror", "https://user:pass@host", "https://host/path", "https://host?query", "https://host#frag"]) {
    expect(() => dockerSettings("", host)).toThrow();
  }
});
