import { useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Select, Typography } from "antd";
import { usePanelData } from "../hooks/usePanelData";
import { tr } from "../i18n";
import type { SiteCertsCa } from "../types";
import { PanelData } from "./PanelData";
import { KeyWarning } from "./ssh-keys/KeyParts";
import type { KeyLibrary } from "./ssh-keys/keys";

type Kind = "script" | "key" | "ca";
type ScriptChoices = { revision: string; items: { id: string; name: string; content: string }[] };
type Choices = {
  revision: string;
  unreadable?: number;
  options: { value: string; label: string; content?: string }[];
};

async function readChoices(kind: Kind): Promise<Choices> {
  if (kind === "script") {
    const { revision, items } = await invoke<ScriptChoices>("management_script_choices");
    return { revision, options: items.map(({ id, name, content }) => ({ value: id, label: name, content })) };
  }
  if (kind === "key") {
    const { keys, unreadable } = await invoke<KeyLibrary>("ssh_management_local_keys");
    return { revision: "", unreadable, options: keys.map(({ id, name, fingerprint }) =>
      ({ value: id, label: `${name} · ${fingerprint}` })) };
  }
  const cas = await invoke<SiteCertsCa[]>("site_certs_ca_list");
  return { revision: "", options: cas.map(({ id, commonName, fingerprintSha256 }) =>
    ({ value: id, label: `${commonName} · ${fingerprintSha256}` })) };
}

export function McpApprovalResource({ kind, onChange }: {
  kind: Kind;
  onChange: (fields: Record<string, string>) => void;
}) {
  const state = usePanelData(kind, () => readChoices(kind));
  const [selected, setSelected] = useState<string>();
  const choice = state.data?.options.find(option => option.value === selected);
  const label = { script: tr("选择本机脚本"), key: tr("选择本机密钥"), ca: tr("选择本机 CA") }[kind];
  return (
    <PanelData state={state} layout="list">
      <div className="mcp-create-id-form mcp-approval-resource">
        <KeyWarning unreadable={state.data?.unreadable} />
        <label>
          <span>{label}</span>
          <Select allowClear showSearch={{ optionFilterProp: "label" }} aria-label={label}
            placeholder={label} value={selected} disabled={state.loading || !!state.error}
            options={state.data?.options} notFoundContent={tr("没有符合条件的本机资源")}
            onChange={value => {
              setSelected(value);
              onChange(value && state.data ? { resourceId: value, resourceRevision: state.data.revision } : {});
            }} />
        </label>
        {choice && (kind === "script"
          ? <pre className="mcp-config-code">{choice.content}</pre>
          : <Typography.Text>{choice.label}</Typography.Text>)}
      </div>
    </PanelData>
  );
}
