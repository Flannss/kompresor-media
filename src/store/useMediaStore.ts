import { create } from 'zustand';
import type {
  ColorGradeState,
  EnhancementSuiteState,
  ImageEditState,
  ImageProcessResult,
  ImageRotation,
  MediaMetadata,
  NormalizedCropRect,
  PhotoFilterId,
  ValidationResult,
  VideoEditState,
  VideoExecutionBackend,
  VideoProcessProgress,
  VideoProcessResult,
} from '../engines/contracts';
import {
  generateBaseThumbnail,
  probeAvifEncodeSupport,
  probeWebpEncodeSupport,
  processImage,
} from '../engines/image/imageEngineClient';
import { VideoCancelledError } from '../engines/video/videoErrors';
import { formatFriendlyMediaError, isCancellationError } from '../shared/utils/friendlyError';
import { shouldUseFfmpegBackend } from '../engines/video/videoFilterGraph';
import { resolveCustomVideoParams } from '../engines/video/videoPresets';
import { validateMediaFile } from '../features/upload/fileValidator';
import { readMediaMetadata } from '../features/upload/metadataReader';
import { getMediaPreset, type MediaPresetId } from '../presets/mediaPresets';
import {
  getAdaptiveQueueLimits,
  getDeviceProfile,
  type AdaptiveQueueLimits,
  type DeviceProfile,
} from '../shared/utils/deviceCapability';

export type MediaLoadStatus = 'idle' | 'analyzing' | 'ready' | 'error';
export type ImageProcessStatus = 'idle' | 'processing' | 'ready' | 'error';
export type VideoProcessStatus = 'idle' | 'processing' | 'ready' | 'cancelled' | 'error';

export interface QueueItem {
  id: string;
  file: File;
  validation: Extract<ValidationResult, { valid: true }>;
  metadata: MediaMetadata;
  objectUrl: string;
  status: 'ready' | 'processing' | 'done' | 'cancelled' | 'error';
  progress: number;
  selectedPresetId: MediaPresetId;
  imageEdit: ImageEditState;
  photoHistory: ImageEditState[];
  photoHistoryIndex: number;
  imageResult: ImageProcessResult | null;
  needsFullResExport: boolean;
  videoEdit: VideoEditState;
  videoProgress: VideoProcessProgress | null;
  videoResult: VideoProcessResult | null;
  outputUrl: string | null;
  errorMessage: string | null;
  baseThumbnailUrl: string | null;
  processSeq: number;
  editGeneration?: number;
  renderedFullResGeneration?: number | null;
  videoNeedsReprocess?: boolean;
}

const MAX_HISTORY_ENTRIES = 30;

let nextQueueCounter = 1;
const previewTimers = new Map<string, ReturnType<typeof setTimeout>>();
const videoAbortControllers = new Map<string, AbortController>();
const activeThumbnailRequests = new Set<string>();

function makeItemId(): string {
  return `q-${Date.now()}-${nextQueueCounter++}`;
}

function revokeIfPresent(url: string | null | undefined): number {
  if (url) {
    setTimeout(() => {
      URL.revokeObjectURL(url);
    }, 250);
    return 1;
  }
  return 0;
}

function clearItemTimers(itemId: string): void {
  const timer = previewTimers.get(itemId);
  if (timer) {
    clearTimeout(timer);
    previewTimers.delete(itemId);
  }
}

export function cloneEnhanceSuite(suite: EnhancementSuiteState): EnhancementSuiteState {
  return {
    noise: { ...suite.noise },
    sharpen: { ...suite.sharpen },
    colorContrast: { ...suite.colorContrast },
    upscale1080: { ...suite.upscale1080 },
  };
}

export function cloneColorGrade(grade: ColorGradeState): ColorGradeState {
  return {
    ...grade,
    tone: { ...grade.tone },
  };
}

export function cloneImageEdit(edit: ImageEditState): ImageEditState {
  return {
    ...edit,
    proTools: [...(edit.proTools ?? [])],
    adjustments: { ...edit.adjustments },
    enhanceSuite: cloneEnhanceSuite(edit.enhanceSuite),
    colorGrade: cloneColorGrade(edit.colorGrade),
    crop: edit.crop ? { ...edit.crop } : null,
  };
}

export function cloneVideoEdit(edit: VideoEditState): VideoEditState {
  return {
    ...edit,
    enhanceSuite: cloneEnhanceSuite(edit.enhanceSuite),
    colorGrade: cloneColorGrade(edit.colorGrade),
    stabilize: { ...edit.stabilize },
    audio: { ...edit.audio },
    subtitle: {
      ...edit.subtitle,
      cues: edit.subtitle.cues.map((c) => ({ ...c })),
    },
  };
}

function areImageEditsEqual(a: ImageEditState, b: ImageEditState): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function pushSnapshot(
  history: ImageEditState[],
  index: number,
  nextEdit: ImageEditState
): { history: ImageEditState[]; index: number } {
  const current = history[index];
  if (current && areImageEditsEqual(current, nextEdit)) {
    return { history, index };
  }
  const truncated = history.slice(0, index + 1);
  truncated.push(cloneImageEdit(nextEdit));
  const bounded =
    truncated.length > MAX_HISTORY_ENTRIES
      ? truncated.slice(truncated.length - MAX_HISTORY_ENTRIES)
      : truncated;
  return {
    history: bounded,
    index: bounded.length - 1,
  };
}

const DEFAULT_PRESET = getMediaPreset('whatsapp-hd');

function shouldUsePreviewMode(edit: ImageEditState, profile: DeviceProfile): boolean {
  if (profile.performanceTier === 'low-memory-mobile') {
    return true;
  }
  return (
    edit.targetResolution === '2k' ||
    edit.targetResolution === '3k' ||
    edit.targetResolution === '4k' ||
    edit.targetResolution === '8k'
  );
}

export interface MediaStoreState {
  // Adaptive queue & environment state
  items: QueueItem[];
  activeItemId: string | null;
  deviceProfile: DeviceProfile;
  queueLimits: AdaptiveQueueLimits;
  queueLimitNotice: string | null;
  avifSupported: boolean;
  webpSupported: boolean;
  batchRunning: boolean;
  batchCompleted: number;
  batchTotal: number;
  batchStatusLabel: string | null;
  revokedUrlCount: number;
  activeLoadToken: number;

  // Active item mirrored selectors (ergonomic + backward compatible)
  status: MediaLoadStatus;
  file: File | null;
  validation: ValidationResult | null;
  metadata: MediaMetadata | null;
  objectUrl: string | null;
  errorMessage: string | null;
  selectedPresetId: MediaPresetId;

  imageEdit: ImageEditState;
  photoHistory: ImageEditState[];
  photoHistoryIndex: number;
  imageProcessStatus: ImageProcessStatus;
  imageProcessResult: ImageProcessResult | null;
  processedImageUrl: string | null;
  imageProcessError: string | null;
  baseThumbnailUrl: string | null;

  videoEdit: VideoEditState;
  videoProcessStatus: VideoProcessStatus;
  videoProgress: VideoProcessProgress | null;
  videoProcessResult: VideoProcessResult | null;
  processedVideoUrl: string | null;
  videoProcessError: string | null;
  videoNeedsReprocess: boolean;

  initCapabilities: () => Promise<void>;
  addMediaFiles: (files: File[], options?: { replace?: boolean }) => Promise<void>;
  loadMediaFile: (file: File) => Promise<void>;
  selectQueueItem: (itemId: string) => void;
  removeQueueItem: (itemId: string) => void;
  clearLimitNotice: () => void;

  setPreset: (presetId: MediaPresetId) => void;
  applySettingsToAll: () => void;
  updateImageEdit: (
    patch: Partial<Omit<ImageEditState, 'presetId'>>,
    options?: { commitHistory?: boolean; preservePreset?: boolean }
  ) => void;
  commitCurrentPhotoSnapshot: () => void;
  rotatePhoto90: () => void;
  toggleFlipH: () => void;
  toggleFlipV: () => void;
  applyCrop: (crop: NormalizedCropRect | null) => void;
  selectPhotoFilter: (filterId: PhotoFilterId) => void;
  selectColorGrade: (gradeId: ColorGradeState['gradeId']) => void;
  requestBaseThumbnail: (itemId?: string) => Promise<void>;
  setBaseThumbnail: (itemId: string, url: string) => void;
  ensureFullResPhotoExport: (itemId?: string) => Promise<{
    result: ImageProcessResult;
    url: string;
  } | null>;
  ensureAllPhotosFullRes: () => Promise<QueueItem[]>;
  undoPhotoEdit: () => void;
  redoPhotoEdit: () => void;
  resetPhotoEdits: () => void;

  updateVideoEdit: (patch: Partial<VideoEditState>) => void;
  startVideoProcessing: (preferredBackend?: VideoExecutionBackend | 'auto') => Promise<void>;
  processAllQueue: (preferredBackend?: VideoExecutionBackend | 'auto') => Promise<void>;
  cancelVideoProcessing: () => void;
  clearMedia: () => void;
}

function deriveMirroredActiveState(
  items: QueueItem[],
  activeItemId: string | null,
  fallbackStatus: MediaLoadStatus,
  fallbackPresetId: MediaPresetId,
  fallbackImageEdit: ImageEditState,
  fallbackHistory: ImageEditState[],
  fallbackHistoryIndex: number,
  fallbackVideoEdit: VideoEditState,
  fallbackError: string | null
): Partial<MediaStoreState> {
  const active = items.find((i) => i.id === activeItemId) ?? items[0] ?? null;
  if (!active) {
    return {
      activeItemId: null,
      status: fallbackStatus === 'analyzing' || fallbackStatus === 'error' ? fallbackStatus : 'idle',
      file: null,
      validation: null,
      metadata: null,
      objectUrl: null,
      errorMessage: fallbackStatus === 'error' ? fallbackError : null,
      selectedPresetId: fallbackPresetId,
      imageEdit: fallbackImageEdit,
      photoHistory: fallbackHistory,
      photoHistoryIndex: fallbackHistoryIndex,
      imageProcessStatus: 'idle',
      imageProcessResult: null,
      processedImageUrl: null,
      imageProcessError: null,
      baseThumbnailUrl: null,
      videoEdit: fallbackVideoEdit,
      videoProcessStatus: 'idle',
      videoProgress: null,
      videoProcessResult: null,
      processedVideoUrl: null,
      videoProcessError: null,
      videoNeedsReprocess: false,
    };
  }

  const isImg = active.metadata.kind === 'image';
  return {
    activeItemId: active.id,
    status: 'ready',
    file: active.file,
    validation: active.validation,
    metadata: active.metadata,
    objectUrl: active.objectUrl,
    errorMessage: active.errorMessage,
    selectedPresetId: active.selectedPresetId,
    imageEdit: active.imageEdit,
    photoHistory: active.photoHistory,
    photoHistoryIndex: active.photoHistoryIndex,
    imageProcessStatus: isImg
      ? active.status === 'processing'
        ? 'processing'
        : active.status === 'error'
          ? 'error'
          : active.imageResult
            ? 'ready'
            : 'idle'
      : 'idle',
    imageProcessResult: active.imageResult,
    processedImageUrl: isImg ? active.outputUrl : null,
    imageProcessError: isImg ? active.errorMessage : null,
    baseThumbnailUrl: active.baseThumbnailUrl,
    videoEdit: active.videoEdit,
    videoProcessStatus: !isImg
      ? active.status === 'processing'
        ? 'processing'
        : active.status === 'cancelled'
          ? 'cancelled'
          : active.status === 'error'
            ? 'error'
            : active.videoResult
              ? 'ready'
              : 'idle'
      : 'idle',
    videoProgress: active.videoProgress,
    videoProcessResult: active.videoResult,
    processedVideoUrl: !isImg ? active.outputUrl : null,
    videoProcessError: !isImg ? active.errorMessage : null,
    videoNeedsReprocess: !isImg ? Boolean(active.videoNeedsReprocess) : false,
  };
}

function updateItemInStore(
  get: () => MediaStoreState,
  set: (
    partial: Partial<MediaStoreState> | ((s: MediaStoreState) => Partial<MediaStoreState>)
  ) => void,
  itemId: string,
  updater: (item: QueueItem) => QueueItem
): void {
  set((state) => {
    const items = state.items.map((item) => (item.id === itemId ? updater(item) : item));
    return {
      items,
      ...deriveMirroredActiveState(
        items,
        state.activeItemId,
        state.status,
        state.selectedPresetId,
        state.imageEdit,
        state.photoHistory,
        state.photoHistoryIndex,
        state.videoEdit,
        state.errorMessage
      ),
    };
  });
  void get;
}

async function processPhotoItem(
  itemId: string,
  get: () => MediaStoreState,
  set: (
    partial: Partial<MediaStoreState> | ((s: MediaStoreState) => Partial<MediaStoreState>)
  ) => void,
  previewOnly = false
): Promise<void> {
  if (!previewOnly) {
    clearItemTimers(itemId);
  }
  const targetItem = get().items.find((i) => i.id === itemId);
  if (!targetItem || targetItem.metadata.kind !== 'image') {
    return;
  }

  const nextSeq = targetItem.processSeq + 1;
  const startEditGen = targetItem.editGeneration ?? 0;
  updateItemInStore(get, set, itemId, (item) => ({
    ...item,
    status: 'processing',
    progress: 30,
    processSeq: nextSeq,
    errorMessage: null,
  }));

  try {
    const latest = get().items.find((i) => i.id === itemId);
    if (!latest || latest.metadata.kind !== 'image') return;

    const profile = get().deviceProfile;
    const previewCapPx = previewOnly ? profile.photoInteractivePreviewEdge : undefined;
    const result = await processImage({
      requestId: `img-${itemId}-${nextSeq}`,
      file: latest.file,
      sourceMetadata: latest.metadata,
      edit: cloneImageEdit(latest.imageEdit),
      ...(previewCapPx ? { previewMaxEdgePx: previewCapPx } : {}),
      maxCanvasPixels: profile.maxPhotoCanvasPixels,
      allow8K: profile.allow8KPhotoExport,
      isMobileThermalGuard: profile.performanceTier !== 'desktop',
    });

    const currentAfter = get().items.find((i) => i.id === itemId);
    if (!currentAfter || currentAfter.processSeq !== nextSeq) {
      return;
    }

    const revokedDelta = revokeIfPresent(currentAfter.outputUrl);
    const nextUrl = URL.createObjectURL(result.outputBlob);

    set((state) => {
      const items = state.items.map((it) =>
        it.id === itemId
          ? {
            ...it,
            status: 'done' as const,
            progress: 100,
            imageResult: result,
            outputUrl: nextUrl,
            errorMessage: null,
            needsFullResExport: previewOnly,
            renderedFullResGeneration: previewOnly ? it.renderedFullResGeneration ?? null : startEditGen,
          }
          : it
      );
      return {
        items,
        revokedUrlCount: state.revokedUrlCount + revokedDelta,
        ...deriveMirroredActiveState(
          items,
          state.activeItemId,
          state.status,
          state.selectedPresetId,
          state.imageEdit,
          state.photoHistory,
          state.photoHistoryIndex,
          state.videoEdit,
          state.errorMessage
        ),
      };
    });
  } catch (err) {
    const currentAfter = get().items.find((i) => i.id === itemId);
    if (!currentAfter || currentAfter.processSeq !== nextSeq) {
      return;
    }
    const message = formatFriendlyMediaError(err, 'photo');
    updateItemInStore(get, set, itemId, (item) => ({
      ...item,
      status: 'error',
      progress: 0,
      errorMessage: message,
    }));
  }
}

async function processVideoItem(
  itemId: string,
  preferredBackend: VideoExecutionBackend | 'auto',
  get: () => MediaStoreState,
  set: (
    partial: Partial<MediaStoreState> | ((s: MediaStoreState) => Partial<MediaStoreState>)
  ) => void
): Promise<void> {
  const item = get().items.find((i) => i.id === itemId);
  if (!item || item.metadata.kind !== 'video') {
    return;
  }

  videoAbortControllers.get(itemId)?.abort();
  const controller = new AbortController();
  videoAbortControllers.set(itemId, controller);

  const prevUrl = item.outputUrl;
  const revokedDelta = revokeIfPresent(prevUrl);
  const seq = item.processSeq + 1;
  const initialBackend: VideoExecutionBackend =
    preferredBackend === 'ffmpeg-wasm-st'
      ? 'ffmpeg-wasm-st'
      : preferredBackend === 'webcodecs-mediabunny'
        ? 'webcodecs-mediabunny'
        : shouldUseFfmpegBackend(item.videoEdit)
          ? 'ffmpeg-wasm-st'
          : 'webcodecs-mediabunny';

  set((state) => {
    const items = state.items.map((it) =>
      it.id === itemId
        ? {
          ...it,
          status: 'processing' as const,
          progress: 2,
          videoProgress: {
            requestId: `vid-${itemId}-${seq}`,
            backend: initialBackend,
            stage: 'probing' as const,
            ratio: 0.02,
            elapsedMs: 0,
            detail:
              initialBackend === 'webcodecs-mediabunny'
                ? 'Menyiapkan akselerasi hardware GPU…'
                : 'Menyiapkan pemrosesan video…',
          },
          videoResult: null,
          outputUrl: null,
          errorMessage: null,
          processSeq: seq,
        }
        : it
    );
    return {
      items,
      revokedUrlCount: state.revokedUrlCount + revokedDelta,
      ...deriveMirroredActiveState(
        items,
        state.activeItemId,
        state.status,
        state.selectedPresetId,
        state.imageEdit,
        state.photoHistory,
        state.photoHistoryIndex,
        state.videoEdit,
        state.errorMessage
      ),
    };
  });

  const tStart = performance.now();
  const heartbeatId = setInterval(() => {
    if (controller.signal.aborted) return;
    const elapsedMs = performance.now() - tStart;
    set((state) => {
      const target = state.items.find((it) => it.id === itemId && it.processSeq === seq);
      if (!target || target.status !== 'processing' || !target.videoProgress) {
        return {};
      }
      const nextProgress = { ...target.videoProgress, elapsedMs };
      const items = state.items.map((it) =>
        it.id === itemId && it.processSeq === seq ? { ...it, videoProgress: nextProgress } : it
      );
      return {
        items,
        ...(state.activeItemId === itemId ? { videoProgress: nextProgress } : {}),
      };
    });
  }, 450);

  try {
    const { processVideo } = await import('../engines/video/videoEngineOrchestrator');
    const latest = get().items.find((i) => i.id === itemId);
    if (!latest || latest.metadata.kind !== 'video' || controller.signal.aborted) {
      throw new VideoCancelledError();
    }

    const result = await processVideo(
      {
        requestId: `vid-${itemId}-${seq}`,
        file: latest.file,
        sourceMetadata: latest.metadata,
        edit: cloneVideoEdit(latest.videoEdit),
        preferredBackend,
      },
      (progress) => {
        if (controller.signal.aborted) return;
        const pct = Math.min(99, Math.max(1, Math.round(progress.ratio * 100)));
        set((state) => {
          const items = state.items.map((it) =>
            it.id === itemId && it.processSeq === seq
              ? { ...it, progress: pct, videoProgress: progress }
              : it
          );
          return {
            items,
            ...(state.activeItemId === itemId ? { videoProgress: progress } : {}),
          };
        });
      },
      controller.signal
    );

    if (controller.signal.aborted) {
      return;
    }

    const stillExists = get().items.find((i) => i.id === itemId && i.processSeq === seq);
    if (!stillExists) {
      return;
    }

    const nextUrl = URL.createObjectURL(result.outputBlob);
    updateItemInStore(get, set, itemId, (it) => ({
      ...it,
      status: 'done',
      progress: 100,
      videoResult: result,
      videoNeedsReprocess: false,
      outputUrl: nextUrl,
      errorMessage: null,
    }));
  } catch (err) {
    const curAfterErr = get().items.find((i) => i.id === itemId);
    if (!curAfterErr || curAfterErr.processSeq !== seq) {
      return;
    }
    if (isCancellationError(err) || controller.signal.aborted) {
      updateItemInStore(get, set, itemId, (it) => ({
        ...it,
        status: 'cancelled',
        progress: 0,
        videoProgress: null,
        errorMessage: null,
      }));
      return;
    }
    const message = formatFriendlyMediaError(err, 'video');
    updateItemInStore(get, set, itemId, (it) => ({
      ...it,
      status: 'error',
      progress: 0,
      videoProgress: null,
      errorMessage: message,
    }));
  } finally {
    clearInterval(heartbeatId);
    if (videoAbortControllers.get(itemId) === controller) {
      videoAbortControllers.delete(itemId);
    }
  }
}

function revokeAllItemsUrls(items: QueueItem[]): number {
  let count = 0;
  for (const item of items) {
    clearItemTimers(item.id);
    activeThumbnailRequests.delete(item.id);
    videoAbortControllers.get(item.id)?.abort();
    videoAbortControllers.delete(item.id);
    count += revokeIfPresent(item.objectUrl);
    count += revokeIfPresent(item.outputUrl);
    count += revokeIfPresent(item.baseThumbnailUrl);
  }
  return count;
}

export const useMediaStore = create<MediaStoreState>((set, get) => ({
  items: [],
  activeItemId: null,
  deviceProfile: getDeviceProfile(),
  queueLimits: getAdaptiveQueueLimits(),
  queueLimitNotice: null,
  avifSupported: false,
  webpSupported: true,
  batchRunning: false,
  batchCompleted: 0,
  batchTotal: 0,
  batchStatusLabel: null,
  revokedUrlCount: 0,
  activeLoadToken: 0,

  status: 'idle',
  file: null,
  validation: null,
  metadata: null,
  objectUrl: null,
  errorMessage: null,
  selectedPresetId: DEFAULT_PRESET.id,

  imageEdit: cloneImageEdit(DEFAULT_PRESET.image),
  photoHistory: [cloneImageEdit(DEFAULT_PRESET.image)],
  photoHistoryIndex: 0,
  imageProcessStatus: 'idle',
  imageProcessResult: null,
  processedImageUrl: null,
  imageProcessError: null,
  baseThumbnailUrl: null,

  videoEdit: cloneVideoEdit(DEFAULT_PRESET.video),
  videoProcessStatus: 'idle',
  videoProgress: null,
  videoProcessResult: null,
  processedVideoUrl: null,
  videoProcessError: null,
  videoNeedsReprocess: false,

  initCapabilities: async () => {
    const profile = getDeviceProfile();
    const limits = getAdaptiveQueueLimits();
    if (typeof document !== 'undefined') {
      document.documentElement.dataset.glassLite = profile.useGlassLite ? 'true' : 'false';
    }
    const [avifSupported, webpSupported] = await Promise.all([
      probeAvifEncodeSupport(),
      probeWebpEncodeSupport(),
    ]);
    set({ deviceProfile: profile, queueLimits: limits, avifSupported, webpSupported });
  },

  clearLimitNotice: () => {
    set({ queueLimitNotice: null });
  },

  addMediaFiles: async (rawFiles, options = {}) => {
    if (!rawFiles || rawFiles.length === 0) {
      return;
    }

    const replace = options.replace ?? get().items.length === 0;
    const limits = getAdaptiveQueueLimits();
    const token = get().activeLoadToken + 1;

    if (replace) {
      const revoked = revokeAllItemsUrls(get().items);
      set((state) => ({
        items: [],
        activeItemId: null,
        status: 'analyzing',
        errorMessage: null,
        queueLimitNotice: null,
        queueLimits: limits,
        revokedUrlCount: state.revokedUrlCount + revoked,
        activeLoadToken: token,
        file: null,
        validation: null,
        metadata: null,
        objectUrl: null,
        processedImageUrl: null,
        processedVideoUrl: null,
        imageProcessResult: null,
        videoProcessResult: null,
        imageProcessStatus: 'idle',
        videoProcessStatus: 'idle',
        baseThumbnailUrl: null,
      }));
    } else {
      set({ queueLimits: limits, queueLimitNotice: null, activeLoadToken: token });
    }

    const existingItems = replace ? [] : get().items;
    let photoCount = existingItems.filter((i) => i.metadata.kind === 'image').length;
    let videoCount = existingItems.filter((i) => i.metadata.kind === 'video').length;
    let totalCount = existingItems.length;

    const addedItems: QueueItem[] = [];
    let skippedByLimit = 0;
    let firstErrorReason: string | null = null;

    for (const file of rawFiles) {
      const validation = await validateMediaFile(file);
      if (get().activeLoadToken !== token) {
        revokeAllItemsUrls(addedItems);
        return;
      }
      if (!validation.valid) {
        if (!firstErrorReason) {
          firstErrorReason = validation.reason;
        }
        continue;
      }

      if (totalCount >= limits.maxTotal) {
        skippedByLimit += 1;
        continue;
      }

      if (validation.kind === 'image') {
        if (photoCount >= limits.maxPhotos) {
          skippedByLimit += 1;
          continue;
        }
      } else if (videoCount >= limits.maxVideos) {
        skippedByLimit += 1;
        continue;
      }

      try {
        const metadata = await readMediaMetadata(file, validation);
        if (get().activeLoadToken !== token) {
          revokeAllItemsUrls(addedItems);
          return;
        }

        const itemId = makeItemId();
        const objectUrl = URL.createObjectURL(file);
        const presetId = get().selectedPresetId;
        const presetSpec = getMediaPreset(presetId);

        const initialImg = cloneImageEdit(presetSpec.image);
        const initialVid = cloneVideoEdit(presetSpec.video);
        initialVid.trimStartSec = 0;
        initialVid.trimEndSec = metadata.kind === 'video' ? metadata.durationSec : null;

        addedItems.push({
          id: itemId,
          file,
          validation,
          metadata,
          objectUrl,
          status: 'ready',
          progress: 0,
          selectedPresetId: presetId,
          imageEdit: initialImg,
          photoHistory: [cloneImageEdit(initialImg)],
          photoHistoryIndex: 0,
          imageResult: null,
          needsFullResExport: false,
          videoEdit: initialVid,
          videoProgress: null,
          videoResult: null,
          outputUrl: null,
          errorMessage: null,
          baseThumbnailUrl: null,
          processSeq: 0,
          editGeneration: 0,
          renderedFullResGeneration: null,
          videoNeedsReprocess: false,
        });

        totalCount += 1;
        if (metadata.kind === 'image') {
          photoCount += 1;
        } else {
          videoCount += 1;
        }
      } catch (err) {
        const msg =
          err instanceof Error
            ? err.message
            : `File "${file.name}" tidak dapat dibaca.`;
        if (!firstErrorReason) {
          firstErrorReason = msg;
        }
      }
    }

    if (get().activeLoadToken !== token) {
      revokeAllItemsUrls(addedItems);
      return;
    }

    const nextItems = [...(replace ? [] : get().items), ...addedItems];
    if (nextItems.length === 0) {
      set({
        items: [],
        activeItemId: null,
        status: 'error',
        file: null,
        validation: null,
        metadata: null,
        objectUrl: null,
        errorMessage:
          firstErrorReason ??
          'Tidak ada file foto atau video yang valid untuk dibuka.',
      });
      return;
    }

    const noticeParts: string[] = [];
    if (skippedByLimit > 0) {
      noticeParts.push(
        `Maksimal ${limits.maxTotal} file (${limits.maxPhotos} foto / ${limits.maxVideos} video) dipilih sesuai kapasitas ${limits.label.toLowerCase()} Anda. ${skippedByLimit} file selebihnya tidak ditambahkan.`
      );
    }
    if (firstErrorReason) {
      noticeParts.push(firstErrorReason);
    }
    const notice = noticeParts.length > 0 ? noticeParts.join(' ') : null;

    const nextActiveId =
      addedItems.length > 0
        ? addedItems[0].id
        : get().activeItemId ?? nextItems[0].id;

    set((state) => ({
      items: nextItems,
      activeItemId: nextActiveId,
      queueLimitNotice: notice,
      status: 'ready',
      errorMessage: null,
      ...deriveMirroredActiveState(
        nextItems,
        nextActiveId,
        'ready',
        state.selectedPresetId,
        state.imageEdit,
        state.photoHistory,
        state.photoHistoryIndex,
        state.videoEdit,
        null
      ),
    }));

    // Auto-optimize newly imported photos & generate lightweight <=160px queue thumbnails
    const profile = get().deviceProfile;
    const imageAdded = addedItems.filter((it) => it.metadata.kind === 'image');
    for (const imgItem of imageAdded) {
      const preferPreviewMode = shouldUsePreviewMode(imgItem.imageEdit, profile);
      void processPhotoItem(imgItem.id, get, set, preferPreviewMode);
      void get().requestBaseThumbnail(imgItem.id);
    }
  },

  loadMediaFile: async (file: File) => {
    await get().addMediaFiles([file], { replace: true });
  },

  selectQueueItem: (itemId: string) => {
    const target = get().items.find((i) => i.id === itemId);
    if (!target) {
      return;
    }

    set((state) => ({
      activeItemId: itemId,
      ...deriveMirroredActiveState(
        state.items,
        itemId,
        state.status,
        state.selectedPresetId,
        state.imageEdit,
        state.photoHistory,
        state.photoHistoryIndex,
        state.videoEdit,
        state.errorMessage
      ),
    }));
  },

  removeQueueItem: (itemId: string) => {
    const target = get().items.find((i) => i.id === itemId);
    if (!target) {
      return;
    }

    const revoked = revokeAllItemsUrls([target]);
    const remaining = get().items.filter((i) => i.id !== itemId);
    const nextActiveId =
      get().activeItemId === itemId ? (remaining[0]?.id ?? null) : get().activeItemId;

    if (remaining.length === 0) {
      set((state) => ({
        items: [],
        activeItemId: null,
        revokedUrlCount: state.revokedUrlCount + revoked,
        status: 'idle',
        queueLimitNotice: null,
        ...deriveMirroredActiveState(
          [],
          null,
          'idle',
          DEFAULT_PRESET.id,
          cloneImageEdit(DEFAULT_PRESET.image),
          [cloneImageEdit(DEFAULT_PRESET.image)],
          0,
          cloneVideoEdit(DEFAULT_PRESET.video),
          null
        ),
      }));
      return;
    }

    set((state) => ({
      items: remaining,
      activeItemId: nextActiveId,
      revokedUrlCount: state.revokedUrlCount + revoked,
      ...deriveMirroredActiveState(
        remaining,
        nextActiveId,
        'ready',
        state.selectedPresetId,
        state.imageEdit,
        state.photoHistory,
        state.photoHistoryIndex,
        state.videoEdit,
        state.errorMessage
      ),
    }));
  },

  setPreset: (presetId: MediaPresetId) => {
    const presetSpec = getMediaPreset(presetId);
    const active = get().items.find((i) => i.id === get().activeItemId);

    if (!active) {
      const curImg = get().imageEdit;
      const nextImg: ImageEditState = {
        ...cloneImageEdit(presetSpec.image),
        proTools: [...(curImg.proTools ?? [])],
        proToolStrength: curImg.proToolStrength,
        colouriseProfile: curImg.colouriseProfile,
      };
      const nextVid = cloneVideoEdit(presetSpec.video);
      set((state) => {
        const pushed = pushSnapshot(state.photoHistory, state.photoHistoryIndex, nextImg);
        return {
          selectedPresetId: presetId,
          imageEdit: nextImg,
          photoHistory: pushed.history,
          photoHistoryIndex: pushed.index,
          videoEdit: nextVid,
        };
      });
      return;
    }

    if (active.metadata.kind === 'video') {
      const cur = active.videoEdit;
      const nextVideo = cloneVideoEdit(presetSpec.video);
      const keep2k =
        cur.targetResolution === '2k' &&
        get().deviceProfile.allow2KVideoExport &&
        presetId !== 'long-video';
      if (keep2k) {
        nextVideo.targetResolution = '2k';
        nextVideo.maxHeightPx = 1440;
      }
      nextVideo.trimStartSec = cur.trimStartSec;
      nextVideo.trimEndSec = cur.trimEndSec;
      nextVideo.muteAudio = cur.muteAudio;
      nextVideo.enhanceSuite = cloneEnhanceSuite(cur.enhanceSuite);
      nextVideo.colorGrade = cloneColorGrade(cur.colorGrade);
      nextVideo.stabilize = { ...cur.stabilize };
      nextVideo.audio = { ...cur.audio };
      nextVideo.subtitle = {
        ...cur.subtitle,
        cues: cur.subtitle.cues.map((c) => ({ ...c })),
      };

      updateItemInStore(get, set, active.id, (it) => ({
        ...it,
        selectedPresetId: presetId,
        videoEdit: nextVideo,
        videoNeedsReprocess: Boolean(it.videoResult),
      }));
      return;
    }

    const curImg = active.imageEdit;
    const preserveTargetRes = curImg.targetResolution !== 'original';
    const nextEdit: ImageEditState = {
      ...cloneImageEdit(presetSpec.image),
      targetResolution: preserveTargetRes ? curImg.targetResolution : presetSpec.image.targetResolution,
      targetSizeKB: preserveTargetRes ? null : presetSpec.image.targetSizeKB,
      qualityModel:
        presetId === 'archive-hd' ? presetSpec.image.qualityModel : curImg.qualityModel,
      qualityModelStrength: curImg.qualityModelStrength,
      proTools: [...(curImg.proTools ?? [])],
      proToolStrength: curImg.proToolStrength,
      colouriseProfile: curImg.colouriseProfile,
      photoFilterId: curImg.photoFilterId,
      photoFilterIntensity: curImg.photoFilterIntensity,
      denoiseAmount: curImg.denoiseAmount,
      rotationDeg: curImg.rotationDeg,
      straightenDeg: curImg.straightenDeg,
      flipH: curImg.flipH,
      flipV: curImg.flipV,
      crop: curImg.crop ? { ...curImg.crop } : null,
      adjustments: { ...curImg.adjustments },
      colorGrade: cloneColorGrade(curImg.colorGrade),
      enhanceSuite: cloneEnhanceSuite(curImg.enhanceSuite),
    };

    const pushed = pushSnapshot(active.photoHistory, active.photoHistoryIndex, nextEdit);
    const preferPreview = shouldUsePreviewMode(nextEdit, get().deviceProfile);
    clearItemTimers(active.id);
    updateItemInStore(get, set, active.id, (it) => ({
      ...it,
      selectedPresetId: presetId,
      imageEdit: nextEdit,
      photoHistory: pushed.history,
      photoHistoryIndex: pushed.index,
      needsFullResExport: preferPreview,
      processSeq: it.processSeq + 1,
      editGeneration: (it.editGeneration ?? 0) + 1,
    }));
    void processPhotoItem(active.id, get, set, preferPreview);
  },

  applySettingsToAll: () => {
    const active = get().items.find((i) => i.id === get().activeItemId);
    if (!active) return;

    const sameKindTargets = get().items.filter(
      (i) => i.id !== active.id && i.metadata.kind === active.metadata.kind
    );
    if (sameKindTargets.length === 0) return;

    if (active.metadata.kind === 'image') {
      const template = cloneImageEdit(active.imageEdit);
      const profile = get().deviceProfile;
      const preferPreviewMode = shouldUsePreviewMode(template, profile);
      set((state) => {
        const items = state.items.map((it) => {
          if (it.id === active.id || it.metadata.kind !== 'image') {
            return it;
          }
          const cloned = cloneImageEdit(template);
          const pushed = pushSnapshot(it.photoHistory, it.photoHistoryIndex, cloned);
          return {
            ...it,
            selectedPresetId: active.selectedPresetId,
            imageEdit: cloned,
            photoHistory: pushed.history,
            photoHistoryIndex: pushed.index,
            needsFullResExport: preferPreviewMode,
            processSeq: it.processSeq + 1,
            editGeneration: (it.editGeneration ?? 0) + 1,
          };
        });
        return {
          items,
          queueLimitNotice: `Pengaturan foto (${sameKindTargets.length + 1} file) berhasil disamakan.`,
        };
      });
      for (const peer of sameKindTargets) {
        void processPhotoItem(peer.id, get, set, preferPreviewMode);
      }
      return;
    }

    const videoTemplate = cloneVideoEdit(active.videoEdit);
    set((state) => {
      const items = state.items.map((it) => {
        if (it.id === active.id || it.metadata.kind !== 'video') {
          return it;
        }
        const cloned = cloneVideoEdit(videoTemplate);
        cloned.trimStartSec = it.videoEdit.trimStartSec;
        cloned.trimEndSec = it.videoEdit.trimEndSec;
        return {
          ...it,
          selectedPresetId: active.selectedPresetId,
          videoEdit: cloned,
          status: it.videoResult ? ('ready' as const) : it.status,
          videoNeedsReprocess: Boolean(it.videoResult),
        };
      });
      return {
        items,
        queueLimitNotice: `Pengaturan video (${sameKindTargets.length + 1} file) disamakan. Klik Proses Semua untuk merender ulang.`,
      };
    });
  },

  updateImageEdit: (patch, options = {}) => {
    const commitHistory = options.commitHistory ?? true;
    const preservePreset = options.preservePreset ?? false;
    const active = get().items.find((i) => i.id === get().activeItemId);
    const profile = get().deviceProfile;

    const sanitizedPatch =
      patch.targetResolution === '8k' && !profile.allow8KPhotoExport
        ? { ...patch, targetResolution: '4k' as const }
        : patch;

    const buildNextEdit = (cur: ImageEditState, curPresetId: MediaPresetId) => {
      const nextPreset = preservePreset ? curPresetId : 'custom';
      const nextEdit: ImageEditState = {
        ...cur,
        ...sanitizedPatch,
        proTools: sanitizedPatch.proTools
          ? [...sanitizedPatch.proTools]
          : [...(cur.proTools ?? [])],
        adjustments: sanitizedPatch.adjustments
          ? { ...cur.adjustments, ...sanitizedPatch.adjustments }
          : { ...cur.adjustments },
        enhanceSuite: sanitizedPatch.enhanceSuite
          ? cloneEnhanceSuite(sanitizedPatch.enhanceSuite)
          : cloneEnhanceSuite(cur.enhanceSuite),
        colorGrade: sanitizedPatch.colorGrade
          ? cloneColorGrade(sanitizedPatch.colorGrade)
          : cloneColorGrade(cur.colorGrade),
        crop:
          sanitizedPatch.crop !== undefined
            ? sanitizedPatch.crop
              ? { ...sanitizedPatch.crop }
              : null
            : cur.crop,
        presetId: preservePreset
          ? getMediaPreset(curPresetId).image.presetId
          : 'custom',
      };
      return { nextEdit, nextPreset };
    };

    if (!active) {
      set((state) => {
        const { nextEdit, nextPreset } = buildNextEdit(state.imageEdit, state.selectedPresetId);
        if (!commitHistory) {
          return { selectedPresetId: nextPreset, imageEdit: nextEdit };
        }
        const pushed = pushSnapshot(state.photoHistory, state.photoHistoryIndex, nextEdit);
        return {
          selectedPresetId: nextPreset,
          imageEdit: nextEdit,
          photoHistory: pushed.history,
          photoHistoryIndex: pushed.index,
        };
      });
      return;
    }

    const { nextEdit, nextPreset } = buildNextEdit(active.imageEdit, active.selectedPresetId);
    const preferPreview = !commitHistory || shouldUsePreviewMode(nextEdit, profile);
    updateItemInStore(get, set, active.id, (it) => {
      if (!commitHistory) {
        return {
          ...it,
          selectedPresetId: nextPreset,
          imageEdit: nextEdit,
          needsFullResExport: true,
          processSeq: it.processSeq + 1,
          editGeneration: (it.editGeneration ?? 0) + 1,
        };
      }
      const pushed = pushSnapshot(it.photoHistory, it.photoHistoryIndex, nextEdit);
      return {
        ...it,
        selectedPresetId: nextPreset,
        imageEdit: nextEdit,
        photoHistory: pushed.history,
        photoHistoryIndex: pushed.index,
        needsFullResExport: preferPreview,
        processSeq: it.processSeq + 1,
        editGeneration: (it.editGeneration ?? 0) + 1,
      };
    });

    clearItemTimers(active.id);
    if (!commitHistory) {
      const timer = setTimeout(() => {
        previewTimers.delete(active.id);
        void processPhotoItem(active.id, get, set, true);
      }, profile.previewDebounceMs);
      previewTimers.set(active.id, timer);
    } else {
      void processPhotoItem(active.id, get, set, shouldUsePreviewMode(nextEdit, profile));
    }
  },

  commitCurrentPhotoSnapshot: () => {
    const active = get().items.find((i) => i.id === get().activeItemId);
    if (!active) {
      set((state) => {
        const pushed = pushSnapshot(state.photoHistory, state.photoHistoryIndex, state.imageEdit);
        return {
          photoHistory: pushed.history,
          photoHistoryIndex: pushed.index,
        };
      });
      return;
    }

    clearItemTimers(active.id);
    updateItemInStore(get, set, active.id, (it) => {
      const pushed = pushSnapshot(it.photoHistory, it.photoHistoryIndex, it.imageEdit);
      return {
        ...it,
        photoHistory: pushed.history,
        photoHistoryIndex: pushed.index,
      };
    });

    void processPhotoItem(
      active.id,
      get,
      set,
      shouldUsePreviewMode(active.imageEdit, get().deviceProfile)
    );
  },

  rotatePhoto90: () => {
    const nextRot = ((get().imageEdit.rotationDeg + 90) % 360) as ImageRotation;
    get().updateImageEdit(
      { rotationDeg: nextRot, crop: null },
      { commitHistory: true, preservePreset: true }
    );
  },

  toggleFlipH: () => {
    get().updateImageEdit(
      { flipH: !get().imageEdit.flipH },
      { commitHistory: true, preservePreset: true }
    );
  },

  toggleFlipV: () => {
    get().updateImageEdit(
      { flipV: !get().imageEdit.flipV },
      { commitHistory: true, preservePreset: true }
    );
  },

  applyCrop: (crop) => {
    get().updateImageEdit({ crop }, { commitHistory: true, preservePreset: true });
  },

  selectPhotoFilter: (filterId) => {
    get().updateImageEdit(
      { photoFilterId: filterId },
      { commitHistory: true, preservePreset: true }
    );
  },

  selectColorGrade: (gradeId) => {
    const active = get().items.find((i) => i.id === get().activeItemId);
    if (active && active.metadata.kind === 'video') {
      get().updateVideoEdit({
        colorGrade: {
          ...active.videoEdit.colorGrade,
          gradeId,
        },
      });
      return;
    }
    const curGrade = active ? active.imageEdit.colorGrade : get().imageEdit.colorGrade;
    get().updateImageEdit(
      {
        colorGrade: {
          ...curGrade,
          gradeId,
        },
      },
      { commitHistory: true, preservePreset: true }
    );
  },

  requestBaseThumbnail: async (targetId) => {
    const id = targetId ?? get().activeItemId;
    if (!id || activeThumbnailRequests.has(id)) return;
    const item = get().items.find((i) => i.id === id);
    if (!item || item.metadata.kind !== 'image' || item.baseThumbnailUrl) return;

    activeThumbnailRequests.add(id);
    try {
      const blob = await generateBaseThumbnail(item.file, item.metadata.mimeType);
      const exists = get().items.find((i) => i.id === id);
      if (!exists) return;
      const revoked = revokeIfPresent(exists.baseThumbnailUrl);
      const nextUrl = URL.createObjectURL(blob);
      set((state) => {
        const items = state.items.map((it) =>
          it.id === id ? { ...it, baseThumbnailUrl: nextUrl } : it
        );
        return {
          items,
          revokedUrlCount: state.revokedUrlCount + revoked,
          ...(state.activeItemId === id ? { baseThumbnailUrl: nextUrl } : {}),
        };
      });
    } catch {
      // Non-critical preview thumbnail failure does not block editing
    } finally {
      activeThumbnailRequests.delete(id);
    }
  },

  setBaseThumbnail: (itemId, url) => {
    const exists = get().items.find((i) => i.id === itemId);
    if (!exists) {
      revokeIfPresent(url);
      return;
    }
    const revoked = revokeIfPresent(exists.baseThumbnailUrl);
    set((state) => {
      const items = state.items.map((it) =>
        it.id === itemId ? { ...it, baseThumbnailUrl: url } : it
      );
      return {
        items,
        revokedUrlCount: state.revokedUrlCount + revoked,
        ...(state.activeItemId === itemId ? { baseThumbnailUrl: url } : {}),
      };
    });
  },

  ensureFullResPhotoExport: async (targetId) => {
    const id = targetId ?? get().activeItemId;
    if (!id) return null;
    const item = get().items.find((i) => i.id === id);
    if (!item || item.metadata.kind !== 'image') return null;
    const hadPendingTimer = previewTimers.has(id);
    clearItemTimers(id);
    const genMatches =
      item.renderedFullResGeneration === undefined ||
      item.renderedFullResGeneration === (item.editGeneration ?? 0);
    if (
      !hadPendingTimer &&
      !item.needsFullResExport &&
      genMatches &&
      item.imageResult &&
      item.outputUrl &&
      item.imageResult.outputMime === item.imageEdit.outputFormat &&
      item.imageResult.outputBlob.size > 0
    ) {
      return { result: item.imageResult, url: item.outputUrl };
    }
    await processPhotoItem(id, get, set, false);
    const updated = get().items.find((i) => i.id === id);
    const updatedGenMatches =
      updated &&
      (updated.renderedFullResGeneration === undefined ||
        updated.renderedFullResGeneration === (updated.editGeneration ?? 0));
    if (
      updated &&
      updated.status === 'done' &&
      updatedGenMatches &&
      !updated.needsFullResExport &&
      updated.imageResult &&
      updated.outputUrl
    ) {
      return { result: updated.imageResult, url: updated.outputUrl };
    }
    return null;
  },

  ensureAllPhotosFullRes: async () => {
    const pending = get().items.filter(
      (i) =>
        i.metadata.kind === 'image' &&
        (previewTimers.has(i.id) ||
          !i.imageResult ||
          i.needsFullResExport ||
          i.status === 'processing')
    );
    if (pending.length === 0) return get().items;
    try {
      for (let idx = 0; idx < pending.length; idx += 1) {
        const item = pending[idx];
        clearItemTimers(item.id);
        set({ batchStatusLabel: `Menyiapkan ${idx + 1} dari ${pending.length} file…` });
        await processPhotoItem(item.id, get, set, false);
      }
    } finally {
      set({ batchStatusLabel: null });
    }
    return get().items;
  },

  undoPhotoEdit: () => {
    const active = get().items.find((i) => i.id === get().activeItemId);
    if (!active) {
      const { photoHistory, photoHistoryIndex } = get();
      if (photoHistoryIndex <= 0) return;
      const nextIndex = photoHistoryIndex - 1;
      const snapshot = cloneImageEdit(photoHistory[nextIndex]);
      set({
        imageEdit: snapshot,
        selectedPresetId: snapshot.presetId,
        photoHistoryIndex: nextIndex,
      });
      return;
    }

    if (active.photoHistoryIndex <= 0) return;
    const nextIndex = active.photoHistoryIndex - 1;
    const snapshot = cloneImageEdit(active.photoHistory[nextIndex]);
    clearItemTimers(active.id);
    updateItemInStore(get, set, active.id, (it) => ({
      ...it,
      imageEdit: snapshot,
      selectedPresetId: snapshot.presetId,
      photoHistoryIndex: nextIndex,
      processSeq: it.processSeq + 1,
      editGeneration: (it.editGeneration ?? 0) + 1,
    }));
    void processPhotoItem(
      active.id,
      get,
      set,
      shouldUsePreviewMode(snapshot, get().deviceProfile)
    );
  },

  redoPhotoEdit: () => {
    const active = get().items.find((i) => i.id === get().activeItemId);
    if (!active) {
      const { photoHistory, photoHistoryIndex } = get();
      if (photoHistoryIndex >= photoHistory.length - 1) return;
      const nextIndex = photoHistoryIndex + 1;
      const snapshot = cloneImageEdit(photoHistory[nextIndex]);
      set({
        imageEdit: snapshot,
        selectedPresetId: snapshot.presetId,
        photoHistoryIndex: nextIndex,
      });
      return;
    }

    if (active.photoHistoryIndex >= active.photoHistory.length - 1) return;
    const nextIndex = active.photoHistoryIndex + 1;
    const snapshot = cloneImageEdit(active.photoHistory[nextIndex]);
    clearItemTimers(active.id);
    updateItemInStore(get, set, active.id, (it) => ({
      ...it,
      imageEdit: snapshot,
      selectedPresetId: snapshot.presetId,
      photoHistoryIndex: nextIndex,
      processSeq: it.processSeq + 1,
      editGeneration: (it.editGeneration ?? 0) + 1,
    }));
    void processPhotoItem(
      active.id,
      get,
      set,
      shouldUsePreviewMode(snapshot, get().deviceProfile)
    );
  },

  resetPhotoEdits: () => {
    const active = get().items.find((i) => i.id === get().activeItemId);
    const currentPresetId = active ? active.selectedPresetId : get().selectedPresetId;
    const basePreset = getMediaPreset(
      currentPresetId === 'custom' ? 'whatsapp-hd' : currentPresetId
    );
    const resetEdit = cloneImageEdit(basePreset.image);

    if (!active) {
      set((state) => {
        const pushed = pushSnapshot(state.photoHistory, state.photoHistoryIndex, resetEdit);
        return {
          selectedPresetId: basePreset.id,
          imageEdit: resetEdit,
          photoHistory: pushed.history,
          photoHistoryIndex: pushed.index,
        };
      });
      return;
    }

    clearItemTimers(active.id);
    const pushed = pushSnapshot(active.photoHistory, active.photoHistoryIndex, resetEdit);
    updateItemInStore(get, set, active.id, (it) => ({
      ...it,
      selectedPresetId: basePreset.id,
      imageEdit: resetEdit,
      photoHistory: pushed.history,
      photoHistoryIndex: pushed.index,
      processSeq: it.processSeq + 1,
      editGeneration: (it.editGeneration ?? 0) + 1,
    }));
    void processPhotoItem(
      active.id,
      get,
      set,
      shouldUsePreviewMode(resetEdit, get().deviceProfile)
    );
  },

  updateVideoEdit: (patch) => {
    const active = get().items.find((i) => i.id === get().activeItemId);
    if (!active || active.metadata.kind !== 'video') {
      return;
    }

    const profile = get().deviceProfile;
    const sanitizedPatch = { ...patch };
    if (sanitizedPatch.targetResolution === '2k' && !profile.allow2KVideoExport) {
      sanitizedPatch.targetResolution = '1080p';
      sanitizedPatch.maxHeightPx = 1080;
    } else if (sanitizedPatch.targetResolution !== undefined && sanitizedPatch.maxHeightPx === undefined) {
      sanitizedPatch.maxHeightPx =
        sanitizedPatch.targetResolution === '2k'
          ? 1440
          : sanitizedPatch.targetResolution === '1080p'
            ? 1080
            : sanitizedPatch.targetResolution === '720p'
              ? 720
              : null;
    } else if (
      sanitizedPatch.maxHeightPx !== undefined &&
      sanitizedPatch.targetResolution === undefined
    ) {
      sanitizedPatch.targetResolution =
        sanitizedPatch.maxHeightPx === 1440
          ? '2k'
          : sanitizedPatch.maxHeightPx === 1080
            ? '1080p'
            : sanitizedPatch.maxHeightPx === 720
              ? '720p'
              : 'original';
    }

    const isLongVideoProfileSwitch =
      sanitizedPatch.presetId === 'long-video' ||
      (sanitizedPatch.longVideoProfile !== undefined && sanitizedPatch.targetBitrateBps !== undefined);

    const switchedToCustom =
      !isLongVideoProfileSwitch &&
      (sanitizedPatch.qualityTier !== undefined ||
        sanitizedPatch.maxHeightPx !== undefined ||
        sanitizedPatch.targetResolution !== undefined ||
        sanitizedPatch.outputFormat !== undefined ||
        sanitizedPatch.fpsCap !== undefined);

    const qualityParams: Partial<ReturnType<typeof resolveCustomVideoParams>> =
      !isLongVideoProfileSwitch &&
      sanitizedPatch.qualityTier !== undefined &&
      sanitizedPatch.targetBitrateBps === undefined
        ? resolveCustomVideoParams(sanitizedPatch.qualityTier)
        : {};

    const cur = active.videoEdit;
    const syncedAudioBitrateKbps =
      sanitizedPatch.audio?.bitrateKbps ??
      sanitizedPatch.audioBitrateKbps ??
      qualityParams.audioBitrateKbps ??
      cur.audio.bitrateKbps;

    const nextVideoEdit: VideoEditState = {
      ...cur,
      ...sanitizedPatch,
      ...qualityParams,
      audioBitrateKbps: syncedAudioBitrateKbps,
      enhanceSuite: sanitizedPatch.enhanceSuite
        ? cloneEnhanceSuite(sanitizedPatch.enhanceSuite)
        : cloneEnhanceSuite(cur.enhanceSuite),
      colorGrade: sanitizedPatch.colorGrade
        ? cloneColorGrade(sanitizedPatch.colorGrade)
        : cloneColorGrade(cur.colorGrade),
      stabilize: sanitizedPatch.stabilize
        ? { ...cur.stabilize, ...sanitizedPatch.stabilize }
        : { ...cur.stabilize },
      audio: sanitizedPatch.audio
        ? { ...cur.audio, ...sanitizedPatch.audio, bitrateKbps: syncedAudioBitrateKbps }
        : { ...cur.audio, bitrateKbps: syncedAudioBitrateKbps },
      subtitle: sanitizedPatch.subtitle
        ? {
          ...cur.subtitle,
          ...sanitizedPatch.subtitle,
          cues: sanitizedPatch.subtitle.cues
            ? sanitizedPatch.subtitle.cues.map((c) => ({ ...c }))
            : cur.subtitle.cues.map((c) => ({ ...c })),
        }
        : { ...cur.subtitle, cues: cur.subtitle.cues.map((c) => ({ ...c })) },
      muteAudio:
        sanitizedPatch.muteAudio !== undefined
          ? sanitizedPatch.muteAudio
          : sanitizedPatch.audio?.muteAudio !== undefined
            ? sanitizedPatch.audio.muteAudio
            : cur.muteAudio,
      presetId: isLongVideoProfileSwitch ? 'long-video' : switchedToCustom ? 'custom' : cur.presetId,
    };

    const nextPresetId: MediaPresetId = isLongVideoProfileSwitch
      ? 'long-video'
      : switchedToCustom
        ? 'custom'
        : active.selectedPresetId;

    updateItemInStore(get, set, active.id, (it) => ({
      ...it,
      selectedPresetId: nextPresetId,
      videoEdit: nextVideoEdit,
      videoNeedsReprocess: Boolean(it.videoResult),
    }));
  },

  startVideoProcessing: async (preferredBackend = 'auto') => {
    const active = get().items.find((i) => i.id === get().activeItemId);
    if (!active || active.metadata.kind !== 'video') {
      return;
    }
    await processVideoItem(active.id, preferredBackend, get, set);
  },

  processAllQueue: async (preferredBackend = 'auto') => {
    const snapshotItems = [...get().items];
    if (snapshotItems.length === 0 || get().batchRunning) {
      return;
    }

    const photosToProcess = snapshotItems.filter(
      (i) => i.metadata.kind === 'image' && (!i.imageResult || i.needsFullResExport)
    );
    const videosToProcess = snapshotItems.filter((i) => i.metadata.kind === 'video');
    const total = photosToProcess.length + videosToProcess.length;

    if (total === 0) {
      return;
    }

    set({
      batchRunning: true,
      batchCompleted: 0,
      batchTotal: total,
      batchStatusLabel: `Menyiapkan 1 dari ${total} file…`,
    });

    try {
      const profile = get().deviceProfile;
      const poolStep =
        profile.performanceTier === 'desktop' ? Math.max(1, profile.imageWorkerPoolSize) : 1;
      for (let i = 0; i < photosToProcess.length; i += poolStep) {
        if (!get().batchRunning) break;
        const batchSlice = photosToProcess.slice(i, i + poolStep);
        set((s) => ({
          batchStatusLabel: `Menyiapkan ${Math.min(total, s.batchCompleted + 1)} dari ${total} file…`,
        }));
        await Promise.all(batchSlice.map((p) => processPhotoItem(p.id, get, set, false)));
        set((s) => ({ batchCompleted: Math.min(total, s.batchCompleted + batchSlice.length) }));
      }

      // Videos run strictly sequentially (concurrency = 1) to protect memory
      for (const vid of videosToProcess) {
        if (!get().batchRunning) break;
        set((s) => ({
          batchStatusLabel: `Memproses ${Math.min(total, s.batchCompleted + 1)} dari ${total} file…`,
        }));
        await processVideoItem(vid.id, preferredBackend, get, set);
        set((s) => ({ batchCompleted: Math.min(total, s.batchCompleted + 1) }));
      }
    } finally {
      set({ batchRunning: false, batchStatusLabel: null });
    }
  },

  cancelVideoProcessing: () => {
    const active = get().items.find((i) => i.id === get().activeItemId);
    for (const [id, ctrl] of videoAbortControllers.entries()) {
      if (!active || id === active.id || get().batchRunning) {
        ctrl.abort();
      }
    }
    set({ batchRunning: false, batchStatusLabel: null });
    if (active && active.metadata.kind === 'video') {
      updateItemInStore(get, set, active.id, (it) => ({
        ...it,
        status: 'cancelled',
        progress: 0,
        videoProgress: null,
      }));
    }
  },

  clearMedia: () => {
    const revokedDelta = revokeAllItemsUrls(get().items);
    const resetImg = cloneImageEdit(DEFAULT_PRESET.image);
    const resetVid = cloneVideoEdit(DEFAULT_PRESET.video);

    set((state) => ({
      items: [],
      activeItemId: null,
      queueLimitNotice: null,
      batchRunning: false,
      batchCompleted: 0,
      batchTotal: 0,
      batchStatusLabel: null,
      revokedUrlCount: state.revokedUrlCount + revokedDelta,
      activeLoadToken: state.activeLoadToken + 1,
      status: 'idle',
      file: null,
      validation: null,
      metadata: null,
      objectUrl: null,
      errorMessage: null,
      selectedPresetId: DEFAULT_PRESET.id,
      imageEdit: resetImg,
      photoHistory: [cloneImageEdit(resetImg)],
      photoHistoryIndex: 0,
      imageProcessStatus: 'idle',
      imageProcessResult: null,
      processedImageUrl: null,
      imageProcessError: null,
      baseThumbnailUrl: null,
      videoEdit: resetVid,
      videoProcessStatus: 'idle',
      videoProgress: null,
      videoProcessResult: null,
      processedVideoUrl: null,
      videoProcessError: null,
      videoNeedsReprocess: false,
    }));
  },
}));
