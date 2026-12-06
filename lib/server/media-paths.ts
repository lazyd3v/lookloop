const GB = 1_000_000_000;
export const formatVideoSize = (bytes: number) =>
  bytes >= GB ? `${Number((bytes / GB).toFixed(2))} GB` : `${(bytes / 1_000_000).toFixed(1)} MB`;
export const VIDEO_TYPES = ['video/mp4', 'video/quicktime', 'application/octet-stream'];
const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const clipPath = new RegExp('^clips/' + uuid + '\\.(mp4|mov)$', 'i');
export const validClipPath = (path: string) => clipPath.test(path);
export const validJobId = (id: string) => new RegExp('^' + uuid + '$', 'i').test(id);
export const videoExtension = (name: string) => name.match(/\.(mp4|mov)$/i)?.[1]?.toLowerCase();
