import { setTimeout as delay } from 'node:timers/promises';
import { DeliveryRejected } from '../workflow/workflow.ts';
import { MediaRejected, providerUrl, type PostMedia } from './media.ts';
import type { Connection } from './storage.ts';

type Member = Connection & { token: string };
type Attachment = { type: 'image' | 'video' | 'document'; urn: string };

export function linkedinPublisher(transport = fetch, version = '202609') {
  function request(path: string, token: string, body?: object, timeout = 12000) {
    return transport('https://api.linkedin.com/' + path, {
      method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(timeout),
      headers: {
        Authorization: 'Bearer ' + token, 'X-Restli-Protocol-Version': '2.0.0',
        'Content-Type': 'application/json', ...(path.startsWith('rest/') ? { 'LinkedIn-Version': version } : {}),
      },
      body: body && JSON.stringify(body),
    });
  }

  async function waitForMedia(path: string, token: string, status: (data: Record<string, unknown>) => unknown) {
    const deadline = Date.now() + 20_000;
    for (let wait = 500; Date.now() < deadline; wait = Math.min(wait * 2, 3000)) {
      const response = await request(path, token, undefined, Math.min(4000, Math.max(1, deadline - Date.now())));
      if (!response.ok) throw new Error('LinkedIn asset status failed');
      const state = status(await response.json());
      if (state === 'AVAILABLE') return;
      if (typeof state === 'string' && /FAILED|ERROR|ABANDONED/.test(state)) throw new Error('LinkedIn rejected the media');
      await delay(Math.min(wait, Math.max(0, deadline - Date.now())));
    }
    throw new Error('LinkedIn media processing timed out');
  }

  async function upload(member: Member, media: PostMedia): Promise<Attachment> {
    if (media.type === 'none') throw new Error('This media is used for drafting only');
    const document = media.type === 'document';
    const registration = await request(document ? 'rest/documents?action=initializeUpload' : 'v2/assets?action=registerUpload',
      member.token, document ? { initializeUploadRequest: { owner: member.linkedin_member_urn } } : {
        registerUploadRequest: {
          owner: member.linkedin_member_urn,
          recipes: ['urn:li:digitalmediaRecipe:feedshare-' + media.type],
          serviceRelationships: [{ relationshipType: 'OWNER', identifier: 'urn:li:userGeneratedContent' }],
          supportedUploadMechanism: [media.type === 'video' ? 'SINGLE_REQUEST_UPLOAD' : 'SYNCHRONOUS_UPLOAD'],
          ...(media.type === 'video' ? { fileSize: media.bytes.length } : {}),
        },
      });
    if (!registration.ok) throw new Error('LinkedIn media registration failed');
    const { value } = await registration.json();
    const urn: unknown = document ? value?.document : value?.asset;
    const pattern = document ? /^urn:li:document:[\w-]+$/ : /^urn:li:digitalmediaAsset:[\w-]+$/;
    if (typeof urn !== 'string' || !pattern.test(urn)) throw new Error('Invalid LinkedIn asset');
    const uploadInfo = value?.uploadMechanism?.['com.linkedin.digitalmedia.uploading.MediaUploadHttpRequest'];
    const url = providerUrl(document ? value?.uploadUrl : uploadInfo?.uploadUrl,
      host => host === 'api.linkedin.com' || host === 'www.linkedin.com');
    const sent = await transport(url, { method: 'PUT', redirect: 'error', signal: AbortSignal.timeout(20000),
      headers: { Authorization: 'Bearer ' + member.token, 'Content-Type': media.type === 'video' ? 'application/octet-stream' : media.mime },
      body: media.bytes });
    if (!sent.ok) throw new Error('LinkedIn media upload failed');
    if (media.type === 'video') {
      const id = urn.slice('urn:li:digitalmediaAsset:'.length);
      await waitForMedia('v2/assets/' + encodeURIComponent(id), member.token, data => {
        const recipes = data.recipes;
        if (!Array.isArray(recipes)) return data.status;
        return recipes.find(recipe => recipe?.recipe === 'urn:li:digitalmediaRecipe:feedshare-video')?.status ?? data.status;
      });
    }
    if (document) await waitForMedia('rest/documents/' + encodeURIComponent(urn), member.token, data => data.status);
    return { type: media.type, urn };
  }

  return {
    async upload(member: Member, media: PostMedia) {
      try {
        return await upload(member, media);
      } catch {
        const guidance = media.type === 'video' ? 'Export as H.264 MP4 under 40 MB and resend.'
          : media.type === 'document' ? 'Check that LinkedIn document publishing is available and resend a valid PDF under 40 MB.'
          : 'Try a JPEG or PNG under 8 MB.';
        throw new MediaRejected('LinkedIn could not prepare the ' + media.type + '. ' + guidance);
      }
    },
    async publish(connection: Member, text: string, attachment?: Attachment) {
      const title = text.split('\n')[0].slice(0, 100);
      const document = attachment?.type === 'document';
      const response = await request(document ? 'rest/posts' : 'v2/ugcPosts', connection.token, document ? {
        author: connection.linkedin_member_urn, commentary: text, visibility: 'PUBLIC',
        distribution: { feedDistribution: 'MAIN_FEED', targetEntities: [], thirdPartyDistributionChannels: [] },
        lifecycleState: 'PUBLISHED', isReshareDisabledByAuthor: false,
        content: { media: { title, id: attachment.urn } },
      } : {
        author: connection.linkedin_member_urn, lifecycleState: 'PUBLISHED',
        specificContent: { 'com.linkedin.ugc.ShareContent': {
          shareCommentary: { text }, shareMediaCategory: attachment ? attachment.type.toUpperCase() : 'NONE',
          ...(attachment ? { media: [{ status: 'READY', media: attachment.urn, title: { text: title } }] } : {}),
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
