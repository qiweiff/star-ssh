import { renderToStaticMarkup as render } from "react-dom/server";
import { expect, it } from "vitest";
import { PanelData } from "./PanelData";
import { ReadStatus } from "./Loading";
import { TaskProgress } from "./TaskProgress";

const reading = { loading: true, loaded: false, refresh: async () => {} };

it("uses the list headers during first load and keeps real data visible on refresh", () => {
  const panel = (state: typeof reading & { error?: string }) => render(
    <PanelData state={state} skeletonColumns={[{ title: "容器名称" }, { title: "镜像" }]} label="正在读取容器">
      <div>redis-app</div>
    </PanelData>,
  );
  const initial = panel(reading);
  expect(initial).toContain('aria-busy="true"');
  expect(initial).toContain("正在读取容器");
  expect(initial).toContain("容器名称");
  expect(initial).not.toContain("redis-app");
  expect(initial).not.toContain("停止等待");
  expect(panel({ ...reading, loaded: true })).toBe("<div>redis-app</div>");
  const failed = panel({ ...reading, loaded: true, loading: false, error: "超时" });
  expect(failed).toContain("刷新失败");
  expect(failed).toContain("redis-app");
  expect(failed).toMatch(/重\s*试/);
});

it("shows an error instead of a false empty state and distinguishes retained values", () => {
  const state = { ...reading, loading: false, error: "读取失败" };
  const failed = render(<PanelData state={state} empty="还没有数据">{null}</PanelData>);
  expect(failed).not.toContain("还没有数据");
  expect(failed).toMatch(/重\s*试/);
  const read = render(<ReadStatus state={{ ...state, loaded: true }} label="正在读取指标" />);
  expect(read).toContain("刷新失败，显示上次数据");
  expect(read).toMatch(/重\s*试/);
});

it("does not invent a percentage when the total is unknown", () => {
  const pending = render(<TaskProgress label="扫描目录" />);
  expect(pending).toContain('role="progressbar"');
  expect(pending).not.toContain("aria-valuenow");
  expect(render(<TaskProgress label="上传" percent={0} />)).toContain('aria-valuenow="0"');
});
