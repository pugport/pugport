import type { InstallableToolId } from './tool-installations.ts';

export const runtimeIds = ['onnxruntime', 'sherpa-onnx', 'opencv'] as const;
export type RuntimeId = (typeof runtimeIds)[number];

export type RuntimeState = {
  id: RuntimeId;
  name: string;
  /** Loadable now: inside the app (development, offline packages) or downloaded and verified. */
  ready: boolean;
  source?: 'bundled' | 'downloaded';
  /** PugPort publishes this runtime for this computer's platform; false means the feature cannot run here. */
  available: boolean;
  /** About how much the first use downloads. */
  downloadBytes?: number;
  phase: 'idle' | 'downloading' | 'verifying' | 'installing' | 'failed';
  receivedBytes?: number;
  totalBytes?: number;
  error?: string;
  updatedAt?: string;
};

/** The runtimes each installable component needs at run time. */
export const toolRuntimes: Record<InstallableToolId, RuntimeId[]> = {
  voice: ['sherpa-onnx'],
  'image-search': ['onnxruntime', 'opencv'],
  'memory-search': ['onnxruntime'],
  markitdown: [],
};

/** 12.4 MB: one decimal, decimal megabytes like the rest of the interface's download sizes. */
export const megabytes = (bytes: number) => `${(bytes / 1_000_000).toFixed(1)} MB`;
