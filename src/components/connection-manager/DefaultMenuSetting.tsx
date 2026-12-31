import { useState } from "react";
import { App, Button } from "antd";
import { SlidersHorizontal } from "lucide-react";
import { usePanelData } from "../../hooks/usePanelData";
import { saveMenu, useMenuPreferences, type MenuKey } from "../../workspace/menuPreferences";
import { WorkspaceMenuEditor } from "../../workspace/WorkspaceMenuEditor";
import { loadCatalog } from "../app-store/store";
import { LoadingIcon } from "../Loading";

const localCatalog = () => loadCatalog(false);

export function DefaultMenuSetting() {
  const { message } = App.useApp();
  const pinned = useMenuPreferences();
  const [editing, setEditing] = useState(false);
  const { data, loading, error, refresh } = usePanelData(editing ? "menu" : undefined, localCatalog);
  const catalog = data?.apps ?? [];

  function save(keys?: MenuKey[]) {
    if (!saveMenu(keys)) message.warning("默认菜单已更新，本机存储不可用，重启后将恢复原设置。");
    setEditing(false);
  }

  return <>
    <h2 className="preference-group-title">工作区</h2>
    <div className="preference-row">
      <div className="preference-menu-label">
        <span>默认菜单</span>
        <span>{pinned.length} 个常用入口，适用于未单独设置菜单的服务器。</span>
      </div>
      <Button icon={<SlidersHorizontal size={15} />} onClick={() => setEditing(true)}>编辑默认菜单</Button>
    </div>
    {editing && <WorkspaceMenuEditor pinned={pinned} available={catalog} catalog={catalog} pending={loading}
      save={save} cancel={() => setEditing(false)}
      appHint={count => loading ? <LoadingIcon /> : error ?
        <Button size="small" onClick={() => void refresh()}>读取失败，重新加载应用目录</Button> :
        !count && (catalog.some(app => app.id !== "docker") ? "应用均已加入常用" : "暂无可用应用")} />}
  </>;
}
