<script lang="ts">
  import { onMount, untrack } from 'svelte';
  import { Button } from '$lib/components/ui/button';
  import { Input } from '$lib/components/ui/input';
  import { Label } from '$lib/components/ui/label';
  import { Checkbox } from '$lib/components/ui/checkbox';
  import * as Card from '$lib/components/ui/card';
  import * as Alert from '$lib/components/ui/alert';
  import * as Select from '$lib/components/ui/select';
  import * as Dialog from '$lib/components/ui/dialog';
  import Plus from '@lucide/svelte/icons/plus';
  import Trash2 from '@lucide/svelte/icons/trash-2';
  import Pencil from '@lucide/svelte/icons/pencil';
  import ChevronUp from '@lucide/svelte/icons/chevron-up';
  import ChevronDown from '@lucide/svelte/icons/chevron-down';
  import AlertCircle from '@lucide/svelte/icons/alert-circle';
  import Info from '@lucide/svelte/icons/info';
  import {
    filterRules,
    filtersLoading,
    filtersSaving,
    filtersError,
    filtersBlocked,
    filtersWarnings,
    foreignScripts,
    managedScriptUnreadable,
    loadFilters,
    saveFilters,
    deleteAllFilters,
    applyFilterToExisting,
    existingFilterUnsupportedReason,
    type ApplyExistingProgress,
    type ExistingMessageActions,
  } from '../../stores/filtersStore';
  import { mailboxStore } from '../../stores/mailboxStore';
  import { contextLabel, toggleRead, toggleStar } from '../../stores/mailboxActions';
  import {
    CONDITION_FIELD_LABELS,
    CONDITION_OP_LABELS,
    createRule,
    describeRule,
    isRuleEmpty,
    type ConditionField,
    type ConditionOp,
    type FilterRule,
  } from '../../utils/sieve-rules';
  import { t } from '../../utils/i18n';

  interface Props {
    /** False while the settings page is hidden (it stays mounted between visits). */
    visible?: boolean;
    /** The signed-in account the rules belong to. */
    account?: string;
    /** Folder paths offered in the "move to" picker. */
    folders?: { path: string; label: string }[];
    /** Label keywords offered in the "apply label" picker. */
    labels?: { keyword: string; name: string }[];
    /** Account's resolved archive folder. */
    archiveFolder?: string;
    onToast?: (message: string, type?: string) => void;
  }

  const {
    visible = true,
    account = '',
    folders = [],
    labels = [],
    archiveFolder = '',
    onToast,
  }: Props = $props();

  let editing = $state<FilterRule | null>(null);
  let editingIndex = $state(-1);
  let showDeleteAll = $state(false);
  let dirty = $state(false);
  let editingApplyExisting = $state(false);
  /** The rule being applied to existing mail, with its progress so far. */
  let applyRun = $state<{ name: string; progress: ApplyExistingProgress } | null>(null);
  let applyController: AbortController | null = null;
  const applyingExisting = $derived(applyRun !== null);
  const applyStatus = $derived.by(() => {
    if (!applyRun) return '';
    const { scanned, matched, updated } = applyRun.progress;
    return $t('ui.cards.filters.applyProgress', {
      name: applyRun.name,
      scanned,
      matched,
      updated,
    });
  });
  const pendingExistingRuleIds = new Set<string>();

  // Through the mailbox's own actions, so the open list, the local cache and
  // the offline queue all see these changes as if made by hand.
  const existingActions: ExistingMessageActions = {
    markRead: (message) => toggleRead(message),
    star: (message) => toggleStar(message),
    addLabel: (message, label) => contextLabel(message, label, { action: 'add', silent: true }),
    move: (messages, folder) => mailboxStore.actions.bulkMoveMessages(messages, folder),
  };

  const rules = $derived($filterRules);
  // Only a folder the account has, so a rule never files into (or moves
  // existing mail to) a folder that is not there.
  const resolvedArchiveFolder = $derived(
    folders.find((folder) => folder.path.toLowerCase() === archiveFolder.toLowerCase())?.path ||
      folders.find((folder) => folder.path.toLowerCase() === 'archive')?.path ||
      '',
  );
  const existingUnsupportedReason = $derived(existingFilterUnsupportedReason(editing));
  const existingMatchUnsupported = $derived(Boolean(existingUnsupportedReason));

  // The rules live on the server and can change from another device or the
  // website, so reload whenever this view is shown again: first mount, the
  // settings page coming back, an account switch, or the window regaining
  // focus. Unsaved edits are left alone; saving checks the server first.
  const hasEdits = () => dirty || Boolean(editing);
  let lastAccount = '';
  $effect(() => {
    const shown = visible;
    const acct = account;
    untrack(() => {
      if (acct !== lastAccount) {
        // Edits belong to the account they were made under.
        lastAccount = acct;
        applyController?.abort();
        dirty = false;
        editing = null;
        editingIndex = -1;
        editingApplyExisting = false;
        pendingExistingRuleIds.clear();
      }
      if (shown && !dirty) loadFilters(undefined, hasEdits);
    });
  });

  onMount(() => {
    // Returning to the window fires both focus and visibilitychange.
    let lastRefresh = 0;
    const refreshIfShown = () => {
      if (document.visibilityState !== 'visible' || !visible || dirty || editing) return;
      if (Date.now() - lastRefresh < 2000) return;
      lastRefresh = Date.now();
      loadFilters(undefined, hasEdits);
    };
    window.addEventListener('focus', refreshIfShown);
    document.addEventListener('visibilitychange', refreshIfShown);
    return () => {
      applyController?.abort();
      window.removeEventListener('focus', refreshIfShown);
      document.removeEventListener('visibilitychange', refreshIfShown);
    };
  });

  // Labels translated at render time; the English ones live in sieve-rules.
  const fieldLabel = (field: ConditionField) => $t(`ui.cards.filters.fields.${field}`);
  const opLabel = (op: ConditionOp) => $t(`ui.cards.filters.ops.${op}`);
  const fieldOptions = Object.keys(CONDITION_FIELD_LABELS) as ConditionField[];
  const opOptions = Object.keys(CONDITION_OP_LABELS) as ConditionOp[];

  const openNew = () => {
    editing = createRule({ name: '' });
    editingIndex = -1;
    editingApplyExisting = false;
  };

  const openEdit = (rule: FilterRule, index: number) => {
    // Clone so Cancel really cancels.
    editing = JSON.parse(JSON.stringify(rule)) as FilterRule;
    editingIndex = index;
    editingApplyExisting = false;
  };

  const commitEdit = () => {
    if (!editing) return;
    const next = [...rules];
    const rule = { ...editing, name: editing.name.trim() || $t('ui.cards.filters.untitled') };
    if (editingIndex >= 0) next[editingIndex] = rule;
    else next.push(rule);
    if (editingApplyExisting && !existingMatchUnsupported) pendingExistingRuleIds.add(rule.id);
    else pendingExistingRuleIds.delete(rule.id);
    filterRules.set(next);
    editing = null;
    editingIndex = -1;
    editingApplyExisting = false;
    dirty = true;
  };

  const removeRule = (index: number) => {
    pendingExistingRuleIds.delete(rules[index]?.id);
    filterRules.set(rules.filter((_, i) => i !== index));
    dirty = true;
  };

  const moveRule = (index: number, delta: number) => {
    const target = index + delta;
    if (target < 0 || target >= rules.length) return;
    const next = [...rules];
    [next[index], next[target]] = [next[target], next[index]];
    filterRules.set(next);
    dirty = true;
  };

  const toggleRule = (index: number, enabled: boolean) => {
    const next = [...rules];
    next[index] = { ...next[index], enabled };
    filterRules.set(next);
    dirty = true;
  };

  const persist = async () => {
    const targetAccount = account;
    const applyIds = new Set(pendingExistingRuleIds);
    const rulesToApply = rules.filter((rule) => applyIds.has(rule.id));
    const ok = await saveFilters(rules);
    if (ok) {
      dirty = false;
      onToast?.($t('ui.cards.filters.saved'), 'success');
      pendingExistingRuleIds.clear();
      if (rulesToApply.length) await applyToExisting(rulesToApply, targetAccount);
    }
  };

  const messageCount = (count: number) =>
    $t(count === 1 ? 'ui.cards.filters.messageOne' : 'ui.cards.filters.messageMany', { count });

  const applyToExisting = async (rulesToApply: FilterRule[], targetAccount: string) => {
    applyController = new AbortController();
    const { signal } = applyController;
    try {
      for (const rule of rulesToApply) {
        if (signal.aborted) break;
        const name = rule.name || $t('ui.cards.filters.untitled');
        applyRun = { name, progress: { scanned: 0, matched: 0, updated: 0 } };
        const result = await applyFilterToExisting(rule, {
          account: targetAccount,
          actions: existingActions,
          signal,
          onProgress: (progress) => {
            if (applyRun) applyRun = { name, progress };
          },
        });
        if (result.cancelled) {
          onToast?.(
            result.updated
              ? $t('ui.cards.filters.stoppedAfter', {
                  name,
                  messages: messageCount(result.updated),
                })
              : $t('ui.cards.filters.stoppedBefore', { name }),
            'info',
          );
        } else if (result.error) {
          onToast?.(
            result.updated
              ? $t('ui.cards.filters.failedAfter', {
                  name,
                  messages: messageCount(result.updated),
                  error: result.error,
                })
              : $t('ui.cards.filters.notApplied', { name, error: result.error }),
            'error',
          );
        } else if (!result.matched) {
          onToast?.($t('ui.cards.filters.noMatch', { name }), 'info');
        } else if (!result.updated) {
          onToast?.($t('ui.cards.filters.nothingToChange', { name }), 'info');
        } else {
          onToast?.(
            $t('ui.cards.filters.applied', { name, messages: messageCount(result.updated) }),
            'success',
          );
        }
      }
    } finally {
      applyRun = null;
      applyController = null;
    }
  };

  const cancelApply = () => applyController?.abort();

  const confirmDeleteAll = async () => {
    showDeleteAll = false;
    const ok = await deleteAllFilters();
    if (ok) {
      dirty = false;
      onToast?.($t('ui.cards.filters.allRemoved'), 'success');
    }
  };

  // Condition editing helpers, all operating on the in-progress clone.
  const addCondition = () => {
    if (!editing) return;
    editing.conditions = [...editing.conditions, { field: 'from', op: 'contains', value: '' }];
  };

  const removeCondition = (index: number) => {
    if (!editing) return;
    editing.conditions = editing.conditions.filter((_, i) => i !== index);
  };

  const editingInvalid = $derived(!editing || isRuleEmpty(editing));
</script>

<Card.Root>
  <Card.Header>
    <Card.Title>{$t('settingsNav.filters')}</Card.Title>
    <Card.Description>
      {$t('ui.cards.filters.description')}
    </Card.Description>
  </Card.Header>
  <Card.Content class="space-y-4">
    {#if $filtersBlocked === 'imap'}
      <Alert.Root>
        <AlertCircle class="h-4 w-4" />
        <Alert.Description>
          {$t('ui.cards.filters.needsImap')}
        </Alert.Description>
      </Alert.Root>
    {:else if $filtersBlocked === 'nosieve'}
      <Alert.Root data-testid="filters-no-sieve">
        <AlertCircle class="h-4 w-4" />
        <Alert.Description>
          {$t('ui.cards.filters.noSieve')}
        </Alert.Description>
      </Alert.Root>
    {:else if $filtersBlocked === 'catchall'}
      <Alert.Root>
        <AlertCircle class="h-4 w-4" />
        <Alert.Description>
          {$t('ui.cards.filters.catchAll')}
        </Alert.Description>
      </Alert.Root>
    {:else}
      {#if $managedScriptUnreadable}
        <Alert.Root variant="destructive">
          <AlertCircle class="h-4 w-4" />
          <Alert.Description>
            {$t('ui.cards.filters.managedUnreadableBefore')} <code>webmail-filters</code>
            {$t('ui.cards.filters.managedUnreadableAfter')}
          </Alert.Description>
        </Alert.Root>
      {/if}

      {#if $foreignScripts.length}
        <Alert.Root>
          <Info class="h-4 w-4" />
          <Alert.Description>
            {$t(
              $foreignScripts.length === 1
                ? 'ui.cards.filters.foreignOne'
                : 'ui.cards.filters.foreignMany',
              { names: $foreignScripts.map((s) => s.name).join(', ') },
            )}
            {#if $foreignScripts.some((s) => s.is_active)}
              {$t('ui.cards.filters.foreignActive')}
            {/if}
          </Alert.Description>
        </Alert.Root>
      {/if}

      {#if $filtersError}
        <Alert.Root variant="destructive">
          <AlertCircle class="h-4 w-4" />
          <Alert.Description>{$filtersError}</Alert.Description>
        </Alert.Root>
      {/if}

      {#each $filtersWarnings as warning}
        <Alert.Root>
          <AlertCircle class="h-4 w-4" />
          <Alert.Description>{warning}</Alert.Description>
        </Alert.Root>
      {/each}

      <!-- Reloads happen on every visit and focus; keep the list up meanwhile. -->
      {#if $filtersLoading && !rules.length}
        <p class="text-sm text-muted-foreground">{$t('ui.cards.filters.loading')}</p>
      {:else if !rules.length}
        <p class="text-sm text-muted-foreground">
          {$t('ui.cards.filters.empty')}
        </p>
      {:else}
        <ul class="divide-y divide-border border border-border">
          {#each rules as rule, index (rule.id)}
            <li class="flex items-start gap-3 p-3">
              <Checkbox
                checked={rule.enabled}
                disabled={$filtersSaving}
                onCheckedChange={(v) => toggleRule(index, Boolean(v))}
                aria-label={$t('ui.cards.filters.enableRule', { name: rule.name })}
              />
              <div class="min-w-0 flex-1">
                <p
                  class="truncate text-sm font-medium {rule.enabled ? '' : 'text-muted-foreground'}"
                >
                  {rule.name || $t('ui.cards.filters.untitled')}
                </p>
                <p class="truncate text-xs text-muted-foreground">{describeRule(rule, $t)}</p>
              </div>
              <div class="flex shrink-0 items-center gap-1">
                <Button
                  variant="ghost"
                  size="icon"
                  class="h-8 w-8"
                  disabled={index === 0 || $filtersSaving}
                  aria-label={$t('ui.cards.filters.moveUp')}
                  onclick={() => moveRule(index, -1)}
                  data-tooltip={$t('ui.cards.filters.moveUp')}
                >
                  <ChevronUp class="h-4 w-4" />
                </Button>
                <Button
                  variant="ghost"
                  size="icon"
                  class="h-8 w-8"
                  disabled={index === rules.length - 1 || $filtersSaving}
                  aria-label={$t('ui.cards.filters.moveDown')}
                  onclick={() => moveRule(index, 1)}
                  data-tooltip={$t('ui.cards.filters.moveDown')}
                >
                  <ChevronDown class="h-4 w-4" />
                </Button>
                <Button
                  variant="ghost"
                  size="icon"
                  class="h-8 w-8"
                  disabled={$filtersSaving}
                  aria-label={$t('ui.cards.filters.editFilter')}
                  onclick={() => openEdit(rule, index)}
                  data-tooltip={$t('ui.cards.filters.editFilter')}
                >
                  <Pencil class="h-4 w-4" />
                </Button>
                <Button
                  variant="ghost"
                  size="icon"
                  class="h-8 w-8"
                  disabled={$filtersSaving}
                  aria-label={$t('ui.cards.filters.deleteFilter')}
                  onclick={() => removeRule(index)}
                  data-tooltip={$t('ui.cards.filters.deleteFilter')}
                >
                  <Trash2 class="h-4 w-4" />
                </Button>
              </div>
            </li>
          {/each}
        </ul>
        <p class="text-xs text-muted-foreground">
          {$t('ui.cards.filters.order')}
        </p>
      {/if}

      <div class="flex flex-wrap items-center gap-2">
        <Button
          variant="outline"
          onclick={openNew}
          disabled={$managedScriptUnreadable ||
            $filtersSaving ||
            ($filtersLoading && !rules.length)}
        >
          <Plus class="mr-2 h-4 w-4" />
          {$t('ui.cards.filters.addFilter')}
        </Button>
        <Button
          onclick={persist}
          disabled={!dirty || $filtersSaving || $managedScriptUnreadable || applyingExisting}
        >
          {$filtersSaving
            ? $t('ui.cards.filters.saving')
            : applyingExisting
              ? $t('ui.cards.filters.applying')
              : $t('ui.cards.filters.save')}
        </Button>
        {#if rules.length}
          <Button
            variant="ghost"
            class="text-destructive"
            onclick={() => (showDeleteAll = true)}
            disabled={$filtersSaving}
          >
            {$t('ui.cards.filters.removeAll')}
          </Button>
        {/if}
        {#if dirty}
          <span class="text-xs text-muted-foreground">{$t('ui.cards.filters.unsaved')}</span>
        {/if}
      </div>

      {#if applyRun}
        <div
          class="flex flex-wrap items-center gap-3 rounded-md border border-border p-3 text-sm"
          role="status"
          aria-live="polite"
          data-testid="filter-apply-progress"
        >
          <span class="min-w-0 flex-1">{applyStatus}</span>
          <Button variant="outline" size="sm" onclick={cancelApply}>{$t('common.cancel')}</Button>
        </div>
      {/if}
    {/if}
  </Card.Content>
</Card.Root>

<Dialog.Root
  open={Boolean(editing)}
  onOpenChange={(open) => {
    if (!open) editing = null;
  }}
>
  <Dialog.Content class="sm:max-w-[560px]">
    <Dialog.Header>
      <Dialog.Title>
        {editingIndex >= 0 ? $t('ui.cards.filters.editFilter') : $t('ui.cards.filters.newFilter')}
      </Dialog.Title>
    </Dialog.Header>
    {#if editing}
      <div class="max-h-[60vh] space-y-4 overflow-y-auto py-2">
        <div class="space-y-2">
          <Label for="filter-name">{$t('ui.cards.filters.name')}</Label>
          <Input
            id="filter-name"
            bind:value={editing.name}
            placeholder={$t('ui.cards.filters.namePlaceholder')}
          />
        </div>

        <div class="space-y-2">
          <Label>{$t('ui.cards.filters.matchLabel')}</Label>
          <Select.Root
            type="single"
            value={editing.match}
            onValueChange={(v) => editing && (editing.match = v as 'all' | 'any')}
          >
            <Select.Trigger class="w-full">
              {editing.match === 'any'
                ? $t('ui.cards.filters.matchAny')
                : $t('ui.cards.filters.matchAll')}
            </Select.Trigger>
            <Select.Content>
              <Select.Item value="all">{$t('ui.cards.filters.matchAll')}</Select.Item>
              <Select.Item value="any">{$t('ui.cards.filters.matchAny')}</Select.Item>
            </Select.Content>
          </Select.Root>
        </div>

        {#each editing.conditions as condition, index}
          <div class="flex flex-wrap items-center gap-2">
            <Select.Root
              type="single"
              value={condition.field}
              onValueChange={(v) => (condition.field = v as ConditionField)}
            >
              <Select.Trigger class="w-[150px]">
                {fieldLabel(condition.field)}
              </Select.Trigger>
              <Select.Content>
                {#each fieldOptions as value}
                  <Select.Item {value}>{fieldLabel(value)}</Select.Item>
                {/each}
              </Select.Content>
            </Select.Root>
            <Select.Root
              type="single"
              value={condition.op}
              onValueChange={(v) => (condition.op = v as ConditionOp)}
            >
              <Select.Trigger class="w-[150px]">
                {opLabel(condition.op)}
              </Select.Trigger>
              <Select.Content>
                {#each opOptions as value}
                  <Select.Item {value}>{opLabel(value)}</Select.Item>
                {/each}
              </Select.Content>
            </Select.Root>
            <Input
              class="min-w-[140px] flex-1"
              bind:value={condition.value}
              placeholder={$t('ui.cards.filters.valuePlaceholder')}
            />
            <Button
              variant="ghost"
              size="icon"
              class="h-9 w-9"
              aria-label={$t('ui.cards.filters.removeCondition')}
              disabled={editing.conditions.length === 1}
              onclick={() => removeCondition(index)}
              data-tooltip={$t('ui.cards.filters.removeCondition')}
            >
              <Trash2 class="h-4 w-4" />
            </Button>
          </div>
        {/each}
        <Button variant="ghost" size="sm" onclick={addCondition}>
          <Plus class="mr-2 h-4 w-4" />
          {$t('ui.cards.filters.addCondition')}
        </Button>

        <div class="space-y-3 border-t border-border pt-4">
          <Label>{$t('ui.cards.filters.then')}</Label>

          {#if resolvedArchiveFolder}
            <label class="flex items-center gap-3 text-sm">
              <Checkbox
                checked={editing.actions.fileinto === resolvedArchiveFolder}
                onCheckedChange={(v) =>
                  editing &&
                  (editing.actions.fileinto = Boolean(v) ? resolvedArchiveFolder : undefined)}
              />
              <span>{$t('ui.cards.filters.skipInbox')}</span>
            </label>
          {/if}

          <div class="space-y-2">
            <Label class="text-xs text-muted-foreground" for="filter-folder">
              {$t('ui.cards.filters.moveToFolder')}
            </Label>
            <Select.Root
              type="single"
              value={editing.actions.fileinto || ''}
              onValueChange={(v) => editing && (editing.actions.fileinto = v || undefined)}
            >
              <Select.Trigger id="filter-folder" class="w-full">
                {editing.actions.fileinto || $t('ui.cards.filters.leaveInInbox')}
              </Select.Trigger>
              <Select.Content>
                <Select.Item value="">{$t('ui.cards.filters.leaveInInbox')}</Select.Item>
                {#each folders as folder}
                  <Select.Item value={folder.path}>{folder.label}</Select.Item>
                {/each}
              </Select.Content>
            </Select.Root>
          </div>

          {#if labels.length}
            <div class="space-y-2">
              <Label class="text-xs text-muted-foreground" for="filter-label">
                {$t('ui.cards.filters.applyLabel')}
              </Label>
              <Select.Root
                type="single"
                value={editing.actions.label || ''}
                onValueChange={(v) => editing && (editing.actions.label = v || undefined)}
              >
                <Select.Trigger id="filter-label" class="w-full">
                  {editing.actions.label || $t('ui.cards.filters.noLabel')}
                </Select.Trigger>
                <Select.Content>
                  <Select.Item value="">{$t('ui.cards.filters.noLabel')}</Select.Item>
                  {#each labels as label}
                    <Select.Item value={label.keyword}>{label.name}</Select.Item>
                  {/each}
                </Select.Content>
              </Select.Root>
            </div>
          {/if}

          <label class="flex items-center gap-3 text-sm">
            <Checkbox
              checked={Boolean(editing.actions.markRead)}
              onCheckedChange={(v) => editing && (editing.actions.markRead = Boolean(v))}
            />
            <span>{$t('ui.cards.filters.markRead')}</span>
          </label>
          <label class="flex items-center gap-3 text-sm">
            <Checkbox
              checked={Boolean(editing.actions.star)}
              onCheckedChange={(v) => editing && (editing.actions.star = Boolean(v))}
            />
            <span>{$t('ui.cards.filters.star')}</span>
          </label>

          <div class="space-y-2">
            <Label class="text-xs text-muted-foreground" for="filter-redirect">
              {$t('ui.cards.filters.forwardCopy')}
            </Label>
            <Input
              id="filter-redirect"
              type="email"
              placeholder="optional@example.com"
              value={editing.actions.redirect || ''}
              oninput={(e) =>
                editing &&
                (editing.actions.redirect =
                  (e.currentTarget as HTMLInputElement).value || undefined)}
            />
          </div>

          <label class="flex items-center gap-3 text-sm">
            <Checkbox
              checked={Boolean(editing.actions.delete)}
              onCheckedChange={(v) => editing && (editing.actions.delete = Boolean(v))}
            />
            <span class="text-destructive">{$t('ui.cards.filters.delete')}</span>
          </label>
          {#if editing.actions.delete}
            <p class="text-xs text-muted-foreground">
              {$t('ui.cards.filters.deleteHelp')}
            </p>
          {/if}

          <label class="flex items-center gap-3 text-sm">
            <Checkbox
              checked={Boolean(editing.actions.stop)}
              onCheckedChange={(v) => editing && (editing.actions.stop = Boolean(v))}
            />
            <span>{$t('ui.cards.filters.stop')}</span>
          </label>

          <div class="border-t border-border pt-4">
            <label class="flex items-center gap-3 text-sm">
              <Checkbox
                checked={editingApplyExisting}
                disabled={existingMatchUnsupported || applyingExisting}
                onCheckedChange={(v) => (editingApplyExisting = Boolean(v))}
              />
              <span>{$t('ui.cards.filters.applyExisting')}</span>
            </label>
            <p class="mt-2 text-xs text-muted-foreground" data-testid="filter-apply-existing-help">
              {#if existingMatchUnsupported}
                {existingUnsupportedReason}
              {:else}
                {$t('ui.cards.filters.applyExistingHelp')}
              {/if}
            </p>
          </div>
        </div>
      </div>
    {/if}
    <Dialog.Footer>
      <Button variant="ghost" onclick={() => (editing = null)}>{$t('common.cancel')}</Button>
      <Button onclick={commitEdit} disabled={editingInvalid}>
        {editingIndex >= 0 ? $t('ui.cards.filters.updateFilter') : $t('ui.cards.filters.addFilter')}
      </Button>
    </Dialog.Footer>
  </Dialog.Content>
</Dialog.Root>

<Dialog.Root bind:open={showDeleteAll}>
  <Dialog.Content class="sm:max-w-[400px]">
    <Dialog.Header>
      <Dialog.Title>{$t('ui.cards.filters.removeAllTitle')}</Dialog.Title>
    </Dialog.Header>
    <div class="py-4">
      <p class="text-muted-foreground">
        {$t('ui.cards.filters.removeAllBody')}
      </p>
    </div>
    <Dialog.Footer>
      <Button variant="ghost" onclick={() => (showDeleteAll = false)}>{$t('common.cancel')}</Button>
      <Button variant="destructive" onclick={confirmDeleteAll}>
        {$t('ui.cards.filters.removeAll')}
      </Button>
    </Dialog.Footer>
  </Dialog.Content>
</Dialog.Root>
