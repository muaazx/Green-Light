import { randomUUID } from 'node:crypto';
import type { loadConfig } from '../config.ts';
import type { ResolveRecipients } from '../recipients.ts';
import { DeliveryRejected } from '../workflow/workflow.ts';
import type { createWhatsAppSender } from '../whatsapp/cloud.ts';
import type { WhatsAppSocialHandler } from '../whatsapp/webhook.ts';
import { linkedinDrafter } from './drafting.ts';
import { linkedinPublisher } from './publishing.ts';
import { downloadPostMedia, MediaRejected, type pendingMediaStore } from './media.ts';
import { cleanLinkedInPost, linkedinContentHash } from './content.ts';
import type { Draft, linkedinStorage } from './storage.ts';

export function linkedinWorkflow(
  store: ReturnType<typeof linkedinStorage>,
  gemini: NonNullable<ReturnType<typeof loadConfig>['linkedinGemini']>,
  whatsappConfig: NonNullable<ReturnType<typeof loadConfig>['whatsappSend']>,
  whatsapp: ReturnType<typeof createWhatsAppSender>,
  recipients: ResolveRecipients,
  options: { media: ReturnType<typeof pendingMediaStore>; dashboard: string; apiVersion: string; ffmpeg?: string },
  transport = fetch,
) {
  const draftPost = linkedinDrafter(gemini, transport);
  const publisher = linkedinPublisher(transport, options.apiVersion);
  const handle: WhatsAppSocialHandler = async event => {
    const result = await store.event({
      p_message_id: event.messageId, p_owner: event.owner, p_action: event.action,
      p_context: event.context, p_version: event.version ?? null,
      p_text: event.text?.trim().slice(0, 4000).replaceAll('\u0000', '') ?? null, p_media: event.media ?? null,
    });
    if (result !== 'connect_required') return result;
    await whatsapp.sendTextToOwner(`Connect LinkedIn in Greenline before sending an attachment: ${options.dashboard}`, event.owner)
      .catch(() => console.warn('LinkedIn connection reminder could not be sent'));
    return 'recorded';
  };

  async function mediaFor(job: Draft) {
    if (!job.media_id) return;
    if (job.media_storage_path && job.media_mime_type && job.media_filename) {
      return options.media.load(job.media_storage_path, job.media_type, job.media_mime_type, job.media_filename);
    }
    const media = await downloadPostMedia(whatsappConfig, job.media_id, transport, options.ffmpeg);
    const path = await options.media.save(job.id, media);
    const metadata = { media_type: media.type, media_mime_type: media.mime, media_filename: media.filename,
      media_size_bytes: media.bytes.length, media_storage_path: path };
    try {
      await store.checkpoint(job, metadata);
      Object.assign(job, metadata);
    } catch (error) {
      await options.media.remove(path).catch(() => {});
      throw error;
    }
    return media;
  }

  async function cleanMedia(job: Pick<Draft, 'id' | 'media_storage_path'>) {
    if (!job.media_storage_path) return;
    try {
      await options.media.remove(job.media_storage_path);
      await store.clearMedia(job.id, job.media_storage_path);
    } catch {
      console.warn('LinkedIn attachment cleanup will retry');
    }
  }

  async function current(job: Draft) {
    const connection = await store.credentials();
    if (connection?.generation !== job.generation || (await recipients()).whatsapp?.slice(1) !== job.owner_phone) {
      throw new DeliveryRejected('LinkedIn account or WhatsApp owner changed');
    }
    return connection;
  }

  async function processJob(job: Draft): Promise<string | undefined> {
    let connection = await current(job);
    const send = (text: string) => whatsapp.sendTextToOwner(text, job.owner_phone);
    switch (job.status) {
      case 'draft':
      case 'revise': {
        const media = await mediaFor(job);
        const post = await draftPost(job.notes, media, job.status === 'revise' ? {
          original: job.post_text!, instruction: job.revision_instruction!,
        } : undefined);
        await store.finish(job, {
          status: 'review', version: randomUUID(), card_id: null, prompt_id: null,
          post_text: post, revision_instruction: null, content_hash: linkedinContentHash(post, job.media_id),
        });
        return;
      }
      case 'review': {
        const title = `LinkedIn draft · ${connection.linkedin_member_name.slice(0, 55)}`;
        const attachment = job.media_type === 'image' ? 'Photo included if LinkedIn accepts it.'
          : job.media_type === 'video' ? 'Video included.' : job.media_type === 'document' ? 'PDF included.'
          : job.media_mime_type?.startsWith('audio/') ? 'Voice note used to draft a text-only post.' : '';
        const preview = [title, job.post_text, attachment].filter(Boolean).join('\n\n');
        const reference = job.version.slice(0, 8);
        if (preview.length > 1000) await send(`Draft reference: ${reference}\n${preview}`);
        const card = await whatsapp.sendCardToOwner({
          text: preview.length > 1000 ? `Review the full draft marked ${reference}. Publish sends it publicly to LinkedIn.` : preview,
          buttons: ['Publish', 'Edit', 'Reject'].map(title => ({
            id: `greenline-post:${job.version}:${title.toLowerCase()}`, title,
          })),
        }, job.owner_phone);
        await store.finish(job, { card_id: card });
        return;
      }
      case 'prompt': {
        const prompt = await send('Reply with the changes you want to make to this LinkedIn draft.');
        await store.finish(job, { status: 'awaiting_edit', prompt_id: prompt });
        return;
      }
      case 'reject':
        await store.finish(job, { status: 'rejected' });
        await cleanMedia(job);
        return 'LinkedIn draft discarded.';
      case 'publish': {
        if (!job.post_text) throw new DeliveryRejected('No reviewed LinkedIn post text');
        if (cleanLinkedInPost(job.post_text) !== job.post_text) {
          await store.finish(job, { status: 'review' });
          return 'This draft needs a fresh review. Tap Edit to update it before publishing.';
        }
        const hash = linkedinContentHash(job.post_text, job.media_id);
        if (job.content_hash && job.content_hash !== hash) throw new MediaRejected('The draft changed. Please create a fresh approval.');
        const reservation = await store.reserve(job, hash);
        if (reservation !== 'reserved') {
          await store.finish(job, { status: 'review' });
          if (reservation.startsWith('cooldown:')) return `LinkedIn cooldown is active. Wait ${reservation.split(':')[1]} minute(s), then tap Publish again.`;
          if (reservation === 'duplicate') return 'A matching LinkedIn post was already published or attempted in the past 24 hours.';
          if (reservation === 'daily_limit') return 'Daily LinkedIn limit reached. Tap Publish again once fewer than five posts are in the last 24 hours.';
          return 'LinkedIn publishing is busy or disconnected. Check Greenline and try again.';
        }
        let attachment;
        let intendedImage = false;
        let publishing = false;
        try {
          if (job.media_id && (job.media_type !== 'none' || !job.media_mime_type)) {
            const media = await mediaFor(job);
            intendedImage = media?.type === 'image';
            if (media && media.type !== 'none') {
              try { attachment = await publisher.upload(connection, media); }
              catch (error) {
                if (!intendedImage) throw error;
                console.warn('LinkedIn image upload failed. Publishing approved text with the previewed image fallback.');
              }
            }
          }
          connection = await current(job);
          publishing = true;
          const id = await publisher.publish(connection, job.post_text, attachment);
          await store.finish(job, { status: 'published', published_id: id, published_at: new Date().toISOString() });
        } catch (error) {
          if (!publishing || error instanceof DeliveryRejected) await store.checkpoint(job, { publish_reserved_at: null });
          if (!publishing && !(error instanceof DeliveryRejected)) throw new MediaRejected('LinkedIn could not prepare the attachment. Please resend it.');
          throw error;
        }
        await cleanMedia(job);
        return intendedImage && !attachment ? 'Published on LinkedIn without the photo.' : 'Published on LinkedIn.';
      }
    }
  }

  async function notify(job: Draft, message: string) {
    await whatsapp.sendTextToOwner(message, job.owner_phone).catch(() => console.warn('LinkedIn WhatsApp confirmation failed'));
  }

  async function run() {
    await store.expire();
    for (const job of await store.mediaToClean()) await cleanMedia(job);
    for (let count = 0; count < 8; count++) {
      const job = await store.claim();
      if (!job) return;
      let message;
      try {
        message = await processJob(job);
      } catch (error) {
        const unknown = job.status === 'publish' && !(error instanceof DeliveryRejected);
        await store.finish(job, { status: unknown ? 'unknown' : 'failed' });
        await cleanMedia(job);
        console.warn('LinkedIn workflow job failed', { stage: job.status, outcome: unknown ? 'unknown' : 'failed' });
        message = error instanceof MediaRejected ? error.message
          : unknown ? 'LinkedIn publish could not be confirmed. Check your profile before trying again.'
          : job.status === 'publish' ? 'LinkedIn post could not be published. Check the connection in Greenline.'
          : 'LinkedIn draft could not be processed. Please try again.';
      }
      if (message) await notify(job, message);
    }
  }
  return { handle, run };
}
