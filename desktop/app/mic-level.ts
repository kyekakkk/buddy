// Maps analyser time-domain bytes to a 0–100 meter. Silence is a flat 128 and stays at 0.
export function levelFromTimeDomain(samples: Uint8Array): number {
  if (samples.length === 0) return 0;
  let sum = 0;
  for (const sample of samples) {
    const centered = (sample - 128) / 128;
    sum += centered * centered;
  }
  const rms = Math.sqrt(sum / samples.length);
  if (rms < 0.008) return 0;
  return Math.min(100, Math.round(rms * 280));
}
