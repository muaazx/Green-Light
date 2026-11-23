import type { Draft } from './workflow/store.ts';

export type MessageLanguage = 'en' | 'fr';
export const messageLanguage = (language: string): MessageLanguage => language === 'en' ? 'en' : 'fr';
export const compact = (value: string, limit = 120) => Array.from(value.replace(/[\s\p{Cc}]+/gu, ' ').trim()).slice(0, limit).join('');
export const displayName = (email: string, label?: string | null) => label && label !== email
  ? `${compact(label, 55)} (${compact(email, 175)})` : compact(email, 175);

export function cleanEmailReply(body: string) {
  return body.replace(/\r\n?/g, '\n').split('\n').map(line =>
    line.trim().replace(/^#{1,6}\s+/, '').replace(/\*\*([^*]+)\*\*|\*([^*]+)\*/g, (_, bold, italic) => bold ?? italic),
  ).join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

export function messages(language: MessageLanguage) {
  const fr = language === 'fr';
  const pick = (french: string, english: string) => fr ? french : english;
  return {
    email(draft: Draft) {
      const urgent = draft.category === 'urgent';
      const header = urgent ? pick('🚨 *Email client urgent*', '🚨 *Urgent Customer Email*')
        : pick('✉️ *Nouvel email client*', '✉️ *New Customer Email*');
      const from = displayName(draft.recipient, draft.senderLabel);
      const why = draft.summary || (urgent ? pick('Demande qui nécessite une intervention rapide.', 'This inquiry may need immediate attention.')
        : pick('Une demande client attend votre réponse.', 'A customer inquiry is waiting for your reply.'));
      return [
        header + (draft.version > 1 ? pick(' · Réponse mise à jour', ' · Updated reply') : ''),
        `*${pick('De', 'From')}:* ${compact(from, 160)}\n*${pick('Objet', 'Subject')}:* ${compact(draft.subject, 75)}\n*${pick('À retenir', 'Why flagged')}:* ${compact(why, 95)}`,
        `────────\n*${pick('Réponse proposée', 'Suggested Reply')}:*\n${draft.body}`,
        pick('_Approve pour envoyer, Edit pour modifier, Reject pour ignorer._', '_Tap Approve to send, Edit to request changes, or Reject to ignore._'),
      ].join('\n\n');
    },
    emailReceipt(receipt: string, draft: Draft) {
      const recipient = displayName(draft.recipient, draft.senderLabel);
      const subject = compact(draft.subject);
      if (receipt.startsWith('Sent reply to ')) return pick(
        `✅ Réponse envoyée à ${compact(draft.recipient, 160)}.`, `✅ *Email sent* to ${recipient} (${subject}).`);
      if (receipt === 'Failed to send: unconfirmed') return pick(
        "⚠️ Impossible de confirmer l’envoi de l’e-mail. Vérifiez les messages envoyés dans Gmail avant de réessayer.",
        '⚠️ Email delivery could not be confirmed. Check Sent in Gmail before trying again.');
      const failureReasons = {
        gmail_disconnected: pick('Gmail est déconnecté.', 'Gmail is disconnected.'),
        gmail_rejected: pick('Gmail a refusé l’envoi.', 'Gmail rejected the send.'),
        invalid_email: pick('L’adresse ou le contenu de l’e-mail est invalide.', 'The email address or content is invalid.'),
        delivery_disabled: pick('L’envoi est désactivé pour ce brouillon.', 'Sending is disabled for this draft.'),
      };
      const reason = receipt.startsWith('Failed to send: ') ? receipt.slice('Failed to send: '.length) : '';
      if (Object.hasOwn(failureReasons, reason)) {
        return pick("⚠️ Impossible d'envoyer l'e-mail : ", '⚠️ Could not send the email: ') +
          failureReasons[reason as keyof typeof failureReasons];
      }
      if (receipt.startsWith('Failed to send')) return pick(
        "⚠️ Impossible d'envoyer l'e-mail : Gmail a refusé l’envoi ou la connexion est indisponible.",
        `⚠️ *Email could not be sent* to ${recipient} (${subject}). Check Gmail in Quick Desk.`);
      if (receipt.startsWith('Draft discarded')) return this.discarded;
      return receipt.includes('approved') ? pick('✅ Ce brouillon a déjà été approuvé.', '✅ This draft was already approved.')
        : pick('🗑️ Ce brouillon a déjà été écarté.', '🗑️ This draft was already discarded.');
    },
    linkedin(type: string, post: string, attachment = '') {
      const title = type === 'video' ? pick('🎬 *Vidéo LinkedIn*', '🎬 *LinkedIn Video Post*')
        : type === 'image' ? pick('📸 *Photo LinkedIn*', '📸 *LinkedIn Photo Post*')
        : type === 'document' ? pick('📄 *Document LinkedIn*', '📄 *LinkedIn Document Post*')
        : pick('✍️ *Brouillon LinkedIn*', '✍️ *LinkedIn Post Draft*');
      const count = Array.from(post).length;
      return [title, post, attachment, pick(
        `_${count} caractères • Publish pour publier, Edit pour affiner, Reject pour écarter._`,
        `_${count} chars • Tap Publish to post live, Edit to refine, or Reject to discard._`)].filter(Boolean).join('\n\n');
    },
    previewReference: (ref: string) => pick(`Brouillon ${ref} · lisez le texte complet ci-dessus avant de publier.`,
      `Draft ${ref} · Read the full draft above before publishing.`),
    edit: pick('✏️ *Que souhaitez-vous changer ?*\nRépondez avec vos consignes (par exemple _« Faites plus court »_) ou collez le texte exact.',
      '✏️ *What would you like to change?*\nReply with instructions (for example, _“Make it shorter”_) or paste the exact text you want.'),
    editExact: pick('✏️ *Que souhaitez-vous envoyer ?*\nCollez votre réponse exacte (400 caractères maximum).',
      '✏️ *What would you like to send?*\nPaste your exact reply (up to 400 characters).'),
    mediaReceived: pick('⏳ *Pièce jointe reçue !* Je la consulte et prépare votre brouillon LinkedIn.',
      '⏳ *Got your attachment!* I’m reviewing it and preparing your LinkedIn draft.'),
    sandboxProbe: pick('👋 *Test Quick Desk* — appuyez sur un bouton pour vérifier la connexion.',
      '👋 *Quick Desk test* — tap any button to check the connection.'),
    mediaProblem: (detail: string) => pick('Je n’ai pas pu préparer la pièce jointe. Réessayez avec une image ou une note vocale de 8 Mo maximum, ou un MP4 H.264 ou PDF de 40 Mo maximum.', detail),
    published: pick('✅ *Publié sur LinkedIn !* Votre publication est en ligne.', '✅ *Published to LinkedIn!* Your post is now live.'),
    withoutPhoto: pick('✅ *Publié sur LinkedIn*, sans la photo. LinkedIn n’a pas accepté l’image.',
      '✅ *Published to LinkedIn* without the photo. LinkedIn could not attach it.'),
    discarded: pick('🗑️ *Brouillon écarté.* Aucun envoi effectué.', '🗑️ *Draft discarded.* Nothing was sent.'),
    cooldown: (minutes: string) => pick(`⏳ *Pause LinkedIn* — attendez ${minutes} min avant de republier.`,
      `⏳ *LinkedIn cooldown active* — wait ${minutes} min, then tap Publish again.`),
    linkedinNotice: (kind: 'duplicate' | 'limit' | 'busy' | 'review' | 'unknown' | 'publish_failed' | 'draft_failed') => ({
      duplicate: pick('Une publication identique a déjà été envoyée ou tentée ces dernières 24 h.', 'A matching post was already published or attempted in the past 24 hours.'),
      limit: pick('Vous avez atteint la limite LinkedIn de cinq publications en 24 h. Réessayez plus tard.', 'You’ve reached the LinkedIn limit of five posts in 24 hours. Try again later.'),
      busy: pick('LinkedIn est occupé ou déconnecté. Ouvrez Quick Desk pour vérifier.', 'LinkedIn is busy or disconnected. Check Quick Desk and try again.'),
      review: pick('Ce brouillon doit être mis à jour. Appuyez sur Edit avant de publier.', 'This draft needs a fresh review. Tap Edit before publishing.'),
      unknown: pick('Publication non confirmée. Vérifiez votre profil avant de réessayer.', 'I couldn’t confirm the post. Check your LinkedIn profile before trying again.'),
      publish_failed: pick('La publication n’a pas abouti. Vérifiez votre connexion LinkedIn.', 'I couldn’t publish this post. Check your LinkedIn connection.'),
      draft_failed: pick('Je n’ai pas pu préparer ce brouillon. Réessayez avec une nouvelle note.', 'I couldn’t prepare this draft. Try again with a fresh note.'),
    })[kind],
    attachment: (kind: string) => kind === 'image' ? pick('Photo jointe si LinkedIn l’accepte.', 'Photo included if LinkedIn accepts it.')
      : kind === 'video' ? pick('Vidéo jointe.', 'Video included.') : kind === 'document' ? pick('PDF joint.', 'PDF included.')
      : kind === 'audio' ? pick('Note vocale utilisée pour un post texte.', 'Voice note used to draft a text-only post.') : '',
    connect: (url: string) => pick(`Connectez LinkedIn dans Quick Desk, puis renvoyez votre pièce jointe : ${url}`,
      `Connect LinkedIn in Quick Desk, then send your attachment again: ${url}`),
    help: pick('👋 *Un coup de main ?*\n• agenda — planning du jour\n• post: <note> ou une photo, vidéo ou note vocale — brouillon LinkedIn\n• Répondez à une carte pour reprendre votre brouillon.',
      '👋 *What can I help with?*\n• agenda — today’s schedule\n• post: <note> or send a photo, video, or voice note — draft a LinkedIn post\n• Reply to a card to follow up on its draft.'),
    urgentSms(sender: string, summary: string, hasReview: boolean) {
      const follow = hasReview ? pick(' Brouillon prévu sur WhatsApp.', ' Reply card queued for WhatsApp.') : '';
      return `🚨 Quick Desk — ${pick('URGENCE', 'URGENT')}: ${compact(sender, 85)} — ${compact(summary, 115)}.${follow}`;
    },
    reconnect: (integration: string, url: string, sms = false) => pick(
      `${sms ? '⚠️ Quick Desk — ALERTE:' : '⚠️ *Connexion à renouveler*'} ${integration} a besoin de vous : ${url}`,
      `${sms ? '⚠️ Quick Desk — ALERT:' : '⚠️ *Connection needs attention*'} Reconnect ${integration} in Quick Desk: ${url}`),
    job(minutes: number, title: string, time: string, location: string, tight: boolean) {
      return [pick(`📍 *Rendez-vous dans ${minutes} min*`, `📍 *Upcoming Job in ${minutes} min*`),
        `*${pick('Intervention', 'Job')}:* ${title}\n*${pick('Heure', 'Time')}:* ${time}`,
        location ? `*${pick('Lieu', 'Location')}:* ${location}\nhttps://maps.google.com/?q=${encodeURIComponent(location)}` : '',
        tight ? pick('⚠️ *Planning serré :* moins de 20 min après le rendez-vous précédent.',
          '⚠️ *Tight schedule:* less than 20 min after the previous job.') : '',
      ].filter(Boolean).join('\n\n');
    },
    pending: (email: number, linkedin: number) => pick(`À valider : ${email} email(s) et ${linkedin} post(s) LinkedIn.`,
      `Awaiting review: ${email} email(s) and ${linkedin} LinkedIn post(s).`),
    nudge: (name?: string) => name
      ? pick(`⏰ *Un petit rappel :* la réponse à ${compact(name)} attend votre validation plus haut.`,
        `⏰ *Reminder:* Your reply to ${compact(name)} is still waiting for approval above.`)
      : pick('⏰ *Un petit rappel :* un brouillon LinkedIn attend votre validation plus haut.',
        '⏰ *Reminder:* A LinkedIn draft is still waiting for approval above.'),
    nudgeBatch: (emails: number, linkedin: number) => {
      const pending = emails && linkedin
        ? pick(`${emails} réponse(s) client et ${linkedin} brouillon(s) LinkedIn`, `${emails} customer replies and ${linkedin} LinkedIn drafts`)
        : emails ? pick(`${emails} réponses clients`, `${emails} customer replies`)
        : pick(`${linkedin} brouillons LinkedIn`, `${linkedin} LinkedIn drafts`);
      return pick(`⏰ *Un petit rappel :* ${pending} attendent votre validation plus haut. Répondez « vider » pour tout ignorer.`,
        `⏰ *Reminder:* ${pending} are waiting for approval above. Reply “clear” to dismiss all.`);
    },
    pendingCleared: (count: number) => pick(`🗑️ Tous les brouillons en attente (${count}) ont été ignorés.`,
      `🗑️ All pending drafts (${count}) were dismissed.`),
    recap: (emails: number, posts: number, pending: string, tomorrow?: string | null) => [
      pick('🌙 *Votre journée en bref*', '🌙 *Your day at a glance*'),
      pick(`• Emails envoyés : ${emails}\n• Publications LinkedIn : ${posts}`, `• Customer replies sent: ${emails}\n• LinkedIn posts published: ${posts}`),
      pending,
      tomorrow === null ? pick('Le planning de demain n’est pas disponible.', 'Tomorrow’s schedule is unavailable.')
        : tomorrow ? pick(`📍 Premier rendez-vous demain : ${tomorrow}.`, `📍 First job tomorrow: ${tomorrow}.`)
        : pick('Aucun premier rendez-vous confirmé pour demain.', 'No first job confirmed for tomorrow.'),
    ].join('\n\n'),
  };
}
