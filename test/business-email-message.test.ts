import {test} from 'node:test';
import assert from 'node:assert/strict';
import {gmailRawMessage,validateBusinessMessage} from '../src/email/gmail-message.ts';
test('Gmail MIME preserves Unicode, HTML, attachments and replies without trusting From headers',()=>{
 const payload={to:'Client <client@example.test>',subject:'Résumé – 日本語',text:'Hello\nNext line',html:'<p>Hello</p>',replyTo:'reply@example.test',headers:{'In-Reply-To':'<original@example.test>'},attachments:[{filename:'Invoice 日本語.pdf',content:Buffer.from('%PDF-test')}]};
 const raw=gmailRawMessage('business@example.test',payload,'delivery-key',new Date('2026-11-16T00:00:00Z')),mime=Buffer.from(raw,'base64url').toString();
 assert.match(mime,/From: business@example.test\r\nTo: client@example.test/);assert.match(mime,/Reply-To: reply@example.test/);assert.match(mime,/multipart\/mixed/);assert.match(mime,/multipart\/alternative/);assert.match(mime,/filename\*=UTF-8''Invoice%20/);assert.match(mime,new RegExp(Buffer.from('%PDF-test').toString('base64')));
 const subject=mime.match(/Subject: ([\s\S]*?)\r\nDate:/)![1].replace(/\r\n /g,'').replace(/=\?UTF-8\?B\?([^?]+)\?=/g,(_all,b64)=>Buffer.from(b64,'base64').toString());
 assert.equal(subject,payload.subject);assert.ok(mime.split('\r\n').every(line=>line.length<=998));
 assert.equal(gmailRawMessage('business@example.test',payload,'delivery-key',new Date('2026-11-16T00:00:00Z')),raw);
});
test('Gmail rejects address/header/file injection and oversized or malformed attachments before transport',()=>{
 const payload={to:'client@example.test',subject:'Invoice',text:'Approved only.'};
 for(const patch of [{to:'client@example.test\r\nBcc: other@example.test'},{subject:'Invoice\r\nBcc: other@example.test'},{headers:{Bcc:'other@example.test'}},{headers:{'In-Reply-To':'<id>\u0001'}},{attachments:[{filename:'invoice\r\nBcc.pdf',content:Buffer.from('bad')}]},{attachments:[{filename:'file.pdf',content:'not-a-buffer'}]}])assert.throws(()=>validateBusinessMessage({...payload,...patch} as Parameters<typeof validateBusinessMessage>[0]));
});
