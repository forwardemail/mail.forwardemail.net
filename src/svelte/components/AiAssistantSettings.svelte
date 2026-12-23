<script lang="ts">
  /**
   * Settings > AI Assistant: the assistant's settings for the account on
   * screen (utils/ai/config.ts). Off until the account turns it on.
   *
   * The API key field is write-only: a saved key is never put back in the
   * page, only replaced or removed.
   */
  import { tick } from 'svelte';
  import { Button } from '$lib/components/ui/button';
  import { Checkbox } from '$lib/components/ui/checkbox';
  import { Input } from '$lib/components/ui/input';
  import { Label } from '$lib/components/ui/label';
  import { Textarea } from '$lib/components/ui/textarea';
  import * as Alert from '$lib/components/ui/alert';
  import * as Card from '$lib/components/ui/card';
  import * as Dialog from '$lib/components/ui/dialog';
  import * as Select from '$lib/components/ui/select';
  import Loader2 from '@lucide/svelte/icons/loader-2';
  import ShieldCheck from '@lucide/svelte/icons/shield-check';
  import Sparkles from '@lucide/svelte/icons/sparkles';
  import { normalizeEmail } from '../../utils/address';
  import { Accounts } from '../../utils/storage.js';
  import { AiError, listModels, testConnection } from '../../utils/ai/client';
  import {
    AI_LIMITS,
    DEFAULT_REVIEW_LABEL,
    aiEndpoint,
    copyAiSettings,
    aiKeyHeldFor,
    getAiKey,
    loadAiConfig,
    saveAiConfig,
    setAiKey,
    withAiProvider,
    type AiConfig,
    type AiFeature,
  } from '../../utils/ai/config';
  import {
    AI_PROVIDERS,
    aiProviderText,
    getAiProvider,
    isLoopbackUrl,
  } from '../../utils/ai/providers';
  import { voiceSupported } from '../../utils/ai/voice';
  import { i18n, t } from '../../utils/i18n';
  import { validateLabelKeyword } from '../../utils/label-validation';

  interface Props {
    account: string;
    onToast?: (message: string, type?: string) => void;
  }

  const { account, onToast }: Props = $props();

  let config = $state<AiConfig>(loadAiConfig(''));
  let hasKey = $state(false);
  let keyInput = $state('');
  let models = $state<string[]>([]);
  let typingModel = $state(false);
  let busy = $state<'' | 'models' | 'test'>('');
  let status = $state<{ ok: boolean; text: string } | null>(null);
  let copyFrom = $state('');
  let copyOpen = $state(false);
  let copyKey = $state(false);
  let pending: AbortController | null = null;

  const provider = $derived(getAiProvider(config.provider));
  const providerText = $derived(aiProviderText(provider, $t));
  const local = $derived(isLoopbackUrl(config.baseUrl));
  const custom = $derived(config.provider === 'custom');
  const otherAccounts = $derived.by(() => {
    void account;
    return Accounts.getAll()
      .map((entry: { email?: string }) => entry?.email || '')
      .filter((email: string) => email && normalizeEmail(email) !== normalizeEmail(account));
  });
  const canDictate = voiceSupported();

  // Keys rather than text, so the list is drawn again in the new language.
  const C = 'ui.cards.aiSettings.features';
  const N = 'ui.aiSettings';
  const featureKeys: { id: AiFeature; label: string; hint: string }[] = [
    { id: 'compose', label: `${C}.compose`, hint: `${N}.featureHints.compose` },
    { id: 'chat', label: `${C}.chat`, hint: `${N}.featureHints.chat` },
    { id: 'summary', label: `${N}.features.summary`, hint: `${N}.featureHints.summary` },
    { id: 'search', label: `${N}.features.search`, hint: `${N}.featureHints.search` },
    { id: 'autoDraft', label: `${C}.autoDraft`, hint: `${C}.autoDraftHint` },
    ...(canDictate
      ? [{ id: 'voice' as AiFeature, label: `${C}.voice`, hint: `${C}.voiceHint` }]
      : []),
  ];
  const features = $derived(
    featureKeys.map(({ id, label, hint }) => ({ id, label: $t(label), hint: $t(hint) })),
  );

  // Another account's settings when the account being viewed changes.
  $effect(() => {
    config = loadAiConfig(account);
    hasKey = Boolean(getAiKey(account));
    pending?.abort();
    keyInput = '';
    models = [];
    status = null;
    copyFrom = '';
    busy = '';
  });

  // Where the saved key belongs, when that is not the address shown.
  const keyHeldFor = $derived(aiKeyHeldFor(account, config));

  const update = (patch: Partial<AiConfig>) => {
    config = saveAiConfig(account, { ...config, ...patch });
    hasKey = Boolean(getAiKey(account, config));
    status = null;
  };

  const chooseProvider = (id: string) => {
    config = saveAiConfig(account, withAiProvider(config, id));
    hasKey = Boolean(getAiKey(account, config));
    models = [];
    status = null;
  };

  const setFeature = (id: AiFeature, on: boolean) =>
    update({ features: { ...config.features, [id]: on } });

  const saveReviewLabel = (event: Event & { currentTarget: HTMLInputElement }) => {
    const field = event.currentTarget;
    const typed = field.value.trim();
    const checked = validateLabelKeyword(typed || DEFAULT_REVIEW_LABEL);
    if (checked.ok) update({ reviewLabel: checked.value });
    else onToast?.(checked.error || '', 'error');
    field.value = config.reviewLabel;
  };

  const saveKey = () => {
    if (!keyInput.trim()) return;
    if (setAiKey(account, keyInput)) {
      config = loadAiConfig(account);
      hasKey = true;
      keyInput = '';
      status = null;
    } else {
      onToast?.(i18n.t('ui.cards.aiSettings.keySaveFailed'), 'error');
    }
  };

  const removeKey = () => {
    setAiKey(account, '');
    hasKey = false;
    keyInput = '';
    status = null;
  };

  // The settings as typed, whether or not the assistant is switched on yet,
  // so the connection can be tested before it is.
  const endpoint = () => {
    saveKey();
    return aiEndpoint(account, { ...config, enabled: true });
  };

  const messageOf = (error: unknown) =>
    error instanceof AiError ? error.message : i18n.t('ui.aiSettings.genericError');

  const run = async (kind: 'models' | 'test', work: (signal: AbortSignal) => Promise<string>) => {
    pending?.abort();
    const controller = new AbortController();
    pending = controller;
    busy = kind;
    status = null;
    try {
      const text = await work(controller.signal);
      if (pending === controller) status = { ok: true, text };
    } catch (error) {
      if (pending === controller && !controller.signal.aborted) {
        status = { ok: false, text: messageOf(error) };
      }
    } finally {
      if (pending === controller) {
        pending = null;
        busy = '';
      }
    }
  };

  // A provider that does not answer is not waited out: the same button stops
  // the request that is running.
  const cancel = () => {
    pending?.abort();
    pending = null;
    busy = '';
    status = null;
  };

  const fetchModels = () =>
    run('models', async (signal) => {
      const found = await listModels(endpoint(), { signal });
      models = found;
      typingModel = false;
      if (!found.length) return i18n.t('ui.cards.aiSettings.noModels');
      if (!config.model) update({ model: found[0] });
      return i18n.t(
        found.length === 1 ? 'ui.aiSettings.modelsFoundOne' : 'ui.aiSettings.modelsFoundMany',
        { count: found.length },
      );
    });

  // Once the models are listed, the model field is that list. A model the
  // provider does not list (one typed before, or a name it serves but does
  // not advertise) stays in it, and the last entry goes back to typing.
  const TYPE_MODEL = '__type_model__';
  const modelChoices = $derived(
    config.model && !models.includes(config.model) ? [config.model, ...models] : models,
  );
  const chooseModel = async (value: string) => {
    if (value === TYPE_MODEL) {
      typingModel = true;
      await tick();
      document.getElementById('ai-model')?.focus();
    } else if (value) {
      update({ model: value });
    }
  };

  // With no model chosen yet, listing the models checks the address and the key.
  const test = () =>
    !config.model.trim()
      ? fetchModels()
      : run('test', async (signal) => {
          await testConnection(endpoint(), { signal });
          return i18n.t('ui.cards.aiSettings.connected', { model: config.model });
        });

  const confirmCopy = () => {
    copyOpen = false;
    config = copyAiSettings(copyFrom, account, { includeKey: copyKey });
    hasKey = Boolean(getAiKey(account));
    models = [];
    status = null;
    onToast?.(
      copyKey && hasKey
        ? i18n.t('ui.cards.aiSettings.copiedWithKey', { account: copyFrom })
        : i18n.t('ui.cards.aiSettings.copied', { account: copyFrom }),
      'success',
    );
    copyFrom = '';
    copyKey = false;
  };
</script>

<Card.Root data-testid="ai-settings">
  <Card.Header>
    <Card.Title class="flex items-center gap-2">
      <Sparkles class="h-4 w-4" />
      {$t('ui.aiSettings.title')}
    </Card.Title>
    <Card.Description>
      {$t('ui.cards.aiSettings.description', { account })}
    </Card.Description>
  </Card.Header>
  <Card.Content class="space-y-5">
    <Alert.Root data-testid="ai-privacy-notice">
      <ShieldCheck class="h-4 w-4" />
      <Alert.Title>{$t('ui.cards.aiSettings.privacyTitle')}</Alert.Title>
      <Alert.Description>
        <p>
          {$t('ui.cards.aiSettings.privacyBody')}
        </p>
        <p class="mt-2">
          {$t('ui.cards.aiSettings.privacyLocal')}
        </p>
      </Alert.Description>
    </Alert.Root>

    <label class="flex items-center gap-3">
      <Checkbox
        checked={config.enabled}
        onCheckedChange={(checked) => update({ enabled: checked === true })}
        data-testid="ai-enabled"
      />
      <span>{$t('ui.cards.aiSettings.enable', { account })}</span>
    </label>

    <div class="space-y-2">
      <Label for="ai-provider">{$t('ui.cards.aiSettings.provider')}</Label>
      <Select.Root type="single" value={config.provider} onValueChange={chooseProvider}>
        <Select.Trigger id="ai-provider" class="w-full" data-testid="ai-provider">
          {providerText.label}
        </Select.Trigger>
        <Select.Content>
          {#each AI_PROVIDERS as option (option.id)}
            <Select.Item value={option.id}>{aiProviderText(option, $t).label}</Select.Item>
          {/each}
        </Select.Content>
      </Select.Root>
      <p class="text-sm text-muted-foreground">{providerText.note}</p>
      {#if !local}
        <p class="text-sm text-muted-foreground" data-testid="ai-remote-warning">
          {$t('ui.cards.aiSettings.remoteWarning')}
        </p>
      {/if}
    </div>

    {#if custom}
      <div class="grid gap-3 md:grid-cols-2">
        <div class="space-y-2">
          <Label for="ai-api">{$t('ui.cards.aiSettings.protocol')}</Label>
          <Select.Root
            type="single"
            value={config.api}
            onValueChange={(value) => update({ api: value as AiConfig['api'] })}
          >
            <Select.Trigger id="ai-api" class="w-full">
              {config.api === 'anthropic' ? 'Anthropic Messages' : 'OpenAI chat completions'}
            </Select.Trigger>
            <Select.Content>
              <Select.Item value="openai">OpenAI chat completions</Select.Item>
              <Select.Item value="anthropic">Anthropic Messages</Select.Item>
            </Select.Content>
          </Select.Root>
        </div>
        <div class="space-y-2">
          <Label for="ai-auth">{$t('ui.cards.aiSettings.authLabel')}</Label>
          <Select.Root
            type="single"
            value={config.auth}
            onValueChange={(value) => update({ auth: value as AiConfig['auth'] })}
          >
            <Select.Trigger id="ai-auth" class="w-full">
              {config.auth === 'bearer'
                ? 'Authorization: Bearer'
                : config.auth === 'x-api-key'
                  ? 'x-api-key'
                  : $t('ui.cards.aiSettings.notSent')}
            </Select.Trigger>
            <Select.Content>
              <Select.Item value="bearer">Authorization: Bearer</Select.Item>
              <Select.Item value="x-api-key">x-api-key</Select.Item>
              <Select.Item value="none">{$t('ui.cards.aiSettings.notSent')}</Select.Item>
            </Select.Content>
          </Select.Root>
        </div>
      </div>
    {/if}

    <div class="space-y-2">
      <Label for="ai-base-url">{$t('ui.cards.aiSettings.baseUrl')}</Label>
      <Input
        id="ai-base-url"
        type="url"
        inputmode="url"
        autocomplete="off"
        spellcheck={false}
        placeholder="https://api.example.com/v1"
        value={config.baseUrl}
        oninput={(event) => update({ baseUrl: event.currentTarget.value })}
        data-testid="ai-base-url"
      />
      <p class="text-sm text-muted-foreground">
        {$t('ui.cards.aiSettings.baseUrlHelp')}
      </p>
    </div>

    {#if config.auth !== 'none'}
      <div class="space-y-2">
        <Label for="ai-key">{$t('ui.cards.aiSettings.apiKey')}</Label>
        <div class="flex gap-2">
          <Input
            id="ai-key"
            type="password"
            autocomplete="off"
            spellcheck={false}
            placeholder={hasKey
              ? $t('ui.cards.aiSettings.keyPlaceholderSaved')
              : $t('ui.cards.aiSettings.keyPlaceholder')}
            bind:value={keyInput}
            onchange={saveKey}
            data-testid="ai-key"
          />
          {#if hasKey}
            <Button variant="outline" onclick={removeKey} data-testid="ai-key-remove">
              {$t('ui.cards.aiSettings.remove')}
            </Button>
          {/if}
        </div>
        <p class="text-sm text-muted-foreground" data-testid="ai-key-state">
          {#if hasKey}
            {$t('ui.cards.aiSettings.keySaved')}
          {:else if keyHeldFor}
            {$t('ui.aiSettings.keyHeldFor', { address: keyHeldFor })}
          {:else}
            {$t('ui.cards.aiSettings.noKey')}
          {/if}
          {$t('ui.aiSettings.keyStorageNote')}
        </p>
      </div>
    {/if}

    <div class="space-y-2">
      <Label for="ai-model">{$t('ui.cards.aiSettings.model')}</Label>
      <div class="flex gap-2">
        {#if models.length && !typingModel}
          <Select.Root type="single" value={config.model} onValueChange={chooseModel}>
            <Select.Trigger
              id="ai-model"
              class="w-full min-w-0"
              aria-label={$t('ui.cards.aiSettings.model')}
              data-testid="ai-model-list"
            >
              <span class="truncate">{config.model || $t('ui.cards.aiSettings.chooseModel')}</span>
            </Select.Trigger>
            <Select.Content class="max-h-72">
              {#each modelChoices as name (name)}
                <Select.Item value={name}>{name}</Select.Item>
              {/each}
              <Select.Separator />
              <Select.Item value={TYPE_MODEL} data-testid="ai-model-type">
                {$t('ui.aiSettings.typeModel')}
              </Select.Item>
            </Select.Content>
          </Select.Root>
        {:else}
          <Input
            id="ai-model"
            autocomplete="off"
            spellcheck={false}
            placeholder={$t('ui.cards.aiSettings.modelPlaceholder')}
            value={config.model}
            oninput={(event) => update({ model: event.currentTarget.value })}
            data-testid="ai-model"
          />
        {/if}
        <Button
          variant="outline"
          onclick={busy === 'models' ? cancel : fetchModels}
          disabled={busy === 'test'}
          data-testid="ai-fetch-models"
        >
          {#if busy === 'models'}
            <Loader2 class="h-4 w-4 animate-spin" />
            {$t('common.cancel')}
          {:else}
            {$t('ui.cards.aiSettings.fetchModels')}
          {/if}
        </Button>
      </div>
    </div>

    <div class="grid gap-3 md:grid-cols-2">
      <div class="space-y-2">
        <Label for="ai-temperature">{$t('ui.cards.aiSettings.temperature')}</Label>
        <Input
          id="ai-temperature"
          type="number"
          min={AI_LIMITS.temperature.min}
          max={AI_LIMITS.temperature.max}
          step="0.1"
          value={config.temperature ?? ''}
          placeholder={$t('ui.aiSettings.temperaturePlaceholder')}
          onchange={(event) =>
            update({
              temperature:
                event.currentTarget.value === '' ? null : Number(event.currentTarget.value),
            })}
          data-testid="ai-temperature"
        />
        <p class="text-sm text-muted-foreground">
          {$t('ui.aiSettings.temperatureHint')}
        </p>
      </div>
      <div class="space-y-2">
        <Label for="ai-max-tokens">{$t('ui.cards.aiSettings.maxTokens')}</Label>
        <Input
          id="ai-max-tokens"
          type="number"
          min={AI_LIMITS.maxTokens.min}
          max={AI_LIMITS.maxTokens.max}
          step="1"
          value={config.maxTokens ?? ''}
          placeholder={$t('ui.aiSettings.maxTokensPlaceholder')}
          onchange={(event) =>
            update({
              maxTokens:
                event.currentTarget.value === '' ? null : Number(event.currentTarget.value),
            })}
          data-testid="ai-max-tokens"
        />
        <p class="text-sm text-muted-foreground">
          {$t('ui.aiSettings.maxTokensHint')}
        </p>
      </div>
    </div>

    <div class="space-y-2">
      <Label for="ai-system-prompt">{$t('ui.cards.aiSettings.systemPrompt')}</Label>
      <Textarea
        id="ai-system-prompt"
        rows={3}
        maxlength={AI_LIMITS.systemPrompt}
        placeholder={$t('ui.cards.aiSettings.systemPromptPlaceholder')}
        value={config.systemPrompt}
        oninput={(event) => update({ systemPrompt: event.currentTarget.value })}
        data-testid="ai-system-prompt"
      />
    </div>

    <div class="flex flex-wrap items-center gap-3">
      <Button
        onclick={busy === 'test' ? cancel : test}
        disabled={busy === 'models'}
        data-testid="ai-test"
      >
        {#if busy === 'test'}
          <Loader2 class="h-4 w-4 animate-spin" />
          {$t('common.cancel')}
        {:else}
          {$t('ui.cards.aiSettings.testConnection')}
        {/if}
      </Button>
      <p
        class="min-w-0 flex-1 text-sm {status && !status.ok ? 'text-destructive' : ''}"
        role="status"
        aria-live="polite"
        data-testid="ai-status"
        data-ok={status ? String(status.ok) : undefined}
      >
        {status?.text || ''}
      </p>
    </div>

    <fieldset class="space-y-3">
      <legend class="text-sm font-medium">{$t('ui.cards.aiSettings.featuresLegend')}</legend>
      {#each features as feature (feature.id)}
        <div>
          <label class="flex items-center gap-3">
            <Checkbox
              checked={config.features[feature.id]}
              onCheckedChange={(checked) => setFeature(feature.id, checked === true)}
              data-testid={`ai-feature-${feature.id}`}
            />
            <span>{feature.label}</span>
          </label>
          <p class="ml-7 text-sm text-muted-foreground">{feature.hint}</p>
          {#if feature.id === 'autoDraft' && config.features.autoDraft}
            <div class="ml-7 mt-3 space-y-2">
              <Label for="ai-review-label">{$t('ui.aiSettings.reviewLabel')}</Label>
              <Input
                id="ai-review-label"
                class="max-w-xs"
                autocomplete="off"
                spellcheck={false}
                placeholder={DEFAULT_REVIEW_LABEL}
                value={config.reviewLabel}
                onchange={saveReviewLabel}
                data-testid="ai-review-label"
              />
              <p class="text-sm text-muted-foreground">{$t('ui.aiSettings.reviewLabelHint')}</p>
            </div>
          {/if}
        </div>
      {/each}
    </fieldset>

    {#if otherAccounts.length}
      <div class="space-y-2 border-t border-border pt-4">
        <Label for="ai-copy-from">{$t('ui.cards.aiSettings.copyFrom')}</Label>
        <div class="flex gap-2">
          <Select.Root type="single" bind:value={copyFrom}>
            <Select.Trigger id="ai-copy-from" class="w-full" data-testid="ai-copy-from">
              {copyFrom || $t('ui.cards.aiSettings.chooseAccount')}
            </Select.Trigger>
            <Select.Content>
              {#each otherAccounts as email (email)}
                <Select.Item value={email}>{email}</Select.Item>
              {/each}
            </Select.Content>
          </Select.Root>
          <Button
            variant="outline"
            disabled={!copyFrom}
            onclick={() => {
              copyKey = false;
              copyOpen = true;
            }}
            data-testid="ai-copy"
          >
            {$t('ui.cards.aiSettings.copy')}
          </Button>
        </div>
      </div>
    {/if}
  </Card.Content>
</Card.Root>

<Dialog.Root bind:open={copyOpen}>
  <Dialog.Content class="sm:max-w-[440px]" data-testid="ai-copy-confirm">
    <Dialog.Header>
      <Dialog.Title>{$t('ui.cards.aiSettings.copyTitle')}</Dialog.Title>
    </Dialog.Header>
    <div class="space-y-3 py-2 text-sm text-muted-foreground">
      <p>
        {$t('ui.cards.aiSettings.copyReplaces', { from: copyFrom, account })}
      </p>
      {#if copyFrom && getAiKey(copyFrom)}
        <label class="flex items-center gap-3 text-foreground">
          <Checkbox bind:checked={copyKey} data-testid="ai-copy-key" />
          <span>{$t('ui.cards.aiSettings.copyKey', { from: copyFrom })}</span>
        </label>
        <p>{$t('ui.cards.aiSettings.copyKeyNot', { account })}</p>
      {:else}
        <p>{$t('ui.cards.aiSettings.copyNoKey', { from: copyFrom })}</p>
      {/if}
    </div>
    <Dialog.Footer>
      <Button variant="ghost" onclick={() => (copyOpen = false)}>{$t('common.cancel')}</Button>
      <Button onclick={confirmCopy} data-testid="ai-copy-yes">
        {$t('ui.cards.aiSettings.copy')}
      </Button>
    </Dialog.Footer>
  </Dialog.Content>
</Dialog.Root>
