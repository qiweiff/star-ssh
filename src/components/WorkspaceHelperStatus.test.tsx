import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { HelperSetup } from "../types";
import { WorkspaceHelperStatus, WorkspaceHelperWaiting } from "./WorkspaceHelperStatus";

function renderNotice(setup: HelperSetup, inline: boolean) {
  const noop = () => {};
  return renderToStaticMarkup(
    <WorkspaceHelperWaiting setup={setup} inline={inline}>
      {setup.status !== "needs-directory" && (
        <WorkspaceHelperStatus setup={setup} onStop={noop} onRetry={noop} />
      )}
    </WorkspaceHelperWaiting>,
  );
}

it("keeps helper progress and controls inline above the catalog, centered on standalone pages", () => {
  const setup = { status: "installing" } as const;
  const inline = renderNotice(setup, true);
  expect(inline).toContain("workspace-inline-notice");
  expect(inline).not.toContain("workspace-helper-waiting");
  expect(inline).toContain('role="progressbar"');
  expect(inline).toContain("停止等待");
  expect(renderNotice(setup, false)).toContain("workspace-helper-waiting");
});

it("keeps the retry action separate from long helper error details", () => {
  const error = renderNotice({ status: "failed", message: "连接中断" }, true);
  expect(error).toContain("workspace-inline-notice");
  expect(error).toMatch(/重\s*试/);
  expect(error).toContain('class="workspace-helper-detail">连接中断');
  expect(error).not.toContain('role="progressbar"');
});

it("points blocked panels to the workspace prompt without another form or spinner", () => {
  const html = renderNotice({
    status: "needs-directory",
    info: { configured: false, path: "", suggestedPath: "/srv/data", pointerPath: "/srv/pointer" },
  }, false);
  expect(html).toContain("请先在工作区顶部设置远端数据目录");
  expect(html).not.toContain("<button");
  expect(html).not.toContain('role="progressbar"');
});
