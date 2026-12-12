import { useEffect, useState } from "react";
import { Loader2 } from "lucide-react";
import { getIconForFile, getIconForFolder, getIconForOpenFolder } from "vscode-icons-js";
import type { RemoteFileEntry } from "../types";

type VscodeIcon = {
  body: string;
  width?: number;
  height?: number;
};

type VscodeIconSet = {
  icons: Record<string, VscodeIcon>;
  width?: number;
  height?: number;
};

type FileTypeIconProps = {
  file: Pick<RemoteFileEntry, "kind" | "name">;
  open?: boolean;
  loading?: boolean;
};

let cachedIconSet: VscodeIconSet | null = null;
let iconSetPromise: Promise<VscodeIconSet> | null = null;

async function loadIconSet() {
  if (cachedIconSet) {
    return cachedIconSet;
  }

  iconSetPromise ??= import("@iconify-json/vscode-icons/icons.json").then((module) => {
    cachedIconSet = module.default as VscodeIconSet;
    return cachedIconSet;
  });

  return iconSetPromise;
}

function toIconifyName(svgName: string) {
  return svgName.replace(/\.svg$/, "").replace(/_/g, "-");
}

function iconNameForFile(file: Pick<RemoteFileEntry, "kind" | "name">, open?: boolean) {
  if (file.kind === "directory") {
    return toIconifyName(
      (open ? getIconForOpenFolder(file.name) : getIconForFolder(file.name)) ?? "default_folder.svg",
    );
  }

  return toIconifyName(getIconForFile(file.name) ?? "default_file.svg");
}

export function FileTypeIcon({ file, open, loading }: FileTypeIconProps) {
  const [iconSet, setIconSet] = useState(cachedIconSet);
  const name = iconNameForFile(file, open);

  useEffect(() => {
    if (iconSet) {
      return;
    }

    let active = true;
    void loadIconSet().then((loadedIconSet) => {
      if (active) {
        setIconSet(loadedIconSet);
      }
    });

    return () => {
      active = false;
    };
  }, [iconSet]);

  if (loading) {
    return <Loader2 className="file-type-icon file-loading-icon" size={18} aria-hidden="true" />;
  }

  if (!iconSet) {
    return <span className="file-type-icon file-type-icon-loading" />;
  }

  const fallbackName = file.kind === "directory" ? "default-folder" : "default-file";
  const icon = iconSet.icons[name] ?? iconSet.icons[fallbackName];
  const width = icon.width ?? iconSet.width ?? 32;
  const height = icon.height ?? iconSet.height ?? 32;

  return (
    <svg
      className="file-type-icon"
      viewBox={`0 0 ${width} ${height}`}
      aria-hidden="true"
      focusable="false"
      dangerouslySetInnerHTML={{ __html: icon.body }}
    />
  );
}
