import type { loadConfig } from '../config.ts';
import type { Recipients } from '../recipients.ts';
import { integrationIcons } from './integration-icons.ts';
import type { Connection } from '../linkedin/storage.ts';
import type { AlertPreferences } from '../alerts.ts';
import { privacySections, termsSections, type LegalKind, type LegalLanguage, type LegalOperator } from './legal.ts';
import { dashboardText, type Appearance, type DashboardText, type Theme } from './preferences.ts';

const styles = `
:root {
  color-scheme: light;
  --ink: #0f172a;
  --text: #475569;
  --muted: #64748b;
  --line: #e2e8f0;
  --divider: #f1f5f9;
  --surface: #fff;
  --panel: #f8fafc;
  --summary: #fafafa;
  --control-border: #cbd5e1;
  --hover-border: #94a3b8;
  --focus: #3a7c67;
  --accent: #047857;
  --check: #087b56;
  --success-bg: #ecfdf5;
  --success-line: #d9f2e5;
  --warning: #78470a;
  --warning-bg: #fff4e1;
  --warning-line: #f0dbab;
  --danger: #b91c1c;
  --primary: #0f172a;
  --primary-hover: #1e293b;
  --primary-text: #fff;
  --legal-text: #334155;
  --workspace-gutter: clamp(16px, 3vw, 40px);
  --heading: "Plus Jakarta Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  font: 400 16px/1.5 Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
}
html[data-theme="dark"] {
  color-scheme: dark;
  --ink: #f1f5f9;
  --text: #cbd5e1;
  --muted: #a0afc4;
  --line: #344258;
  --divider: #263347;
  --surface: #111827;
  --panel: #1e293b;
  --summary: #182234;
  --control-border: #53637a;
  --hover-border: #8293aa;
  --focus: #6ee7b7;
  --accent: #6ee7b7;
  --check: #34d399;
  --success-bg: #14362f;
  --success-line: #285548;
  --warning: #fde3a7;
  --warning-bg: #3b2c18;
  --warning-line: #655030;
  --danger: #fca5a5;
  --primary: #e2e8f0;
  --primary-hover: #f8fafc;
  --primary-text: #0f172a;
  --legal-text: #cbd5e1;
}
*, *::before, *::after { box-sizing: border-box; }
html, body { margin: 0; padding: 0; max-width: 100%; }
[hidden] { display: none !important; }
body { background: var(--surface); color: var(--ink); -webkit-font-smoothing: antialiased; }
.workspace { min-height: 100vh; }
form, p, h1, h2 { margin: 0; }
input, select, button { font: inherit; }
button, select { cursor: pointer; }
button:disabled { cursor: default; color: var(--muted); background: var(--panel); }
:where(a, button, input, select):focus-visible { outline: 2px solid var(--focus); outline-offset: 2px; }
h1 { font: 700 1.5rem/1.25 var(--heading); letter-spacing: -.025em; }
.card h2 { font: 600 1rem/1.3 var(--heading); letter-spacing: -.015em; }
.workspace-shell { width: 100%; max-width: 1080px; margin-inline: auto; padding-inline: var(--workspace-gutter); }
.workspace-main { padding-block: clamp(28px, 4vw, 48px) 36px; }
.masthead { width: 100%; background: var(--surface); border-bottom: 1px solid var(--line); }
.workspace .masthead { position: sticky; top: 0; z-index: 2; border-color: var(--divider); }
.top, .top-actions, .brand, .card-head, .card-heading, .actions, .phone-buttons { display: flex; align-items: center; gap: 10px; }
.top { justify-content: space-between; min-height: 56px; padding-block: 4px; }
.workspace .top { height: 64px; padding-block: 0; }
.brand { min-width: 0; white-space: nowrap; font: 700 .94rem/1.25 var(--heading); }
.top-actions { flex-shrink: 0; }
.top-actions .pill, .top-actions .button { white-space: nowrap; }
.preferences { display: flex; align-items: center; gap: 8px; }
.preferences .language-switch { gap: 2px; padding: 2px; background: var(--panel); border: 1px solid var(--line); border-radius: 9px; }
.preferences .language-switch a { display: grid; place-items: center; min-width: 31px; min-height: 30px; border-radius: 6px; padding: 2px 5px; color: var(--muted); font-size: .75rem; font-weight: 600; text-decoration: none; }
.preferences .language-switch [aria-current] { background: var(--surface); color: var(--ink); box-shadow: inset 0 0 0 1px var(--line); }
.preferences .language-switch a:hover { color: var(--ink); }
.theme-toggle { width: 36px; padding: 0 !important; }
.theme-toggle svg { width: 17px; height: 17px; }
.status-short { display: none; }
.mark { display: block; flex: 0 0 42px; width: 42px; height: 36px; object-fit: contain; }
.intro { margin-bottom: 24px; }
.intro h1 { font-size: 28px; }
.intro .eyebrow { margin: 0 0 8px; font-size: .6875rem; font-weight: 700; letter-spacing: .12em; }
.intro p, .subtitle, .login p { margin-top: 4px; color: var(--muted); font-size: .875rem; line-height: 1.5; }
.intro h1 + p { margin-top: 8px; }
.grid, .summary { display: grid; }
.grid { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 20px; padding-bottom: 24px; }
.summary { grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 16px; margin: 0 0 20px; }
.summary > div, .card, .login { background: var(--surface); border: 1px solid var(--line); }
.summary > div { padding: 18px 20px; min-width: 0; border-radius: 16px; background: var(--summary); }
.summary dt { display: flex; align-items: center; gap: 8px; font-size: .75rem; color: var(--muted); font-weight: 600; }
.summary dt svg { width: 16px; height: 16px; flex: none; color: var(--text); }
.summary dd { margin: 6px 0 0; font-size: .9375rem; font-weight: 600; overflow-wrap: anywhere; }
.numeric, .identity { font-variant-numeric: tabular-nums; }
.card { display: flex; flex-direction: column; gap: 16px; padding: 24px; min-width: 0; border-radius: 20px; transition: border-color 160ms ease; }
.card:hover { border-color: var(--control-border); }
.card-head { align-items: flex-start; justify-content: space-between; }
.card-heading { min-width: 0; flex: 1; align-items: center; }
.card-heading > div { min-width: 0; overflow-wrap: anywhere; }
.card-head .pill { text-align: center; flex-shrink: 0; max-width: 38%; overflow-wrap: anywhere; }
.integration-icon {
  width: 52px;
  height: 52px;
  flex-shrink: 0;
  border-radius: 12px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: var(--panel);
}
.integration-icon svg { width: 40px; height: 40px; display: block; }
.identity, .features, .phone-form, .flash { color: var(--text); font-size: .84375rem; line-height: 1.55; }
.identity { align-self: flex-start; background: var(--panel); border-radius: 999px; padding: 3px 10px; overflow-wrap: anywhere; max-width: 100%; }
.features { list-style: none; margin: 0; padding: 0; display: grid; gap: 10px; font-size: 14px; }
.features li { position: relative; padding-left: 18px; }
.features li::before { content: '✓'; position: absolute; left: 0; color: var(--check); font-weight: 700; }
.actions { flex-wrap: wrap; padding-top: 14px; border-top: 1px solid var(--divider); margin-top: auto; }
.actions form[data-disconnect] { margin-left: auto; }
.pill { display: inline-flex; border-radius: 999px; padding: 3px 8px; font-size: .72rem; font-weight: 600; background: var(--panel); color: var(--text); }
.good { background: var(--success-bg); color: var(--accent); }
.warn { background: var(--warning-bg); color: var(--warning); }
.button { display: inline-flex; align-items: center; justify-content: center; min-height: 36px; max-width: 100%; padding: 6px 11px; border: 1px solid var(--line); border-radius: 10px; background: var(--panel); color: var(--ink); text-decoration: none; font-size: .8125rem; font-weight: 600; transition: background-color 160ms ease, border-color 160ms ease, color 160ms ease; }
.button:hover:not(:disabled) { border-color: var(--hover-border); }
.primary { background: var(--primary); color: var(--primary-text); border-color: var(--primary); }
.workspace .primary { background: var(--panel); color: var(--ink); border-color: var(--line); }
.workspace .primary:hover:not(:disabled) { border-color: var(--hover-border); }
.button.ghost, .button.danger { background: transparent; border-color: transparent; color: var(--muted); }
.button.ghost:hover:not(:disabled) { background: var(--panel); color: var(--ink); border-color: transparent; }
.button.danger:hover:not(:disabled) { color: var(--danger); border-color: transparent; }
.flash { margin-bottom: 12px; padding: 8px 12px; border: 1px solid var(--success-line); border-radius: 10px; }
.flash.warn { border-color: var(--warning-line); }
.field-error { color: var(--danger); font-size: .8125rem; }
.login .field-error { color: var(--danger); }
[aria-invalid="true"] { border-color: var(--danger) !important; }
.disconnect-dialog { width: min(calc(100% - 32px), 400px); padding: 24px; border: 1px solid var(--line); border-radius: 16px; background: var(--surface); color: var(--ink); }
.disconnect-dialog::backdrop { background: rgb(2 6 23 / 60%); }
.disconnect-dialog h2 { font: 700 1.125rem/1.4 var(--heading); }
.disconnect-dialog p { margin-top: 8px; color: var(--text); font-size: .875rem; }
.disconnect-dialog form { display: flex; justify-content: flex-end; flex-wrap: wrap; gap: 8px; margin-top: 20px; }
.phone-form { width: 100%; display: grid; gap: 9px; background: var(--panel); border: 1px solid var(--line); border-radius: 12px; padding: 16px; }
.phone-form label, .login label { font-weight: 600; color: var(--ink); }
.phone-form input:not([type=checkbox]), .phone-form select, .login input { width: 100%; min-width: 0; min-height: 40px; background: var(--surface); color: var(--ink); border: 1px solid var(--control-border); border-radius: 8px; padding: 7px 10px; font-size: 1rem; }
.phone-group { display: grid; grid-template-columns: minmax(0, 9rem) minmax(0, 1fr); }
.phone-group:has(select[hidden]) { grid-template-columns: 1fr; }
@media (width > 520px) {
  .phone-group select { border-radius: 8px 0 0 8px; font-size: .8125rem; }
  .phone-group:has(select:not([hidden])) input { border-left: 0; border-radius: 0 8px 8px 0; }
}
.check-line { display: flex; align-items: center; gap: 8px; }
.check-line input { accent-color: var(--check); margin: 0; width: 16px; height: 16px; flex: none; }
.alert-preferences { border: 1px solid var(--line); border-radius: 12px; padding: 12px 14px; font-size: .84375rem; }
.alert-preferences summary { cursor: pointer; font-weight: 600; }
.alert-preferences form { display: grid; justify-items: start; gap: 10px; margin-top: 12px; }
.alert-preferences form .button { margin-top: 2px; }
.sms-field { display: grid; gap: 4px; }
.phone-buttons { flex-wrap: wrap; }
.phone-form[data-edit]:not([hidden]), .sms-field:not([hidden]) { animation: reveal 160ms ease-out; }
@keyframes reveal { from { opacity: 0; transform: translateY(-4px); } }
@media (prefers-reduced-motion: reduce) {
  .phone-form[data-edit], .sms-field { animation: none !important; }
}
.login-shell { min-height: 100vh; min-height: 100svh; padding: 24px 16px; display: grid; place-items: center; }
.login { width: 100%; max-width: 420px; border-radius: 20px; padding: 36px; box-shadow: 0 12px 32px -8px rgba(15, 23, 42, .06); }
.login .preferences { justify-content: flex-end; margin-bottom: 16px; }
.login .brand { justify-content: center; font-size: 1.125rem; }
.login .brand .mark { flex-basis: 42px; width: 42px; height: 36px; }
.login .tagline { text-align: center; margin-top: 8px; color: var(--text); }
.login-integrations { list-style: none; display: flex; justify-content: center; width: fit-content; gap: 16px; margin: 14px auto 24px; padding: 8px 14px; border: 1px solid var(--line); border-radius: 999px; background: var(--panel); }
.login-integrations svg { display: block; width: 20px; height: 20px; }
.login form { display: grid; gap: 8px; margin-top: 20px; font-size: .84375rem; }
.password-field { position: relative; }
.login input { height: 44px; border: 1px solid var(--control-border); border-radius: 12px; padding: 8px 44px 8px 12px; }
.login input:focus { outline: 2px solid var(--focus); outline-offset: 1px; }
.password-toggle { position: absolute; inset: 0 0 0 auto; width: 44px; display: grid; place-items: center; border: 0; border-radius: 12px; background: transparent; color: var(--muted); }
.password-toggle:hover { color: var(--ink); }
.password-toggle svg { width: 20px; height: 20px; }
.password-toggle .eye-slash { display: none; }
.password-field:has(input[type="text"]) .eye-slash { display: block; }
.login button[type="submit"] { border-radius: 12px; min-height: 44px; width: 100%; margin-top: 4px; }
.login .primary:hover:not(:disabled) { background: var(--primary-hover); border-color: var(--primary-hover); }
.login .reassurance { margin-top: 16px; font-size: .75rem; text-align: center; }
.login .flash { margin: 14px 0 0; }
@media (max-width: 860px) {
  .grid { grid-template-columns: minmax(0, 1fr); gap: 14px; grid-auto-rows: auto; }
}
@media (max-width: 768px) {
  .summary { grid-template-columns: minmax(0, 1fr); gap: 10px; }
  .summary > div { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 13px 16px; }
  .summary dd { min-width: 0; margin: 0; text-align: right; }
}
@media (max-width: 520px) {
  .workspace .top { display: grid; grid-template-columns: minmax(0, 1fr) auto; height: auto; gap: 4px 8px; padding-block: 8px; }
  .workspace .top-actions { display: contents; }
  .workspace .top-actions > .pill { grid-area: 2 / 1; justify-self: start; }
  .workspace .top-actions > .preferences { grid-area: 2 / 2; justify-self: end; }
  .workspace .top-actions > form { grid-area: 1 / 2; justify-self: end; }
  .top-actions, .brand { gap: 7px; }
  .mark { flex-basis: 38px; width: 38px; height: 32px; }
  .workspace .top .ghost { padding: 7px 12px; font-size: 13px; }
  .preferences .language-switch a { min-height: 34px; }
  .theme-toggle { width: 40px; }
  .intro p { max-width: 100%; overflow-wrap: break-word; }
  .card { padding: 20px 16px; }
  .login { padding: 28px 24px; }
  .actions { gap: 6px; }
  .actions .button { padding-inline: 8px; }
  .button { min-height: 40px; }
  .phone-group { grid-template-columns: minmax(0, 1fr); gap: 10px; }
  .phone-form .phone-group select, .phone-form .phone-group input {
    width: 100%; font-size: 16px;
  }
  .phone-buttons .primary { width: 100%; }
}
@media (width < 360px) {
  .status-long { display: none; }
  .status-short { display: inline; }
}
.legal-shell { width: min(calc(100% - 32px), 820px); margin-inline: auto; }
.legal-nav, .legal-links { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 14px; }
.legal-nav a, .legal-links a { color: var(--text); text-underline-offset: 3px; }
.legal-nav { font-size: .8125rem; }
.language-switch { display: flex; align-items: center; gap: 7px; }
.language-switch [aria-current] { color: var(--ink); font-weight: 600; }
.legal-copy { color: var(--legal-text); font-size: 15px; line-height: 1.7; padding-block: 32px 12px; overflow-wrap: anywhere; }
.legal-copy h1, .legal-copy h2 { color: var(--ink); }
.legal-copy h2 { font: 700 1.05rem/1.4 var(--heading); margin-bottom: 8px; }
.legal-copy section { border-top: 1px solid var(--line); margin-top: 19px; padding-top: 16px; }
.legal-copy ul { padding-left: 22px; margin: 0; }
.legal-copy li + li { margin-top: 7px; }
.legal-copy a { color: var(--accent); text-underline-offset: 3px; }
.legal-links { border-top: 1px solid var(--line); padding: 12px 0 18px; font-size: .75rem; }
.login .legal-links { justify-content: center; margin-top: 16px; padding: 14px 0 0; }
@media (max-width: 440px) {
  .legal-top { flex-wrap: wrap; padding-block: 8px; }
  .legal-copy { padding-top: 22px; }
}
`;

function escape(value: string) {
  return value.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);
}

function page(title: string, body: string, { language, theme }: Appearance, bodyClass = '') {
  return `<!doctype html><html lang="${language}" data-theme="${theme}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
  <link rel="icon" href="/assets/quickdesk-mark.svg" type="image/svg+xml">
  <title>${title} | Quick Desk</title>
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600&amp;family=Plus+Jakarta+Sans:wght@600;700&amp;display=swap">
  <style>${styles}</style></head><body${bodyClass ? ` class="${bodyClass}"` : ''}>${body}</body></html>`;
}

const brand = `<div class="brand"><img class="mark" src="/assets/quickdesk-mark.svg" alt="" width="42" height="36"><span>Quick Desk</span></div>`;
const legalLabels = {
  fr: { privacy: 'Politique de confidentialité', terms: 'Conditions générales d’utilisation et mentions légales' },
  en: { privacy: 'Privacy Policy', terms: 'Terms of Service & Legal Notices' },
};

function legalLinks(language: LegalLanguage, legalPage = false) {
  const labels = !legalPage && language === 'en' ? { privacy: 'Privacy Policy', terms: 'Terms of Service' } : legalLabels[language];
  const query = '?lang=' + language;
  return `<footer class="legal-links"><a href="/privacy${query}">${escape(labels.privacy)}</a><a href="/terms${query}">${escape(labels.terms)}</a></footer>`;
}

export function legalPage(kind: LegalKind, appearance: Appearance, signedIn: boolean, operator: LegalOperator) {
  const { language } = appearance;
  const safeOperator = { entity: escape(operator.entity), email: escape(operator.email), address: escape(operator.address),
    siret: operator.siret && escape(operator.siret), director: operator.director && escape(operator.director),
    phone: operator.phone && escape(operator.phone) };
  const sections = (kind === 'privacy' ? privacySections : termsSections)(language, safeOperator);
  const title = escape(legalLabels[language][kind]);
  const navigation = language === 'fr'
    ? (signedIn ? 'Retour au tableau de bord' : 'Se connecter')
    : (signedIn ? 'Back to Dashboard' : 'Sign In');
  const languageLink = (option: LegalLanguage) =>
    `<a href="/${kind}?lang=${option}" hreflang="${option}" lang="${option}"${option === language ? ' aria-current="page"' : ''}>${option.toUpperCase()}</a>`;
  return page(title, `<header class="masthead"><div class="legal-shell top legal-top">${brand}
    <nav class="legal-nav"><span class="language-switch">${languageLink('fr')}<span aria-hidden="true">|</span>${languageLink('en')}</span>
    <a href="${signedIn ? '/dashboard' : '/login'}">${navigation}</a></nav></div></header>
    <div class="legal-shell"><main class="legal-copy"><h1>${title}</h1>
    ${sections.map(([heading, body], index) => `<section><h2>${index + 1}. ${heading}</h2>${body.startsWith('<ul>') ? body : `<p>${body}</p>`}</section>`).join('')}
    </main>${legalLinks(language, true)}</div>`, appearance);
}

function lineIcon(paths: string) {
  return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${paths}</svg>`;
}

function preferenceControls(path: '/login' | '/dashboard', { language, theme }: Appearance) {
  const t = dashboardText(language);
  const languageLink = (option: LegalLanguage, name: string) =>
    `<a href="${path}?lang=${option}" hreflang="${option}" aria-label="${name}" title="${name}"${option === language ? ' aria-current="true"' : ''}>${option.toUpperCase()}</a>`;
  const nextTheme: Theme = theme === 'light' ? 'dark' : 'light';
  const themeLabel = t(nextTheme === 'dark' ? 'Switch to dark theme' : 'Switch to light theme');
  const themeIcon = nextTheme === 'dark'
    ? lineIcon('<path d="M20.8 15.1A9 9 0 0 1 8.9 3.2 9 9 0 1 0 20.8 15.1Z"/>')
    : lineIcon('<circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M2 12h2m16 0h2M4.9 4.9l1.4 1.4m11.4 11.4 1.4 1.4m0-14.2-1.4 1.4M6.3 17.7l-1.4 1.4"/>');
  return `<div class="preferences"><nav class="language-switch" aria-label="${t('Language')}">
    ${languageLink('fr', t('French'))}${languageLink('en', t('English'))}</nav>
    <a class="button theme-toggle" href="${path}?theme=${nextTheme}" aria-label="${themeLabel}" title="${themeLabel}">${themeIcon}</a></div>`;
}

const validationScript = `
  document.querySelectorAll('[aria-errormessage]').forEach(input => {
    const error = document.getElementById(input.getAttribute('aria-errormessage'));
    function clearError() {
      input.removeAttribute('aria-invalid');
      error.hidden = true;
    }
    input.addEventListener('invalid', event => {
      event.preventDefault();
      input.setAttribute('aria-invalid', 'true');
      error.hidden = false;
      if (input.form.querySelector(':invalid:not(form)') === input) input.focus();
    });
    input.addEventListener('input', clearError);
    input.form.addEventListener('reset', clearError);
  });
`;

function fieldError(id: string, message: string) {
  return `<p id="${id}-error" class="field-error" role="alert" hidden>${message}</p>`;
}

const summaryIcons = {
  apps: lineIcon('<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/>'),
  calendar: lineIcon('<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M8 3v4m8-4v4M3 10h18m-13 5h2m4 0h2"/>'),
  alerts: lineIcon('<path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9zm-8 12a2 2 0 0 0 4 0"/>'),
};

const integrations = [
  ['gmail', 'Gmail'], ['whatsapp', 'WhatsApp'], ['calendar', 'Google Calendar'], ['linkedin', 'LinkedIn'],
] as const;

export function loginPage(nonce: string, appearance: Appearance, error?: DashboardText) {
  const translate = dashboardText(appearance.language);
  const t = (message: DashboardText) => escape(translate(message));
  return page(t('Sign in'), `<div class="login-shell"><main class="login">${preferenceControls('/login', appearance)}${brand}
  <p class="tagline">${t('Your smart AI helper on WhatsApp')}</p>
  <ul class="login-integrations" aria-label="${t('Supported integrations')}">${integrations.map(([key, name]) => {
    const label = key === 'calendar' ? t('Google Calendar') : name;
    return `<li aria-label="${label}" title="${label}">${integrationIcons[key]}</li>`;
  }).join('')}</ul>
  <h1>${t('Sign in')}</h1><p>${t("Checks your emails, spots urgent jobs, and plans your day—so you don't have to.")}</p>
  ${error ? `<div class="flash warn" role="alert">${t(error)}</div>` : ''}
  <form method="post" action="/login"><label for="password">${t('Owner password')}</label>
  <div class="password-field">
    <input id="password" name="password" type="password" autocomplete="current-password" aria-errormessage="password-error" required>
    <button id="password-toggle" class="password-toggle" type="button" aria-label="${t('Show password')}" aria-controls="password" data-hide-label="${t('Hide password')}" hidden>
      ${lineIcon('<path d="M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6S2 12 2 12Z"/><circle cx="12" cy="12" r="2.5"/><path class="eye-slash" d="m4 4 16 16"/>')}
    </button>
  </div>
  ${fieldError('password', t('Enter your password.'))}
  <button class="button primary" type="submit">${t('Sign In')}</button></form>
  <p class="reassurance">${t('You stay in control: no email or post is ever sent without your tap.')}</p>
  ${legalLinks(appearance.language)}</main></div>
  <script nonce="${nonce}">
    const pageQuery = new URLSearchParams(window.location.search);
    if (pageQuery.has('lang') || pageQuery.has('theme')) window.history.replaceState({}, "", "/login");
    ${validationScript}
    const password = document.getElementById('password');
    const toggle = document.getElementById('password-toggle');
    const showLabel = toggle.getAttribute('aria-label');
    toggle.hidden = false;
    toggle.addEventListener('click', () => {
      const show = password.type === 'password';
      password.type = show ? 'text' : 'password';
      toggle.setAttribute('aria-label', show ? toggle.dataset.hideLabel : showLabel);
    });
  </script>`, appearance);
}

interface DashboardData {
  config: ReturnType<typeof loadConfig>;
  systemReady: boolean;
  mailbox?: { email?: string; calendarEmail?: string; unavailable: boolean };
  canConnect: boolean;
  canSendBrief: boolean;
  canManagePhones: boolean;
  linkedinProfile?: Connection | null;
  canConnectLinkedin?: boolean;
  alertPreferences?: AlertPreferences;
  phones?: Recipients | null;
  csrf: string;
  nonce: string;
  appearance: Appearance;
  query: { connected?: unknown; disconnected?: unknown; error?: unknown; brief_sent?: unknown };
}

function mask(number: string) { return '•••• ' + escape(number.slice(-4)); }

export function dashboardPage({ config, systemReady, mailbox, canConnect, canSendBrief, canManagePhones, phones,
  linkedinProfile, canConnectLinkedin, alertPreferences, csrf, nonce, query, appearance }: DashboardData) {
  const translate = dashboardText(appearance.language);
  const t = (message: DashboardText) => escape(translate(message));
  const form = (action: string, label: DashboardText, style = '', confirm = false) =>
    `<form action="${action}" method="post"${confirm ? ' data-disconnect' : ''}><input type="hidden" name="csrf" value="${csrf}"><button class="button ${style}">${t(label)}</button></form>`;
  const actionLink = (href: string, label: DashboardText, style = '') =>
    `<a class="button ${style}" href="${href}">${t(label)}</a>`;
  const disabledButton = (label: DashboardText) => `<button class="button" disabled>${t(label)}</button>`;
  const pill = (label: string, type = '') => `<span class="pill ${type}">${label}</span>`;
  const card = (title: string, subtitle: string, icon: keyof typeof integrationIcons, status: string,
    identity: string, features: DashboardText[], actions: string, panel = '') =>
    `<article class="card">
    <div class="card-head"><div class="card-heading"><span class="integration-icon" aria-hidden="true">${integrationIcons[icon]}</span>
    <div><h2>${title}</h2><p class="subtitle">${subtitle}</p></div></div>${status}</div>
    <p class="identity">${identity}</p>
    <ul class="features">${features.map(feature => `<li>${t(feature)}</li>`).join('')}</ul>
    ${panel}
    ${actions ? `<div class="actions">${actions}</div>` : ''}</article>`;
  const flash: DashboardText | '' = query.connected === 'google' ? 'Gmail connected.'
    : query.disconnected === 'google' ? 'Gmail disconnected.'
    : query.connected === 'calendar' ? 'Google Calendar connected.'
    : query.disconnected === 'calendar' ? 'Google Calendar disconnected.'
    : query.brief_sent === 'calendar' ? 'Calendar brief sent to WhatsApp.'
    : query.connected === 'whatsapp' ? 'WhatsApp and urgent SMS numbers saved.'
    : query.disconnected === 'whatsapp' ? 'WhatsApp and urgent SMS disconnected.'
    : query.connected === 'linkedin' ? 'LinkedIn connected.'
    : query.connected === 'alerts' ? 'Alert preferences saved.'
    : query.disconnected === 'linkedin' ? 'LinkedIn disconnected.'
    : query.error === 'linkedin_oauth' && !linkedinProfile ? 'LinkedIn could not be updated. Try again.'
    : query.error === 'invalid_whatsapp_phone' ? 'Enter an international phone number starting with +, followed by 8 to 15 digits.'
    : query.error === 'whatsapp_settings' ? 'Phone settings could not be saved. Try again.'
    : query.error === 'alert_preferences' ? 'Alert preferences could not be saved. Try again.'
    : query.error === 'brief' ? 'Calendar brief could not be sent.'
    : query.error === 'calendar_disconnect' ? 'Google Calendar could not be disconnected. Try again.'
    : query.error === 'calendar' ? 'Google Calendar authorization did not complete. Try again.'
    : query.error === 'disconnect' ? 'Gmail could not be disconnected. Try again.'
    : query.error === 'mailbox' ? 'Choose the Gmail mailbox configured for Quick Desk.'
    : query.error === 'google' ? 'Gmail authorization did not complete. Try again.' : '';
  const gmailBadge = mailbox?.unavailable ? pill(t('Unavailable'), 'warn') : mailbox?.email ? pill(t('Connected'), 'good') : pill(t('Disconnected'));
  const gmailActions = canConnect
    ? form('/dashboard/integrations/google/connect', mailbox?.email ? 'Reconnect' : 'Connect Gmail', 'primary') +
      (mailbox?.email || mailbox?.unavailable ? form('/dashboard/integrations/google/disconnect', 'Disconnect', 'danger', true) : '')
    : disabledButton('Connect Gmail');
  const calendarBadge = mailbox?.unavailable ? pill(t('Unavailable'), 'warn')
    : mailbox?.calendarEmail ? pill(t('Connected'), 'good') : pill(t('Disconnected'));
  const calendarActions = canConnect
    ? (mailbox?.calendarEmail
        ? (canSendBrief ? form('/dashboard/integrations/calendar/send-brief', 'Send Brief Now', 'primary') : disabledButton('Send Brief Now')) +
          actionLink('/oauth/google/calendar/start', 'Reconnect') +
          form('/dashboard/integrations/calendar/disconnect', 'Disconnect', 'danger', true)
        : actionLink('/oauth/google/calendar/start', 'Connect Calendar', 'primary'))
    : disabledButton('Connect Calendar');
  const schedule = `${String(config.calendar.hour).padStart(2, '0')}:00 ${escape(config.calendar.timezone)}`;
  const whatsappActive = !!config.whatsappSend && !!phones?.whatsapp;
  const smsActive = !!config.twilio && !!phones?.sms && alertPreferences?.urgent_sms_alerts_enabled !== false;
  const linkedinActive = !!linkedinProfile && Date.parse(linkedinProfile.linkedin_expires_at) > Date.now();
  const linkedinBadge = linkedinActive ? pill('● ' + t('Connected'), 'good') : linkedinProfile ? pill(t('Reconnect required'), 'warn')
    : linkedinProfile === null ? pill(t('Unavailable'), 'warn') : pill(t('Disconnected'));
  const linkedinActions = canConnectLinkedin
    ? actionLink('/oauth/linkedin/start', linkedinProfile ? 'Reconnect' : 'Connect LinkedIn', 'primary') +
      (linkedinProfile ? form('/dashboard/integrations/linkedin/disconnect', 'Disconnect', 'danger', true) : '')
    : disabledButton('Connect LinkedIn');
  const connectedApps = Number(!!mailbox?.email) + Number(!!mailbox?.calendarEmail) + Number(whatsappActive) + Number(linkedinActive);
  const appCount = appearance.language === 'fr'
    ? `${connectedApps} ${connectedApps > 1 ? 'actives' : 'active'}`
    : `${connectedApps} Active`;
  const briefScheduled = !!mailbox?.calendarEmail && canSendBrief && whatsappActive;
  const numberBound = !!phones?.whatsapp || !!phones?.sms;
  const phoneBadge = phones === null ? pill(t('Unavailable'), 'warn') : whatsappActive && smsActive ? pill(t('Active'), 'good')
    : whatsappActive || smsActive ? pill(t(whatsappActive ? 'WhatsApp active' : 'SMS active'), 'good')
    : numberBound ? pill(t('Provider setup required'), 'warn') : pill(t('Disconnected'));
  const countries = [['+33', 'France'], ['+92', 'Pakistan'], ['+1', 'US / Canada'], ['+44', 'UK'], ['+61', 'Australia'], ['+971', 'UAE']] as const;
  const phoneForm = `<form id="phone-form" class="phone-form" action="/dashboard/integrations/whatsapp/connect" method="post"${numberBound ? ' data-edit' : ''}>
    <input type="hidden" name="csrf" value="${csrf}">
    <p id="phone-help">${t('Used for email draft approvals, morning schedules, and urgent leak alerts.')}</p>
    <label for="whatsapp-phone">${t('WhatsApp number')}</label>
    <div class="phone-group">
      <select id="country-code" aria-label="${t('Country code')}" hidden>
        ${countries.map(([code, country]) => `<option value="${code}">${code} ${t(country)}</option>`).join('')}
        <option value="">${t('Other (+…)')}</option>
      </select>
      <input id="whatsapp-phone" name="whatsapp_phone" type="tel" inputmode="tel" autocomplete="tel" maxlength="40" placeholder="+33 6 12 34 56 78" aria-describedby="phone-help" aria-errormessage="whatsapp-phone-error" required>
    </div>
    ${fieldError('whatsapp-phone', t('Enter your WhatsApp number.'))}
    <label id="sms-choice" class="check-line" hidden><input id="same-sms" type="checkbox" checked> ${t('Send urgent SMS alerts to this same number')}</label>
    <div id="separate-sms" class="sms-field">
      <label for="sms-phone">${t('Urgent SMS number (optional)')}</label>
      <input id="sms-phone" name="sms_phone" type="tel" inputmode="tel" maxlength="40" placeholder="+33 6 12 34 56 78" aria-errormessage="sms-phone-error">
      ${fieldError('sms-phone', t('Enter your SMS number.'))}
    </div>
    <div class="phone-buttons"><button class="button primary">${t(numberBound ? 'Save Number' : 'Connect WhatsApp')}</button>
    ${numberBound ? `<button id="cancel-phone" class="button" type="button" hidden>${t('Cancel')}</button>` : ''}</div>
  </form>`;
  const phoneActions = canManagePhones && numberBound
    ? `<button id="change-phone" class="button" type="button" aria-controls="phone-form" aria-expanded="false" hidden>${t('Change Number')}</button>` +
      (phones?.whatsapp && config.whatsappDisplayPhone
        ? `<a class="button" href="https://wa.me/${config.whatsappDisplayPhone.slice(1)}?text=${appearance.language === 'fr' ? 'bonjour' : 'hi'}" target="_blank" rel="noopener noreferrer">${t('Open WhatsApp & Say Hi')}</a>` : '') +
      form('/dashboard/integrations/whatsapp/disconnect', 'Disconnect', 'danger', true) : '';
  const phoneIdentity = phones?.whatsapp ? `${t('Connected to')} ${mask(phones.whatsapp)}` : t('No WhatsApp number connected');
  const smsIdentity = phones?.sms && phones.sms !== phones.whatsapp ? ` · SMS ${mask(phones.sms)}` : '';
  const alertForm = alertPreferences ? `<details class="alert-preferences"><summary>${t('Alert preferences')}</summary>
    <form action="/dashboard/alerts/preferences" method="post"><input type="hidden" name="csrf" value="${csrf}">
    ${([
      ['pre_job_alerts_enabled', `${t('Pre-Job Reminders')} (${alertPreferences.pre_job_lead_minutes} min ${appearance.language === 'fr' ? 'avant' : 'before'})`],
      ['eod_recap_enabled', `${t('End-of-Day Recap')} (${String(alertPreferences.eod_recap_hour).padStart(2, '0')}:00)`],
      ['pending_draft_nudges_enabled', t('Pending Draft Reminders')],
      ['urgent_sms_alerts_enabled', t('Urgent SMS Alerts')],
    ] as const).map(([name, label]) => `<label class="check-line"><input type="checkbox" name="${name}"${alertPreferences[name] ? ' checked' : ''}> ${label}</label>`).join('')}
    <button class="button" type="submit">${t('Save alerts')}</button></form></details>` : '';
  const headerStatus = systemReady
    ? pill(`<span class="status-long">● ${t('AI Helper Active')}</span><span class="status-short">● ${t('Active')}</span>`, 'good')
    : pill(`<span class="status-long">${t('System unavailable')}</span><span class="status-short">${t('Offline')}</span>`, 'warn');
  return page(t('Control Center'), `<header class="masthead"><div class="workspace-shell top">${brand}<div class="top-actions">
  ${preferenceControls('/dashboard', appearance)}${headerStatus}${form('/logout', 'Sign Out', 'ghost')}</div></div></header>
  <main class="workspace-shell workspace-main"><section class="intro"><p class="eyebrow">${t('YOUR SMART AI ASSISTANT')}</p><h1>${t('Your Connected Apps')}</h1><p>${t('Quick Desk reads your emails, writes replies, and reminds you about jobs—all from WhatsApp.')}</p></section>
  ${flash ? `<div class="flash ${query.error ? 'warn' : 'good'}" role="status">${t(flash)}</div>` : ''}
  <dl class="summary" aria-label="${t('Integration overview')}">
    <div><dt>${summaryIcons.apps}${t('Connected apps')}</dt><dd>${appCount}</dd></div>
    <div><dt>${summaryIcons.calendar}${t('Morning schedule')}</dt><dd class="numeric">${briefScheduled ? schedule : t('Inactive')}</dd></div>
    <div><dt>${summaryIcons.alerts}${t('Urgent text alerts')}</dt><dd>${t(smsActive ? 'Turned On' : 'Off')}</dd></div>
  </dl>
  <section class="grid" aria-label="${t('Integrations')}">
  ${card('Gmail', t('Email & Reply Assistant'), 'gmail', gmailBadge, mailbox?.email ? escape(mailbox.email) : t('No mailbox connected'), [
    'Checks your inbox automatically', 'Drafts replies in French and English', 'Sends replies only after your WhatsApp approval',
  ], gmailActions)}
  ${card(t('WhatsApp & Urgent SMS'), t('Approvals & alerts'), 'whatsapp', phoneBadge, phoneIdentity + smsIdentity, [
    'Approve, edit, or decline email drafts on WhatsApp', 'Request quick draft changes in plain words', 'Receive instant SMS alerts for urgent leaks',
  ], phoneActions, (canManagePhones ? phoneForm : '') + alertForm)}
  ${card(t('Google Calendar'), t('Morning Schedule Brief'), 'calendar', calendarBadge, mailbox?.calendarEmail ? `${escape(mailbox.calendarEmail)} · ${schedule}` : t('No calendar connected'), [
    'Sends your daily schedule to WhatsApp each morning', 'Flags overlapping appointments and tight travel times',
  ], calendarActions)}
  ${card(t('LinkedIn Publishing'), t('Social post assistant'), 'linkedin', linkedinBadge,
    linkedinActive ? `${t('Connected as')} ${escape(linkedinProfile.linkedin_member_name)}` : t('No LinkedIn profile connected'), [
    'Turn job-site notes or photos into ready-to-post updates', 'Review and approve posts on WhatsApp before publishing',
  ], linkedinActions)}
  </section>${legalLinks(appearance.language)}</main>
  <dialog class="disconnect-dialog" id="disconnect-dialog" aria-labelledby="disconnect-title" aria-describedby="disconnect-help">
    <h2 id="disconnect-title">${t('Disconnect this integration from Quick Desk?')}</h2>
    <p id="disconnect-help">${t('You can reconnect it from your dashboard at any time.')}</p>
    <form method="dialog">
      <button class="button" value="cancel" autofocus>${t('Cancel')}</button>
      <button class="button primary" value="disconnect">${t('Disconnect')}</button>
    </form>
  </dialog>
  <script nonce="${nonce}">
  const pageQuery = new URLSearchParams(window.location.search);
  if (['connected', 'disconnected', 'brief_sent', 'error', 'lang', 'theme'].some(key => pageQuery.has(key))) {
    window.history.replaceState({}, "", "/dashboard");
  }
  ${validationScript}
  const disconnectDialog = document.getElementById('disconnect-dialog');
  if (disconnectDialog && typeof disconnectDialog.showModal === 'function') {
    let disconnectForm;
    document.querySelectorAll('[data-disconnect]').forEach(form => {
      form.addEventListener('submit', event => {
        event.preventDefault();
        disconnectForm = form;
        disconnectDialog.returnValue = '';
        disconnectDialog.showModal();
      });
    });
    disconnectDialog.addEventListener('close', () => {
      const form = disconnectForm;
      disconnectForm = undefined;
      if (disconnectDialog.returnValue === 'disconnect') form?.submit();
    });
  }
  const phoneForm = document.getElementById('phone-form');
  if (phoneForm) {
    const country = document.getElementById('country-code');
    const phone = document.getElementById('whatsapp-phone');
    const sameSms = document.getElementById('same-sms');
    const sms = document.getElementById('sms-phone');
    const smsField = document.getElementById('separate-sms');
    const change = document.getElementById('change-phone');
    const cancel = document.getElementById('cancel-phone');
    country.hidden = false;
    document.getElementById('sms-choice').hidden = false;
    function updateSms() {
      smsField.hidden = sameSms.checked;
      sms.disabled = sameSms.checked;
      sms.required = !sameSms.checked;
    }
    function updatePlaceholder() {
      phone.placeholder = country.value ? '6 12 34 56 78' : '+33 6 12 34 56 78';
    }
    updateSms();
    updatePlaceholder();
    sameSms.addEventListener('change', updateSms);
    country.addEventListener('change', updatePlaceholder);
    phoneForm.addEventListener('submit', () => {
      const value = phone.value.trim().replace(/[ -]/g, '');
      const national = value.replace(/^0+/, '');
      phone.value = value.startsWith('+') || !country.value || !national ? value : country.value + national;
    });
    if (change && cancel) {
      phoneForm.hidden = true;
      change.hidden = false;
      cancel.hidden = false;
      change.addEventListener('click', () => {
        phoneForm.hidden = !phoneForm.hidden;
        change.setAttribute('aria-expanded', String(!phoneForm.hidden));
        if (!phoneForm.hidden) phone.focus();
      });
      cancel.addEventListener('click', () => {
        phoneForm.reset();
        updateSms();
        updatePlaceholder();
        phoneForm.hidden = true;
        change.setAttribute('aria-expanded', 'false');
        change.focus();
      });
    }
  }</script>`, appearance, 'workspace');
}
