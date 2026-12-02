import { app } from 'electron';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, rm, readdir, statfs, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { getFfmpegPath } from './ffmpegBinary';
import { buildAudioArgs, buildScaleFilter, buildVideoCodecArgs } from './buildArgs';
import { resolveVideoCodecCandidates } from './hardwareEncoders';
import { getFormat, VIDEO_CODECS } from '@shared/formats';
import { AI_UPSCALE_MODEL_SCALE } from '@shared/aiUpscale';
import type { JobSettings, MediaInfo } from '@shared/types';

export function getRealesrganPaths(): { binary: string; modelsDir: string } {
  const binaryName = process.platform === 'win32' ? 'realesrgan-ncnn-vulkan.exe' : 'realesrgan-ncnn-vulkan';
  const base = app.isPackaged
    ? path.join(process.resourcesPath, 'realesrgan')
    : path.join(app.getAppPath(), 'vendor', 'realesrgan');
  return { binary: path.join(base, binaryName), modelsDir: path.join(base, 'models') };
}

export function isAiUpscaleAvailable(): boolean {
  const { binary, modelsDir } = getRealesrganPaths();
  return existsSync(binary) && existsSync(path.join(modelsDir, 'realesrgan-x4plus.bin'));
}

export interface AiUpscaleJob {
  inputPath: string;
  outputPath: string;
  settings: JobSettings;
  durationSec: number;
}

export interface AiUpscaleProgress {
  phase: string;
  percent: number;
}

export interface AiUpscaleHandle {
  /** Wird vor jedem gestarteten Kindprozess aufgerufen, damit Pause/Abbrechen ihn erreichen kann. */
  registerProcess: (proc: ChildProcessWithoutNullStreams | null) => void;
  isCanceled: () => boolean;
}

class CanceledError extends Error {}

function parseProgressLine(chunk: string): number | undefined {
  let outTimeSec: number | undefined;
  for (const line of chunk.split('\n')) {
    const idx = line.indexOf('=');
    if (idx === -1) continue;
    const key = line.slice(0, idx).trim();
    if (key === 'out_time_ms') {
      const raw = Number(line.slice(idx + 1).trim());
      if (Number.isFinite(raw)) outTimeSec = raw / 1_000_000;
    }
  }
  return outTimeSec;
}

async function runFfmpegStage(
  args: string[],
  handle: AiUpscaleHandle,
  onPercent: (percent01: number) => void
): Promise<void> {
  if (handle.isCanceled()) throw new CanceledError();
  const proc = spawn(getFfmpegPath(), args, { windowsHide: true });
  handle.registerProcess(proc);

  let stdoutBuffer = '';
  let stderrTail = '';
  proc.stdout.on('data', (data: Buffer) => {
    stdoutBuffer += data.toString('utf8');
    const chunks = stdoutBuffer.split('progress=');
    stdoutBuffer = chunks.pop() ?? '';
    for (const chunk of chunks) {
      const outTimeSec = parseProgressLine(chunk);
      if (outTimeSec !== undefined) onPercent(outTimeSec);
    }
  });
  proc.stderr.on('data', (data: Buffer) => {
    stderrTail += data.toString('utf8');
    if (stderrTail.length > 4000) stderrTail = stderrTail.slice(-4000);
  });

  const code = await new Promise<number | null>((resolve, reject) => {
    proc.on('error', reject);
    proc.on('close', resolve);
  });
  handle.registerProcess(null);

  if (handle.isCanceled()) throw new CanceledError();
  if (code !== 0) throw new Error(stderrTail.trim().split('\n').pop() || `FFmpeg-Schritt fehlgeschlagen (Code ${code}).`);
}

async function runRealesrganStage(
  framesInDir: string,
  framesOutDir: string,
  handle: AiUpscaleHandle,
  onPercent: (percent01: number) => void
): Promise<void> {
  if (handle.isCanceled()) throw new CanceledError();
  const { binary, modelsDir } = getRealesrganPaths();
  if (!existsSync(binary)) {
    throw new Error('Das KI-Upscaling-Modell wurde nicht gefunden. Bitte die App neu installieren.');
  }

  const totalFrames = (await readdir(framesInDir)).length;
  const proc = spawn(
    binary,
    ['-i', framesInDir, '-o', framesOutDir, '-n', 'realesrgan-x4plus', '-s', String(AI_UPSCALE_MODEL_SCALE), '-m', modelsDir, '-f', 'png'],
    { windowsHide: true }
  );
  handle.registerProcess(proc);

  let stderrTail = '';
  proc.stderr?.on('data', (data: Buffer) => {
    stderrTail += data.toString('utf8');
    if (stderrTail.length > 4000) stderrTail = stderrTail.slice(-4000);
  });

  const pollInterval = setInterval(() => {
    readdir(framesOutDir)
      .then((files) => onPercent(totalFrames > 0 ? files.length / totalFrames : 0))
      .catch(() => undefined);
  }, 700);

  const code = await new Promise<number | null>((resolve, reject) => {
    proc.on('error', reject);
    proc.on('close', resolve);
  }).finally(() => clearInterval(pollInterval));
  handle.registerProcess(null);

  if (handle.isCanceled()) throw new CanceledError();
  if (code !== 0) throw new Error(stderrTail.trim().split('\n').pop() || `KI-Upscaling fehlgeschlagen (Code ${code}).`);
}

// Pro Block liegen gleichzeitig nur die Einzelbilder dieses Blocks (Original +
// 4x hochskaliert) als PNG auf der Platte. Ohne diese Begrenzung braucht ein
// 25-Minuten-Video mehrere hundert GB Zwischenspeicher und füllt das Laufwerk.
const CHUNK_BUDGET_BYTES = 3 * 1024 ** 3;
const SAFETY_MARGIN_BYTES = 2 * 1024 ** 3;
const MIN_CHUNK_FRAMES = 8;
const MAX_CHUNK_FRAMES = 600;
const PNG_BYTES_PER_PIXEL = 2; // bewusst großzügig geschätzt (echtes Bildmaterial komprimiert schlechter als Testbilder)

export function planChunkFrames(width: number, height: number): number {
  const override = Number(process.env.FFKONV_AI_CHUNK_FRAMES); // nur für Tests
  if (Number.isInteger(override) && override > 0) return override;
  const inBytes = width * height * PNG_BYTES_PER_PIXEL;
  const perFrame = inBytes + inBytes * AI_UPSCALE_MODEL_SCALE ** 2;
  return Math.min(MAX_CHUNK_FRAMES, Math.max(MIN_CHUNK_FRAMES, Math.floor(CHUNK_BUDGET_BYTES / perFrame)));
}

async function assertFreeSpace(dir: string, neededBytes: number): Promise<void> {
  const info = await statfs(dir);
  const free = info.bavail * info.bsize;
  if (free < neededBytes) {
    const gb = (n: number) => (n / 1024 ** 3).toFixed(1);
    throw new Error(
      `Zu wenig freier Speicherplatz für das KI-Upscaling: ca. ${gb(neededBytes)} GB benötigt, nur ${gb(free)} GB frei auf dem Laufwerk des Temp-Ordners.`
    );
  }
}

async function resetDir(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
}

/**
 * Räumt Zwischenordner früherer Läufe auf, die nach einem Absturz oder
 * erzwungenen Beenden übrig geblieben sind (können mehrere GB groß sein).
 */
export async function cleanupStaleAiTempDirs(): Promise<void> {
  const entries = await readdir(tmpdir()).catch(() => [] as string[]);
  await Promise.all(
    entries.filter((e) => e.startsWith('ffkonv-ai-')).map((e) => rm(path.join(tmpdir(), e), { recursive: true, force: true }).catch(() => undefined))
  );
}

/**
 * Mehrstufige Pipeline für echtes KI-Upscaling. Das Video wird blockweise
 * verarbeitet: Frames des Blocks extrahieren → Real-ESRGAN (neuronales Netz,
 * 4x) → Block in der Zielauflösung zu einem Segment kodieren → Frames löschen.
 * Am Ende werden die Segmente verlustfrei zusammengesetzt und mit dem
 * Original-Audio verbunden. Deutlich langsamer als FFmpeg-Filter-Skalierung,
 * dafür mit echter Detailrekonstruktion statt reiner Interpolation.
 */
export async function runAiUpscalePipeline(
  job: AiUpscaleJob,
  mediaInfo: MediaInfo,
  onProgress: (progress: AiUpscaleProgress) => void,
  handle: AiUpscaleHandle
): Promise<'success' | 'canceled'> {
  const tempRoot = await mkdtemp(path.join(tmpdir(), 'ffkonv-ai-'));
  const framesInDir = path.join(tempRoot, 'in');
  const framesOutDir = path.join(tempRoot, 'out');

  try {
    const fps = settingsFps(job.settings, mediaInfo);
    const format = getFormat(job.settings.formatKey);
    const hasAudio = mediaInfo.hasAudio && !job.settings.audio.mute && format.defaultAudioCodec !== 'none';
    const softwareCodec = VIDEO_CODECS[job.settings.videoCodec as keyof typeof VIDEO_CODECS];
    const candidates = resolveVideoCodecCandidates(softwareCodec.ffmpegCodec, job.settings.videoCodec, job.settings.hardwareAcceleration);

    const width = mediaInfo.width ?? 1920;
    const height = mediaInfo.height ?? 1080;
    const chunkFrames = planChunkFrames(width, height);
    const bytesPerChunk = chunkFrames * width * height * PNG_BYTES_PER_PIXEL * (1 + AI_UPSCALE_MODEL_SCALE ** 2);
    await assertFreeSpace(tempRoot, bytesPerChunk + SAFETY_MARGIN_BYTES);

    const totalFrames = Math.max(1, Math.round(job.durationSec * fps));
    const chunkCount = Math.ceil(totalFrames / chunkFrames);
    const segments: string[] = [];
    let producedFrames = 0;
    let candidateIndex = 0; // einmal gefundener funktionierender Encoder gilt für alle weiteren Blöcke

    for (let chunk = 0; chunk < chunkCount; chunk++) {
      if (handle.isCanceled()) throw new CanceledError();
      const isLast = chunk === chunkCount - 1;
      const framesWanted = isLast ? totalFrames - chunk * chunkFrames : chunkFrames;
      // Fortschritt: Block-Anteil von 0-98 %, darin Extrahieren 5 % / Upscaling 85 % / Kodieren 10 %.
      const base = (chunk / chunkCount) * 98;
      const span = 98 / chunkCount;
      const report = (phase: string, stageStart: number, stageLen: number, fraction: number) =>
        onProgress({ phase, percent: base + span * (stageStart + stageLen * Math.min(1, Math.max(0, fraction))) });

      await resetDir(framesInDir);
      await resetDir(framesOutDir);

      report('ai.phase.extract', 0, 0.05, 0);
      const extractArgs = ['-y'];
      if (chunk > 0) extractArgs.push('-ss', ((chunk * chunkFrames) / fps).toFixed(6));
      extractArgs.push('-i', job.inputPath, '-an', '-vf', `fps=${fps}`);
      if (!isLast) extractArgs.push('-frames:v', String(framesWanted));
      extractArgs.push('-progress', 'pipe:1', '-nostats', path.join(framesInDir, 'frame_%06d.png'));
      await runFfmpegStage(extractArgs, handle, (outTimeSec) => report('ai.phase.extract', 0, 0.05, outTimeSec / (framesWanted / fps)));

      const extracted = (await readdir(framesInDir)).length;
      if (extracted === 0) {
        if (chunk === 0) throw new Error('Aus dem Video konnten keine Einzelbilder gelesen werden.');
        break;
      }

      report('ai.phase.upscale', 0.05, 0.85, 0);
      await runRealesrganStage(framesInDir, framesOutDir, handle, (fraction) => report('ai.phase.upscale', 0.05, 0.85, fraction));

      report('ai.phase.encode', 0.9, 0.1, 0);
      const segment = path.join(tempRoot, `seg_${String(chunk).padStart(5, '0')}.mkv`);
      candidateIndex = await encodeSegment(job, framesOutDir, segment, fps, candidates, candidateIndex, handle, (outTimeSec) =>
        report('ai.phase.encode', 0.9, 0.1, outTimeSec / (extracted / fps))
      );
      segments.push(segment);
      producedFrames += extracted;
      await rm(framesInDir, { recursive: true, force: true });
      await rm(framesOutDir, { recursive: true, force: true });
    }

    // Segmente verlustfrei zusammensetzen und Original-Audio ergänzen (98-100 %).
    onProgress({ phase: 'ai.phase.encode', percent: 98 });
    const listFile = path.join(tempRoot, 'segments.txt');
    await writeFile(listFile, segments.map((f) => `file '${f.replace(/'/g, "'\\''")}'`).join('\n'));
    const mergeArgs = ['-y', '-f', 'concat', '-safe', '0', '-i', listFile];
    if (hasAudio) mergeArgs.push('-i', job.inputPath);
    mergeArgs.push('-map', '0:v');
    if (hasAudio) mergeArgs.push('-map', '1:a');
    mergeArgs.push('-c:v', 'copy', ...buildAudioArgs(job.settings, format));
    // Länge exakt aus der Bildzahl begrenzen: "-shortest" kappt beim Zusammensetzen
    // der Segmente fälschlich die letzten Bilder.
    if (hasAudio) mergeArgs.push('-t', (producedFrames / fps).toFixed(6));
    if (format.muxer) mergeArgs.push('-f', format.muxer);
    mergeArgs.push('-progress', 'pipe:1', '-nostats', job.outputPath);
    await runFfmpegStage(mergeArgs, handle, () => undefined);

    return 'success';
  } catch (error) {
    if (error instanceof CanceledError) return 'canceled';
    throw error;
  } finally {
    handle.registerProcess(null);
    await rm(tempRoot, { recursive: true, force: true }).catch(() => undefined);
  }
}

function settingsFps(settings: JobSettings, mediaInfo: MediaInfo): number {
  if (settings.framerate !== 'original') return settings.framerate;
  return mediaInfo.fps && mediaInfo.fps > 0 ? mediaInfo.fps : 30;
}

/** Kodiert die hochskalierten Frames eines Blocks (Zielauflösung, gewählter Codec) und liefert den funktionierenden Encoder-Index zurück. */
async function encodeSegment(
  job: AiUpscaleJob,
  framesOutDir: string,
  segmentPath: string,
  fps: number,
  candidates: ReturnType<typeof resolveVideoCodecCandidates>,
  startIndex: number,
  handle: AiUpscaleHandle,
  onPercent: (outTimeSec: number) => void
): Promise<number> {
  let lastError: Error | null = null;
  for (let i = startIndex; i < candidates.length; i++) {
    if (handle.isCanceled()) throw new CanceledError();
    const args = ['-y', '-framerate', String(fps), '-i', path.join(framesOutDir, 'frame_%06d.png'), '-an'];
    args.push(...buildVideoCodecArgs(job.settings, candidates[i]));
    const scaleFilter = buildScaleFilter(job.settings);
    if (scaleFilter) args.push('-vf', scaleFilter);
    args.push('-f', 'matroska', '-progress', 'pipe:1', '-nostats', segmentPath);

    try {
      await runFfmpegStage(args, handle, onPercent);
      return i;
    } catch (error) {
      if (error instanceof CanceledError) throw error;
      lastError = error as Error;
    }
  }
  throw lastError ?? new Error('Encodierung fehlgeschlagen.');
}
