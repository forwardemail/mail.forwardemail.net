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
  import { AI_PROVIDERS, getAiProvider, isLoopbackUrl } from '../../utils/ai/providers';
  import { voiceSupported } from '../../utils/ai/voice';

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
  const local = $derived(isLoopbackUrl(config.baseUrl));
  const custom = $derived(config.provider === 'custom');
  const otherAccounts = $derived.by(() => {
    void account;
    return Accounts.getAll()
      .map((entry: { email?: string }) => entry?.email || '')
      .filter((email: string) => email && normalizeEmail(email) !== normalizeEmail(account));
  });
  const canDictate = voiceSupported();

  const features: { id: AiFeature; label: string; hint: string }[] = [
    {
      id: 'compose',
      label: 'Writing help in compose',
      hint: 'Draft from a prompt, start a reply in one click, or select text to improve, shorten, fix, change the tone or translate it. Every change is shown in the message first and kept only when you accept it.',
    },
    {
      id: 'chat',
      label: 'Chat about this mailbox',
      hint: 'A chat panel that can search and read the mail of this account that is stored on this device, and links its answers to the messages they come from. It can suggest archiving, moving or marking messages as read; nothing changes until you confirm. It cannot send or delete anything.',
    },
    {
      id: 'summary',
      label: 'Summaries and Catch me up',
      hint: 'A Summarize button on the message you are reading, and Catch me up on the inbox, which groups your unread mail. Each runs only when you press it.',
    },
    {
      id: 'search',
      label: 'Search in plain words',
      hint: 'Ask the search box a question such as "invoices from Acme last month". Only what you typed is sent; it is turned into a search you can see and edit, which runs in the app as usual.',
    },
    {
      id: 'autoDraft',
      label: 'Draft a reply to the open message',
      hint: 'Adds "Draft reply with AI" to the message you are reading. The draft is saved for you to review. It is never sent for you.',
    },
    ...(canDictate
      ? [
          {
            id: 'voice' as AiFeature,
            label: 'Dictation',
            hint: 'A microphone button to speak a prompt. Your browser turns the speech into text, which usually means sending the audio to the browser maker\u2019s service.',
          },
        ]
      : []),
  ];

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

  const saveKey = () => {
    if (!keyInput.trim()) return;
    if (setAiKey(account, keyInput)) {
      config = loadAiConfig(account);
      hasKey = true;
      keyInput = '';
      status = null;
    } else {
      onToast?.('The API key could not be saved', 'error');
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
    error instanceof AiError ? error.message : 'Something went wrong. Try again.';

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

  const fetchModels = () =>
    run('models', async (signal) => {
      const found = await listModels(endpoint(), { signal });
      models = found;
      typingModel = false;
      if (!found.length) return 'The provider listed no models. Type the model name.';
      if (!config.model) update({ model: found[0] });
      return `${found.length} ${found.length === 1 ? 'model' : 'models'} found. Choose one from the list.`;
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
          return `Connected. ${config.model} answered.`;
        });

  const confirmCopy = () => {
    copyOpen = false;
    config = copyAiSettings(copyFrom, account, { includeKey: copyKey });
    hasKey = Boolean(getAiKey(account));
    models = [];
    status = null;
    onToast?.(
      copyKey && hasKey
        ? `Settings and API key copied from ${copyFrom}`
        : `Settings copied from ${copyFrom}`,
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
      AI Assistant
    </Card.Title>
    <Card.Description>
      Optional help with writing and with finding things in {account}. It is off until you turn it
      on, and each account has its own settings.
    </Card.Description>
  </Card.Header>
  <Card.Content class="space-y-5">
    <Alert.Root data-testid="ai-privacy-notice">
      <ShieldCheck class="h-4 w-4" />
      <Alert.Title>What leaves this device</Alert.Title>
      <Alert.Description>
        <p>
          When you use the assistant, the text it works on is sent to the provider you choose below:
          the message you are writing, the message you are replying to, or the messages the chat
          reads. It goes straight from this app to that provider. Forward Email does not receive it
          and does not see your API key.
        </p>
        <p class="mt-2">
          A model running on this computer (Ollama or LM Studio) keeps everything on the device, and
          is the recommended choice.
        </p>
      </Alert.Description>
    </Alert.Root>

    <label class="flex items-center gap-3">
      <Checkbox
        checked={config.enabled}
        onCheckedChange={(checked) => update({ enabled: checked === true })}
        data-testid="ai-enabled"
      />
      <span>Use the AI Assistant with {account}</span>
    </label>

    <div class="space-y-2">
      <Label for="ai-provider">Provider</Label>
      <Select.Root type="single" value={config.provider} onValueChange={chooseProvider}>
        <Select.Trigger id="ai-provider" class="w-full" data-testid="ai-provider">
          {provider.label}
        </Select.Trigger>
        <Select.Content>
          {#each AI_PROVIDERS as option (option.id)}
            <Select.Item value={option.id}>{option.label}</Select.Item>
          {/each}
        </Select.Content>
      </Select.Root>
      <p class="text-sm text-muted-foreground">{provider.note}</p>
      {#if !local}
        <p class="text-sm text-muted-foreground" data-testid="ai-remote-warning">
          This provider is a service on the internet. Message content you use the assistant on is
          sent to it and handled under its terms.
        </p>
      {/if}
    </div>

    {#if custom}
      <div class="grid gap-3 md:grid-cols-2">
        <div class="space-y-2">
          <Label for="ai-api">Protocol</Label>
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
          <Label for="ai-auth">API key is sent as</Label>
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
                  : 'Not sent'}
            </Select.Trigger>
            <Select.Content>
              <Select.Item value="bearer">Authorization: Bearer</Select.Item>
              <Select.Item value="x-api-key">x-api-key</Select.Item>
              <Select.Item value="none">Not sent</Select.Item>
            </Select.Content>
          </Select.Root>
        </div>
      </div>
    {/if}

    <div class="space-y-2">
      <Label for="ai-base-url">Base URL</Label>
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
        An https:// address, or http://localhost (or 127.0.0.1) with a port for a model on this
        computer, such as http://localhost:11434/v1.
      </p>
    </div>

    {#if config.auth !== 'none'}
      <div class="space-y-2">
        <Label for="ai-key">API key</Label>
        <div class="flex gap-2">
          <Input
            id="ai-key"
            type="password"
            autocomplete="off"
            spellcheck={false}
            placeholder={hasKey ? 'A key is saved. Type a new one to replace it.' : 'Paste the key'}
            bind:value={keyInput}
            onchange={saveKey}
            data-testid="ai-key"
          />
          {#if hasKey}
            <Button variant="outline" onclick={removeKey} data-testid="ai-key-remove">
              Remove
            </Button>
          {/if}
        </div>
        <p class="text-sm text-muted-foreground" data-testid="ai-key-state">
          {#if hasKey}
            A key is saved for this account.
          {:else if keyHeldFor}
            The saved key was entered for {keyHeldFor} and is not sent to this address. Enter this provider's
            key to replace it.
          {:else}
            No key saved.
          {/if}
          It is kept on this device only, encrypted when App Lock is on, and sent only to the address
          it was entered for.
        </p>
      </div>
    {/if}

    <div class="space-y-2">
      <Label for="ai-model">Model</Label>
      <div class="flex gap-2">
        {#if models.length && !typingModel}
          <Select.Root type="single" value={config.model} onValueChange={chooseModel}>
            <Select.Trigger
              id="ai-model"
              class="w-full min-w-0"
              aria-label="Model"
              data-testid="ai-model-list"
            >
              <span class="truncate">{config.model || 'Choose a model'}</span>
            </Select.Trigger>
            <Select.Content class="max-h-72">
              {#each modelChoices as name (name)}
                <Select.Item value={name}>{name}</Select.Item>
              {/each}
              <Select.Separator />
              <Select.Item value={TYPE_MODEL} data-testid="ai-model-type">
                Type a model name…
              </Select.Item>
            </Select.Content>
          </Select.Root>
        {:else}
          <Input
            id="ai-model"
            autocomplete="off"
            spellcheck={false}
            placeholder="Model name"
            value={config.model}
            oninput={(event) => update({ model: event.currentTarget.value })}
            data-testid="ai-model"
          />
        {/if}
        <Button
          variant="outline"
          onclick={fetchModels}
          disabled={busy !== ''}
          data-testid="ai-fetch-models"
        >
          {#if busy === 'models'}<Loader2 class="h-4 w-4 animate-spin" />{/if}
          Fetch models
        </Button>
      </div>
    </div>

    <div class="grid gap-3 md:grid-cols-2">
      <div class="space-y-2">
        <Label for="ai-temperature">Temperature</Label>
        <Input
          id="ai-temperature"
          type="number"
          min={AI_LIMITS.temperature.min}
          max={AI_LIMITS.temperature.max}
          step="0.1"
          value={config.temperature ?? ''}
          placeholder="Provider's default"
          onchange={(event) =>
            update({
              temperature:
                event.currentTarget.value === '' ? null : Number(event.currentTarget.value),
            })}
          data-testid="ai-temperature"
        />
        <p class="text-sm text-muted-foreground">
          Lower is more predictable, higher more varied. Leave empty for the provider's own; some
          models refuse any other.
        </p>
      </div>
      <div class="space-y-2">
        <Label for="ai-max-tokens">Longest answer (tokens)</Label>
        <Input
          id="ai-max-tokens"
          type="number"
          min={AI_LIMITS.maxTokens.min}
          max={AI_LIMITS.maxTokens.max}
          step="1"
          value={config.maxTokens ?? ''}
          placeholder="No limit"
          onchange={(event) =>
            update({
              maxTokens:
                event.currentTarget.value === '' ? null : Number(event.currentTarget.value),
            })}
          data-testid="ai-max-tokens"
        />
        <p class="text-sm text-muted-foreground">
          A token is about three quarters of a word. A model that thinks before it answers counts
          its thinking too, so leave this empty unless answers run long.
        </p>
      </div>
    </div>

    <div class="space-y-2">
      <Label for="ai-system-prompt">Instructions for the assistant (optional)</Label>
      <Textarea
        id="ai-system-prompt"
        rows={3}
        maxlength={AI_LIMITS.systemPrompt}
        placeholder="For example: Write in British English and keep replies short."
        value={config.systemPrompt}
        oninput={(event) => update({ systemPrompt: event.currentTarget.value })}
        data-testid="ai-system-prompt"
      />
    </div>

    <div class="flex flex-wrap items-center gap-3">
      <Button onclick={test} disabled={busy !== ''} data-testid="ai-test">
        {#if busy === 'test'}<Loader2 class="h-4 w-4 animate-spin" />{/if}
        Test connection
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
      <legend class="text-sm font-medium">What the assistant may do</legend>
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
        </div>
      {/each}
    </fieldset>

    {#if otherAccounts.length}
      <div class="space-y-2 border-t border-border pt-4">
        <Label for="ai-copy-from">Copy settings from another signed-in account</Label>
        <div class="flex gap-2">
          <Select.Root type="single" bind:value={copyFrom}>
            <Select.Trigger id="ai-copy-from" class="w-full" data-testid="ai-copy-from">
              {copyFrom || 'Choose an account'}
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
            Copy
          </Button>
        </div>
      </div>
    {/if}
  </Card.Content>
</Card.Root>

<Dialog.Root bind:open={copyOpen}>
  <Dialog.Content class="sm:max-w-[440px]" data-testid="ai-copy-confirm">
    <Dialog.Header>
      <Dialog.Title>Copy AI Assistant settings?</Dialog.Title>
    </Dialog.Header>
    <div class="space-y-3 py-2 text-sm text-muted-foreground">
      <p>
        The provider, model and options of {copyFrom} replace the ones of {account}.
      </p>
      {#if copyFrom && getAiKey(copyFrom)}
        <label class="flex items-center gap-3 text-foreground">
          <Checkbox bind:checked={copyKey} data-testid="ai-copy-key" />
          <span>Also copy the API key saved for {copyFrom}</span>
        </label>
        <p>Without this, the API key is not copied and {account} keeps its own.</p>
      {:else}
        <p>{copyFrom} has no API key saved, so none is copied.</p>
      {/if}
    </div>
    <Dialog.Footer>
      <Button variant="ghost" onclick={() => (copyOpen = false)}>Cancel</Button>
      <Button onclick={confirmCopy} data-testid="ai-copy-yes">Copy</Button>
    </Dialog.Footer>
  </Dialog.Content>
</Dialog.Root>
