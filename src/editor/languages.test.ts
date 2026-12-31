import { describe, expect, it } from "vitest";
import { languageForFile } from "./languages";

describe("languageForFile", () => {
  it.each([
    ["/srv/app/main.tsx", "tsx"],
    ["/srv/app/styles.scss", "scss"],
    ["/srv/app/styles.less", "less"],
    ["/srv/app/Cargo.toml", "toml"],
    ["/srv/app/.env", "dotenv"],
    ["/var/log/nginx/access.log", "log"],
    ["/etc/systemd/system/star-ssh.service", "systemd"],
    ["/etc/ssh/sshd_config", "ssh-config"],
    ["/home/deploy/.ssh/config", "ssh-config"],
    ["/etc/ssh/sshd_config.d/security.conf", "ssh-config"],
    ["/etc/nginx/sites-enabled/default", "nginx"],
    ["/etc/nginx/conf.d/site.conf", "nginx"],
    ["/etc/nginx/reload.sh", "shellscript"],
    ["/etc/nginx/README.md", "markdown"],
    ["/opt/service/app.conf", "ini"],
    ["/tmp/constructor", "plaintext"],
    ["/etc/apache2/sites-enabled/default.conf", "apache"],
    ["/srv/app/Dockerfile", "docker"],
    ["/srv/app/Makefile", "make"],
  ])("detects %s as %s", (path, language) => {
    expect(languageForFile(path)).toBe(language);
  });

  it("detects extensionless shell scripts from the shebang", () => {
    expect(languageForFile("/usr/local/bin/deploy", "#!/usr/bin/env bash\necho ok"))
      .toBe("shellscript");
  });

  it("detects extensionless nginx configuration from its contents", () => {
    expect(languageForFile("/tmp/default", "server {\n  listen 80;\n}"))
      .toBe("nginx");
  });

  it("keeps unrelated files as plaintext", () => {
    expect(languageForFile("/etc/hosts")).toBe("plaintext");
  });
});
