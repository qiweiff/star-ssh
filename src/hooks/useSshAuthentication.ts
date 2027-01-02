import { localizeMessage, tr } from "../i18n";
import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { App as AntApp } from "antd";
import type { KeyboardInteractiveRequest, TerminalTab } from "../types";

type PendingRequest = {
  request: KeyboardInteractiveRequest;
  deferredIn?: string;
  responses?: string[];
};

export type PendingAuthenticationAction = { label: string; reopen: () => void };

function actionLabel(request: KeyboardInteractiveRequest) {
  if (request.hostKey) return tr("需要确认指纹");
  const challenge = [
    ...request.prompts.map(({ prompt }) => prompt.replace(/^\([^)]*@[^)]*\)\s*/, "")),
    request.name, request.instructions,
  ].join(" ");
  if (/verification code|authenticator code|security code|one[- ]time|\b(?:totp|otp)\b|验证码|动态口令|一次性/i.test(challenge))
    return tr("需要输入验证码");
  if (/\b(?:2fa|mfa|duo)\b|two[- ]factor|multi[- ]factor|双重验证|双因素|二次验证/i.test(challenge))
    return tr("需要双重验证");
  if (/passphrase|私钥口令|密钥口令/i.test(challenge)) return tr("需要输入密钥口令");
  if (/password|密码/i.test(challenge)) return tr("需要输入密码");
  return tr("需要完成身份验证");
}

function enqueue(current: PendingRequest[], request: KeyboardInteractiveRequest) {
  return current.some((entry) => entry.request.requestId === request.requestId)
    ? current : [...current, { request }];
}

function owningTab(request: KeyboardInteractiveRequest, tabs: readonly TerminalTab[]) {
  if (request.source !== "app") return;
  if (request.attemptId) {
    return tabs.find((tab) => tab.terminalPanes.some((pane) => pane.connectAttemptId === request.attemptId));
  }
  // Workspace tools can also open a transport, without starting a terminal attempt.
  const port = request.port ?? request.hostKey?.port;
  const matches = tabs.filter(({ connection }) => connection && connection.port === port
    && connection.username === request.username && connection.host.toLowerCase() === request.host.toLowerCase());
  return matches.length === 1 ? matches[0] : undefined;
}

export function useSshAuthentication(tabs: readonly TerminalTab[]) {
  const { message } = AntApp.useApp();
  const [queue, setQueue] = useState<PendingRequest[]>([]);
  const active = queue.find(({ deferredIn, request }) =>
    !deferredIn || (!request.attemptId && !tabs.some((tab) => tab.id === deferredIn)));
  const request = active?.request;
  const owner = request && owningTab(request, tabs);

  function remove(requestId: string) {
    setQueue((items) => items.filter((item) => item.request.requestId !== requestId));
  }

  useEffect(() => {
    let disposed = false;
    // Replay events after the initial snapshot, including cancellations during startup.
    type Update = (items: PendingRequest[]) => PendingRequest[];
    let buffered: Update[] | undefined = [];
    function update(change: Update) {
      if (disposed) return;
      if (buffered) buffered.push(change);
      else setQueue(change);
    }
    const subscriptions = [
      listen<KeyboardInteractiveRequest>("ssh-keyboard-interactive-request", ({ payload }) =>
        update((items) => enqueue(items, payload))),
      listen<string>("ssh-keyboard-interactive-cancelled", ({ payload }) =>
        update((items) => items.filter((item) => item.request.requestId !== payload))),
    ];
    void Promise.all(subscriptions)
      .then(() => invoke<KeyboardInteractiveRequest[]>("list_keyboard_interactive_requests"))
      .catch(() => [] as KeyboardInteractiveRequest[])
      .then((snapshot) => {
        if (disposed) return;
        const events = buffered ?? [];
        buffered = undefined;
        setQueue((items) => events.reduce((state, apply) => apply(state), snapshot.reduce(enqueue, items)));
      });
    return () => {
      disposed = true;
      subscriptions.forEach((subscription) => void subscription.then((stop) => stop(), () => {}));
    };
  }, []);

  function pendingForTab(tab: TerminalTab): PendingAuthenticationAction | undefined {
    const pending = queue.find(({ deferredIn, request }) => deferredIn === tab.id &&
      (!request.attemptId || tab.terminalPanes.some((pane) => pane.connectAttemptId === request.attemptId)));
    if (!pending) return;
    const id = pending.request.requestId;
    return {
      label: actionLabel(pending.request),
      reopen: () => setQueue((items) => {
        const entry = items.find((item) => item.request.requestId === id);
        if (!entry) return items;
        return [{ ...entry, deferredIn: undefined }, ...items.filter((item) => item !== entry)];
      }),
    };
  }

  const dialog = request && {
    request,
    initialResponses: active.responses,
    onDefer: owner ? (responses: string[]) => {
      setQueue((items) => {
        const entry = items.find((item) => item.request.requestId === request.requestId);
        if (!entry) return items;
        return [...items.filter((item) => item !== entry), { ...entry, deferredIn: owner.id, responses }];
      });
    } : undefined,
    onRespond: async (responses: string[], cancelled: boolean) => {
      try {
        await invoke("respond_keyboard_interactive", { requestId: request.requestId, responses, cancelled });
        remove(request.requestId);
      } catch (error) {
        message.error(localizeMessage(String(error)));
        const remaining = await invoke<KeyboardInteractiveRequest[]>("list_keyboard_interactive_requests")
          .catch(() => undefined);
        if (remaining && !remaining.some((item) => item.requestId === request.requestId)) remove(request.requestId);
      }
    },
  };
  return { dialog, pendingForTab };
}
