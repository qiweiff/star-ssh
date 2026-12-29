import { usePanelData } from "../../hooks/usePanelData";
import { PanelData, PanelDataError } from "../PanelData";
import { InstallProgress } from "../InstallProgress";
import { useWorkspaceInstall } from "../app-store/WorkspaceInstalls";
import { useWorkspaceActive } from "../../utils/workspaceActivity";
import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useDockerStreams, type LogOptions } from "./useDockerStreams";
import { Alert, App as AntApp, Button } from "antd";
import type {
  ConnectionPayload,
  DockerComposeProject,
  DockerDashboard,
  DockerImageInfo,
  RemoteFileEntry,
} from "../../types";
import { DockerCompose } from "./DockerCompose";
import { DockerContainerCreate } from "./DockerContainerCreate";
import { DockerContainerDetailView } from "./DockerContainerDetail";
import { DockerContainers } from "./DockerContainers";
import { DockerImages } from "./DockerImages";
import { DockerLogs } from "./DockerLogs";
import { DockerNetworks } from "./DockerNetworks";
import { DockerOverview } from "./DockerOverview";
import { DockerSidebar } from "./DockerSidebar";
import { DockerSetup, useDockerSetup } from "./DockerSetup";
import { dockerRequirement, readDockerEngine } from "./engine";
import { DockerVolumes } from "./DockerVolumes";
import {
  formatDockerError,
  parseDockerAvailability,
  toCreateRequest,
} from "./dockerShared";
import { useDockerRequest } from "./dockerUi";
import type {
  DockerSection,
  DockerView,
} from "./types";
import { isDockerOverlayView } from "./types";

const AUTO_REFRESH_MS = 8_000;

type DockerPanelProps = {
  connection: ConnectionPayload;
  onExecContainer: (containerName: string) => void;
  onOpenComposeFolder: (path: string) => void;
  onOpenRemotePath?: (path: string) => void;
  onOpenRemoteFile?: (file: RemoteFileEntry) => void;
};

export function DockerPanel({
  connection,
  onExecContainer,
  onOpenComposeFolder,
  onOpenRemotePath,
  onOpenRemoteFile,
}: DockerPanelProps) {
  const { message } = AntApp.useApp();
  const [section, setSection] = useState<DockerSection>("overview");
  const [view, setView] = useState<DockerView>({ kind: "list" });
  const [images, setImages] = useState<DockerImageInfo[]>([]);
  const [autoRefresh, setAutoRefresh] = useState(false);
  const [refreshToken, setRefreshToken] = useState(0);
  const streams = useDockerStreams(connection);
  const { logs: logsState, pull: pullState } = streams;
  const [pendingCreate, setPendingCreate] = useState<ReturnType<typeof toCreateRequest> | null>(null);
  const viewRef = useRef(view);
  const viewStackRef = useRef<DockerView[]>([]);
  viewRef.current = view;
  const workspaceActive = useWorkspaceActive();
  const workspaceActiveRef = useRef(workspaceActive);
  workspaceActiveRef.current = workspaceActive;
  const isOverlay = isDockerOverlayView(view);
  const sectionView = (() => {
    if (!isOverlay) {
      return view;
    }
    for (let index = viewStackRef.current.length - 1; index >= 0; index -= 1) {
      const candidate = viewStackRef.current[index];
      if (!isDockerOverlayView(candidate)) {
        return candidate;
      }
    }
    return { kind: "list" } as DockerView;
  })();

  const openView = useCallback((next: DockerView) => {
    viewStackRef.current.push(viewRef.current);
    setView(next);
  }, []);

  const goBack = useCallback(() => {
    setView(viewStackRef.current.pop() ?? { kind: "list" });
  }, []);

  const resetView = useCallback(() => {
    viewStackRef.current = [];
    setView({ kind: "list" });
  }, []);

  const bump = useCallback(() => setRefreshToken((value) => value + 1), []);
  const handleChanged = useCallback(() => bump(), [bump]);

  const readEngine = useCallback(() => readDockerEngine(connection), [connection]);
  const engine = usePanelData(connection, readEngine);
  const setup = useDockerSetup(connection, engine.setData);
  const { data: runtime, refresh: refreshEngine } = engine;
  useWorkspaceInstall("docker", setup.progress, !!runtime && runtime.state !== "missing");
  const wasActive = useRef(workspaceActive);
  useEffect(() => {
    if (workspaceActive && !wasActive.current && !setup.busy) void refreshEngine();
    wasActive.current = workspaceActive;
  }, [workspaceActive, setup.busy, refreshEngine]);
  const ready = runtime && dockerRequirement(runtime, "engine") === "ready";
  const readDashboard = useCallback(async () => {
    try {
      return await invoke<DockerDashboard>("docker_dashboard", { request: { connection } });
    } catch (error) {
      if (parseDockerAvailability(String(error)).reason !== "other") void refreshEngine();
      throw error;
    }
  }, [connection, refreshEngine]);
  const dashboardState = usePanelData(ready ? connection : undefined, readDashboard, {
    pollMs: autoRefresh && section === "overview" ? AUTO_REFRESH_MS : undefined,
  });
  const { data: dashboard, refresh: loadDashboard, loading } = dashboardState;

  const loadImagesRequest = useCallback(async () => {
    if (!workspaceActiveRef.current) {
      return;
    }
    try {
      const result = await invoke<DockerImageInfo[]>("docker_image_list", {
        request: { connection },
      });
      setImages(result ?? []);
    } catch {
      /* image list is optional for create autocomplete */
    }
  }, [connection]);
  const loadImages = useDockerRequest(loadImagesRequest);

  function startLogStream(options: LogOptions) {
    if (viewRef.current.kind !== "logs") openView({ kind: "logs", ...options });
    streams.startLogs(options, goBack);
  }

  function startPull(reference: string) {
    setView({ kind: "pull", reference });
    setSection("images");
    streams.startPull(reference, () => setPendingCreate(null));
  }

  useEffect(() => {
    if (!pendingCreate || pullState?.status !== "closed" || !connection) {
      return;
    }
    const request = pendingCreate;
    setPendingCreate(null);
    void invoke("docker_container_run", { request: { connection, container: request } })
      .then(() => {
        message.success("容器已创建");
        setSection("containers");
        resetView();
        streams.clearPull();
        bump();
      })
      .catch((error) => {
        message.error(formatDockerError(error));
      });
  }, [bump, connection, message, pendingCreate, pullState?.status, resetView]);

  useEffect(() => {
    setPendingCreate(null);
    setImages([]);
    setSection("overview");
    resetView();
  }, [connection?.host, connection?.port, connection?.username, resetView]);

  useEffect(() => {
    if (!autoRefresh || !workspaceActive || section === "overview") return;
    const timer = window.setInterval(bump, AUTO_REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [autoRefresh, bump, section, workspaceActive]);

  function selectSection(next: DockerSection) {
    setSection(next);
    resetView();
    if (next === section) {
      if (next === "overview") {
        void loadDashboard();
      } else {
        bump();
      }
    }
  }

  const setupView = runtime && <DockerSetup connection={connection} engine={runtime} setup={setup}
    loading={engine.loading} refresh={refreshEngine} />;
  if (!ready || !runtime) {
    return <section className="workspace-panel workspace-panel-framed">
      <PanelData state={engine}>{setupView}</PanelData>
    </section>;
  }

  const sectionList = (() => {
    switch (section) {
      case "overview":
        return (
          <PanelData state={dashboardState}>
            <DockerOverview
              connection={connection}
              dashboard={dashboard ?? null}
              engine={runtime}
              composeNotice={!runtime.compose && !setup.busy && !setup.error && (
                <Alert showIcon type="info" title="尚未安装 Compose 插件"
                  action={<Button size="small" onClick={() => selectSection("compose")}>查看详情</Button>} />
              )}
              loading={loading}
              onRefresh={() => { void refreshEngine(); void loadDashboard(); }}
            />
          </PanelData>
        );
      case "containers":
        return (
          <DockerContainers
            connection={connection}
            listVisible={!isOverlay}
            autoRefresh={autoRefresh}
            refreshToken={refreshToken}
            onAutoRefresh={setAutoRefresh}
            onChanged={handleChanged}
            onCreate={() => {
              void loadImages();
              openView({ kind: "container-create" });
            }}
            onDetail={(name) => openView({ kind: "container-detail", name })}
            onLogs={(name) =>
              void startLogStream({ title: `${name} 日志`, streamKind: "container", target: name, tail: 200 })
            }
            onExec={onExecContainer}
          />
        );
      case "compose":
        if (!runtime.compose) return setupView;
        return (
          <DockerCompose
            connection={connection}
            listVisible={!isOverlay}
            autoRefresh={autoRefresh}
            refreshToken={refreshToken}
            view={
              sectionView.kind === "compose-detail"
                ? "detail"
                : sectionView.kind === "compose-create"
                  ? "create"
                  : "list"
            }
            project={sectionView.kind === "compose-detail" ? sectionView.project : undefined}
            onAutoRefresh={setAutoRefresh}
            onChanged={handleChanged}
            onOpenList={resetView}
            onOpenCreate={() => setView({ kind: "compose-create" })}
            onOpenDetail={(project: DockerComposeProject) => setView({ kind: "compose-detail", project })}
            onLogs={(project) =>
              void startLogStream({
                title: `${project.name} Compose 日志`,
                streamKind: "compose",
                target: project.configFiles,
                project: project.name,
                tail: 500,
              })
            }
            onOpenFolder={onOpenComposeFolder}
            onOpenFile={onOpenRemoteFile}
            onExecContainer={onExecContainer}
            onContainerLogs={(name) =>
              void startLogStream({ title: `${name} 日志`, streamKind: "container", target: name, tail: 200 })
            }
            onContainerDetail={(name) =>
              openView({
                kind: "container-detail",
                name,
                fromCompose:
                  sectionView.kind === "compose-detail" ? sectionView.project : undefined,
              })
            }
          />
        );
      case "images":
        return (
          <DockerImages
            connection={connection}
            autoRefresh={autoRefresh}
            refreshToken={refreshToken}
            pullState={view.kind === "pull" ? pullState : null}
            onAutoRefresh={setAutoRefresh}
            onChanged={handleChanged}
            onPullStart={(reference) => { setPendingCreate(null); startPull(reference); }}
            onPullStop={() => { setPendingCreate(null); streams.stopPull(); }}
            onPullClose={() => {
              setPendingCreate(null);
              streams.clearPull();
              resetView();
            }}
          />
        );
      case "networks":
        return (
          <DockerNetworks
            connection={connection}
            listVisible={!isOverlay}
            autoRefresh={autoRefresh}
            refreshToken={refreshToken}
            view={
              sectionView.kind === "network-detail"
                ? "detail"
                : sectionView.kind === "network-create"
                  ? "create"
                  : "list"
            }
            name={sectionView.kind === "network-detail" ? sectionView.name : undefined}
            onAutoRefresh={setAutoRefresh}
            onChanged={handleChanged}
            onOpenList={resetView}
            onOpenCreate={() => setView({ kind: "network-create" })}
            onOpenDetail={(networkName) => setView({ kind: "network-detail", name: networkName })}
          />
        );
      case "volumes":
        return (
          <DockerVolumes
            connection={connection}
            listVisible={!isOverlay}
            autoRefresh={autoRefresh}
            refreshToken={refreshToken}
            view={
              sectionView.kind === "volume-detail"
                ? "detail"
                : sectionView.kind === "volume-create"
                  ? "create"
                  : "list"
            }
            name={sectionView.kind === "volume-detail" ? sectionView.name : undefined}
            onAutoRefresh={setAutoRefresh}
            onChanged={handleChanged}
            onOpenList={resetView}
            onOpenCreate={() => setView({ kind: "volume-create" })}
            onOpenDetail={(volumeName) => setView({ kind: "volume-detail", name: volumeName })}
            onOpenPath={onOpenRemotePath ?? onOpenComposeFolder}
          />
        );
    }
  })();

  const overlay =
    view.kind === "logs" && logsState ? (
      <DockerLogs
        logsState={logsState}
        onKeyword={streams.setKeyword}
        onTail={(tail) => startLogStream({ ...logsState, tail })}
        onFollow={() => startLogStream(logsState)}
        onStop={streams.stopLogs}
        onBack={() => { streams.closeLogs(); goBack(); }}
      />
    ) : view.kind === "container-create" ? (
      <DockerContainerCreate
        connection={connection}
        localImageTags={images.map((image) => image.repoTag).filter(Boolean)}
        onBack={goBack}
        onCreated={() => {
          resetView();
          bump();
        }}
        onNeedPull={(reference, values) => {
          setPendingCreate(toCreateRequest(values));
          void startPull(reference);
        }}
      />
    ) : view.kind === "container-detail" ? (
      <DockerContainerDetailView
        connection={connection}
        name={view.name}
        onBack={goBack}
        onLogs={(name) =>
          void startLogStream({ title: `${name} 日志`, streamKind: "container", target: name, tail: 200 })
        }
        onExec={onExecContainer}
        onOpenPath={onOpenRemotePath ?? onOpenComposeFolder}
      />
    ) : null;

  return (
    <section className="workspace-panel workspace-panel-framed docker-panel">
      <DockerSidebar section={section} dashboard={dashboard ?? null} onSelect={selectSection} />
      <div className="docker-content">
        <div className="docker-notices">
          {engine.error && <PanelDataError error={engine.error} loaded onRetry={() => void refreshEngine()} />}
          {section !== "compose" && !runtime.compose && (setup.progress || setup.error) && (
            <Alert type={setup.progress ? "info" : "error"} showIcon
              title={setup.progress ? <InstallProgress step={setup.progress} /> : "安装 Compose 失败"}
              action={<Button size="small" onClick={() => selectSection("compose")}>查看详情</Button>} />
          )}
        </div>
        <div className="docker-section-layer" hidden={Boolean(overlay)}>
          {sectionList}
        </div>
        {overlay}
      </div>
    </section>
  );
}
