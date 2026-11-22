import { createHash } from 'node:crypto';
import { MediaRejected } from './media.ts';

const bannedTags = new Set(['followforfollow', 'like4like', 'viral', 'f4f', 'l4l', 'follow4follow', 'likeforlike']);
const bait = /\b(?:comment\s+["'“”]?(?:yes|oui)["'“”]?\s+below|follow for follow|like for like|commentez\s+["'“”]?oui["'“”]?\s+ci-dessous)\b/giu;

export function cleanLinkedInPost(raw: string, english = false) {
  const tags = new Map<string, string>();
  const body = raw.normalize('NFKC')
    .replace(/\[([^\]\n]+)\]\([^\)\n]+\)/g, '$1')
    .replace(/(?:[a-z][a-z\d+.-]*:\/\/|www\.)\S+|\b(?:[\p{L}\p{N}-]+\.)+[\p{L}]{2,63}\b\S*/giu, '')
    .replace(bait, '')
    .replace(/#[\p{L}\p{N}_]+/gu, tag => {
      const key = tag.slice(1).toLowerCase();
      if (!bannedTags.has(key) && !tags.has(key) && tags.size < 5 && tag.length <= 45) tags.set(key, tag);
      return '';
    })
    .replace(/\b[A-Z]{5,}\b/g, word => word[0] + word.slice(1).toLowerCase())
    .replace(/[\t ]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  for (const tag of english ? ['#HVAC', '#Plumbing', '#FieldService'] : ['#Chauffage', '#Plomberie', '#Intervention']) {
    if (tags.size < 3 && !tags.has(tag.slice(1).toLowerCase())) tags.set(tag.slice(1).toLowerCase(), tag);
  }
  const post = body + '\n\n' + [...tags.values()].join(' ');
  if (!body || post.length > 2800 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(post)) {
    throw new MediaRejected('The LinkedIn draft needs valid text under 2,800 characters. Please revise it.');
  }
  return post;
}

export function linkedinContentHash(text: string, mediaId: string | null) {
  const normalized = text.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
  return createHash('sha256').update(JSON.stringify([normalized, mediaId ?? ''])).digest('hex');
}
