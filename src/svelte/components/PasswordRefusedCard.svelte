<script lang="ts">
  /**
   * Shown above the message list when the account's incoming server stopped
   * accepting its saved password (changed elsewhere, or an app password was
   * revoked). The engine stops signing in with that password until this is
   * answered (imap-engine.ts), so the server does not lock the account.
   *
   * "Enter password" checks a new one and saves it without signing out, so
   * the mail already on this device stays. "Try again" is for a server that
   * refused by mistake and accepts the same password now.
   */
  import KeyRound from '@lucide/svelte/icons/key-round';
  import { Button } from '$lib/components/ui/button';
  import { Input } from '$lib/components/ui/input';
  import { Label } from '$lib/components/ui/label';
  import { clearPasswordRefusal, passwordRefused } from '../../backends/imap-engine';
  import { updateImapPassword } from '../../backends/password-update';
  import { imapSignInErrorText } from '../../backends/imap-errors';
  import { t } from '../../utils/i18n';

  interface Props {
    account: string;
    /** Called once the account can sign in again, to read the mailbox afresh. */
    onSignedIn: () => void;
  }

  const { account, onSignedIn }: Props = $props();

  const refusal = $derived($passwordRefused[account?.toLowerCase?.() ?? '']);
  // The sentence around the server's name, which is shown in a monospace font.
  const refusedParts = $derived($t('ui.account.passwordRefused.message').split('{host}'));

  let open = $state(false);
  let password = $state('');
  let saving = $state(false);
  let error = $state('');
  let input = $state<HTMLInputElement | null>(null);

  // A different account on screen starts with the form closed.
  $effect.pre(() => {
    void account;
    open = false;
    password = '';
    error = '';
  });

  const showForm = () => {
    open = true;
    error = '';
    queueMicrotask(() => input?.focus());
  };

  const save = async (event: SubmitEvent) => {
    event.preventDefault();
    if (saving || !password) return;
    saving = true;
    error = '';
    try {
      await updateImapPassword(account, password);
      password = '';
      open = false;
      onSignedIn();
    } catch (err) {
      error = imapSignInErrorText(err);
      queueMicrotask(() => input?.focus());
    } finally {
      saving = false;
    }
  };

  const tryAgain = () => {
    clearPasswordRefusal(account);
    onSignedIn();
  };
</script>

{#if refusal}
  <div
    class="border-b border-border bg-state-caution/10 px-4 py-2 text-sm"
    data-testid="password-refused"
  >
    <div class="flex flex-wrap items-center gap-x-3 gap-y-1.5">
      <KeyRound class="h-4 w-4 shrink-0 text-state-caution" aria-hidden="true" />
      <span role="alert">
        {refusedParts[0]}<span class="font-mono text-xs">{refusal.host}</span>{refusedParts[1]}
      </span>
      {#if !open}
        <span class="ml-auto flex items-center gap-3">
          <button
            type="button"
            class="font-medium underline underline-offset-2 hover:no-underline"
            onclick={showForm}
            data-testid="password-refused-enter"
          >
            {$t('ui.account.passwordRefused.enterPassword')}
          </button>
          <button
            type="button"
            class="text-muted-foreground underline underline-offset-2 hover:no-underline"
            onclick={tryAgain}
          >
            {$t('common.tryAgain')}
          </button>
        </span>
      {/if}
    </div>
    {#if open}
      <form class="mt-2 flex flex-wrap items-end gap-2" onsubmit={save}>
        <div class="grid gap-1">
          <Label for="password-refused-input" class="text-xs">
            {$t('ui.account.passwordRefused.passwordFor', { account })}
          </Label>
          <Input
            id="password-refused-input"
            type="password"
            autocomplete="current-password"
            class="h-8 w-64"
            bind:ref={input}
            bind:value={password}
            aria-invalid={error ? 'true' : undefined}
            aria-describedby={error ? 'password-refused-error' : undefined}
            disabled={saving}
          />
        </div>
        <Button type="submit" size="sm" disabled={saving || !password}>
          {saving ? $t('common.checking') : $t('ui.account.passwordRefused.save')}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={saving}
          onclick={() => {
            open = false;
            password = '';
            error = '';
          }}
        >
          {$t('common.cancel')}
        </Button>
        {#if error}
          <p id="password-refused-error" class="basis-full text-xs text-state-danger" role="alert">
            {error}
          </p>
        {/if}
      </form>
    {/if}
  </div>
{/if}
