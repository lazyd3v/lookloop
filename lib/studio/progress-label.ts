// Tool progress travels to the chat as the tool's label text only, so the
// percentage is encoded in it. Shared by the server tools and the chat panel.
const SEPARATOR = " · ";
const PERCENT = /^(.*) · (\d{1,2})%$/s;

export function formatProgress(step: string, percent?: number): string {
  return percent === undefined ? step : `${step}${SEPARATOR}${percent}%`;
}

export function parseProgress(label: string): { step: string; percent?: number } {
  const [, step, percent] = PERCENT.exec(label) ?? [];
  return step !== undefined && percent !== undefined ? { step, percent: Number(percent) } : { step: label };
}
