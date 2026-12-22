<script lang="ts">
  import { downloadFile } from '../utils/download';
  import * as Dialog from '$lib/components/ui/dialog';
  import { Button } from '$lib/components/ui/button';
  import { Input } from '$lib/components/ui/input';
  import { Textarea } from '$lib/components/ui/textarea';
  import * as Select from '$lib/components/ui/select';
  import { Checkbox } from '$lib/components/ui/checkbox';
  import { Label } from '$lib/components/ui/label';
  import * as Alert from '$lib/components/ui/alert';
  import CheckIcon from '@lucide/svelte/icons/check';
  import CopyIcon from '@lucide/svelte/icons/copy';
  import { Local } from '../utils/storage';
  import { i18n, t } from '../utils/i18n';
  import { customServerSender, FEEDBACK_ADDRESS, sendFeedback } from '../utils/feedback-send';
  import { isDemoBlockedError } from '../utils/demo-mode';
  import { isOnline } from '../utils/network-status';
  import { isTauri } from '../utils/platform';
  import { readRecentLogs } from '../utils/tauri-bridge';
  import { collectDbHealth } from '../utils/db-health';
  import {
    buildPayload,
    buildEmailSubject,
    buildEmailBody,
    generateCorrelationId,
    type FeedbackType,
    type FeedbackConsents,
    type FeedbackSources,
    type SystemInfo,
    type LogEntry,
  } from '../utils/feedback-payload';

  interface Props {
    onClose?: () => void;
  }

  let { onClose = () => {} }: Props = $props();

  let feedbackType = $state<FeedbackType>('bug');
  let subject = $state('');
  let description = $state('');

  // All consent toggles default to OFF — the user opts in per category, and
  // the preview pane shows exactly what each toggle adds before send.
  let consentSystem = $state(false);
  let consentJsErrors = $state(false);
  let consentNativeLogs = $state(false);
  let consentNetworkErrors = $state(false);
  let showPreview = $state(false);

  let submitting = $state(false);
  let submitError = $state('');
  let submitSuccess = $state(false);
  let copied = $state(false);

  // Correlation ID is generated once per modal open and stays stable so the
  // preview matches the submitted payload byte-for-byte.
  const correlationId = generateCorrelationId();

  let systemInfo = $state<SystemInfo>({});
  // Set for an account on a custom mail server: the report is an email from
  // this address, sent through the account's own outgoing server.
  const customSender = customServerSender();
  let sentThrough = $state<'api' | 'outbox' | null>(null);
  let jsErrors = $state<LogEntry[]>([]);
  let networkErrors = $state<LogEntry[]>([]);
  let nativeLogs = $state<string>('');
  let nativeLogsLoading = $state(false);
  let nativeLogsError = $state('');

  const showNativeLogsToggle = isTauri;

  $effect(() => {
    collectSystemInfo();
    collectJsErrors();
    collectNetworkErrors();
  });

  // Lazy-load native logs only when the user opts in (and only on Tauri).
  // A failed read is tried again when the box is ticked again.
  $effect(() => {
    if (!consentNativeLogs) {
      nativeLogsError = '';
    } else if (isTauri && !nativeLogs && !nativeLogsLoading && !nativeLogsError) {
      nativeLogsLoading = true;
      readRecentLogs(65536)
        .then((tail: string) => {
          nativeLogs = tail || '(log file is empty)';
        })
        .catch((e: unknown) => {
          nativeLogsError = e instanceof Error ? e.message : String(e);
        })
        .finally(() => {
          nativeLogsLoading = false;
        });
    }
  });

  function collectSystemInfo() {
    const activeEmail = Local.get('email') || 'unknown';
    const info: SystemInfo = {
      userAgent: navigator.userAgent,
      platform: navigator.platform,
      language: navigator.language,
      screenResolution: `${window.screen.width}x${window.screen.height}`,
      viewportSize: `${window.innerWidth}x${window.innerHeight}`,
      online: isOnline(),
      appVersion: import.meta.env.VITE_PKG_VERSION || '0.0.0',
      activeEmail,
    };

    if (navigator.serviceWorker?.controller) {
      info.serviceWorker = {
        active: true,
        scope: navigator.serviceWorker.controller.scriptURL,
      };
    } else {
      info.serviceWorker = { active: false };
    }

    systemInfo = info;

    // Whether the local database is answering. A long-open app that has
    // stopped using its cache shows up here and nowhere else in the report.
    collectDbHealth(activeEmail)
      .then((database) => {
        systemInfo = { ...systemInfo, database };
      })
      .catch(() => {});

    if (navigator.storage?.estimate) {
      navigator.storage.estimate().then((estimate) => {
        const usage = estimate.usage ?? 0;
        const quota = estimate.quota ?? 0;
        systemInfo = {
          ...systemInfo,
          storageQuota: {
            usage,
            quota,
            percentUsed: quota > 0 ? ((usage / quota) * 100).toFixed(2) : '0',
          },
        };
      });
    }
  }

  function collectJsErrors() {
    try {
      const stored = sessionStorage.getItem('app_logs');
      if (stored) jsErrors = (JSON.parse(stored) as LogEntry[]).slice(-50);
    } catch {
      jsErrors = [];
    }
  }

  function collectNetworkErrors() {
    try {
      const apiErrors = sessionStorage.getItem('api_errors');
      const dbErrors = sessionStorage.getItem('db_errors');
      const a: LogEntry[] = apiErrors ? JSON.parse(apiErrors) : [];
      const d: LogEntry[] = dbErrors ? JSON.parse(dbErrors) : [];
      networkErrors = [...a.slice(-20), ...d.slice(-10)];
    } catch {
      networkErrors = [];
    }
  }

  const consents = $derived<FeedbackConsents>({
    systemInfo: consentSystem,
    jsErrors: consentJsErrors,
    nativeLogs: consentNativeLogs,
    networkErrors: consentNetworkErrors,
  });

  const sources = $derived<FeedbackSources>({
    systemInfo,
    jsErrors,
    nativeLogs,
    networkErrors,
  });

  const previewPayload = $derived(
    buildPayload({
      type: feedbackType,
      subject,
      description,
      correlationId,
      consents,
      sources,
    }),
  );

  const previewJson = $derived(JSON.stringify(previewPayload, null, 2));

  async function copyCorrelationId() {
    try {
      await navigator.clipboard.writeText(correlationId);
      copied = true;
      setTimeout(() => (copied = false), 2000);
    } catch {
      // ignore — clipboard may be unavailable in some webview contexts
    }
  }

  async function handleSubmit() {
    if (!description.trim()) {
      submitError = i18n.t('ui.mail.feedback.descriptionRequired');
      return;
    }

    submitting = true;
    submitError = '';

    try {
      const payload = previewPayload;
      const emailSubject = buildEmailSubject(payload, subject);
      const emailBody = buildEmailBody(payload);

      sentThrough = await sendFeedback(emailSubject, emailBody);

      submitSuccess = true;
      setTimeout(onClose, 5000);
    } catch (error) {
      if (!isDemoBlockedError(error)) {
        console.error('Failed to submit feedback:', error);
        submitError = (error as Error).message || i18n.t('ui.mail.feedback.submitFailed');
      }
    } finally {
      submitting = false;
    }
  }

  async function downloadDiagnostics() {
    const filename = `webmail-feedback-${correlationId}.json`;
    if ((await downloadFile(previewJson, filename, 'application/json')) === false) {
      submitError = i18n.t('ui.messages.mailService.saveFailed', { filename });
    }
  }

  const feedbackTypeOptions: { value: FeedbackType; label: string }[] = $derived([
    { value: 'bug', label: $t('ui.mail.feedback.types.bug') },
    { value: 'feature', label: $t('ui.mail.feedback.types.feature') },
    { value: 'question', label: $t('ui.mail.feedback.types.question') },
    { value: 'other', label: $t('ui.mail.feedback.types.other') },
  ]);
</script>

<Dialog.Root open={true} onOpenChange={(open) => !open && onClose()}>
  <Dialog.Content class="sm:max-w-lg">
    <Dialog.Header>
      <Dialog.Title>{$t('ui.mail.feedback.send')}</Dialog.Title>
    </Dialog.Header>

    <div class="py-4">
      {#if submitSuccess}
        <div class="flex flex-col items-center justify-center py-10 text-center">
          <div
            class="mb-4 flex h-12 w-12 items-center justify-center rounded-full bg-state-success/10 text-state-success"
          >
            <CheckIcon class="h-6 w-6" />
          </div>
          <h3 class="mb-2 text-lg font-semibold">{$t('ui.mail.feedback.thanks')}</h3>
          <p class="text-muted-foreground">
            {$t('ui.mail.feedback.reference')} <code class="font-mono">{correlationId}</code>
          </p>
          <p class="mt-2 text-muted-foreground">
            {#if sentThrough === 'outbox'}
              {$t('ui.mail.feedback.sentThroughOutbox', { sender: customSender })}
            {:else}
              {$t('ui.mail.feedback.received')}
            {/if}
          </p>
        </div>
      {:else}
        <form
          onsubmit={(e) => {
            e.preventDefault();
            handleSubmit();
          }}
          class="grid gap-4"
        >
          <div class="grid gap-2">
            <Label for="feedback-type">{$t('ui.mail.feedback.kind')}</Label>
            <Select.Root type="single" name="feedback-type" bind:value={feedbackType}>
              <Select.Trigger class="w-full">
                {feedbackTypeOptions.find((o) => o.value === feedbackType)?.label ||
                  $t('ui.mail.feedback.selectType')}
              </Select.Trigger>
              <Select.Content>
                {#each feedbackTypeOptions as option}
                  <Select.Item value={option.value}>{option.label}</Select.Item>
                {/each}
              </Select.Content>
            </Select.Root>
          </div>

          <div class="grid gap-2">
            <Label for="feedback-subject">
              {$t('messages.subject')}
              <span class="text-muted-foreground font-normal">
                {$t('ui.mail.feedback.optional')}
              </span>
            </Label>
            <Input
              id="feedback-subject"
              type="text"
              bind:value={subject}
              placeholder={$t('ui.mail.feedback.subjectPlaceholder')}
              maxlength={100}
            />
          </div>

          <div class="grid gap-2">
            <Label for="feedback-description">
              {$t('ui.mail.feedback.description')} <span class="text-destructive">*</span>
            </Label>
            <Textarea
              id="feedback-description"
              bind:value={description}
              placeholder={$t('ui.mail.feedback.descriptionPlaceholder')}
              rows={6}
              required
            />
            <p class="text-xs text-muted-foreground">
              {$t('ui.mail.feedback.characters', { count: description.length, max: 2000 })}
              {#if feedbackType === 'bug'}
                - {$t('ui.mail.feedback.stepsHint')}
              {/if}
            </p>
          </div>

          <div class="grid gap-3 rounded-md border p-3">
            <p class="text-sm font-medium">{$t('ui.mail.feedback.optionalDiagnostics')}</p>
            <p class="text-xs text-muted-foreground">
              {$t('ui.mail.feedback.diagnosticsHelp')}
            </p>

            <div class="flex items-start gap-3">
              <Checkbox id="consent-system" bind:checked={consentSystem} />
              <div class="grid gap-1">
                <Label for="consent-system" class="cursor-pointer">
                  {$t('ui.mail.feedback.systemInfo')}
                </Label>
                <p class="text-xs text-muted-foreground">
                  {$t('ui.mail.feedback.systemInfoHelp')}
                </p>
              </div>
            </div>

            <div class="flex items-start gap-3">
              <Checkbox id="consent-js-errors" bind:checked={consentJsErrors} />
              <div class="grid gap-1">
                <Label for="consent-js-errors" class="cursor-pointer">
                  {$t('ui.mail.feedback.jsErrors', { count: jsErrors.length })}
                </Label>
                <p class="text-xs text-muted-foreground">
                  {$t('ui.mail.feedback.jsErrorsHelp')}
                </p>
              </div>
            </div>

            <div class="flex items-start gap-3">
              <Checkbox id="consent-network-errors" bind:checked={consentNetworkErrors} />
              <div class="grid gap-1">
                <Label for="consent-network-errors" class="cursor-pointer">
                  {$t('ui.mail.feedback.networkErrors', { count: networkErrors.length })}
                </Label>
                <p class="text-xs text-muted-foreground">
                  {$t('ui.mail.feedback.networkErrorsHelp')}
                </p>
              </div>
            </div>

            {#if showNativeLogsToggle}
              <div class="flex items-start gap-3">
                <Checkbox id="consent-native-logs" bind:checked={consentNativeLogs} />
                <div class="grid gap-1">
                  <Label for="consent-native-logs" class="cursor-pointer">
                    {$t('ui.mail.feedback.nativeLogs')}
                    {#if nativeLogsLoading}<span class="text-muted-foreground">
                        {$t('ui.mail.feedback.loading')}
                      </span>{/if}
                  </Label>
                  <p class="text-xs text-muted-foreground">
                    {$t('ui.mail.feedback.nativeLogsHelp')}
                  </p>
                  {#if nativeLogsError}
                    <p class="text-destructive text-xs">{nativeLogsError}</p>
                  {/if}
                </div>
              </div>
            {/if}
          </div>

          <div class="rounded-md border bg-muted/30 p-3">
            <div class="flex items-center justify-between gap-2">
              <span class="text-xs text-muted-foreground">
                {$t('ui.mail.feedback.referenceForSupport')}
              </span>
              <button
                type="button"
                onclick={copyCorrelationId}
                class="hover:text-foreground text-xs text-muted-foreground inline-flex items-center gap-1"
                title={$t('ui.mail.feedback.copyReference')}
              >
                <code class="font-mono text-foreground">{correlationId}</code>
                {#if copied}
                  <CheckIcon class="h-3 w-3" />
                {:else}
                  <CopyIcon class="h-3 w-3" />
                {/if}
              </button>
            </div>
          </div>

          <details
            class="rounded-md border p-3"
            ontoggle={(e) => (showPreview = (e.currentTarget as HTMLDetailsElement).open)}
          >
            <summary class="cursor-pointer text-sm font-medium">
              {$t('ui.mail.feedback.previewSummary')}
            </summary>
            {#if showPreview}
              <pre class="mt-2 max-h-64 overflow-auto rounded bg-background p-2 text-xs"><code
                  >{previewJson}</code
                ></pre>
            {/if}
          </details>

          {#if customSender}
            <p class="text-xs text-muted-foreground">
              {$t('ui.mail.feedback.customSenderNote', {
                sender: customSender,
                address: FEEDBACK_ADDRESS,
              })}
            </p>
          {/if}

          {#if submitError}
            <Alert.Root variant="destructive">
              <Alert.Description>{submitError}</Alert.Description>
            </Alert.Root>
          {/if}
        </form>
      {/if}
    </div>

    {#if !submitSuccess}
      <Dialog.Footer class="flex-col gap-2 sm:flex-row sm:justify-between">
        <Button variant="outline" onclick={downloadDiagnostics} disabled={submitting}>
          {$t('ui.mail.feedback.downloadPreview')}
        </Button>
        <div class="flex gap-2">
          <Button variant="ghost" onclick={onClose} disabled={submitting}>
            {$t('common.cancel')}
          </Button>
          <Button onclick={handleSubmit} disabled={submitting}>
            {submitting ? $t('compose.sendingNow') : $t('ui.mail.feedback.send')}
          </Button>
        </div>
      </Dialog.Footer>
    {/if}
  </Dialog.Content>
</Dialog.Root>
