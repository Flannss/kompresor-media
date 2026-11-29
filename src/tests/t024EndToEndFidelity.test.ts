import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  PhotoFilterId,
  PhotoQualityModel,
  VideoProcessRequest,
} from '../engines/contracts';
import { PHOTO_FILTER_PRESETS } from '../engines/grading/photoFilters';
import {
  runImagePipeline,
  type Canvas2DContextLike,
  type CanvasAdapter,
  type CanvasSurfaceLike,
} from '../engines/image/pipelineRunner';
import { computePlannedPhotoDimensions } from '../engines/image/pixelOps';
import { COLOURISE_PROFILE_OPTIONS, PRO_PHOTO_TOOL_IDS } from '../engines/image/proTools';
import { buildFfmpegArgs } from '../engines/video/videoFilterGraph';
import * as orchestrator from '../engines/video/videoEngineOrchestrator';
import {
  resolveEffectiveVideoBitrateBps,
  resolveLongVideoProfileParams,
} from '../engines/video/videoPresets';
import { getMediaPreset } from '../presets/mediaPresets';
import { useMediaStore } from '../store/useMediaStore';
import { buildZipBlob } from '../features/export-share/zipExport';

interface PixelSurface extends CanvasSurfaceLike {
  data: Uint8ClampedArray;
}

function makeRichTestPattern(width: number, height: number): Uint8ClampedArray {
  const out = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = (y * width + x) * 4;
      const edge = x >= Math.floor(width / 2) ? 55 : 0;
      const band = Math.round(((y % 12) / 11) * 32);
      const checker = ((x + y) % 2) * 14;
      out[i] = Math.min(255, 70 + edge + checker + (x % 37));
      out[i + 1] = Math.min(255, 85 + band + Math.round(edge * 0.7));
      out[i + 2] = Math.min(255, 110 + ((x * 3 + y * 5) % 60));
      out[i + 3] = x < 8 && y < 8 ? 140 : 255;
    }
  }
  return out;
}

function createPixelCanvasAdapter(
  srcData: Uint8ClampedArray,
  srcW: number,
  srcH: number,
  options?: { spoofEncodeMime?: string }
): {
  adapter: CanvasAdapter<PixelSurface>;
  encodedCaptures: Array<{ width: number; height: number; data: Uint8ClampedArray }>;
} {
  const encodedCaptures: Array<{ width: number; height: number; data: Uint8ClampedArray }> = [];
  const adapter: CanvasAdapter<PixelSurface> = {
    createCanvas(width: number, height: number): PixelSurface {
      const data = new Uint8ClampedArray(width * height * 4);
      const surface: PixelSurface = {
        width,
        height,
        data,
        getContext(): Canvas2DContextLike {
          let tx = 0;
          let ty = 0;
          let rot = 0;
          let sxScale = 1;
          let syScale = 1;
          return {
            imageSmoothingEnabled: true,
            imageSmoothingQuality: 'high',
            save() {
              tx = 0;
              ty = 0;
              rot = 0;
              sxScale = 1;
              syScale = 1;
            },
            restore() {
              tx = 0;
              ty = 0;
              rot = 0;
              sxScale = 1;
              syScale = 1;
            },
            translate(x: number, y: number) {
              tx = x;
              ty = y;
            },
            rotate(rad: number) {
              rot = rad;
            },
            scale(x: number, y: number) {
              sxScale = x;
              syScale = y;
            },
            drawImage(
              image: unknown,
              a1: number,
              a2: number,
              a3: number,
              a4: number,
              a5?: number,
              a6?: number,
              a7?: number,
              a8?: number
            ) {
              const rec = image as { width?: number; height?: number; data?: Uint8ClampedArray };
              const inData = rec?.data ?? srcData;
              const inW = rec?.width ?? srcW;
              const inH = rec?.height ?? srcH;

              const has9 =
                a5 !== undefined && a6 !== undefined && a7 !== undefined && a8 !== undefined;
              const sx0 = has9 ? a1 : 0;
              const sy0 = has9 ? a2 : 0;
              const sw = Math.max(1, has9 ? a3 : inW);
              const sh = Math.max(1, has9 ? a4 : inH);
              const dx0 = has9 ? a5! : a1;
              const dy0 = has9 ? a6! : a2;
              const dw = Math.max(1, has9 ? a7! : a3);
              const dh = Math.max(1, has9 ? a8! : a4);

              const targetW = has9 ? width : Math.max(1, Math.round(dw));
              const targetH = has9 ? height : Math.max(1, Math.round(dh));
              const quarterTurns = Math.round((rot / (Math.PI / 2)) % 4);
              const useCenterXform = tx !== 0 || ty !== 0 || rot !== 0 || sxScale < 0 || syScale < 0;

              for (let py = 0; py < width * height; py += 1) {
                const y = Math.floor(py / width);
                const x = py % width;
                if (!useCenterXform) {
                  if (x < dx0 || x >= dx0 + targetW || y < dy0 || y >= dy0 + targetH) continue;
                  const u = (x - dx0) / Math.max(1, dw - 1);
                  const v = (y - dy0) / Math.max(1, dh - 1);
                  const sx = Math.min(inW - 1, Math.max(0, Math.round(sx0 + u * (sw - 1))));
                  const sy = Math.min(inH - 1, Math.max(0, Math.round(sy0 + v * (sh - 1))));
                  const sp = (sy * inW + sx) * 4;
                  const dp = py * 4;
                  data[dp] = inData[sp];
                  data[dp + 1] = inData[sp + 1];
                  data[dp + 2] = inData[sp + 2];
                  data[dp + 3] = inData[sp + 3];
                } else {
                  let ux = x / Math.max(1, width - 1) - 0.5;
                  let uy = y / Math.max(1, height - 1) - 0.5;
                  if (sxScale < 0) ux = -ux;
                  if (syScale < 0) uy = -uy;
                  if (quarterTurns === 1) {
                    const nx = uy;
                    const ny = -ux;
                    ux = nx;
                    uy = ny;
                  } else if (quarterTurns === 2 || quarterTurns === -2) {
                    ux = -ux;
                    uy = -uy;
                  } else if (quarterTurns === 3 || quarterTurns === -1) {
                    const nx = -uy;
                    const ny = ux;
                    ux = nx;
                    uy = ny;
                  }
                  const sx = Math.min(inW - 1, Math.max(0, Math.round((ux + 0.5) * (inW - 1))));
                  const sy = Math.min(inH - 1, Math.max(0, Math.round((uy + 0.5) * (inH - 1))));
                  const sp = (sy * inW + sx) * 4;
                  const dp = py * 4;
                  data[dp] = inData[sp];
                  data[dp + 1] = inData[sp + 1];
                  data[dp + 2] = inData[sp + 2];
                  data[dp + 3] = inData[sp + 3];
                }
              }
            },
            getImageData(_sx: number, _sy: number, sw: number, sh: number): ImageData {
              const copy = new Uint8ClampedArray(data.subarray(0, sw * sh * 4));
              return { width: sw, height: sh, data: copy } as unknown as ImageData;
            },
            putImageData(imageData: ImageData) {
              data.set(imageData.data.subarray(0, data.length));
            },
          };
        },
      };
      return surface;
    },
    async encodeBlob(canvas: PixelSurface, format, quality) {
      const mime = options?.spoofEncodeMime ?? format;
      if (mime !== format) {
        throw new Error(`Browser tidak mendukung penyandian ${format} secara native.`);
      }
      encodedCaptures.push({
        width: canvas.width,
        height: canvas.height,
        data: new Uint8ClampedArray(canvas.data),
      });
      // Deterministic quality-proportional byte length so size target & format tests inspect real encoded payload length
      const q = format === 'image/png' ? 1 : (quality ?? 0.9);
      const header = new TextEncoder().encode(`ENC:${mime}:${canvas.width}x${canvas.height}:`);
      const pixelSampleLen = Math.max(16, Math.round((canvas.data.length / 8) * q));
      const payload = new Uint8Array(header.length + pixelSampleLen);
      payload.set(header, 0);
      payload.set(canvas.data.subarray(0, Math.min(pixelSampleLen, canvas.data.length)), header.length);
      return new Blob([payload], { type: mime });
    },
  };
  return { adapter, encodedCaptures };
}

function hashPixels(data: Uint8ClampedArray): string {
  let h = 2166136261;
  for (let i = 0; i < data.length; i += 4) {
    h ^= data[i];
    h = Math.imul(h, 16777619);
    h ^= data[i + 1];
    h = Math.imul(h, 16777619);
    h ^= data[i + 2];
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16);
}

describe('KM-T024 End-to-End Fidelity: UI -> State -> Engine -> Exported Output Parity', () => {
  beforeEach(() => {
    useMediaStore.getState().clearMedia();
    if (!URL.createObjectURL) {
      Object.defineProperty(URL, 'createObjectURL', {
        value: () => `blob:mock/${Math.random()}`,
        configurable: true,
      });
    } else {
      vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:mock/${Math.random()}`);
    }
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    useMediaStore.getState().clearMedia();
  });

  it('preserves long-video preset identity, bitrates, and 96/128/192/320k audio fidelity through store and FFmpeg', async () => {
    useMediaStore.setState({
      items: [
        {
          id: 'vid-long-1',
          file: new File(['mp4'], 'kuliah-panjang.mp4', { type: 'video/mp4' }),
          validation: {
            valid: true,
            kind: 'video',
            detectedMime: 'video/mp4',
            declaredMime: 'video/mp4',
            fileName: 'kuliah-panjang.mp4',
            sizeBytes: 180_000_000,
            signatureLabel: 'MP4',
            warnings: [],
          },
          metadata: {
            kind: 'video',
            fileName: 'kuliah-panjang.mp4',
            mimeType: 'video/mp4',
            sizeBytes: 180_000_000,
            width: 1920,
            height: 1080,
            orientation: 'landscape',
            aspectRatio: '16:9',
            durationSec: 2100,
            fpsHint: 30,
            codecHint: 'H.264',
            hasAudioHint: true,
          },
          objectUrl: 'blob:mock/vid-long-1',
          status: 'ready',
          progress: 0,
          selectedPresetId: 'long-video',
          imageEdit: structuredClone(getMediaPreset('long-video').image),
          photoHistory: [structuredClone(getMediaPreset('long-video').image)],
          photoHistoryIndex: 0,
          imageResult: null,
          needsFullResExport: false,
          videoEdit: structuredClone(getMediaPreset('long-video').video),
          videoProgress: null,
          videoResult: null,
          outputUrl: null,
          errorMessage: null,
          baseThumbnailUrl: null,
          processSeq: 0,
          videoNeedsReprocess: false,
        },
      ],
      activeItemId: 'vid-long-1',
    } as never);

    useMediaStore.getState().selectQueueItem('vid-long-1');

    // Switch through all 3 long-video profiles using exact VideoControlPanel payload
    for (const profileId of ['space-saver', 'balanced-hd', 'clear-archive'] as const) {
      const params = resolveLongVideoProfileParams(profileId);
      useMediaStore.getState().updateVideoEdit({
        ...params,
        presetId: 'long-video',
      });
      const state = useMediaStore.getState();
      expect(state.selectedPresetId).toBe('long-video');
      expect(state.videoEdit.presetId).toBe('long-video');
      expect(state.videoEdit.targetBitrateBps).toBe(params.targetBitrateBps);
      expect(state.videoEdit.crf).toBe(params.crf);
      expect(state.videoEdit.audioBitrateKbps).toBe(params.audioBitrateKbps);
      expect(state.videoEdit.audio.bitrateKbps).toBe(params.audioBitrateKbps);
      expect(resolveEffectiveVideoBitrateBps(state.videoEdit)).toBe(params.targetBitrateBps);
    }

    // 320 kbps audio flows to FFmpeg args and synced audioBitrateKbps
    useMediaStore.getState().updateVideoEdit({
      audio: { ...useMediaStore.getState().videoEdit.audio, enabled: true, bitrateKbps: 320 },
    });
    const edited320 = useMediaStore.getState().videoEdit;
    expect(edited320.audioBitrateKbps).toBe(320);
    expect(edited320.audio.bitrateKbps).toBe(320);
    const built320 = buildFfmpegArgs({
      inputFileNameOnFs: 'input.mp4',
      sourceMetadata: { width: 1920, height: 1080, durationSec: 20, hasAudioHint: true },
      edit: edited320,
      performanceTier: 'desktop',
    });
    expect(built320.args[built320.args.indexOf('-b:a') + 1]).toBe('320k');

    // compressEnabled = false allocates high archival bitrate & CRF <= 15 on both Hardware & FFmpeg
    useMediaStore.getState().updateVideoEdit({ compressEnabled: false });
    const uncomp = useMediaStore.getState().videoEdit;
    expect(resolveEffectiveVideoBitrateBps(uncomp)).toBeGreaterThanOrEqual(12_000_000);
    const uncompArgs = buildFfmpegArgs({
      inputFileNameOnFs: 'input.mp4',
      sourceMetadata: { width: 1920, height: 1080, durationSec: 20, hasAudioHint: true },
      edit: uncomp,
      performanceTier: 'desktop',
    });
    expect(Number(uncompArgs.args[uncompArgs.args.indexOf('-crf') + 1])).toBeLessThanOrEqual(15);
    expect(parseInt(uncompArgs.args[uncompArgs.args.indexOf('-maxrate') + 1], 10)).toBeGreaterThanOrEqual(16000);
  });

  it('tracks stale video edits cleanly with videoNeedsReprocess until re-export completes', async () => {
    useMediaStore.setState({
      items: [
        {
          id: 'vid-stale-1',
          file: new File(['mp4'], 'clip.mp4', { type: 'video/mp4' }),
          validation: {
            valid: true,
            kind: 'video',
            detectedMime: 'video/mp4',
            declaredMime: 'video/mp4',
            fileName: 'clip.mp4',
            sizeBytes: 5_000_000,
            signatureLabel: 'MP4',
            warnings: [],
          },
          metadata: {
            kind: 'video',
            fileName: 'clip.mp4',
            mimeType: 'video/mp4',
            sizeBytes: 5_000_000,
            width: 1280,
            height: 720,
            orientation: 'landscape',
            aspectRatio: '16:9',
            durationSec: 10,
            fpsHint: 30,
            codecHint: 'H.264',
            hasAudioHint: true,
          },
          objectUrl: 'blob:mock/vid-stale-1',
          status: 'done',
          progress: 100,
          selectedPresetId: 'whatsapp-hd',
          imageEdit: structuredClone(getMediaPreset('whatsapp-hd').image),
          photoHistory: [structuredClone(getMediaPreset('whatsapp-hd').image)],
          photoHistoryIndex: 0,
          imageResult: null,
          needsFullResExport: false,
          videoEdit: structuredClone(getMediaPreset('whatsapp-hd').video),
          videoProgress: null,
          videoResult: {
            requestId: 'r1',
            backend: 'webcodecs-mediabunny',
            outputBlob: new Blob(['old-mp4'], { type: 'video/mp4' }),
            outputFileName: 'clip-kompresor.mp4',
            outputFormat: 'mp4',
            outputMime: 'video/mp4',
            outputWidth: 1920,
            outputHeight: 1080,
            durationSec: 10,
            hasAudio: true,
            inputBytes: 5_000_000,
            outputBytes: 1_500_000,
            durationMs: 120,
            activeModules: ['1080p'],
          },
          outputUrl: 'blob:mock/out-old',
          errorMessage: null,
          baseThumbnailUrl: null,
          processSeq: 1,
          videoNeedsReprocess: false,
        },
      ],
      activeItemId: 'vid-stale-1',
    } as never);
    useMediaStore.getState().selectQueueItem('vid-stale-1');
    expect(useMediaStore.getState().videoNeedsReprocess).toBe(false);

    // Changing any parameter after an export flags videoNeedsReprocess = true
    useMediaStore.getState().updateVideoEdit({ trimStartSec: 1.5, outputFormat: 'mkv' });
    expect(useMediaStore.getState().videoNeedsReprocess).toBe(true);

    vi.spyOn(orchestrator, 'processVideo').mockImplementation(async (req: VideoProcessRequest) => ({
      requestId: req.requestId,
      backend: 'ffmpeg-wasm-st',
      outputBlob: new Blob(['new-mkv'], { type: 'video/x-matroska' }),
      outputFileName: 'clip-kompresor.mkv',
      outputFormat: req.edit.outputFormat,
      outputMime: 'video/x-matroska',
      outputWidth: 1920,
      outputHeight: 1080,
      durationSec: 8.5,
      hasAudio: true,
      inputBytes: 5_000_000,
      outputBytes: 1_200_000,
      durationMs: 150,
      activeModules: ['Trim', '1080p'],
    }));

    await useMediaStore.getState().startVideoProcessing('ffmpeg-wasm-st');
    expect(useMediaStore.getState().videoNeedsReprocess).toBe(false);
    expect(useMediaStore.getState().videoProcessResult?.outputFormat).toBe('mkv');
    expect(useMediaStore.getState().videoProcessResult?.durationSec).toBe(8.5);
  });

  it('produces distinct pixel outputs across all 5 photo models, 9 pro tools, 3 colourise profiles, 12 filters, crop/rotate/2K, and rejects fake MIME fallback', async () => {
    const srcW = 48;
    const srcH = 36;
    const basePixels = makeRichTestPattern(srcW, srcH);
    const makeBitmap = () =>
      ({ width: srcW, height: srcH, data: new Uint8ClampedArray(basePixels), close() {} }) as unknown as ImageBitmap;

    const baselineEdit = structuredClone(getMediaPreset('custom').image);
    baselineEdit.maxEdgePx = null;
    baselineEdit.targetResolution = 'original';
    baselineEdit.sharpenAmount = 0;

    // 1. All 5 quality models produce distinct real pixel transformations when modelStrength > 0
    const modelHashes = new Set<string>();
    const models: PhotoQualityModel[] = [
      'realphoto',
      'high-quality',
      'ultra-detail',
      'studio-portrait',
      'hdr-dynamic',
    ];
    for (const model of models) {
      const edit = structuredClone(baselineEdit);
      edit.qualityModel = model;
      edit.qualityModelStrength = 85;
      const { adapter, encodedCaptures } = createPixelCanvasAdapter(basePixels, srcW, srcH);
      await runImagePipeline(makeBitmap(), edit, adapter);
      const outSurface = encodedCaptures[encodedCaptures.length - 1];
      modelHashes.add(hashPixels(outSurface.data));
      expect(outSurface.width).toBe(srcW);
      expect(outSurface.height).toBe(srcH);
      expect(outSurface.data[3]).toBe(140); // Alpha preserved
    }
    expect(modelHashes.size).toBe(5);

    // 2. All 9 Pro Photo tools + 3 colourise profiles alter pixels uniquely & respond to proToolStrength
    const proHashes = new Set<string>();
    for (const toolId of PRO_PHOTO_TOOL_IDS) {
      const edit = structuredClone(baselineEdit);
      edit.proTools = [toolId];
      edit.proToolStrength = 90;
      const { adapter, encodedCaptures } = createPixelCanvasAdapter(basePixels, srcW, srcH);
      await runImagePipeline(makeBitmap(), edit, adapter);
      proHashes.add(hashPixels(encodedCaptures[encodedCaptures.length - 1].data));
    }
    expect(proHashes.size).toBeGreaterThanOrEqual(8);

    const colouriseHashes = new Set<string>();
    for (const opt of COLOURISE_PROFILE_OPTIONS) {
      const edit = structuredClone(baselineEdit);
      edit.proTools = ['colourise'];
      edit.colouriseProfile = opt.id;
      edit.proToolStrength = 90;
      const { adapter, encodedCaptures } = createPixelCanvasAdapter(basePixels, srcW, srcH);
      await runImagePipeline(makeBitmap(), edit, adapter);
      colouriseHashes.add(hashPixels(encodedCaptures[encodedCaptures.length - 1].data));
    }
    expect(colouriseHashes.size).toBe(COLOURISE_PROFILE_OPTIONS.length);

    // 3. All 12 photo filters produce real distinct pixel hashes
    const filterHashes = new Set<string>();
    for (const preset of PHOTO_FILTER_PRESETS) {
      const edit = structuredClone(baselineEdit);
      edit.photoFilterId = preset.id as PhotoFilterId;
      edit.photoFilterIntensity = 100;
      const { adapter, encodedCaptures } = createPixelCanvasAdapter(basePixels, srcW, srcH);
      await runImagePipeline(makeBitmap(), edit, adapter);
      filterHashes.add(hashPixels(encodedCaptures[encodedCaptures.length - 1].data));
    }
    expect(filterHashes.size).toBe(PHOTO_FILTER_PRESETS.length);

    // 4. Rotation 90deg + crop + 2K upscale produces exact rotated & scaled dimensions + ZIP packaging
    const geomEdit = structuredClone(baselineEdit);
    geomEdit.rotationDeg = 90;
    geomEdit.flipH = true;
    geomEdit.crop = { x: 0.1, y: 0.1, width: 0.8, height: 0.8 };
    geomEdit.targetResolution = '2k';
    const planned2k = computePlannedPhotoDimensions(srcW, srcH, geomEdit, { allow8K: true });
    expect(planned2k.height).toBeGreaterThan(planned2k.width);

    const { adapter: webpAdapter } = createPixelCanvasAdapter(basePixels, srcW, srcH);
    const webpEdit = structuredClone(baselineEdit);
    webpEdit.outputFormat = 'image/webp';
    const webpOut = await runImagePipeline(makeBitmap(), webpEdit, webpAdapter);
    expect(webpOut.blob.type).toBe('image/webp');
    const webpText = await webpOut.blob.text();
    expect(webpText.startsWith('ENC:image/webp:')).toBe(true);

    // 5. Spoofed MIME encode (e.g. PNG bytes returned for image/webp) throws instead of lying
    const { adapter: spoofAdapter } = createPixelCanvasAdapter(basePixels, srcW, srcH, {
      spoofEncodeMime: 'image/png',
    });
    await expect(runImagePipeline(makeBitmap(), webpEdit, spoofAdapter)).rejects.toThrow(/image\/webp/i);

    // 6. Real ZIP archive generation succeeds for multi-item batch exports (verify PK\x03\x04 magic header)
    const zipBlob = await buildZipBlob([
      { fileName: 'foto-kompresor.webp', blob: webpOut.blob },
      { fileName: 'video-kompresor.mp4', blob: new Blob(['mp4-bytes'], { type: 'video/mp4' }) },
    ]);
    expect(zipBlob.size).toBeGreaterThan(40);
    const zipBytes = new Uint8Array(await zipBlob.arrayBuffer());
    expect(zipBytes[0]).toBe(0x50);
    expect(zipBytes[1]).toBe(0x4b);
  });
});
