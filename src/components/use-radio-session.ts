"use client";

import { useCallback, useEffect, useEffectEvent } from "react";
import { useReceiver } from "@/components/receiver";
import { updateRadioSession } from "@/lib/radio-session-client";
import type {
  CreateRadioSessionRequest,
  RadioSessionEvent,
  RadioSessionModule,
  RadioSessionSnapshot,
  RadioSessionSnapshotForModule,
  UpdateRadioSessionRequest,
  UpdateRadioSessionRequestForModule,
} from "@/lib/radio-session";

type UseRadioSessionHandlers = {
  onActivity?: (event: Extract<RadioSessionEvent, { type: "activity" }>) => void;
  onSessionError?: (event: Extract<RadioSessionEvent, { type: "session-error" }>) => void;
};

function isSessionForModule<M extends RadioSessionModule>(
  session: RadioSessionSnapshot,
  module: M,
): session is RadioSessionSnapshotForModule<M> {
  return session.module === module;
}

export function useRadioSession<M extends RadioSessionModule>(
  module: M,
  handlers: UseRadioSessionHandlers = {},
): {
  session: RadioSessionSnapshotForModule<M> | null;
  error: string;
  createSession: (payload: CreateRadioSessionRequest) => Promise<RadioSessionSnapshotForModule<M>>;
  stopSession: () => Promise<void>;
  updateSession: (payload: UpdateRadioSessionRequestForModule<M>) => Promise<RadioSessionSnapshotForModule<M>>;
  refresh: () => Promise<void>;
} {
  const { session: active, offline, refresh, start, stop, subscribe } = useReceiver();
  const session = active && isSessionForModule(active, module) ? active : null;
  const id = session?.id;
  const onEvent = useEffectEvent((event: RadioSessionEvent) => {
    if (event.sessionId !== id) return;
    if (event.type === "activity") handlers.onActivity?.(event);
    if (event.type === "session-error") handlers.onSessionError?.(event);
  });
  useEffect(() => subscribe((event) => onEvent(event)), [subscribe]);

  const createSession = useCallback(async (payload: CreateRadioSessionRequest) => {
    if (payload.module !== module) throw new Error("Wrong receiver module.");
    const next = await start(payload);
    if (!isSessionForModule(next, module)) throw new Error("Unexpected receiver response.");
    return next;
  }, [module, start]);
  const stopSession = useCallback(async () => {
    if (id) await stop(id);
  }, [id, stop]);
  const updateSession = useCallback(async (patch: UpdateRadioSessionRequestForModule<M>) => {
    if (!id) throw new Error("Radio session is not running.");
    const next = await updateRadioSession(id, patch as UpdateRadioSessionRequest);
    if (!isSessionForModule(next, module)) throw new Error("Unexpected receiver response.");
    return next;
  }, [id, module]);

  return {
    session, createSession, stopSession, updateSession, refresh,
    error: offline ? "Could not reach the receiver." : session?.lastError ?? "",
  };
}
