import type { loadConfig } from '../config.ts';

const styles = `
:root{color-scheme:light;--ink:#14251d;--muted:#4d6257;--line:#d5e1d9;--accent:#176247;--surface:#fff;--page:#f4f8f5;font:16px/1.5 system-ui,sans-serif}
*{box-sizing:border-box}body{margin:0;background:var(--page);color:var(--ink)}button,input{font:inherit}button{cursor:pointer}button:disabled{cursor:default}form,p,h1,h2{margin:0}button:focus-visible,input:focus-visible{outline:3px solid #348a64;outline-offset:3px}
.shell{max-width:1120px;margin:auto;padding:clamp(20px,5vw,60px)}.top,.card-head,.actions,.top-actions{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}.top{padding-bottom:22px;border-bottom:1px solid var(--line)}
.brand{display:flex;align-items:center;gap:12px;font-weight:750}.mark{display:grid;place-items:center;width:36px;height:36px;border-radius:10px;background:var(--accent);color:white}.intro{margin:30px 0 24px}.intro h1,.login h1{font-size:clamp(1.8rem,4vw,2.6rem);line-height:1.12;letter-spacing:-.045em}.intro p,.login p{margin-top:8px;color:var(--muted)}
.grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:18px}.card{display:flex;flex-direction:column;gap:14px;background:var(--surface);border:1px solid var(--line);padding:22px;border-radius:15px;min-width:0}.card h2{font-size:1.16rem}.identity{color:var(--muted);overflow-wrap:anywhere;font-size:.9rem}.features{padding-left:20px;margin:0 0 4px;display:grid;gap:6px}.actions{justify-content:flex-start;margin-top:auto;padding-top:12px;border-top:1px solid var(--line)}
.pill{display:inline-flex;padding:4px 10px;border-radius:999px;font-size:.76rem;font-weight:700;background:#edf1ee;color:#40544a}.good{background:#e0f4e8;color:#13563a}.warn{background:#fff1d6;color:#734b09}.button{border:1px solid var(--line);background:#fff;color:var(--ink);padding:7px 13px;border-radius:8px;font-weight:650;font-size:.88rem}.primary{background:var(--accent);border-color:var(--accent);color:white}.danger{color:#8e302d}.button:disabled{background:#f2f5f3;color:#56685e}.flash{padding:10px 14px;border-radius:8px;margin-bottom:18px}
.login{max-width:430px;margin:clamp(32px,12vh,130px) auto;padding:26px;background:white;border:1px solid var(--line);border-radius:15px}.login h1{margin-top:25px}.login form{display:grid;gap:12px;margin-top:22px}.login label{font-weight:650}.login input{min-width:0;width:100%;padding:10px;border:1px solid #8da697;border-radius:8px}.login .flash{margin:16px 0 0}
@media(max-width:680px){.grid{grid-template-columns:1fr}.top-actions{width:100%;justify-content:space-between}}
`;

function escape(value: string) {
  return value.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);
}

function page(title: string, body: string) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title} | Greenline</title><style>${styles}</style></head><body>${body}</body></html>`;
}

const brand = '<div class="brand"><span class="mark" aria-hidden="true">G</span>Greenline Control Center</div>';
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
  csrf: string;
  nonce: string;
  query: { connected?: unknown; disconnected?: unknown; error?: unknown; brief_sent?: unknown };
}

function mask(number?: string) { return number ? '•••• ' + escape(number.slice(-4)) : 'Not configured'; }

export function dashboardPage({ config, systemReady, mailbox, canConnect, canSendBrief, csrf, nonce, query }: DashboardData) {
  const form = (action: string, label: string, style = '', confirm = false) =>
    `<form action="${action}" method="post"${confirm ? ' data-disconnect' : ''}><input type="hidden" name="csrf" value="${csrf}"><button class="button ${style}">${label}</button></form>`;
  const pill = (label: string, type = '') => `<span class="pill ${type}">${label}</span>`;
  const card = (title: string, status: string, identity: string, features: string[], actions: string) =>
    `<article class="card"><div class="card-head"><h2>${title}</h2>${status}</div><p class="identity">${identity}</p>
    <ul class="features">${features.map(feature => `<li>${feature}</li>`).join('')}</ul><div class="actions">${actions}</div></article>`;
  const flash = query.connected === 'google' ? 'Gmail connected.'
    : query.disconnected === 'google' ? 'Gmail disconnected.'
    : query.connected === 'calendar' ? 'Google Calendar connected.'
    : query.disconnected === 'calendar' ? 'Google Calendar disconnected.'
    : query.brief_sent === 'calendar' ? 'Calendar brief sent to WhatsApp.'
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
  const comingSoon = '<button class="button" disabled>Coming Soon</button>';
  const calendarBadge = mailbox?.unavailable ? pill('Unavailable', 'warn')
    : mailbox?.calendarEmail ? pill('Connected', 'good') : pill('Disconnected');
  const calendarActions = canConnect
    ? `<a class="button primary" href="/oauth/google/calendar/start">${mailbox?.calendarEmail ? 'Reconnect' : 'Connect Calendar'}</a>` +
      (mailbox?.calendarEmail
        ? (canSendBrief ? form('/dashboard/integrations/calendar/send-brief', 'Send Brief Now') : '<button class="button" disabled>Send Brief Now</button>') +
          form('/dashboard/integrations/calendar/disconnect', 'Disconnect', 'danger', true)
        : '')
    : '<button class="button" disabled>Connect Calendar</button>';
  const schedule = `${String(config.calendar.hour).padStart(2, '0')}:00 ${escape(config.calendar.timezone)}`;
  return page('Connections', `<main class="shell"><header class="top">${brand}<div class="top-actions">
  ${systemReady ? pill('System online', 'good') : pill('System unavailable', 'warn')}${form('/logout', 'Sign Out')}</div></header>
  <section class="intro"><h1>Connections</h1><p>Manage your inbox and see what each integration can do.</p></section>
  ${flash ? `<div class="flash ${query.error ? 'warn' : 'good'}" role="status">${flash}</div>` : ''}
  <section class="grid" aria-label="Integrations">
  ${card('Gmail', gmailBadge, mailbox?.email ? escape(mailbox.email) : 'Primary Inbox Triage', [
    'Automatically polls the Primary Inbox', 'Drafts replies in French and English', 'Sends threaded replies after WhatsApp approval',
  ], gmailActions)}
  ${card('WhatsApp & Urgent SMS', config.whatsappSend && config.twilio ? pill('Active', 'good') : pill('Setup required', 'warn'),
    `WhatsApp owner ${mask(config.whatsappSend?.ownerId)} · SMS recipient ${mask(config.twilio?.to)} · SMS sender ${config.twilio?.service ? 'Messaging Service' : mask(config.twilio?.from)}`, [
    'Approve, edit, or reject interactive draft cards', 'Revise a draft in two steps over WhatsApp', 'Get Twilio SMS alerts for gas, water, and other urgent leaks',
  ], pill('Managed by Operator'))}
  ${card('Google Calendar', calendarBadge, mailbox?.calendarEmail ? `${escape(mailbox.calendarEmail)} · ${schedule}` : 'Morning Schedule Brief', [
    'Daily morning agenda summary on WhatsApp', 'Appointment conflicts and travel buffer detection',
  ], calendarActions)}
  ${card('LinkedIn Publishing', pill('Phase 2 — Upcoming'), 'Social Content Assistant', [
    'Draft French or English posts from job-site notes or photos', 'Approve posts on WhatsApp before publishing',
  ], comingSoon)}
  </section></main><script nonce="${nonce}">document.querySelectorAll('[data-disconnect]').forEach(function(form){
    form.addEventListener('submit',function(event){
      if(!window.confirm('Disconnect this integration from Greenline?')) event.preventDefault();
    });
  });</script>`);
}
