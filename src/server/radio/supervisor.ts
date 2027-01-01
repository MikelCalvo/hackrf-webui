import type {
  CreateRadioSessionRequest,
  RadioSessionEvent,
  RadioSessionModule,
  RadioSessionSnapshot,
  UpdateRadioSessionRequest,
} from "@/lib/radio-session";
import type { HardwareStatus, UsbThroughputResult } from "@/lib/types";
import { hackrfService } from "@/server/hackrf";
import { hackrfDeviceService } from "@/server/hackrf-device";
import { isHackrfSimulatorEnabled } from "@/server/hackrf-simulator";
import { measureUsbThroughput, usbTestReadiness, UsbTestError } from "@/server/usb-performance";
import { getSimulatedUsbFixture, readUsbLink } from "@/server/usb-link";
import { trackReceiverActivity } from "@/server/radio/activity-history";
import { AsyncSerial } from "@/server/async-serial";
import { AdsbSession } from "@/server/radio/adsb-session";
import { AisSession } from "@/server/radio/ais-session";
import { RadioEventBus } from "@/server/radio/event-bus";
import { FmSession } from "@/server/radio/fm-session";
import { NarrowbandSession } from "@/server/radio/narrowband-session";
import { MorseSession } from "@/server/radio/morse-session";
import { RadioScheduler } from "@/server/radio/scheduler";
import { RadioSessionStore } from "@/server/radio/session-store";

type ManagedSession = {
  id: string;
  start: () => Promise<void>;
  stop: () => Promise<void>;
  update: (patch: UpdateRadioSessionRequest) => Promise<RadioSessionSnapshot>;
  getSnapshot: () => RadioSessionSnapshot;
  createAudioStream: () => ReadableStream<Uint8Array>;
};

export class ReceiverConflict extends Error {}

class RadioSupervisor {
  private readonly sessions = new Map<string, ManagedSession>();

  private readonly store = new RadioSessionStore();

  private readonly events = new RadioEventBus();

  private readonly scheduler = new RadioScheduler();

  private readonly serial = new AsyncSerial();

  private readonly historyObservers = new Map<string, { finish: () => void; failure: (error: string) => void }>();

  private observeReceiver(session: ManagedSession, module: RadioSessionModule): void {
    let lastError: string | null = null;
    let seenStream = false;
    const observe = (snapshot: RadioSessionSnapshot, eventError?: string) => {
      const stream = "streamId" in snapshot ? hackrfService.peekActiveStream() : null;
      const stopping = snapshot.state === "stopped" || snapshot.state === "stopping";
      let active = !stopping && ("streamId" in snapshot
        ? !!stream && stream.id === snapshot.streamId && stream.phase !== "starting"
        : snapshot.state === "active");
      const available = !!stream && stream.id === ("streamId" in snapshot ? snapshot.streamId : null);
      const error = eventError ?? snapshot.lastError ?? (seenStream && !available && !stopping
        && snapshot.state !== "starting" && snapshot.state !== "tuning" && !active
        ? "Receiver stream unavailable" : null);
      seenStream = available || (seenStream && !stopping);
      if (error) active = false;
      lastError = error;
      trackReceiverActivity((history) => history.observe({ sessionId: session.id, module, active, error }));
    };
    const unsubscribe = this.events.subscribe(session.id, (event) => observe(event.snapshot, event.type === "session-error" ? event.message : undefined));
    // Existing snapshots aren't guaranteed during silence, recovery, or device loss.
    const timer = setInterval(() => observe(session.getSnapshot()), 1_000);
    timer.unref();
    this.historyObservers.set(session.id, {
      finish: () => {
        clearInterval(timer);
        unsubscribe();
        trackReceiverActivity((history) => history.finish(session.id));
      },
      failure: (error) => {
        if (lastError !== error) trackReceiverActivity((history) => history.observe({ sessionId: session.id, module, active: false, error }));
      },
    });
  }

  private finishReceiverObservation(id: string): void {
    this.historyObservers.get(id)?.finish();
    this.historyObservers.delete(id);
  }

  private createdCount = 0;

  private stoppedCount = 0;

  private failedCreateCount = 0;

  private failedStopCount = 0;

  private usbTest: { id: string; abort: AbortController } | null = null;

  readHardware(identify = false): HardwareStatus {
    const busy = this.sessions.size > 0 || this.store.list().length > 0;
    const status = hackrfService.getStatus(identify && !busy && "identify");
    if (status.usbLink && busy && status.usbLink.testAvailability === "available") {
      status.usbLink.testAvailability = "busy";
    }
    return status;
  }

  observeHardware(): HardwareStatus {
    const status = this.readHardware(true);
    trackReceiverActivity((history) => {
      history.observeDevice(status.state);
      if (status.usbLink) history.observeUsbLink(status.usbLink);
    });
    return status;
  }

  async runUsbTest(id: string, signal: AbortSignal): Promise<UsbThroughputResult> {
    // Reserve alongside session creation/teardown, but don't queue session
    // starts behind a running measurement: they must be rejected, not delayed.
    const run = await this.serial.run(async () => {
      if (signal.aborted) throw new UsbTestError("cancelled");
      if (this.sessions.size || this.store.list().length || hackrfDeviceService.getOwner()) throw new UsbTestError("busy");
      const simulator = isHackrfSimulatorEnabled();
      const fixture = simulator ? getSimulatedUsbFixture() : undefined;
      const before = !simulator || fixture ? readUsbLink(fixture) : null;
      const readiness = usbTestReadiness(before, simulator);
      if (readiness.refusal) throw new UsbTestError(readiness.refusal);
      const abort = new AbortController();
      hackrfDeviceService.claim("usb-test", "a USB throughput test");
      this.usbTest = { id, abort };
      const result = measureUsbThroughput(readiness.binary, simulator, AbortSignal.any([signal, abort.signal])).then((measurement) => {
        if (before) {
          const after = readUsbLink(fixture);
          if (before.identity !== after.identity || before.link.speedMbps !== after.link.speedMbps) throw new UsbTestError("failed");
        }
        return measurement;
      }).finally(() => {
        this.usbTest = null;
        hackrfDeviceService.release("usb-test");
      });
      return { result };
    });
    return run.result;
  }

  cancelUsbTest(id: string): boolean {
    if (!this.usbTest || this.usbTest.id !== id) return false;
    this.usbTest.abort.abort();
    return true;
  }

  createSession(request: CreateRadioSessionRequest, expectedId?: string): Promise<RadioSessionSnapshot> {
    return this.serial.run(() => {
      // Check inside the same queue as teardown: a stale dialog must never stop a new owner.
      const current = this.listSessions()[0];
      if (expectedId !== undefined
        ? (current?.id ?? "idle") !== expectedId
        : current && current.module !== request.module) {
        throw new ReceiverConflict("Receiver changed. Check the active session and try again.");
      }
      if (hackrfDeviceService.getOwner()?.id === "usb-test") {
        throw new ReceiverConflict("A USB throughput test is using the HackRF. Wait for it to finish or cancel it in Runtime diagnostics.");
      }
      return this.createSessionInternal(request);
    });
  }

  private async createSessionInternal(request: CreateRadioSessionRequest): Promise<RadioSessionSnapshot> {
    await this.stopAllSessionsInternal();
    const session =
      request.kind === "fm"
        ? new FmSession(request, this.store, this.events)
        : request.kind === "narrowband"
        ? new NarrowbandSession(request, this.store, this.events)
        : request.kind === "morse"
          ? new MorseSession(request, this.store, this.events)
          : request.kind === "ais"
            ? new AisSession(this.store, this.events)
            : request.kind === "adsb"
              ? new AdsbSession(this.store, this.events)
              : null;
    if (!session) {
      throw new Error("Unsupported radio session kind.");
    }

    if (!this.scheduler.acquire(session.id)) {
      throw new Error("HackRF is already reserved by another server-side radio session.");
    }

    this.sessions.set(session.id, session);
    this.observeReceiver(session, request.module);
    try {
      await session.start();
      this.createdCount += 1;
      return session.getSnapshot();
    } catch (error) {
      this.historyObservers.get(session.id)?.failure(error instanceof Error ? error.message : "Receiver start failed");
      this.finishReceiverObservation(session.id);
      this.sessions.delete(session.id);
      this.scheduler.release(session.id);
      this.store.delete(session.id);
      this.failedCreateCount += 1;
      throw error;
    }
  }

  private withLiveFmRds(snapshot: RadioSessionSnapshot): RadioSessionSnapshot {
    if (snapshot.kind !== "fm") return snapshot;
    const session = this.sessions.get(snapshot.id);
    return session ? session.getSnapshot() : { ...snapshot, rds: null };
  }

  listSessions(): RadioSessionSnapshot[] {
    return this.store.list().map((snapshot) => this.withLiveFmRds(snapshot));
  }

  getSession(sessionId: string): RadioSessionSnapshot | null {
    const snapshot = this.store.get(sessionId);
    return snapshot ? this.withLiveFmRds(snapshot) : null;
  }

  getManagedSession(sessionId: string): ManagedSession | null {
    return this.sessions.get(sessionId) ?? null;
  }

  findSessionByModule(module: RadioSessionModule): RadioSessionSnapshot | null {
    const snapshot = this.store.list().find((session) => session.module === module);
    return snapshot ? this.withLiveFmRds(snapshot) : null;
  }

  getManagedSessionByModule(module: RadioSessionModule): ManagedSession | null {
    const snapshot = this.findSessionByModule(module);
    return snapshot ? this.getManagedSession(snapshot.id) : null;
  }

  updateSession(sessionId: string, patch: UpdateRadioSessionRequest): Promise<RadioSessionSnapshot | null> {
    return this.serial.run(async () => {
      const session = this.sessions.get(sessionId);
      if (!session) {
        return null;
      }
      try {
        return await session.update(patch);
      } catch (error) {
        this.historyObservers.get(sessionId)?.failure(error instanceof Error ? error.message : "Receiver update failed");
        throw error;
      }
    });
  }

  subscribe(sessionId: string, listener: (event: RadioSessionEvent) => void): () => void {
    return this.events.subscribe(sessionId, listener);
  }

  stopSession(sessionId: string): Promise<boolean> {
    return this.serial.run(() => this.stopSessionInternal(sessionId));
  }

  private async stopSessionInternal(sessionId: string): Promise<boolean> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return false;
    }

    this.sessions.delete(sessionId);
    try {
      await session.stop();
      this.stoppedCount += 1;
    } catch (error) {
      this.failedStopCount += 1;
      this.historyObservers.get(sessionId)?.failure(error instanceof Error ? error.message : "Receiver stop failed");
      throw error;
    } finally {
      this.finishReceiverObservation(sessionId);
      this.scheduler.release(sessionId);
      this.store.delete(sessionId);
    }
    return true;
  }

  stopSessionByModule(module: RadioSessionModule): Promise<boolean> {
    return this.serial.run(async () => {
      const snapshot = this.findSessionByModule(module);
      if (!snapshot) {
        return false;
      }
      return this.stopSessionInternal(snapshot.id);
    });
  }

  stopAllSessions(): Promise<void> {
    return this.serial.run(() => this.stopAllSessionsInternal());
  }

  private async stopAllSessionsInternal(): Promise<void> {
    const sessionIds = [...this.sessions.keys()];
    for (const sessionId of sessionIds) {
      await this.stopSessionInternal(sessionId);
    }
  }

  getDebugSnapshot(): {
    sessions: RadioSessionSnapshot[];
    scheduler: ReturnType<RadioScheduler["getDebugState"]>;
    recentSessionEvents: ReturnType<RadioEventBus["listRecent"]>;
    listeners: ReturnType<RadioEventBus["getListenerCounts"]>;
    stats: {
      createdCount: number;
      stoppedCount: number;
      failedCreateCount: number;
      failedStopCount: number;
      liveSessionCount: number;
    };
  } {
    return {
      sessions: this.listSessions(),
      scheduler: this.scheduler.getDebugState(),
      recentSessionEvents: this.events.listRecent(),
      // Each live session also has a private history observer. Only expose
      // subscriptions to current sessions, not that observer or closed streams.
      listeners: this.events.getListenerCounts()
        .filter(({ sessionId }) => this.sessions.has(sessionId))
        .map(({ sessionId, listeners }) => ({ sessionId,
          listeners: Math.max(0, listeners - Number(this.historyObservers.has(sessionId))),
        })).filter(({ listeners }) => listeners > 0),
      stats: {
        createdCount: this.createdCount,
        stoppedCount: this.stoppedCount,
        failedCreateCount: this.failedCreateCount,
        failedStopCount: this.failedStopCount,
        liveSessionCount: this.sessions.size,
      },
    };
  }
}

declare global {
  var __hackrfWebUiRadioSupervisor: RadioSupervisor | undefined;
}

export const radioSupervisor = globalThis.__hackrfWebUiRadioSupervisor ??= new RadioSupervisor();
