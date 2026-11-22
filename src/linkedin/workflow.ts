import { randomUUID } from 'node:crypto';
import type { loadConfig } from '../config.ts';
import type { ResolveRecipients } from '../recipients.ts';
import { DeliveryRejected } from '../workflow/workflow.ts';
import type { createWhatsAppSender } from '../whatsapp/cloud.ts';
import type { WhatsAppSocialHandler } from '../whatsapp/webhook.ts';
import { linkedinDrafter } from './drafting.ts';
import { downloadPostImage, linkedinPublisher } from './publishing.ts';
import type { Draft, linkedinStorage } from './storage.ts';

export function linkedinWorkflow(
  store: ReturnType<typeof linkedinStorage>,
  gemini: NonNullable<ReturnType<typeof loadConfig>['linkedinGemini']>,
  whatsappConfig: NonNullable<ReturnType<typeof loadConfig>['whatsappSend']>,
  whatsapp: ReturnType<typeof createWhatsAppSender>,
  recipients: ResolveRecipients,
  transport = fetch,
) {
  const draftPost = linkedinDrafter(gemini, transport);
  const publisher = linkedinPublisher(transport);
  const download = (id: string) => downloadPostImage(whatsappConfig, id, transport);
  const handle: WhatsAppSocialHandler = event => store.event({
    p_message_id: event.messageId, p_owner: event.owner, p_action: event.action,
    p_context: event.context, p_version: event.version ?? null,
    p_text: event.text?.trim().slice(0, 4000).replaceAll('\u0000', '') ?? null, p_media: event.media ?? null,
  });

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
        const image = job.media_id ? await download(job.media_id).catch(error => {
          if (job.status === 'draft') throw error;
          return undefined;
        }) : undefined;
        const post = await draftPost(job.notes, image, job.status === 'revise' ? {
          original: job.post_text!, instruction: job.revision_instruction!,
        } : undefined);
        await store.finish(job, {
          status: 'review', version: randomUUID(), card_id: null, prompt_id: null,
          post_text: post, revision_instruction: null,
        });
        return;
      }
      case 'review': {
        const card = await whatsapp.sendCardToOwner({
          text: `LinkedIn draft · ${connection.linkedin_member_name.slice(0, 55)}\n\n${job.post_text}` +
            (job.media_id ? '\n\nPhoto attached if available at publishing.' : ''),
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
        return 'LinkedIn draft discarded.';
      case 'publish': {
        if (!job.post_text) throw new DeliveryRejected('No reviewed LinkedIn post text');
        let asset;
        if (job.media_id) {
          try { asset = await publisher.upload(connection, await download(job.media_id)); }
          catch { console.warn('LinkedIn image could not be uploaded. Publishing approved text only.'); }
          connection = await current(job);
        }
        const id = await publisher.publish(connection, job.post_text, asset);
        await store.finish(job, { status: 'published', published_id: id });
        return job.media_id && !asset ? 'Published on LinkedIn without the photo.' : 'Published on LinkedIn.';
      }
    }
  }

  async function notify(job: Draft, message: string) {
    await whatsapp.sendTextToOwner(message, job.owner_phone).catch(() => console.warn('LinkedIn WhatsApp confirmation failed'));
  }

  async function run() {
    await store.expire();
    for (let count = 0; count < 8; count++) {
      const job = await store.claim();
      if (!job) return;
      let message;
      try {
        message = await processJob(job);
      } catch (error) {
        const unknown = job.status === 'publish' && !(error instanceof DeliveryRejected);
        await store.finish(job, { status: unknown ? 'unknown' : 'failed' });
        console.warn('LinkedIn workflow job failed', { stage: job.status, outcome: unknown ? 'unknown' : 'failed' });
        message = unknown ? 'LinkedIn publish could not be confirmed. Check your profile before trying again.'
          : job.status === 'publish' ? 'LinkedIn post could not be published. Check the connection in Greenline.'
          : 'LinkedIn draft could not be processed. Please try again.';
      }
      if (message) await notify(job, message);
    }
  }
  return { handle, run };
}
