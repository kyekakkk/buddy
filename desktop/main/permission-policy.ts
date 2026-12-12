// The Buddy window may only capture the microphone from this one origin, in the
// main frame, and only for audio. Everything else is denied.

export const BUDDY_ORIGIN = 'http://127.0.0.1:8080';

export type PermissionAttempt = {
  /** Electron permission name, e.g. `media`. */
  permission: string;
  /** Requesting URL or origin, as reported by Electron. */
  origin: string;
  isMainFrame: boolean;
  /** Requested media types; `['audio']` for a plain audio-only request. */
  mediaTypes: readonly string[];
};

export function isTrustedAudioPermission(attempt: PermissionAttempt): boolean {
  if (attempt.permission !== 'media') return false;
  if (!isTrustedMainFrameOrigin(attempt)) return false;
  return attempt.mediaTypes.length > 0 && attempt.mediaTypes.every((type) => type === 'audio');
}

// Copy buttons write the reply text; reading the clipboard is never granted.
export function isTrustedClipboardWrite(attempt: Omit<PermissionAttempt, 'mediaTypes'>): boolean {
  return attempt.permission === 'clipboard-sanitized-write' && isTrustedMainFrameOrigin(attempt);
}

function isTrustedMainFrameOrigin(attempt: Pick<PermissionAttempt, 'origin' | 'isMainFrame'>): boolean {
  return attempt.isMainFrame && originOf(attempt.origin) === BUDDY_ORIGIN;
}

export function isTrustedNavigation(url: string): boolean {
  return originOf(url) === BUDDY_ORIGIN;
}

function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}
