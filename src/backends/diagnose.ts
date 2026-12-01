/**
 * The connection check (src-tauri/src/mail/diagnose.rs): DNS, connecting,
 * TLS and what the server offers, for one incoming or outgoing server. It
 * stops before sign-in, so no password goes into it or into its report.
 */

import { invokeEngine } from './engine-bridge';
import type { ImapSettings } from './imap-account';
import { imapSignInErrorText } from './imap-errors';
import { mailText } from './mail-text';

export type DiagnoseProtocol = 'imap' | 'smtp';

export interface DiagnoseStep {
  name: 'dns' | 'connect' | 'starttls' | 'tls' | 'capabilities';
  ok: boolean;
  ms: number;
  detail: string;
  kind?: string;
}

export interface DiagnoseReport {
  steps: DiagnoseStep[];
  certificate: {
    subject: string | null;
    issuer: string | null;
    notAfter: string | null;
    fingerprint: string;
    trustedBySystem: boolean;
    trustedByYou: boolean;
  } | null;
  tlsVersion: string | null;
  cipher: string | null;
  offers: string[];
  signIn: string[];
}

/** Check a server. The settings' password and username are not sent. */
export function diagnoseServer(
  protocol: DiagnoseProtocol,
  settings: Pick<ImapSettings, 'host' | 'port' | 'security' | 'allowLocal' | 'trustedCert'>,
): Promise<DiagnoseReport> {
  return invokeEngine<DiagnoseReport>('mail_diagnose', {
    target: {
      protocol,
      host: settings.host,
      port: settings.port,
      security: settings.security,
      allowLocal: Boolean(settings.allowLocal),
      ...(settings.trustedCert ? { trustedCert: settings.trustedCert } : {}),
    },
  });
}

/** What a failed step means, in the app's words, with the engine's detail. */
export function stepProblem(step: DiagnoseStep): string {
  return imapSignInErrorText({ kind: step.kind, message: step.detail });
}

/**
 * Plain text to paste into a support request. Server names and addresses
 * are in it, because they are what support needs; nothing else about the
 * account is, and there is no password to leave out.
 */
export function reportText(
  checks: Array<{
    label: string;
    protocol: DiagnoseProtocol;
    host: string;
    port: number;
    security: string;
    report: DiagnoseReport;
  }>,
  appVersion = '',
): string {
  const lines: string[] = [
    `Connection check${appVersion ? `, app ${appVersion}` : ''}, ${new Date().toISOString()}`,
  ];
  for (const { label, protocol, host, port, security, report } of checks) {
    lines.push('', `${label}: ${protocol.toUpperCase()} ${host}:${port} ${security.toUpperCase()}`);
    for (const step of report.steps) {
      lines.push(`  ${step.ok ? 'ok  ' : 'FAIL'} ${step.name} (${step.ms} ms) ${step.detail}`);
    }
    if (report.tlsVersion)
      lines.push(`  TLS: ${report.tlsVersion} ${report.cipher || ''}`.trimEnd());
    const cert = report.certificate;
    if (cert) {
      lines.push(
        `  Certificate: ${cert.subject || '?'}; issuer ${cert.issuer || '?'}; until ${cert.notAfter || '?'}`,
        `  SHA-256 ${cert.fingerprint}; ${
          cert.trustedBySystem
            ? 'trusted by system'
            : cert.trustedByYou
              ? 'trusted by fingerprint'
              : 'not trusted'
        }`,
      );
    }
    if (report.signIn.length) lines.push(`  Sign-in: ${report.signIn.join(' ')}`);
    if (report.offers.length) lines.push(`  Offers: ${report.offers.join(' ')}`);
  }
  return lines.join('\n');
}

export const stepLabel = (step: DiagnoseStep) => mailText(`diagnose.steps.${step.name}`);
