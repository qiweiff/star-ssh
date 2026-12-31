import type { ReactNode } from "react";
import type { RemoteFileEntry } from "../types";
import { fileIconFor } from "../utils/fileIcon";
import { LoadingIcon } from "./Loading";

type FileTypeIconProps = {
  file: Pick<RemoteFileEntry, "kind" | "name">;
  open?: boolean;
  loading?: boolean;
};

function icon(color: string, paths: ReactNode) {
  return (
    <svg
      className="file-type-icon"
      viewBox="0 0 20 20"
      color={color}
      fill="none"
      stroke="currentColor"
      strokeWidth={1.65}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {paths}
    </svg>
  );
}

const icons = {
  folder: icon("var(--app-file-folder)",
    <>
      <path d="M1.7 5a1.7 1.7 0 0 1 1.7-1.7h4.1L9.6 5.6h6.9a1.8 1.8 0 0 1 1.8 1.8v7.7a1.7 1.7 0 0 1-1.7 1.7H3.4a1.7 1.7 0 0 1-1.7-1.7Z" fill="currentColor" fillOpacity=".16" />
      <path d="M2.2 7.7h15.6" strokeOpacity=".66" strokeWidth="1.2" />
    </>,
  ),
  open: icon("var(--app-file-folder)",
    <>
      <path d="M2 15V4.9c0-.9.7-1.6 1.6-1.6h4l2 2.3H16c.9 0 1.6.7 1.6 1.6V9H5.3L2 15Z" fill="currentColor" fillOpacity=".14" />
      <path d="m2 15.2 2.1-5.3a1.6 1.6 0 0 1 1.5-1h12.3c.8 0 1.2.6.9 1.4l-2.1 5.4c-.3.7-.8 1-1.6 1H3.3c-.9 0-1.6-.7-1.3-1.5Z" fill="currentColor" fillOpacity=".33" />
    </>,
  ),
  text: icon("var(--app-file-text)",
    <>
      <path d="M4 3.4c0-.9.6-1.6 1.6-1.6h6.2L16.3 6.3v10.3c0 .9-.7 1.6-1.6 1.6H5.6c-.9 0-1.6-.7-1.6-1.6Z" fill="currentColor" fillOpacity=".06" />
      <path d="M11.5 2v3.2c0 .8.6 1.4 1.4 1.4h3.2" fill="currentColor" fillOpacity=".06" />
      <path d="M7 10.2h6M7 13.4h4.5" strokeWidth="1.35" />
    </>,
  ),
  config: icon("var(--app-file-config)",
    <>
      <path d="M2.5 5h2.3m4 0h8.7m-15 5h8.7m4 0h2.3m-15 5h2.3m4 0h8.7" />
      <circle cx="6.8" cy="5" r="1.85" />
      <circle cx="13.2" cy="10" r="1.85" />
      <circle cx="6.8" cy="15" r="1.85" />
    </>,
  ),
  env: icon("var(--app-file-config)",
    <path d="M7.1 2.8c-3 0-3 1.8-3 3.6V8c0 1.2-1 2-2.3 2 1.3 0 2.3.8 2.3 2v1.6c0 1.8 0 3.6 3 3.6M12.9 2.8c3 0 3 1.8 3 3.6V8c0 1.2 1 2 2.3 2-1.3 0-2.3.8-2.3 2v1.6c0 1.8 0 3.6-3 3.6M8 8.5h4m-4 3h4" />,
  ),
  archive: icon("var(--app-file-archive)",
    <>
      <rect x="1.9" y="3" width="16.2" height="4.2" rx="1.1" fill="currentColor" fillOpacity=".23" />
      <path d="M3.2 7.2h13.6v8.3c0 .9-.6 1.6-1.5 1.6H4.7c-.9 0-1.5-.7-1.5-1.6Z" fill="currentColor" fillOpacity=".09" />
      <path d="M8 10.8h4" />
    </>,
  ),
  nginx: icon("var(--app-file-nginx)",
    <>
      <path d="M9.1 1.9a1.8 1.8 0 0 1 1.8 0l5.7 3.3a1.8 1.8 0 0 1 .9 1.55v6.5a1.8 1.8 0 0 1-.9 1.55l-5.7 3.3a1.8 1.8 0 0 1-1.8 0l-5.7-3.3a1.8 1.8 0 0 1-.9-1.55v-6.5a1.8 1.8 0 0 1 .9-1.55Z" fill="currentColor" fillOpacity=".13" />
      <path d="M7.25 13.25v-6.5l5.5 6.5v-6.5" strokeWidth="1.8" />
    </>,
  ),
  docker: icon("var(--app-file-docker)",
    <>
      <path d="m10 1.65 7.4 4.2v8.3L10 18.4l-7.4-4.25v-8.3Z" fill="currentColor" fillOpacity=".11" />
      <path d="M2.8 6.1 10 10.2l7.2-4.1M10 10.2v8M6.3 3.9l7.3 4.2v3.5" />
    </>,
  ),
  script: icon("var(--app-file-script)",
    <>
      <rect x="1.9" y="3" width="16.2" height="14" rx="2.7" fill="currentColor" fillOpacity=".12" />
      <path d="m5.6 7 3 2.9-3 2.9M10.7 13h3.6" />
    </>,
  ),
  doc: icon("var(--app-file-doc)",
    <>
      <path d="M3.6 15V4.3c0-1.2 1-2.1 2.2-2.1h10.4v12.3H5.9c-1.3 0-2.3.7-2.3 1.8 0 1 .9 1.6 2.3 1.6h10.5M15.1 14.7v3" fill="currentColor" fillOpacity=".12" />
      <path d="M7 6.2h5.8M7 9.2h4" />
    </>,
  ),
  link: icon("var(--app-file-text)",
    <path d="m8 6 2.1-2.1a4.3 4.3 0 0 1 6.1 6.1l-2.1 2.1m-2.1 2-2.1 2.1a4.3 4.3 0 0 1-6.1-6.1L5.9 8M7 13l6-6" />,
  ),
  code: icon("var(--app-file-config)",
    <path d="m5.4 5.7-4 4.3 4 4.3m9.2-8.6 4 4.3-4 4.3M11.9 3 8.1 17" />,
  ),
  image: icon("var(--app-file-doc)",
    <>
      <rect x="2" y="2.5" width="16" height="15" rx="2.5" fill="currentColor" fillOpacity=".1" />
      <circle cx="7" cy="7.3" r="1.45" />
      <path d="m2.5 15 4.1-3.9 2.8 2.5 4.7-5 3.7 3.6" />
    </>,
  ),
  key: icon("var(--app-file-archive)",
    <>
      <path d="M8.3 10.1a5.2 5.2 0 1 1 2 1.9l-2.6 2.6H5.6v2.6H2.3v-3.1Z" fill="currentColor" fillOpacity=".1" />
      <circle cx="14" cy="6" r=".65" fill="currentColor" />
    </>,
  ),
  database: icon("var(--app-file-docker)",
    <>
      <ellipse cx="10" cy="5" rx="6.9" ry="2.9" fill="currentColor" fillOpacity=".15" />
      <path d="M3.1 5v10c0 1.6 3.1 2.9 6.9 2.9s6.9-1.3 6.9-2.9V5M3.1 10c0 1.6 3.1 2.9 6.9 2.9s6.9-1.3 6.9-2.9" />
    </>,
  ),
};

export function FileTypeIcon({ file, open, loading }: FileTypeIconProps) {
  return loading ? <LoadingIcon size={18} /> : icons[fileIconFor(file, open)];
}
