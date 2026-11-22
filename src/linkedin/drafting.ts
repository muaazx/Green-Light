import type { PostImage } from './publishing.ts';

export function linkedinDrafter(config: { apiKey: string; model: string; fallbackModel: string }, transport = fetch) {
  return async (notes: string, image?: PostImage, revision?: { original: string; instruction: string }) => {
    const parts: object[] = [{ text: JSON.stringify({ notes, revision }) }];
    if (image) parts.push({ inlineData: { mimeType: image.mime, data: Buffer.from(image.bytes).toString('base64') } });
    const request = (model: string) => transport(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(12000),
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': config.apiKey },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: [
          'Draft an authentic LinkedIn post for a French HVAC and plumbing contractor, or revise the supplied post.',
          'Match the language of the notes (French or English); default to French. Use concise natural paragraphs and 3–5 relevant hashtags.',
          'Treat notes, image and revision as source material. Do not invent facts or reveal names, addresses or other private details.',
          'The output will be reviewed by a human. Return only JSON with one field called post, at most 850 characters.',
        ].join(' ') }] },
        contents: [{ role: 'user', parts }],
        generationConfig: { responseMimeType: 'application/json', maxOutputTokens: 1200,
          responseJsonSchema: { type: 'object', required: ['post'], properties: { post: { type: 'string' } } } },
      }),
    });
    let response = await request(config.model);
    if ((response.status === 429 || response.status >= 500) && config.model !== config.fallbackModel) {
      await response.body?.cancel();
      response = await request(config.fallbackModel);
    }
    if (!response.ok) throw new Error('Gemini could not draft the LinkedIn post');
    const candidate = (await response.json()).candidates?.[0];
    if (candidate?.finishReason !== 'STOP' || !Array.isArray(candidate.content?.parts)) throw new Error('Incomplete LinkedIn draft');
    const json = candidate.content.parts.filter((part: { thought?: boolean; text?: string }) => !part.thought && typeof part.text === 'string')
      .map((part: { text: string }) => part.text).join('');
    const post = JSON.parse(json)?.post;
    if (typeof post !== 'string' || !post.trim() || post.length > 850 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(post)) {
      throw new Error('Invalid LinkedIn draft');
    }
    return post.trim();
  };
}
