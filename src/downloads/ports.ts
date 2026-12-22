import type { HistoryEntry, HistoryEntryInput } from "../shared/history-types.ts";
import type { PrivateWriteOptions } from "../shared/persistence-context.ts";
import type { DownloadPipelineState, SourceSidecarRequest } from "./download-types.ts";

export type DownloadPorts = {
  runtime: {
    ready?: Promise<unknown> | undefined;
    debug: boolean;
    lastDownloadState?: DownloadPipelineState | null | undefined;
  };
  history: {
    add(entry: HistoryEntryInput, options?: PrivateWriteOptions): string | null;
    patchStrict(id: string | null | undefined, fields: Partial<HistoryEntry>): Promise<unknown>;
    patch(
      id: string | null | undefined,
      fields: Partial<HistoryEntry> | ((entry: HistoryEntry) => Partial<HistoryEntry>),
    ): Promise<unknown>;
    setDownloadId(
      id: string | null | undefined,
      downloadId: number,
      startTime?: string,
    ): Promise<unknown>;
    setStatus(
      id: string | null | undefined,
      status: string,
      downloadId?: number,
      fileSize?: number,
    ): Promise<unknown>;
    setStatusStrict(
      id: string | null | undefined,
      status: string,
      downloadId?: number,
      fileSize?: number,
    ): Promise<unknown>;
    // Undo resolves a lost session record back to its entry by downloadId;
    // the normal path supplies its exact id and reads one entry shard.
    entries(onlyId?: string): Promise<HistoryEntry[]>;
    // Whether a completed entry still records this exact address. Answered
    // from History's own in-memory index, never by fetching anything.
    hasCompletedUrl(url: string): Promise<boolean>;
    // Guarded late anchor: applies only while the entry still points at this
    // download and has no startTime, so it can never repoint an entry a
    // retry has since rebound.
    anchorStartTime(
      id: string | null | undefined,
      downloadId: number,
      startTime: string,
    ): Promise<unknown>;
  };
  log: {
    add(message: string, data?: unknown, options?: { privateContext?: boolean }): unknown;
  };
  retry(downloadId: number): Promise<boolean>;
  sourceSidecar(
    request: SourceSidecarRequest,
    intendedFilename: string,
    currentFilename?: string,
  ): Promise<void>;
  updateBrowserLastUsed?(path: string): Promise<boolean>;
};

export type DownloadPortRegistry = {
  ports: DownloadPorts;
  configure(ports: DownloadPorts): void;
};

export const createDownloadPortRegistry = (): DownloadPortRegistry => {
  let installed: DownloadPorts | undefined;
  const requirePort = <K extends keyof DownloadPorts>(name: K): DownloadPorts[K] => {
    const port = installed?.[name];
    if (!port) throw new Error(`Download port has not been configured: ${name}`);
    return port;
  };

  // Feature modules retain these forwarding objects when the module graph is
  // evaluated, before the background composition root installs host services.
  const ports: DownloadPorts = {
    runtime: {
      get ready() {
        return requirePort("runtime").ready;
      },
      get debug() {
        return requirePort("runtime").debug;
      },
      get lastDownloadState() {
        return requirePort("runtime").lastDownloadState;
      },
      set lastDownloadState(value) {
        requirePort("runtime").lastDownloadState = value;
      },
    },
    history: {
      add: (...args) => requirePort("history").add(...args),
      patch: (...args) => requirePort("history").patch(...args),
      patchStrict: (...args) => requirePort("history").patchStrict(...args),
      setDownloadId: (...args) => requirePort("history").setDownloadId(...args),
      setStatus: (...args) => requirePort("history").setStatus(...args),
      setStatusStrict: (...args) => requirePort("history").setStatusStrict(...args),
      entries: (...args) => requirePort("history").entries(...args),
      hasCompletedUrl: (...args) => requirePort("history").hasCompletedUrl(...args),
      anchorStartTime: (...args) => requirePort("history").anchorStartTime(...args),
    },
    log: { add: (...args) => requirePort("log").add(...args) },
    retry: (...args) => requirePort("retry")(...args),
    sourceSidecar: (...args) => requirePort("sourceSidecar")(...args),
    updateBrowserLastUsed: (...args) => {
      const update = installed?.updateBrowserLastUsed;
      if (!update) throw new Error("Download port has not been configured: updateBrowserLastUsed");
      return update(...args);
    },
  };

  return {
    ports,
    configure(configured) {
      installed = configured;
    },
  };
};

const registry = createDownloadPortRegistry();
export const downloadPorts = registry.ports;
export const configureDownloadPorts = registry.configure;
