import { tr } from "../../i18n";
import { useEffect, useRef, useState } from "react";
import { App } from "antd";
import type { ConnectionPayload } from "../../types";
import { formatDockerError, trimLogBuffer } from "./dockerShared";
import { openDockerStream } from "./dockerStream";
import type { DockerLogsState, DockerPullState } from "./types";

export type LogOptions = Pick<DockerLogsState, "title" | "streamKind" | "target" | "tail" | "project">;

export function useDockerStreams(connection: ConnectionPayload) {
  const { message } = App.useApp();
  const [logs, setLogs] = useState<DockerLogsState | null>(null);
  const [pull, setPull] = useState<DockerPullState | null>(null);
  const logStream = useRef<ReturnType<typeof openDockerStream> | undefined>(undefined);
  const pullStream = useRef<ReturnType<typeof openDockerStream> | undefined>(undefined);

  useEffect(() => {
    setLogs(null);
    setPull(null);
    return () => {
      logStream.current?.stop();
      pullStream.current?.stop();
    };
  }, [connection.host, connection.port, connection.username]);

  function startLogs(options: LogOptions, onStartError: () => void) {
    logStream.current?.stop();
    setLogs({ ...options, logs: "", loading: true, keyword: "", following: true, status: "connecting" });
    logStream.current = openDockerStream(
      "logs",
      {
        connection,
        kind: options.streamKind,
        target: options.target,
        tail: options.tail,
        project: options.project,
      },
      {
        ready: (streamId) => setLogs((state) => state && { ...state, streamId, status: "streaming" }),
        event: ({ kind, data }) =>
          setLogs((state) => {
            if (!state) return null;
            switch (kind) {
              case "data":
                return {
                  ...state,
                  loading: false,
                  status: "streaming",
                  logs: trimLogBuffer(state.logs + data),
                };
              case "error":
                return {
                  ...state,
                  loading: false,
                  status: "error",
                  following: false,
                  logs: trimLogBuffer(`${state.logs}\n[stream error] ${data}\n`),
                };
              case "closed":
                return {
                  ...state,
                  loading: false,
                  following: false,
                  status: state.status === "error" ? "error" : "closed",
                };
            }
          }),
        error: (error) => {
          setLogs(null);
          onStartError();
          message.error(formatDockerError(error));
        },
      },
    );
  }

  function startPull(reference: string, onError: () => void) {
    pullStream.current?.stop();
    setPull({ reference, output: "", status: "connecting" });
    let failed = false;
    pullStream.current = openDockerStream(
      "pull",
      { connection, reference },
      {
        ready: (streamId) => setPull((state) => state && { ...state, streamId, status: "pulling" }),
        event: ({ kind, data }) => {
          switch (kind) {
            case "data":
              setPull(
                (state) =>
                  state && { ...state, status: "pulling", output: trimLogBuffer(state.output + data) },
              );
              break;
            case "error":
              failed = true;
              onError();
              setPull(
                (state) =>
                  state && {
                    ...state,
                    status: "error",
                    output: trimLogBuffer(`${state.output}\n[pull error] ${data}\n`),
                  },
              );
              break;
            case "closed":
              if (failed) break;
              message.success(tr("镜像拉取完成"));
              setPull((state) => state && { ...state, status: "closed" });
              break;
          }
        },
        error: (error) => {
          onError();
          const detail = formatDockerError(error);
          setPull(
            (state) =>
              state && { ...state, status: "error", output: trimLogBuffer(`${state.output}\n${detail}\n`) },
          );
          message.error(detail);
        },
      },
    );
  }

  return {
    logs,
    pull,
    startLogs,
    startPull,
    stopLogs() {
      logStream.current?.stop();
      setLogs((state) => state && { ...state, loading: false, following: false, status: "stopped" });
    },
    closeLogs() {
      logStream.current?.stop();
      setLogs(null);
    },
    setKeyword(keyword: string) {
      setLogs((state) => state && { ...state, keyword });
    },
    stopPull() {
      pullStream.current?.stop();
      setPull(
        (state) =>
          state && {
            ...state,
            status: "stopped",
            output: trimLogBuffer(`${state.output}\n[pull stopped]\n`),
          },
      );
    },
    clearPull: () => setPull(null),
  };
}
