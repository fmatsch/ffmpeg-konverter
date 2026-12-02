import { app } from 'electron';
import type { UpdateInfo } from '@shared/types';

const LATEST_RELEASE_URL = 'https://api.github.com/repos/fmatsch/ffmpeg-konverter/releases/latest';
export const DOWNLOAD_PAGE_URL = 'https://fmatsch.ist/ffmpeg-konverter/';

function parseVersion(version: string): number[] {
  return version.replace(/^v/, '').split('.').map((n) => Number.parseInt(n, 10) || 0);
}

export function isNewer(candidate: string, current: string): boolean {
  const a = parseVersion(candidate);
  const b = parseVersion(current);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff > 0;
  }
  return false;
}

// Hinweis statt Auto-Update: Ohne Apple-Entwicklerzertifikat kann sich eine
// macOS-App nicht selbst ersetzen. Es wird nur die Versionsnummer abgefragt.
export async function checkForUpdate(): Promise<UpdateInfo | null> {
  const current = process.env.FFKONV_TEST_CURRENT_VERSION ?? app.getVersion(); // Test-Schalter
  try {
    const res = await fetch(LATEST_RELEASE_URL, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'ffmpeg-konverter' },
      signal: AbortSignal.timeout(10_000)
    });
    if (!res.ok) return null;
    const { tag_name: tag } = (await res.json()) as { tag_name?: string };
    if (!tag || !isNewer(tag, current)) return null;
    return { version: tag.replace(/^v/, ''), url: DOWNLOAD_PAGE_URL };
  } catch {
    return null; // offline o. Ä. – kein Hinweis, kein Fehler
  }
}
