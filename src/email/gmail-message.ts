import { createHash } from 'node:crypto';

export interface EmailPayload {
  from?: string;
  to: string;
  subject: string;
  text: string;
  html?: string;
  attachments?: {filename:string;content:Buffer}[];
  replyTo?: string;
  headers?: Record<string, string>;
}

export function emailAddress(value: unknown): string {
  if (typeof value !== 'string' || value.length > 320 || /[\r\n]/.test(value))
    throw new Error('INVALID_EMAIL');
  const result = (/<([^<>]+)>/.exec(value)?.[1] ?? value).trim().toLowerCase();
  if (!/^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(result)) throw new Error('INVALID_EMAIL');
  return result;
}

export function bareEmail(value:string){
 if(/[\u0000-\u001f\u007f]/.test(value))throw Error('INVALID_EMAIL');
 return emailAddress(value);
}
export function validateBusinessMessage(payload:EmailPayload){
 bareEmail(payload.to);if(payload.replyTo)bareEmail(payload.replyTo);
 if(!payload.subject||payload.subject.length>500||/[\u0000-\u001f\u007f]/.test(payload.subject)||typeof payload.text!=='string'||payload.text.length>100_000||
  payload.html!==undefined&&(typeof payload.html!=='string'||payload.html.length>200_000))throw Error('INVALID_EMAIL_CONTENT');
 if(payload.headers&&Object.entries(payload.headers).some(([name,value])=>!['In-Reply-To','References'].includes(name)||typeof value!=='string'||/[\u0000-\u001f\u007f]/.test(value)||value.length>500))throw Error('INVALID_EMAIL_HEADERS');
 if((payload.attachments?.length??0)>10||(payload.attachments??[]).some(a=>!Buffer.isBuffer(a.content)||!a.filename||a.filename.length>200||Buffer.byteLength(a.filename)>180||/[\u0000-\u001f\u007f]/.test(a.filename))||
  (payload.attachments??[]).reduce((total,a)=>total+a.content.length,0)>18*1024*1024)throw Error('INVALID_EMAIL_ATTACHMENTS');
}
const base64=(value:string|Buffer)=>Buffer.from(value).toString('base64').match(/.{1,76}/g)?.join('\r\n')??'';
const encoded=(value:string)=>[...value].reduce<string[]>((parts,char)=>{if(!parts.length||Buffer.byteLength(parts.at(-1)!+char)>42)parts.push(char);else parts[parts.length-1]+=char;return parts;},[]).map(part=>'=?UTF-8?B?'+Buffer.from(part).toString('base64')+'?=').join('\r\n ');
const textPart=(type:string,value:string)=>'Content-Type: '+type+'; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n'+base64(value);
export function gmailRawMessage(from:string,payload:EmailPayload,key:string,createdAt:Date){
 validateBusinessMessage(payload);
 const id=createHash('sha256').update(key).digest('hex'),alternative='greenline-alt-'+id,mixed='greenline-mixed-'+id;
 let body=payload.html===undefined?textPart('text/plain',payload.text):
  'Content-Type: multipart/alternative; boundary="'+alternative+'"\r\n\r\n--'+alternative+'\r\n'+textPart('text/plain',payload.text)+'\r\n--'+alternative+'\r\n'+textPart('text/html',payload.html)+'\r\n--'+alternative+'--';
 if(payload.attachments?.length){
  body='Content-Type: multipart/mixed; boundary="'+mixed+'"\r\n\r\n--'+mixed+'\r\n'+body;
  for(const file of payload.attachments){
   const name=encodeURIComponent(file.filename).replace(/['()*]/g,c=>'%'+c.charCodeAt(0).toString(16).toUpperCase());
   body+='\r\n--'+mixed+'\r\nContent-Type: '+(/\.pdf$/i.test(file.filename)?'application/pdf':'application/octet-stream')+'\r\nContent-Disposition: attachment; filename="attachment"; filename*=UTF-8\'\''+name+'\r\nContent-Transfer-Encoding: base64\r\n\r\n'+base64(file.content);
  }
  body+='\r\n--'+mixed+'--';
 }
 const headers=['From: '+bareEmail(from),'To: '+bareEmail(payload.to),'Subject: '+encoded(payload.subject),'Date: '+createdAt.toUTCString(),'Message-ID: <'+id+'@greenline.example>','MIME-Version: 1.0',
  ...(payload.replyTo?['Reply-To: '+bareEmail(payload.replyTo)]:[]),...Object.entries(payload.headers ?? {}).map(([name,value])=>name+': '+value)];
 return Buffer.from(headers.join('\r\n')+'\r\n'+body+'\r\n').toString('base64url');
}
