<script lang="ts">
  import { onMount, tick } from 'svelte';
  import ChevronLeft from '@lucide/svelte/icons/chevron-left';
  import Search from '@lucide/svelte/icons/search';
  import Clock from '@lucide/svelte/icons/clock';
  import X from '@lucide/svelte/icons/x';
  import { Input } from '$lib/components/ui/input';
  import { t } from '../../utils/i18n';

  interface Suggestion {
    label: string;
    value: string;
    type?: string;
    color?: string;
  }

  // A matching message, already put into words for a row.
  interface Result {
    id: string;
    from?: string;
    subject?: string;
    snippet?: string;
    date?: string;
    unread?: boolean;
    // All inboxes: the account the message is in.
    account?: string;
  }

  interface Props {
    query?: string;
    suggestions?: Suggestion[];
    // The messages found for the query so far. null until a search for it
    // has run, so the screen does not say "no results" before it has looked.
    results?: Result[] | null;
    searching?: boolean;
    onSearch?: (val: string) => void;
    onClose?: () => void;
    onSelectResult?: (result: Result) => void;
  }

  let {
    query = '',
    suggestions = [],
    results = null,
    searching = false,
    onSearch,
    onClose,
    onSelectResult,
  }: Props = $props();

  let inputEl: HTMLInputElement | undefined = $state();
  let localQuery = $state(query);
  let closing = $state(false);

  onMount(async () => {
    await tick();
    // Auto-focus with delay for mobile keyboard. Opened on a search already
    // made, the caret goes after it, ready to add to or correct it.
    setTimeout(() => {
      inputEl?.focus();
      inputEl?.setSelectionRange(localQuery.length, localQuery.length);
    }, 150);
  });

  const handleInput = (e: Event) => {
    localQuery = (e.target as HTMLInputElement).value;
    onSearch?.(localQuery);
  };

  const handleClear = () => {
    localQuery = '';
    onSearch?.('');
    inputEl?.focus();
  };

  const handleSuggestionClick = (suggestion: Suggestion) => {
    localQuery = suggestion.value;
    onSearch?.(suggestion.value);
  };

  const handleClose = () => {
    closing = true;
    setTimeout(() => {
      onClose?.();
    }, 200);
  };

  // Opening a result leaves search for the reader at once; the slide-up
  // animation would only hold the message back.
  const handleResultClick = (result: Result) => {
    onSelectResult?.(result);
  };

  const handleKeydown = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      handleClose();
    } else if (e.key === 'Enter' && e.target === inputEl && !e.isComposing) {
      // Submit the search and return to the list to see results — the overlay
      // only renders suggestions, so staying open would hide the results.
      e.preventDefault();
      onSearch?.(localQuery);
      handleClose();
    }
  };

  // Group suggestions by type for display
  const savedSuggestions = $derived(suggestions.filter((s) => s.type === 'saved'));
  const operatorSuggestions = $derived(suggestions.filter((s) => s.type === 'operator'));
  const labelSuggestions = $derived(suggestions.filter((s) => s.type === 'label'));
</script>

<div
  class="fe-search-overlay"
  class:fe-search-overlay-closing={closing}
  role="dialog"
  aria-modal="true"
  aria-label={$t('sidebar.searchMail')}
  onkeydown={handleKeydown}
>
  <!-- Sticky header with back + search input -->
  <div class="fe-search-overlay-header">
    <button
      type="button"
      class="fe-search-overlay-back"
      data-testid="mobile-search-close"
      aria-label={$t('ui.mail.mobileSearch.close')}
      onclick={handleClose}
    >
      <ChevronLeft class="h-5 w-5" />
    </button>
    <div class="fe-search-overlay-input-wrap">
      <!-- The keyboard shows a Search key, and does not capitalise or
           correct what is typed: a sender's address or an order number
           "corrected" by the keyboard finds nothing. -->
      <input
        type="search"
        class="fe-search-overlay-input"
        data-testid="mobile-search-input"
        placeholder={$t('sidebar.searchMail')}
        value={localQuery}
        enterkeyhint="search"
        autocomplete="off"
        autocapitalize="off"
        autocorrect="off"
        spellcheck="false"
        bind:this={inputEl}
        oninput={handleInput}
      />
      {#if searching}
        <span class="fe-search-overlay-spinner"></span>
      {:else if localQuery && localQuery.trim().length > 0}
        <button
          type="button"
          class="fe-search-overlay-clear"
          data-testid="mobile-search-clear"
          aria-label={$t('ui.mail.mobileSearch.clear')}
          onclick={handleClear}
        >
          <X class="h-4 w-4" />
        </button>
      {/if}
    </div>
  </div>

  <!-- Body -->
  <div class="fe-search-overlay-body">
    {#if !localQuery.trim()}
      <!-- No query: show saved searches + operators -->
      {#if savedSuggestions.length > 0}
        <div class="fe-search-section">
          <h3 class="fe-search-section-title">{$t('ui.mail.mobileSearch.recent')}</h3>
          {#each savedSuggestions as suggestion}
            <button
              type="button"
              class="fe-search-suggestion-row"
              onclick={() => handleSuggestionClick(suggestion)}
            >
              <Clock class="h-4 w-4 text-muted-foreground shrink-0" />
              <span class="truncate">{suggestion.label}</span>
            </button>
          {/each}
        </div>
      {/if}

      <div class="fe-search-section">
        <h3 class="fe-search-section-title">{$t('ui.mail.mobileSearch.operators')}</h3>
        <div class="fe-search-chips">
          {#each operatorSuggestions as suggestion}
            <button
              type="button"
              class="fe-search-chip"
              onclick={() => handleSuggestionClick(suggestion)}
            >
              {suggestion.label}
            </button>
          {/each}
        </div>
      </div>

      {#if labelSuggestions.length > 0}
        <div class="fe-search-section">
          <h3 class="fe-search-section-title">{$t('sidebar.labels')}</h3>
          <div class="fe-search-chips">
            {#each labelSuggestions as suggestion}
              <button
                type="button"
                class="fe-search-chip"
                style={suggestion.color
                  ? `border-color: ${suggestion.color}; color: ${suggestion.color}`
                  : ''}
                onclick={() => handleSuggestionClick(suggestion)}
              >
                {suggestion.label}
              </button>
            {/each}
          </div>
        </div>
      {/if}
    {:else}
      <!-- Has query: matching suggestions, then the messages found. The
           results used to show only in the list behind this screen, so
           typing a search showed nothing at all until Search was pressed. -->
      {#each suggestions as suggestion}
        <button
          type="button"
          class="fe-search-suggestion-row"
          onclick={() => handleSuggestionClick(suggestion)}
        >
          <Search class="h-4 w-4 text-muted-foreground shrink-0" />
          <span class="truncate">{suggestion.label}</span>
          {#if suggestion.type === 'saved'}
            <span class="text-xs text-muted-foreground ml-auto">
              {$t('ui.mail.mobileSearch.saved')}
            </span>
          {/if}
        </button>
      {/each}

      {#if results && results.length}
        <div class="fe-search-results" data-testid="mobile-search-results">
          <h3 class="fe-search-section-title fe-search-results-title">{$t('list.messages')}</h3>
          {#each results as result (result.id)}
            <button
              type="button"
              class="fe-search-result-row"
              data-testid="mobile-search-result"
              data-message-id={result.id}
              onclick={() => handleResultClick(result)}
            >
              <span class="fe-search-result-line">
                {#if result.unread}
                  <span class="fe-search-result-dot" role="img" aria-label={$t('list.unread')}
                  ></span>
                {/if}
                <span class="fe-search-result-from" class:fe-search-result-unread={result.unread}>
                  {result.from || ''}
                </span>
                {#if result.date}
                  <span class="fe-search-result-date">{result.date}</span>
                {/if}
              </span>
              <span class="fe-search-result-subject" class:fe-search-result-unread={result.unread}>
                {result.subject || ''}
              </span>
              {#if result.snippet}
                <span class="fe-search-result-snippet">{result.snippet}</span>
              {/if}
              {#if result.account}
                <span class="fe-search-result-snippet">{result.account}</span>
              {/if}
            </button>
          {/each}
        </div>
      {:else if results && !searching}
        <div class="fe-search-empty" data-testid="mobile-search-empty">
          <p class="fe-search-empty-title">{$t('list.noResults')}</p>
          <p class="fe-search-empty-hint">{$t('list.noResultsHint')}</p>
        </div>
      {/if}
    {/if}
  </div>
</div>

<style>
  .fe-search-overlay {
    position: fixed;
    inset: 0;
    z-index: 60;
    background: var(--background);
    display: flex;
    flex-direction: column;
    animation: fe-search-slide-down 0.2s ease-out forwards;
  }

  .fe-search-overlay-closing {
    animation: fe-search-slide-up 0.2s ease-in forwards;
  }

  @keyframes fe-search-slide-down {
    from {
      transform: translateY(-100%);
    }
    to {
      transform: translateY(0);
    }
  }

  @keyframes fe-search-slide-up {
    from {
      transform: translateY(0);
    }
    to {
      transform: translateY(-100%);
    }
  }

  .fe-search-overlay-header {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 8px 12px;
    padding-top: calc(8px + env(safe-area-inset-top, 0px));
    border-bottom: 1px solid var(--border);
    background: var(--background);
  }

  .fe-search-overlay-back {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 44px;
    height: 44px;
    border: none;
    background: transparent;
    color: var(--foreground);
    cursor: pointer;
    border-radius: 8px;
    -webkit-tap-highlight-color: transparent;
  }

  .fe-search-overlay-back:active {
    background: var(--accent);
  }

  .fe-search-overlay-input-wrap {
    flex: 1;
    position: relative;
    display: flex;
    align-items: center;
  }

  .fe-search-overlay-input {
    width: 100%;
    height: 44px;
    padding: 0 40px 0 14px;
    border: 1px solid var(--border);
    border-radius: 8px;
    background: var(--background);
    color: var(--foreground);
    font-size: 16px; /* Prevents iOS zoom on focus */
    outline: none;
  }

  .fe-search-overlay-input:focus {
    border-color: var(--primary);
  }

  /* Hide the browser's native search clear (X). The component renders its own
     clear button (.fe-search-overlay-clear); without this, WebKit/Chromium
     also draw their native cancel control, showing a duplicate X. */
  .fe-search-overlay-input::-webkit-search-cancel-button {
    -webkit-appearance: none;
    appearance: none;
  }

  .fe-search-overlay-spinner {
    position: absolute;
    right: 12px;
    width: 16px;
    height: 16px;
    border: 2px solid var(--border);
    border-top-color: var(--primary);
    border-radius: 50%;
    animation: spin 0.6s linear infinite;
  }

  @keyframes spin {
    to {
      transform: rotate(360deg);
    }
  }

  .fe-search-overlay-clear {
    position: absolute;
    right: 8px;
    display: flex;
    align-items: center;
    justify-content: center;
    width: 32px;
    height: 32px;
    border: none;
    background: transparent;
    color: var(--muted-foreground);
    cursor: pointer;
    border-radius: 50%;
    -webkit-tap-highlight-color: transparent;
  }

  .fe-search-overlay-body {
    flex: 1;
    overflow-y: auto;
    padding: 8px 0;
    -webkit-overflow-scrolling: touch;
  }

  .fe-search-section {
    padding: 8px 16px;
  }

  .fe-search-section-title {
    font-size: calc(12px * var(--fe-text-scale, 1));
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: var(--muted-foreground);
    margin-bottom: 8px;
  }

  .fe-search-suggestion-row {
    display: flex;
    align-items: center;
    gap: 12px;
    width: 100%;
    padding: 12px 16px;
    border: none;
    background: transparent;
    color: var(--foreground);
    font-size: calc(14px * var(--fe-text-scale, 1));
    text-align: left;
    cursor: pointer;
    -webkit-tap-highlight-color: transparent;
  }

  .fe-search-suggestion-row:active {
    background: var(--accent);
  }

  .fe-search-results {
    padding: 8px 0;
  }

  .fe-search-results-title {
    padding: 0 16px;
  }

  .fe-search-result-row {
    display: flex;
    flex-direction: column;
    gap: 2px;
    width: 100%;
    padding: 10px 16px;
    border: none;
    border-bottom: 1px solid var(--border);
    background: transparent;
    color: var(--foreground);
    text-align: left;
    cursor: pointer;
    -webkit-tap-highlight-color: transparent;
  }

  .fe-search-result-row:active {
    background: var(--accent);
  }

  .fe-search-result-line {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
  }

  .fe-search-result-dot {
    width: 8px;
    height: 8px;
    border-radius: 9999px;
    background: var(--primary);
    flex-shrink: 0;
  }

  .fe-search-result-from {
    flex: 1;
    min-width: 0;
    font-size: calc(14px * var(--fe-text-scale, 1));
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .fe-search-result-date {
    flex-shrink: 0;
    font-size: calc(12px * var(--fe-text-scale, 1));
    color: var(--muted-foreground);
  }

  .fe-search-result-subject,
  .fe-search-result-snippet {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .fe-search-result-subject {
    font-size: calc(14px * var(--fe-text-scale, 1));
    color: var(--muted-foreground);
  }

  .fe-search-result-snippet {
    font-size: calc(12px * var(--fe-text-scale, 1));
    color: var(--muted-foreground);
  }

  .fe-search-result-unread {
    font-weight: 600;
    color: var(--foreground);
  }

  .fe-search-empty {
    padding: 48px 24px;
    text-align: center;
  }

  .fe-search-empty-title {
    font-size: calc(15px * var(--fe-text-scale, 1));
    font-weight: 600;
    color: var(--foreground);
  }

  .fe-search-empty-hint {
    margin-top: 4px;
    font-size: calc(13px * var(--fe-text-scale, 1));
    color: var(--muted-foreground);
  }

  .fe-search-chips {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }

  .fe-search-chip {
    padding: 6px 12px;
    border: 1px solid var(--border);
    border-radius: 16px;
    background: transparent;
    color: var(--foreground);
    font-size: calc(13px * var(--fe-text-scale, 1));
    cursor: pointer;
    -webkit-tap-highlight-color: transparent;
  }

  .fe-search-chip:active {
    background: var(--accent);
  }
</style>
