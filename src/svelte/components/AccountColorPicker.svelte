<script lang="ts">
  /**
   * The colour of an account's avatar: a set to pick from and any other. One
   * that looks like another account's says so, and may still be used.
   */
  import Check from '@lucide/svelte/icons/check';
  import Pipette from '@lucide/svelte/icons/pipette';
  import { accountColor, lookalike, setAccountColor } from '../../stores/accountLook';
  import { ACCOUNT_COLORS, inkOn } from '../../utils/account-colors';
  import { t } from '../../utils/i18n';

  let { email }: { email: string } = $props();

  const color = $derived($accountColor(email));
  const custom = $derived(!ACCOUNT_COLORS.includes(color));
  const similar = $derived($lookalike(email));
</script>

<div class="fe-account-colors" data-testid="account-colors">
  <div class="fe-account-colors-row" role="group" aria-label={$t('ui.accountLook.color')}>
    {#each ACCOUNT_COLORS as option, index (option)}
      <button
        type="button"
        class="fe-account-color"
        style={`background:${option};color:${inkOn(option)}`}
        aria-label={$t('ui.accountLook.colorNumber', { n: index + 1 })}
        aria-pressed={option === color}
        data-color={option}
        onclick={() => setAccountColor(email, option)}
      >
        {#if option === color}<Check class="h-3.5 w-3.5" />{/if}
      </button>
    {/each}
    <label
      class="fe-account-color fe-account-color-custom"
      style={custom ? `background:${color};color:${inkOn(color)}` : undefined}
      data-tooltip={$t('ui.accountLook.custom')}
    >
      {#if custom}<Check class="h-3.5 w-3.5" />{:else}<Pipette class="h-3.5 w-3.5" />{/if}
      <input
        type="color"
        value={color}
        aria-label={$t('ui.accountLook.custom')}
        data-testid="account-color-custom"
        oninput={(event) => setAccountColor(email, event.currentTarget.value)}
      />
    </label>
  </div>
  {#if similar}
    <p class="fe-account-colors-note" role="status" data-testid="account-color-similar">
      {$t('ui.accountLook.similar', { email: similar })}
    </p>
  {/if}
</div>

<style>
  .fe-account-colors {
    padding: 8px 10px;
  }

  .fe-account-colors-row {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }

  /* (more specific than the rail menu's rule for its buttons) */
  .fe-account-colors-row .fe-account-color.fe-account-color.fe-account-color {
    position: relative;
    display: inline-flex;
    flex: none;
    align-items: center;
    justify-content: center;
    width: 26px;
    height: 26px;
    padding: 0;
    border-radius: 9999px;
    cursor: pointer;
  }

  .fe-account-color[aria-pressed='true'],
  .fe-account-color:focus-visible,
  .fe-account-color:focus-within {
    outline: 2px solid var(--focus-ring);
    outline-offset: 2px;
  }

  .fe-account-color-custom {
    border: 1px dashed var(--border);
  }

  .fe-account-color-custom input {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    opacity: 0;
    cursor: pointer;
  }

  .fe-account-colors-note {
    margin-top: 8px;
    font-size: 0.75rem;
    color: var(--muted-foreground);
  }

  @media (pointer: coarse) {
    .fe-account-colors-row .fe-account-color.fe-account-color.fe-account-color {
      width: 36px;
      height: 36px;
    }
  }
</style>
