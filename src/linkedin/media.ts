import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, rmdir, stat, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { WhatsAppSendConfig } from '../config.ts';
import type { SupabaseConfig } from '../supabase.ts';
import { DeliveryRejected } from '../workflow/workflow.ts';

const mib = 1024 * 1024;
const bucket = 'linkedin-pending-media';
const mediaRules = {
  'image/jpeg': ['image', 8, 'jpg'], 'image/png': ['image', 8, 'png'], 'image/webp': ['image', 8, 'webp'],
  'video/mp4': ['video', 40, 'mp4'],
  'video/quicktime': ['video', 40, 'mov'], 'video/webm': ['video', 40, 'webm'],
  'application/pdf': ['document', 40, 'pdf'],
  'audio/ogg': ['none', 8, 'ogg'], 'audio/mpeg': ['none', 8, 'mp3'], 'audio/mp4': ['none', 8, 'm4a'],
} as const;
export type MediaType = 'none' | 'image' | 'video' | 'document';
export type PostMedia = { type: MediaType; bytes: Uint8Array<ArrayBuffer>; mime: string; filename: string };
export class MediaRejected extends DeliveryRejected {}

export function providerUrl(input: unknown, hostAllowed: (host: string) => boolean) {
  if (typeof input !== 'string') throw new Error('Missing provider upload or download URL');
  const url = new URL(input);
  if (url.protocol !== 'https:' || url.port || url.username || url.password || !hostAllowed(url.hostname)) {
    throw new Error('Unexpected provider media host');
  }
  return url;
}

async function boundedBody(response: Response, limit: number) {
  if (!response.ok || !response.body) throw new Error('Media download failed');
  if (Number(response.headers.get('content-length')) > limit) {
    await response.body.cancel().catch(() => {});
    throw new MediaRejected('The attachment exceeds the allowed file size.');
  }
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > limit) throw new MediaRejected('The attachment exceeds the allowed file size.');
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  if (!size) throw new MediaRejected('The attachment was empty. Please resend it.');
  return Buffer.concat(chunks, size);
}

// Inspect MP4 sample descriptions, skipping media data, to distinguish video codecs.
function isAvcMp4(bytes: Buffer) {
  if (bytes.toString('ascii', 4, 8) !== 'ftyp') return false;
  function find(start: number, end: number, parents: string[]): boolean {
    for (let offset = start; offset + 8 <= end;) {
      const size = bytes.readUInt32BE(offset);
      const kind = bytes.toString('ascii', offset + 4, offset + 8);
      if (size < 8 || offset + size > end) return false;
      if (kind === parents[0]) {
        if (kind === 'stsd' && size >= 16) {
          for (let entry = offset + 16; entry + 8 <= offset + size;) {
            const length = bytes.readUInt32BE(entry);
            if (length < 8 || entry + length > offset + size) break;
            if (['avc1', 'avc3'].includes(bytes.toString('ascii', entry + 4, entry + 8))) return true;
            entry += length;
          }
        } else if (find(offset + 8, offset + size, parents.slice(1))) return true;
      }
      offset += size;
    }
    return false;
  }
  return find(0, bytes.length, ['moov', 'trak', 'mdia', 'minf', 'stbl', 'stsd']);
}

async function encodeVideo(input: Buffer, ffmpeg: string) {
  const directory = await mkdtemp(join(tmpdir(), 'greenline-video-'));
  const source = join(directory, 'source');
  const target = join(directory, 'output.mp4');
  try {
    await writeFile(source, input, { mode: 0o600 });
    await promisify(execFile)(ffmpeg, [
      '-nostdin', '-hide_banner', '-loglevel', 'error', '-threads', '2', '-protocol_whitelist', 'file,pipe',
      '-format_whitelist', 'mov,matroska,webm',
      '-i', source, '-map', '0:v:0', '-map', '0:a:0?', '-map_metadata', '-1', '-map_chapters', '-1',
      '-vf', "scale=w='min(1280,iw)':h='min(1280,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2",
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'fast', '-threads', '2', '-c:a', 'aac', '-movflags', '+faststart',
      '-fs', String(41 * mib), target,
    ], { timeout: 30000, maxBuffer: 65536, windowsHide: true });
    if ((await stat(target)).size > 40 * mib) throw new Error('Converted video exceeds 40 MB');
    const result = await readFile(target);
    if (!isAvcMp4(result)) throw new Error('Invalid converted video');
    return result;
  } finally {
    await Promise.all([unlink(source).catch(() => {}), unlink(target).catch(() => {})]);
    await rmdir(directory).catch(() => {});
  }
}

export async function downloadPostMedia(config: WhatsAppSendConfig, mediaId: string, transport = fetch,
  ffmpeg?: string): Promise<PostMedia> {
  if (!/^\d{1,40}$/.test(mediaId)) throw new MediaRejected('The WhatsApp attachment ID is invalid.');
  const request = (url: string | URL) => transport(url, { redirect: 'error', signal: AbortSignal.timeout(18000),
    headers: { Authorization: 'Bearer ' + config.accessToken } });
  const metadata = await request(`https://graph.facebook.com/${config.graphVersion}/${mediaId}`);
  if (!metadata.ok) throw new MediaRejected('WhatsApp could not retrieve that attachment. Please resend it.');
  const data = await metadata.json();
  const mime = typeof data.mime_type === 'string' ? data.mime_type.split(';')[0].trim().toLowerCase() : '';
  const rule = Object.hasOwn(mediaRules, mime) ? mediaRules[mime as keyof typeof mediaRules] : undefined;
  if (!rule) throw new MediaRejected('Unsupported attachment. Send a JPEG, PNG or WebP image, an H.264 MP4 video, a PDF, or a WhatsApp voice note.');
  const [type, max, extension] = rule;
  if (type === 'video' && mime !== 'video/mp4' && !ffmpeg) {
    throw new MediaRejected('Please export your video as H.264 MP4 under 40 MB. MOV and WebM require video conversion on Quick Desk.');
  }
  if (!(Number(data.file_size) > 0) || Number(data.file_size) > max * mib) {
    throw new MediaRejected(`Please resend as a ${extension.toUpperCase()} file no larger than ${max} MB.`);
  }
  const url = providerUrl(data.url, host => host === 'lookaside.fbsbx.com' || host.endsWith('.fbcdn.net'));
  const bytes = await boundedBody(await request(url), max * mib);
  if (type === 'video' && (mime !== 'video/mp4' || !isAvcMp4(bytes))) {
    if (ffmpeg) {
      try { return { type, bytes: await encodeVideo(bytes, ffmpeg), mime: 'video/mp4', filename: 'attachment.mp4' }; }
      catch { /* Report the supported format rather than exposing converter output. */ }
    }
    throw new MediaRejected('LinkedIn video needs an H.264 MP4 file under 40 MB. Export it as H.264 and resend.');
  }
  if (type === 'document' && bytes.toString('ascii', 0, 5) !== '%PDF-') throw new MediaRejected('Please send a valid PDF under 40 MB.');
  return { type, bytes, mime, filename: `attachment.${extension}` };
}

export function pendingMediaStore(config: SupabaseConfig, transport = fetch) {
  const local = join(tmpdir(), 'greenline-media');
  function request(path: string, method: string, content?: BodyInit, mime?: string) {
    return transport(new URL('/storage/v1/' + path, config.url), {
      method, redirect: 'error', signal: AbortSignal.timeout(20000),
      headers: { apikey: config.secretKey, ...(mime ? { 'Content-Type': mime } : {}),
        ...(method === 'POST' && path.startsWith('object/') ? { 'x-upsert': 'true' } : {}) }, body: content,
    });
  }
  async function ensurePrivate() {
    let status = await request('bucket/' + bucket, 'GET');
    if (status.status === 404 || status.status === 400) {
      await request('bucket', 'POST', JSON.stringify({ id: bucket, name: bucket, public: false, file_size_limit: 40 * mib }), 'application/json');
      status = await request('bucket/' + bucket, 'GET');
    }
    if (!status.ok || (await status.json()).public !== false) throw new Error('Private LinkedIn media bucket unavailable');
  }
  function key(path: string) {
    const match = /^(storage|tmp):([\da-f-]{36})$/.exec(path);
    if (!match) throw new Error('Invalid pending media path');
    return { disk: match[1] === 'tmp', id: match[2] };
  }
  return {
    async save(id: string, media: PostMedia) {
      try {
        await ensurePrivate();
        const response = await request(`object/${bucket}/${id}`, 'POST', media.bytes, media.mime);
        if (!response.ok) throw new Error('Private LinkedIn media upload failed');
        return 'storage:' + id;
      } catch {
        await mkdir(local, { recursive: true, mode: 0o700 });
        await writeFile(join(local, key('tmp:' + id).id), media.bytes, { mode: 0o600 });
        return 'tmp:' + id;
      }
    },
    async load(path: string, type: MediaType, mime: string, filename: string): Promise<PostMedia> {
      const { disk, id } = key(path);
      const bytes = disk ? await readFile(join(local, id))
        : await boundedBody(await request(`object/authenticated/${bucket}/${id}`, 'GET'), 40 * mib);
      return { bytes, type, mime, filename };
    },
    async remove(path: string) {
      const { disk, id } = key(path);
      if (disk) return rm(join(local, id), { force: true });
      const response = await request(`object/${bucket}`, 'DELETE', JSON.stringify({ prefixes: [id] }), 'application/json');
      if (!response.ok && response.status !== 404) throw new Error('Pending LinkedIn media deletion failed');
    },
  };
}
