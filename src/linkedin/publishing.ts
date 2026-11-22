import type { WhatsAppSendConfig } from '../config.ts';
import { DeliveryRejected } from '../workflow/workflow.ts';
import type { Connection } from './storage.ts';

export type PostImage = { bytes: Uint8Array<ArrayBuffer>; mime: string };
const imageLimit = 5 * 1024 * 1024;

function providerUrl(input: unknown, hostAllowed: (host: string) => boolean) {
  if (typeof input !== 'string') throw new Error('Missing provider media URL');
  const url = new URL(input);
  if (url.protocol !== 'https:' || url.port || url.username || url.password || !hostAllowed(url.hostname)) {
    throw new Error('Unexpected provider media host');
  }
  return url;
}

export async function downloadPostImage(config: WhatsAppSendConfig, mediaId: string, transport = fetch): Promise<PostImage> {
  if (!/^\d{1,40}$/.test(mediaId)) throw new Error('Invalid WhatsApp media ID');
  const request = (url: string | URL) => transport(url, { redirect: 'error', signal: AbortSignal.timeout(12000),
    headers: { Authorization: 'Bearer ' + config.accessToken } });
  const metadata = await request(`https://graph.facebook.com/${config.graphVersion}/${mediaId}`);
  if (!metadata.ok) throw new Error('WhatsApp media lookup failed');
  const data = await metadata.json();
  if (!['image/jpeg', 'image/png'].includes(data.mime_type) || Number(data.file_size) > imageLimit) {
    throw new Error('Unsupported WhatsApp image');
  }
  const url = providerUrl(data.url, host => host === 'lookaside.fbsbx.com' || host.endsWith('.fbcdn.net'));
  const response = await request(url);
  if (!response.ok || !response.body || Number(response.headers.get('content-length')) > imageLimit) {
    throw new Error('WhatsApp image download failed');
  }
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > imageLimit) throw new Error('WhatsApp image is too large');
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  if (!size) throw new Error('WhatsApp image is empty');
  return { bytes: Buffer.concat(chunks, size), mime: data.mime_type };
}

export function linkedinPublisher(transport = fetch) {
  function post(path: string, token: string, body: object) {
    return transport('https://api.linkedin.com/v2/' + path, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(12000),
      headers: { Authorization: 'Bearer ' + token, 'X-Restli-Protocol-Version': '2.0.0', 'Content-Type': 'application/json' },
      body: JSON.stringify(body) });
  }
  return {
    async upload(connection: Connection & { token: string }, image: PostImage) {
      const registration = await post('assets?action=registerUpload', connection.token, { registerUploadRequest: {
        owner: connection.linkedin_member_urn, recipes: ['urn:li:digitalmediaRecipe:feedshare-image'],
        serviceRelationships: [{ relationshipType: 'OWNER', identifier: 'urn:li:userGeneratedContent' }],
      } });
      if (!registration.ok) throw new Error('LinkedIn image registration failed');
      const { value } = await registration.json();
      const asset = value?.asset;
      if (typeof asset !== 'string' || !/^urn:li:digitalmediaAsset:[\w-]+$/.test(asset)) throw new Error('Invalid LinkedIn asset');
      const url = providerUrl(value?.uploadMechanism?.['com.linkedin.digitalmedia.uploading.MediaUploadHttpRequest']?.uploadUrl,
        host => host === 'api.linkedin.com' || host === 'www.linkedin.com');
      const upload = await transport(url, { method: 'PUT', redirect: 'error', signal: AbortSignal.timeout(15000),
        headers: { Authorization: 'Bearer ' + connection.token, 'Content-Type': image.mime }, body: image.bytes });
      if (!upload.ok) throw new Error('LinkedIn image upload failed');
      return asset;
    },
    async publish(connection: Connection & { token: string }, text: string, asset?: string) {
      const response = await post('ugcPosts', connection.token, {
        author: connection.linkedin_member_urn, lifecycleState: 'PUBLISHED',
        specificContent: { 'com.linkedin.ugc.ShareContent': {
          shareCommentary: { text }, shareMediaCategory: asset ? 'IMAGE' : 'NONE',
          ...(asset ? { media: [{ status: 'READY', media: asset }] } : {}),
        } },
        visibility: { 'com.linkedin.ugc.MemberNetworkVisibility': 'PUBLIC' },
      });
      if (response.status >= 400 && response.status < 500 && response.status !== 408) {
        throw new DeliveryRejected('LinkedIn rejected the post');
      }
      const id = response.headers.get('x-restli-id');
      if (response.status !== 201 || !id) throw new Error('LinkedIn publish outcome is uncertain');
      return id;
    },
  };
}
