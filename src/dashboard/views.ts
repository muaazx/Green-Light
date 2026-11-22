import type { loadConfig } from '../config.ts';
import type { Recipients } from '../recipients.ts';

const styles = `
:root{color-scheme:light;--ink:#14251d;--muted:#4d6257;--line:#d5e1d9;--accent:#176247;--surface:#fff;--page:#f4f8f5;font:16px/1.5 system-ui,sans-serif}
*{box-sizing:border-box}body{margin:0;background:var(--page);color:var(--ink)}button,input{font:inherit}button{cursor:pointer}button:disabled{cursor:default}form,p,h1,h2{margin:0}button:focus-visible,input:focus-visible{outline:3px solid #348a64;outline-offset:3px}
.shell{max-width:1120px;margin:auto;padding:clamp(20px,5vw,60px)}.top,.card-head,.actions,.top-actions{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}.top{padding-bottom:22px;border-bottom:1px solid var(--line)}
.brand{display:flex;align-items:center;gap:12px;font-weight:750}.mark{display:grid;place-items:center;width:36px;height:36px;border-radius:10px;background:var(--accent);color:white}.intro{margin:30px 0 24px}.intro h1,.login h1{font-size:clamp(1.8rem,4vw,2.6rem);line-height:1.12;letter-spacing:-.045em}.intro p,.login p{margin-top:8px;color:var(--muted)}
.grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:18px}.card{display:flex;flex-direction:column;gap:14px;background:var(--surface);border:1px solid var(--line);padding:22px;border-radius:15px;min-width:0}.card h2{font-size:1.16rem}.identity{color:var(--muted);overflow-wrap:anywhere;font-size:.9rem}.features{padding-left:20px;margin:0 0 4px;display:grid;gap:6px}.actions{justify-content:flex-start;margin-top:auto;padding-top:12px;border-top:1px solid var(--line)}
.pill{display:inline-flex;padding:4px 10px;border-radius:999px;font-size:.76rem;font-weight:700;background:#edf1ee;color:#40544a}.good{background:#e0f4e8;color:#13563a}.warn{background:#fff1d6;color:#734b09}.button{border:1px solid var(--line);background:#fff;color:var(--ink);padding:7px 13px;border-radius:8px;font-weight:650;font-size:.88rem}.primary{background:var(--accent);border-color:var(--accent);color:white}.danger{color:#8e302d}.button:disabled{background:#f2f5f3;color:#56685e}.flash{padding:10px 14px;border-radius:8px;margin-bottom:18px}
.login{max-width:430px;margin:clamp(32px,12vh,130px) auto;padding:26px;background:white;border:1px solid var(--line);border-radius:15px}.login h1{margin-top:25px}.login form{display:grid;gap:12px;margin-top:22px}.login label{font-weight:650}.login input{min-width:0;width:100%;padding:10px;border:1px solid #8da697;border-radius:8px}.login .flash{margin:16px 0 0}
@media(max-width:680px){.grid{grid-template-columns:1fr}.top-actions{width:100%;justify-content:space-between}}
:root { --ink:#141c2b; --muted:#566274; --line:#e6e9ef; --accent:#101827; --page:#fcfcfd; }
.shell { max-width:1040px; padding:0 clamp(16px,4.5vw,52px); }
.masthead { background:white; border-bottom:1px solid var(--line); }
.top { min-height:68px; padding:8px 0; border:0; }
.mark { width:30px; height:30px; border-radius:8px; font-size:.78rem; }
.intro { margin:38px 0 20px; }
.intro h1 { font-size:clamp(1.75rem,4vw,2.15rem); }
.intro p { font-size:.92rem; }
.flash { border:1px solid #d9f2e5; }
.flash.warn { border-color:#f0dbab; }
.summary { display:grid; grid-template-columns:repeat(3,minmax(0,1fr)); gap:14px; margin:0 0 22px; }
.summary > div, .card, .approval { background:white; border:1px solid var(--line); border-radius:12px; box-shadow:0 2px 9px #141c2b06; }
.summary > div { padding:14px 17px; min-width:0; }
.summary dt,.section-label { color:var(--muted); font-weight:750; font-size:.69rem; letter-spacing:.045em; text-transform:uppercase; }
.summary dd { margin:4px 0 0; font-weight:750; overflow-wrap:anywhere; }
.indicator { color:#087b56; font-size:.75em; }
.grid { gap:16px; }
.card { gap:13px; padding:18px; }
.card-head { justify-content:flex-start; flex-wrap:nowrap; align-items:flex-start; gap:10px; }
.card-head .pill { margin-left:auto; text-align:center; align-self:flex-start; }
.card h2 { font-size:1rem; line-height:1.3; }
.subtitle { color:var(--muted); font-size:.77rem; margin-top:3px; }
.tile { display:grid; place-items:center; flex:0 0 34px; height:34px; font-size:.95rem; font-weight:800; border-radius:9px; background:#eef8f3; color:#087b56; }
.mail { background:#fff0f2; color:#b52243; }.calendar { background:#fff5e6; color:#8e5009; }.social { background:#f2eeff; color:#5940b9; }
.identity { padding:7px 10px; border-radius:7px; background:#f4f5f7; font-size:.79rem; }
.features { list-style:none; padding:0; color:#354156; font-size:.86rem; }
.features li { position:relative; padding-left:20px; }
.features li::before { content:'✓'; position:absolute; left:0; color:#087b56; font-weight:bold; }
.upcoming .features li::before { content:'•'; color:#617088; }
.section-label { margin-bottom:6px; }
.good { background:#e9f9f1; color:#075a40; }
.button { display:inline-flex; align-items:center; justify-content:center; min-height:36px; text-decoration:none; }
.actions form[data-disconnect] { margin-left:auto; }
.actions .danger { border-color:transparent; }
.phone-settings { width:100%; }
.phone-settings summary { cursor:pointer; color:var(--ink); font-weight:650; font-size:.88rem; padding:8px 0; }
.phone-form { display:grid; gap:8px; font-size:.85rem; width:100%; }
.phone-form label { font-weight:650; }
.phone-form input { width:100%; min-height:44px; border:1px solid #9ca6b6; border-radius:8px; padding:8px 10px; font-size:1rem; }
.phone-form button { justify-self:start; }
a:focus-visible { outline:3px solid #348a64; outline-offset:3px; }
.approval { display:flex; align-items:center; gap:10px; margin:18px 0 30px; padding:12px 16px; font-size:.83rem; color:var(--muted); }
.approval strong { color:var(--ink); }
.footer { border-top:1px solid var(--line); color:var(--muted); font-size:.77rem; padding:14px 0; }
@media (max-width:680px) {
  .intro { margin-top:24px; }
  .top-actions { width:auto; }
  .summary { gap:8px; }
  .summary > div { padding:9px; }
  .summary dt { font-size:.62rem; }
  .summary dd { font-size:.82rem; }
  .button { min-height:44px; }
}
@media (max-width:380px) {
  .top { gap:6px; }
  .top-actions { width:100%; }
  .summary { grid-template-columns:1fr; }
  .summary > div { display:flex; align-items:center; justify-content:space-between; gap:8px; }
  .summary dd { margin:0; text-align:right; }
}
`;

function escape(value: string) {
  return value.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);
}

function page(title: string, body: string) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title} | Greenline</title><style>${styles}</style></head><body>${body}</body></html>`;
}

const brand = '<div class="brand"><span class="mark" aria-hidden="true">G</span>Greenline</div>';
export function loginPage(error?: string) {
  return page('Sign in', `<main class="shell"><section class="login">${brand}<h1>Sign in</h1><p>Manage your Greenline connections.</p>
  ${error ? `<div class="flash warn" role="alert">${escape(error)}</div>` : ''}
  <form method="post" action="/login"><label for="password">Owner password</label>
  <input id="password" name="password" type="password" autocomplete="current-password" required>
  <button class="button primary" type="submit">Sign In</button></form></section></main>`);
}

interface DashboardData {
  config: ReturnType<typeof loadConfig>;
  systemReady: boolean;
  mailbox?: { email?: string; calendarEmail?: string; unavailable: boolean };
  canConnect: boolean;
  canSendBrief: boolean;
  canManagePhones: boolean;
  phones?: Recipients | null;
  csrf: string;
  nonce: string;
  query: { connected?: unknown; disconnected?: unknown; error?: unknown; brief_sent?: unknown };
}

function mask(number?: string) { return number ? '•••• ' + escape(number.slice(-4)) : 'Not configured'; }

export function dashboardPage({ config, systemReady, mailbox, canConnect, canSendBrief, canManagePhones, phones, csrf, nonce, query }: DashboardData) {
  const form = (action: string, label: string, style = '', confirm = false) =>
    `<form action="${action}" method="post"${confirm ? ' data-disconnect' : ''}><input type="hidden" name="csrf" value="${csrf}"><button class="button ${style}">${label}</button></form>`;
  const pill = (label: string, type = '') => `<span class="pill ${type}">${label}</span>`;
  const card = (title: string, subtitle: string, icon: string, tone: string, status: string,
    identity: string, features: string[], actions: string) =>
    `<article class="card ${tone === 'social' ? 'upcoming' : ''}">
    <div class="card-head"><span class="tile ${tone}" aria-hidden="true">${icon}</span>
    <div><h2>${title}</h2><p class="subtitle">${subtitle}</p></div>${status}</div>
    <p class="identity">${identity}</p><div><p class="section-label">${tone === 'social' ? 'Planned capabilities' : 'What it does for you'}</p>
    <ul class="features">${features.map(feature => `<li>${feature}</li>`).join('')}</ul></div>
    ${actions ? `<div class="actions">${actions}</div>` : ''}</article>`;
  const flash = query.connected === 'google' ? 'Gmail connected.'
    : query.disconnected === 'google' ? 'Gmail disconnected.'
    : query.connected === 'calendar' ? 'Google Calendar connected.'
    : query.disconnected === 'calendar' ? 'Google Calendar disconnected.'
    : query.brief_sent === 'calendar' ? 'Calendar brief sent to WhatsApp.'
    : query.connected === 'whatsapp' ? 'WhatsApp and urgent SMS numbers saved.'
    : query.disconnected === 'whatsapp' ? 'WhatsApp and urgent SMS disconnected.'
    : query.error === 'invalid_whatsapp_phone' ? 'Enter an international phone number starting with +, followed by 8 to 15 digits.'
    : query.error === 'whatsapp_settings' ? 'Phone settings could not be saved. Try again.'
    : query.error === 'brief' ? 'Calendar brief could not be sent.'
    : query.error === 'calendar_disconnect' ? 'Google Calendar could not be disconnected. Try again.'
    : query.error === 'calendar' ? 'Google Calendar authorization did not complete. Try again.'
    : query.error === 'disconnect' ? 'Gmail could not be disconnected. Try again.'
    : query.error === 'mailbox' ? 'Choose the Gmail mailbox configured for Greenline.'
    : query.error === 'google' ? 'Gmail authorization did not complete. Try again.' : '';
  const gmailBadge = mailbox?.unavailable ? pill('Unavailable', 'warn') : mailbox?.email ? pill('Connected', 'good') : pill('Disconnected');
  const gmailActions = canConnect
    ? form('/dashboard/integrations/google/connect', mailbox?.email ? 'Reconnect' : 'Connect Gmail', 'primary') +
      (mailbox?.email || mailbox?.unavailable ? form('/dashboard/integrations/google/disconnect', 'Disconnect', 'danger', true) : '')
    : '<button class="button" disabled>Connect Gmail</button>';
  const calendarBadge = mailbox?.unavailable ? pill('Unavailable', 'warn')
    : mailbox?.calendarEmail ? pill('Connected', 'good') : pill('Disconnected');
  const calendarActions = canConnect
    ? (mailbox?.calendarEmail
        ? (canSendBrief ? form('/dashboard/integrations/calendar/send-brief', 'Send Brief Now', 'primary') : '<button class="button" disabled>Send Brief Now</button>') +
          '<a class="button" href="/oauth/google/calendar/start">Reconnect</a>' +
          form('/dashboard/integrations/calendar/disconnect', 'Disconnect', 'danger', true)
        : '<a class="button primary" href="/oauth/google/calendar/start">Connect Calendar</a>')
    : '<button class="button" disabled>Connect Calendar</button>';
  const schedule = `${String(config.calendar.hour).padStart(2, '0')}:00 ${escape(config.calendar.timezone)}`;
  const whatsappActive = !!config.whatsappSend && !!phones?.whatsapp;
  const smsActive = !!config.twilio && !!phones?.sms;
  const connectedApps = Number(!!mailbox?.email) + Number(!!mailbox?.calendarEmail) + Number(whatsappActive);
  const briefScheduled = !!mailbox?.calendarEmail && canSendBrief && whatsappActive;
  const numberBound = !!phones?.whatsapp || !!phones?.sms;
  const phoneBadge = phones === null ? pill('Unavailable', 'warn') : whatsappActive && smsActive ? pill('Active', 'good')
    : whatsappActive || smsActive ? pill(whatsappActive ? 'WhatsApp active' : 'SMS active', 'good')
    : numberBound ? pill('Provider setup required', 'warn') : pill('Disconnected');
  const phoneForm = `<form class="phone-form" action="/dashboard/integrations/whatsapp/connect" method="post">
    <input type="hidden" name="csrf" value="${csrf}">
    <label for="whatsapp-phone">WhatsApp number</label>
    <input id="whatsapp-phone" name="whatsapp_phone" type="tel" autocomplete="tel" maxlength="40" placeholder="+33 6 12 34 56 78" required>
    <label for="sms-phone">Urgent SMS number (optional)</label>
    <input id="sms-phone" name="sms_phone" type="tel" maxlength="40" placeholder="Same as WhatsApp">
    <button class="button primary">${numberBound ? 'Update' : 'Connect Number'}</button></form>`;
  const phoneActions = canManagePhones ? (numberBound
    ? `<details class="phone-settings"><summary>Change Number</summary>${phoneForm}</details>` +
      (phones?.whatsapp && config.whatsappDisplayPhone
        ? `<a class="button" href="https://wa.me/${config.whatsappDisplayPhone.slice(1)}?text=hi" target="_blank" rel="noopener noreferrer">Open WhatsApp &amp; Say Hi</a>` : '') +
      form('/dashboard/integrations/whatsapp/disconnect', 'Disconnect', 'danger', true)
    : phoneForm) : '';
  return page('Control Center', `<header class="masthead"><div class="shell top">${brand}<div class="top-actions">
  ${systemReady ? pill('● Assistant active', 'good') : pill('System unavailable', 'warn')}${form('/logout', 'Sign Out')}</div></div></header>
  <main class="shell"><section class="intro"><h1>Your Connected Apps</h1><p>Manage the tools Greenline uses to help you each day.</p></section>
  ${flash ? `<div class="flash ${query.error ? 'warn' : 'good'}" role="status">${flash}</div>` : ''}
  <dl class="summary" aria-label="Integration overview">
    <div><dt>Connected apps</dt><dd>${connectedApps} Active ${connectedApps ? '<span class="indicator" aria-hidden="true">●</span>' : ''}</dd></div>
    <div><dt>Morning schedule</dt><dd>${briefScheduled ? schedule : 'Inactive'}</dd></div>
    <div><dt>Urgent text alerts</dt><dd>${smsActive ? 'Turned On' : 'Off'}</dd></div>
  </dl>
  <section class="grid" aria-label="Integrations">
  ${card('Gmail', 'Email & Reply Assistant', '✉', 'mail', gmailBadge, mailbox?.email ? escape(mailbox.email) : 'No mailbox connected', [
    'Automatically polls the Primary Inbox', 'Drafts replies in French and English', 'Sends threaded replies after WhatsApp approval',
  ], gmailActions)}
  ${card('WhatsApp & Urgent SMS', 'Your Direct Assistant Channel', '•••', '', phoneBadge,
    numberBound ? `WhatsApp ${mask(phones?.whatsapp)} · Urgent SMS ${mask(phones?.sms)} · Sender ${config.twilio?.service ? 'Messaging Service' : mask(config.twilio?.from)}` : 'No number connected', [
    'Approve, edit, or reject interactive draft cards', 'Revise a draft in two steps over WhatsApp', 'Get Twilio SMS alerts for gas, water, and other urgent leaks',
  ], phoneActions)}
  ${card('Google Calendar', 'Morning Schedule Brief', '▦', 'calendar', calendarBadge, mailbox?.calendarEmail ? `${escape(mailbox.calendarEmail)} · ${schedule}` : 'No calendar connected', [
    'Daily morning agenda summary on WhatsApp', 'Appointment conflicts and travel buffer detection',
  ], calendarActions)}
  ${card('LinkedIn Publishing', 'Social Content Assistant', 'in', 'social', pill('Coming Soon'), 'Publishing integration in development', [
    'Draft French or English posts from job-site notes or photos', 'Approve posts on WhatsApp before publishing',
  ], '')}
  </section><aside class="approval"><span class="tile" aria-hidden="true">✓</span>
  <p><strong>You stay in control.</strong> Greenline asks for your WhatsApp approval before sending a drafted email reply.</p></aside></main>
  <footer class="footer"><div class="shell">Greenline Control Center</div></footer>
  <script nonce="${nonce}">document.querySelectorAll('[data-disconnect]').forEach(function(form){
    form.addEventListener('submit',function(event){
      if(!window.confirm('Disconnect this integration from Greenline?')) event.preventDefault();
    });
  });</script>`);
}
