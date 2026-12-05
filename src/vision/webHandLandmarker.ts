import { FilesetResolver, HandLandmarker, type HandLandmarkerResult } from '@mediapipe/tasks-vision';
import { GestureType, type HandModelState, type NormalizedPoint } from '../model/gestureModels';
import {
  classify21Landmarks,
  HAND_CONNECTIONS,
  type HandPoseAnalysis,
  type Landmark3D,
  mapHandednessLabel,
} from './handClassifier';
import { HandSkeletonSmoother } from './oneEuroFilter';

const MODEL_CACHE_NAME = 'gestocam-mediapipe-model-v1';
const OFFICIAL_MODEL_URLS = [
  'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/latest/hand_landmarker.task',
  'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task',
];
const MAX_MODEL_BYTES = 64 * 1024 * 1024;
const MP_MISS_GRACE_MS = 160;

export interface WebMediaPipeFrameOutput {
  analysis: HandPoseAnalysis;
  primaryHandSide: string | null;
  airPushDetected: boolean;
}

interface DepthSample {
  timeMs: number;
  palmSpan: number;
  avgZ: number;
  cx: number;
  cy: number;
}

/**
 * Browser MediaPipe HandLandmarker engine + official model downloader/validator.
 * Mirrors MediaPipeHandEngine.kt and HandModelManager.kt behavior.
 */
export class WebHandLandmarkerEngine {
  private handLandmarker: HandLandmarker | null = null;
  private cachedModelBytes: Uint8Array | null = null;
  private abortController: AbortController | null = null;
  private initPromise: Promise<boolean> | null = null;

  private readonly leftSmoother = new HandSkeletonSmoother();
  private readonly rightSmoother = new HandSkeletonSmoother();
  private readonly fallbackSmoother = new HandSkeletonSmoother();

  private readonly depthHistory: DepthSample[] = [];
  private lastAirPushMs = -1_000_000;
  private mpMissSinceMs = 0;
  private lastVideoTimestampMs = 0;
  private activeDelegate: 'GPU' | 'CPU' = 'GPU';
  private forceCpuDelegate = false;
  private consecutiveDetectErrors = 0;
  private lastTipX: number | null = null;
  private lastTipY: number | null = null;
  private lastTipMs = 0;
  private lastFrameWidth = 0;
  private lastFrameHeight = 0;

  async checkCachedModel(): Promise<HandModelState> {
    if (this.cachedModelBytes && this.cachedModelBytes.byteLength > 100_000) {
      return {
        status: 'ready',
        sourceLabel: 'Instalado en el navegador',
        sizeBytes: this.cachedModelBytes.byteLength,
      };
    }
    if (typeof caches === 'undefined') {
      return { status: 'not_installed' };
    }
    try {
      const cache = await caches.open(MODEL_CACHE_NAME);
      const cachedResp = await cache.match('/models/hand_landmarker.task');
      if (!cachedResp) {
        return { status: 'not_installed' };
      }
      const buf = new Uint8Array(await cachedResp.arrayBuffer());
      if (this.isValidTaskBytes(buf)) {
        this.cachedModelBytes = buf;
        const mb = (buf.byteLength / 1_048_576).toFixed(1);
        return {
          status: 'ready',
          sourceLabel: `Descargado (${mb} MB)`,
          sizeBytes: buf.byteLength,
        };
      }
      await cache.delete('/models/hand_landmarker.task');
    } catch {
      // Cache API unavailable (e.g. restricted context)
    }
    return { status: 'not_installed' };
  }

  async downloadOfficialModel(onState: (state: HandModelState) => void): Promise<HandModelState> {
    this.abortController?.abort();
    const controller = new AbortController();
    this.abortController = controller;
    onState({ status: 'downloading', progress: 0.02 });

    let lastError = 'No se pudo descargar el modo de máxima precisión';
    for (const url of OFFICIAL_MODEL_URLS) {
      if (controller.signal.aborted) {
        return { status: 'not_installed' };
      }
      try {
        const resp = await fetch(url, { signal: controller.signal });
        if (!resp.ok) {
          lastError = `Error del servidor (HTTP ${resp.status}) al descargar`;
          continue;
        }
        const contentType = (resp.headers.get('content-type') ?? '').toLowerCase();
        if (
          contentType.includes('text/html') ||
          contentType.includes('application/json') ||
          contentType.includes('text/plain')
        ) {
          lastError = 'Tu conexión o Wi-Fi devolvió una página web en vez del archivo del modelo';
          continue;
        }

        const totalHeader = Number(resp.headers.get('content-length') ?? '0');
        if (totalHeader > MAX_MODEL_BYTES) {
          lastError = 'El archivo pesa más de lo permitido (64 MB)';
          continue;
        }

        const totalBytes = Math.max(totalHeader, 7_500_000);
        const reader = resp.body?.getReader();
        let bytes: Uint8Array;
        if (reader) {
          const chunks: Uint8Array[] = [];
          let received = 0;
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value) {
              received += value.byteLength;
              if (received > MAX_MODEL_BYTES) {
                await reader.cancel();
                throw new Error('El archivo pesa más de lo permitido (64 MB)');
              }
              chunks.push(value);
              onState({
                status: 'downloading',
                progress: Math.min(0.99, Math.max(0.02, received / totalBytes)),
              });
            }
          }
          bytes = new Uint8Array(received);
          let offset = 0;
          for (const chunk of chunks) {
            bytes.set(chunk, offset);
            offset += chunk.byteLength;
          }
        } else {
          bytes = new Uint8Array(await resp.arrayBuffer());
        }

        if (!this.isValidTaskBytes(bytes)) {
          lastError = 'Archivo comprimido dañado o incompleto';
          continue;
        }

        this.cachedModelBytes = bytes;
        if (typeof caches !== 'undefined') {
          try {
            const cache = await caches.open(MODEL_CACHE_NAME);
            await cache.put(
              '/models/hand_landmarker.task',
              new Response(bytes.slice().buffer, {
                headers: { 'Content-Type': 'application/octet-stream' },
              }),
            );
          } catch {
            // Non-fatal if cache storage is full
          }
        }

        const mb = (bytes.byteLength / 1_048_576).toFixed(1);
        const readyState: HandModelState = {
          status: 'ready',
          sourceLabel: `Descargado (${mb} MB)`,
          sizeBytes: bytes.byteLength,
        };
        onState(readyState);
        return readyState;
      } catch (err) {
        if (controller.signal.aborted) {
          return { status: 'not_installed' };
        }
        lastError =
          err instanceof Error
            ? `Sin conexión o error de red: ${err.message}`
            : 'Sin conexión o error de red';
      }
    }

    const errState: HandModelState = { status: 'error', message: lastError };
    onState(errState);
    return errState;
  }

  cancelDownload(): void {
    this.abortController?.abort();
    this.abortController = null;
  }

  async ensureDetectorInitialized(): Promise<boolean> {
    if (this.handLandmarker) return true;
    if (!this.cachedModelBytes) {
      const checked = await this.checkCachedModel();
      if (checked.status !== 'ready') return false;
    }
    if (this.initPromise) return this.initPromise;

    this.initPromise = (async () => {
      try {
        const vision = await FilesetResolver.forVisionTasks('/wasm');
        const modelBytes = this.cachedModelBytes;
        if (!modelBytes) return false;
        const baseOptions = {
          modelAssetBuffer: modelBytes.slice(),
        };
        this.lastVideoTimestampMs = 0;
        this.consecutiveDetectErrors = 0;

        if (!this.forceCpuDelegate) {
          try {
            this.handLandmarker = await HandLandmarker.createFromOptions(vision, {
              baseOptions: { ...baseOptions, delegate: 'GPU' },
              runningMode: 'VIDEO',
              numHands: 1,
              minHandDetectionConfidence: 0.45,
              minHandPresenceConfidence: 0.45,
              minTrackingConfidence: 0.4,
            });
            this.activeDelegate = 'GPU';
            return true;
          } catch {
            this.forceCpuDelegate = true;
          }
        }

        this.handLandmarker = await HandLandmarker.createFromOptions(vision, {
          baseOptions: { ...baseOptions, delegate: 'CPU' },
          runningMode: 'VIDEO',
          numHands: 1,
          minHandDetectionConfidence: 0.45,
          minHandPresenceConfidence: 0.45,
          minTrackingConfidence: 0.4,
        });
        this.activeDelegate = 'CPU';
        return true;
      } catch {
        return false;
      } finally {
        this.initPromise = null;
      }
    })();

    return this.initPromise;
  }

  isReady(): boolean {
    return this.handLandmarker !== null;
  }

  detectVideoFrame(
    video: HTMLVideoElement,
    nowMs: number,
    mirrorHorizontal: boolean,
  ): (WebMediaPipeFrameOutput & { pointerSpeed: number }) | null {
    if (!this.handLandmarker || video.readyState < 2 || video.videoWidth === 0 || video.videoHeight === 0) {
      return null;
    }

    if (
      (this.lastFrameWidth > 0 && this.lastFrameWidth !== video.videoWidth) ||
      (this.lastFrameHeight > 0 && this.lastFrameHeight !== video.videoHeight)
    ) {
      this.resetTransientStates();
    }
    this.lastFrameWidth = video.videoWidth;
    this.lastFrameHeight = video.videoHeight;

    // Strictly monotonic integer millisecond timestamp required by MediaPipe Tasks VIDEO mode
    const rawRounded = Math.max(1, Math.round(nowMs));
    const safeTimestampMs =
      rawRounded > this.lastVideoTimestampMs ? rawRounded : this.lastVideoTimestampMs + 1;
    this.lastVideoTimestampMs = safeTimestampMs;

    let result: HandLandmarkerResult;
    try {
      result = this.handLandmarker.detectForVideo(video, safeTimestampMs);
      this.consecutiveDetectErrors = 0;
    } catch {
      this.consecutiveDetectErrors++;
      if (this.activeDelegate === 'GPU' && this.consecutiveDetectErrors >= 2 && !this.forceCpuDelegate) {
        this.forceCpuDelegate = true;
        this.handLandmarker.close();
        this.handLandmarker = null;
        this.lastVideoTimestampMs = 0;
        void this.ensureDetectorInitialized();
      }
      return null;
    }

    const firstHand = result.landmarks?.[0];
    if (!firstHand || firstHand.length < 21) {
      if (this.mpMissSinceMs === 0) {
        this.mpMissSinceMs = nowMs;
      }
      if (nowMs - this.mpMissSinceMs >= MP_MISS_GRACE_MS) {
        this.resetTransientStates();
      }
      return null;
    }
    this.mpMissSinceMs = 0;

    const rawHandedness = result.handedness?.[0]?.[0]?.categoryName;
    const resolvedSide = mapHandednessLabel(rawHandedness, mirrorHorizontal);

    // Normalize landmarks consistently with display orientation (mirrorHorizontal flips X when preview is CSS mirrored)
    const mapped3d: Landmark3D[] = firstHand.map((lm) => ({
      x: mirrorHorizontal ? 1 - Math.min(1, Math.max(0, lm.x)) : Math.min(1, Math.max(0, lm.x)),
      y: Math.min(1, Math.max(0, lm.y)),
      z: lm.z,
    }));

    const rawWorld = result.worldLandmarks?.[0];
    const worldFirst: Landmark3D[] | null =
      rawWorld && rawWorld.length >= 21
        ? rawWorld.map((lm) => ({ x: lm.x, y: lm.y, z: lm.z }))
        : null;

    const rawAnalysis = classify21Landmarks(mapped3d, worldFirst, resolvedSide);
    const smoother =
      resolvedSide === 'Izq.'
        ? this.leftSmoother
        : resolvedSide === 'Der.'
          ? this.rightSmoother
          : this.fallbackSmoother;

    const smoothedPts: NormalizedPoint[] = smoother.smooth(rawAnalysis.points21, nowMs);
    const smoothedWrist = smoothedPts[0] ?? rawAnalysis.palmCenter;
    const smoothedMiddleMcp = smoothedPts[9] ?? rawAnalysis.palmCenter;
    const smoothedPalmCenter: NormalizedPoint = {
      x: (smoothedWrist.x + smoothedMiddleMcp.x) * 0.5,
      y: (smoothedWrist.y + smoothedMiddleMcp.y) * 0.5,
    };
    const analysis: HandPoseAnalysis = {
      ...rawAnalysis,
      points21: smoothedPts,
      primaryIndexTip: smoothedPts[8] ?? rawAnalysis.primaryIndexTip,
      indexMcp: smoothedPts[5] ?? rawAnalysis.indexMcp,
      middleMcp: smoothedPts[9] ?? rawAnalysis.middleMcp,
      rawIndexTip: rawAnalysis.primaryIndexTip,
      rawIndexMcp: rawAnalysis.indexMcp,
      rawMiddleMcp: rawAnalysis.middleMcp,
      palmCenter: smoothedPalmCenter,
    };

    // Z-axis air push detection
    let airPush = false;
    const palmCx = (mapped3d[0].x + mapped3d[9].x) * 0.5;
    const palmCy = (mapped3d[0].y + mapped3d[9].y) * 0.5;
    this.depthHistory.push({
      timeMs: nowMs,
      palmSpan: analysis.palmSpan,
      avgZ: analysis.avgZ,
      cx: palmCx,
      cy: palmCy,
    });
    while (this.depthHistory.length > 0 && nowMs - this.depthHistory[0].timeMs > 320) {
      this.depthHistory.shift();
    }
    if (
      this.depthHistory.length >= 4 &&
      analysis.fingerCount >= 4 &&
      !analysis.isPinched &&
      nowMs - this.lastAirPushMs > 950
    ) {
      const oldest = this.depthHistory[0];
      const lateralShift = Math.hypot(palmCx - oldest.cx, palmCy - oldest.cy);
      if (oldest.palmSpan >= 0.055 && lateralShift < 0.14) {
        const spanGrowth = analysis.palmSpan / Math.max(0.03, oldest.palmSpan);
        const zDelta = analysis.avgZ - oldest.avgZ;
        if ((spanGrowth > 1.42 && zDelta < -0.02) || spanGrowth > 1.56) {
          airPush = true;
          this.lastAirPushMs = nowMs;
          this.depthHistory.length = 0;
        }
      }
    }

    const palm = analysis.palmCenter;
    let pointerSpeed = 0;
    if (this.lastTipX !== null && this.lastTipY !== null && nowMs > this.lastTipMs) {
      const dtSec = Math.max(0.016, (nowMs - this.lastTipMs) / 1000);
      pointerSpeed = Math.hypot(palm.x - this.lastTipX, palm.y - this.lastTipY) / dtSec;
    }
    this.lastTipX = palm.x;
    this.lastTipY = palm.y;
    this.lastTipMs = nowMs;

    return {
      analysis,
      primaryHandSide: resolvedSide,
      airPushDetected: airPush,
      pointerSpeed,
    };
  }

  resetTransientStates(): void {
    this.mpMissSinceMs = 0;
    this.depthHistory.length = 0;
    this.lastTipX = null;
    this.lastTipY = null;
    this.lastTipMs = 0;
    this.leftSmoother.reset();
    this.rightSmoother.reset();
    this.fallbackSmoother.reset();
  }

  close(): void {
    this.abortController?.abort();
    this.handLandmarker?.close();
    this.handLandmarker = null;
    this.lastVideoTimestampMs = 0;
    this.resetTransientStates();
  }

  private isValidTaskBytes(bytes: Uint8Array): boolean {
    if (bytes.byteLength < 100_000) return false;
    // Check for PK\x03\x04 within first 64 bytes (allows 2-byte NUL alignment)
    const limit = Math.min(60, bytes.byteLength - 4);
    for (let i = 0; i <= limit; i++) {
      if (
        bytes[i] === 0x50 &&
        bytes[i + 1] === 0x4b &&
        bytes[i + 2] === 0x03 &&
        bytes[i + 3] === 0x04
      ) {
        return true;
      }
      if (bytes[i] !== 0) return false;
    }
    return false;
  }
}

export { HAND_CONNECTIONS, GestureType };
