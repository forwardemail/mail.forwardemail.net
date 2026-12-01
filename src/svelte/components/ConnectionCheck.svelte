<script lang="ts">
  /**
   * "Check connection" under Settings > Servers: each server up to sign-in
   * (diagnose.ts), step by step, with what the certificate says and what the
   * server offers, and a plain-text report to paste into a support request.
   */
  import { Button } from '$lib/components/ui/button';
  import type { ImapSettings } from '../../backends/imap-account';
  import {
    diagnoseServer,
    reportText,
    stepLabel,
    stepProblem,
    type DiagnoseProtocol,
    type DiagnoseReport,
  } from '../../backends/diagnose';
  import { mailText } from '../../backends/mail-text';

  interface Target {
    label: string;
    protocol: DiagnoseProtocol;
    settings: ImapSettings;
  }

  interface Props {
    targets: Target[];
    onToast?: (message: string, type?: string) => void;
  }

  const { targets, onToast }: Props = $props();

  let busy = $state(false);
  let results = $state<Array<{ target: Target; report: DiagnoseReport }>>([]);
  let failure = $state('');

  const run = async () => {
    if (busy) return;
    busy = true;
    failure = '';
    results = [];
    try {
      for (const target of targets) {
        const report = await diagnoseServer(target.protocol, target.settings);
        results = [...results, { target, report }];
      }
    } catch (err) {
      // Too many checks in a minute, or no engine.
      failure = (err as Error)?.message || String(err);
    } finally {
      busy = false;
    }
  };

  const copy = async () => {
    const text = reportText(
      results.map(({ target, report }) => ({
        label: target.label,
        protocol: target.protocol,
        host: target.settings.host,
        port: target.settings.port,
        security: target.settings.security,
        report,
      })),
      String(import.meta.env.VITE_APP_VERSION || ''),
    );
    try {
      await navigator.clipboard.writeText(text);
      onToast?.(mailText('diagnose.copied'), 'success');
    } catch {
      onToast?.(text, 'info');
    }
  };
</script>

<div class="space-y-3" data-testid="connection-check">
  <div class="flex flex-wrap items-center gap-2">
    <Button
      variant="outline"
      size="sm"
      disabled={busy}
      onclick={run}
      data-testid="connection-check-run"
    >
      {busy ? mailText('diagnose.running') : mailText('diagnose.run')}
    </Button>
    {#if results.length && !busy}
      <Button variant="ghost" size="sm" onclick={copy} data-testid="connection-check-copy">
        {mailText('diagnose.copy')}
      </Button>
    {/if}
    <p class="text-xs text-muted-foreground">{mailText('diagnose.intro')}</p>
  </div>

  {#if failure}
    <p class="text-sm text-destructive" role="alert">{failure}</p>
  {/if}

  <div aria-live="polite" class="space-y-3">
    {#each results as { target, report } (target.label)}
      <section class="space-y-1 text-sm" data-testid={`connection-check-${target.protocol}`}>
        <p class="font-medium">
          {target.label}
          <span class="font-mono text-xs text-muted-foreground">
            {target.settings.host}:{target.settings.port}
          </span>
        </p>
        <ol class="space-y-0.5">
          {#each report.steps as step (step.name)}
            <li class="flex gap-2">
              <span class={step.ok ? 'text-state-success' : 'text-destructive'} aria-hidden="true">
                {step.ok ? '✓' : '✕'}
              </span>
              <span>
                {stepLabel(step)}
                <span class="text-xs text-muted-foreground">
                  {mailText('diagnose.ms', { ms: step.ms })}
                  {#if step.ok && step.detail}· {step.detail}{/if}
                </span>
                {#if !step.ok}
                  <span class="block text-destructive">{stepProblem(step)}</span>
                {/if}
              </span>
            </li>
          {/each}
        </ol>
        {#if report.certificate}
          {@const cert = report.certificate}
          <div class="space-y-0.5 text-xs text-muted-foreground">
            <p class="font-medium text-foreground">{mailText('diagnose.certificate')}</p>
            {#if cert.subject}<p>{mailText('diagnose.certFor', { subject: cert.subject })}</p>{/if}
            {#if cert.issuer}<p>{mailText('diagnose.certIssuer', { issuer: cert.issuer })}</p>{/if}
            {#if cert.notAfter}<p>
                {mailText('diagnose.certExpires', { date: cert.notAfter })}
              </p>{/if}
            <p>
              {cert.trustedBySystem
                ? mailText('diagnose.certSystem')
                : cert.trustedByYou
                  ? mailText('diagnose.certYou')
                  : mailText('diagnose.certNone')}
            </p>
            <p class="break-all font-mono">SHA-256 {cert.fingerprint}</p>
          </div>
        {/if}
        {#if report.signIn.length}
          <p class="text-xs text-muted-foreground">
            {mailText('diagnose.signIn', { methods: report.signIn.join(', ') })}
          </p>
        {/if}
        {#if report.steps.length && report.steps.every((s) => s.ok)}
          <p class="text-xs text-state-success">{mailText('diagnose.allGood')}</p>
        {/if}
      </section>
    {/each}
  </div>
</div>
