<script lang="ts">
  /**
   * Settings > Import & export: back up the account as .mbox files, and
   * bring .mbox, .eml and .zip exports from other mail apps into it
   * (utils/mail-transfer.ts). Works the same on the web, the desktop apps
   * and phones; the export can run offline from what the device has saved.
   */
  import { onDestroy } from 'svelte';
  import Download from '@lucide/svelte/icons/download';
  import Upload from '@lucide/svelte/icons/upload';
  import * as Card from '$lib/components/ui/card';
  import { Button } from '$lib/components/ui/button';
  import { t } from '../../utils/i18n';
  import { downloadFile } from '../../utils/download';
  import { isOnline } from '../../utils/network-status.js';
  import {
    exportMail,
    importMail,
    type TransferProblem,
    type TransferProgress,
  } from '../../utils/mail-transfer';

  interface Props {
    account: string;
    /** The account's folders, by path, for the choices. */
    folders: string[];
    /** Called after an import, so the lists show what came in. */
    onImported?: () => void;
  }

  let { account, folders, onImported }: Props = $props();

  type Job = 'export' | 'import' | null;
  let job = $state<Job>(null);
  let progress = $state<TransferProgress | null>(null);
  let summary = $state('');
  let problems = $state<TransferProblem[]>([]);
  let controller: AbortController | null = null;

  // Everything, or the folders ticked.
  let exportAll = $state(true);
  let exportChosen = $state<string[]>([]);
  let exportFormat = $state<'mbox' | 'eml'>('mbox');
  let deviceOnly = $state(!isOnline());
  let importFolder = $state('');
  let files = $state<File[]>([]);
  let dragging = $state(false);
  let fileInput: HTMLInputElement | null = $state(null);

  const percent = $derived(
    progress?.total ? Math.min(100, Math.round((progress.done / progress.total) * 100)) : null,
  );

  // Leaving the page would stop the work part way.
  const holdPage = (event: BeforeUnloadEvent) => {
    if (!job) return;
    event.preventDefault();
    event.returnValue = '';
  };
  if (typeof window !== 'undefined') window.addEventListener('beforeunload', holdPage);
  onDestroy(() => {
    if (typeof window !== 'undefined') window.removeEventListener('beforeunload', holdPage);
    controller?.abort();
  });

  const start = (which: Job) => {
    job = which;
    summary = '';
    problems = [];
    progress = null;
    controller = new AbortController();
    return controller.signal;
  };

  const runExport = async () => {
    const signal = start('export');
    try {
      const result = await exportMail({
        account,
        folders: exportAll ? undefined : exportChosen,
        deviceOnly,
        format: exportFormat,
        signal,
        onProgress: (p) => (progress = p),
      });
      problems = result.problems;
      const saved =
        result.file &&
        (await downloadFile(
          new Uint8Array(await result.file.arrayBuffer()),
          result.fileName,
          result.file.type,
        ));
      summary = [
        result.cancelled ? $t('backup.cancelled') : '',
        !result.file ? $t('backup.nothing') : '',
        saved ? $t('backup.exported', { count: result.imported }) : '',
        saved === false
          ? $t('ui.messages.mailService.saveFailed', { filename: result.fileName })
          : '',
        deviceOnly && result.skipped ? $t('backup.notOnDevice', { count: result.skipped }) : '',
        result.failed ? $t('backup.failedCount', { count: result.failed }) : '',
      ]
        .filter(Boolean)
        .join(' ');
    } catch (err) {
      summary = (err as Error)?.message || String(err);
    } finally {
      job = null;
      controller = null;
    }
  };

  const runImport = async () => {
    if (!files.length) return;
    const signal = start('import');
    try {
      const result = await importMail({
        account,
        files: files.map((file) => ({
          name: (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name,
          blob: file,
        })),
        folder: importFolder || null,
        signal,
        onProgress: (p) => (progress = p),
      });
      problems = result.problems;
      summary = [
        result.cancelled ? $t('backup.cancelled') : '',
        $t('backup.imported', {
          imported: result.imported,
          skipped: result.skipped,
          failed: result.failed,
        }),
      ]
        .filter(Boolean)
        .join(' ');
      if (result.imported) onImported?.();
      // (kept after a cancel, to go on with: what came in is not saved twice)
      if (!result.failed && !result.cancelled) files = [];
    } catch (err) {
      summary = (err as Error)?.message || String(err);
    } finally {
      job = null;
      controller = null;
    }
  };

  const takeFiles = (list: FileList | null | undefined) => {
    if (!list?.length) return;
    files = [...list];
    summary = '';
    problems = [];
  };

  const downloadReport = async () => {
    const text = problems.map((p) => `${p.source}\t${p.reason}`).join('\n');
    const filename = 'import-report.txt';
    if ((await downloadFile(text, filename, 'text/plain')) === false) {
      summary = $t('ui.messages.mailService.saveFailed', { filename });
    }
  };
</script>

<Card.Root data-testid="mail-transfer">
  <Card.Header>
    <Card.Title>{$t('backup.exportTitle')}</Card.Title>
    <Card.Description>{$t('backup.exportHelp')}</Card.Description>
  </Card.Header>
  <Card.Content class="space-y-3">
    <fieldset class="space-y-1 text-sm" data-testid="export-folders">
      <legend class="mb-1 font-medium">{$t('backup.folders')}</legend>
      <label class="flex items-center gap-2">
        <input
          type="checkbox"
          class="accent-primary"
          bind:checked={exportAll}
          disabled={job !== null}
          data-testid="export-everything"
        />
        <span>{$t('backup.everything')}</span>
      </label>
      {#if !exportAll}
        <div class="max-h-48 space-y-1 overflow-y-auto border border-border p-2">
          {#each folders as folder (folder)}
            <label class="flex items-center gap-2">
              <input
                type="checkbox"
                class="accent-primary"
                value={folder}
                bind:group={exportChosen}
                disabled={job !== null}
                data-export-folder={folder}
              />
              <span class="truncate">{folder}</span>
            </label>
          {/each}
        </div>
      {/if}
    </fieldset>
    <fieldset class="space-y-1 text-sm">
      <legend class="mb-1 font-medium">{$t('backup.format')}</legend>
      <label class="flex items-center gap-2">
        <input
          type="radio"
          class="accent-primary"
          value="mbox"
          bind:group={exportFormat}
          disabled={job !== null}
          data-testid="export-format-mbox"
        />
        <span>{$t('backup.formatMbox')}</span>
      </label>
      <label class="flex items-center gap-2">
        <input
          type="radio"
          class="accent-primary"
          value="eml"
          bind:group={exportFormat}
          disabled={job !== null}
          data-testid="export-format-eml"
        />
        <span>{$t('backup.formatEml')}</span>
      </label>
    </fieldset>
    <label class="flex items-center gap-2 text-sm">
      <input
        type="checkbox"
        class="accent-primary"
        bind:checked={deviceOnly}
        disabled={job !== null}
        data-testid="export-device-only"
      />
      <span>{$t('backup.deviceOnly')}</span>
    </label>
    <Button
      onclick={runExport}
      disabled={job !== null || (!exportAll && !exportChosen.length)}
      data-testid="export-start"
    >
      <Download class="h-4 w-4" />
      {job === 'export' ? $t('backup.exporting') : $t('backup.export')}
    </Button>
  </Card.Content>
</Card.Root>

<Card.Root>
  <Card.Header>
    <Card.Title>{$t('backup.importTitle')}</Card.Title>
    <Card.Description>{$t('backup.importHelp')}</Card.Description>
  </Card.Header>
  <Card.Content class="space-y-3">
    <div
      class={`flex flex-col items-center gap-2 border border-dashed p-4 text-center text-sm ${dragging ? 'border-primary bg-accent' : 'border-border'}`}
      role="group"
      aria-label={$t('backup.chooseFiles')}
      data-testid="import-drop"
      ondragover={(e) => {
        e.preventDefault();
        dragging = true;
      }}
      ondragleave={() => (dragging = false)}
      ondrop={(e) => {
        e.preventDefault();
        dragging = false;
        if (job === null) takeFiles(e.dataTransfer?.files);
      }}
    >
      <Button
        variant="outline"
        onclick={() => fileInput?.click()}
        disabled={job !== null}
        data-testid="import-choose"
      >
        <Upload class="h-4 w-4" />
        {$t('backup.chooseFiles')}
      </Button>
      <span class="text-muted-foreground">{$t('backup.dropHere')}</span>
      <input
        bind:this={fileInput}
        type="file"
        multiple
        class="hidden"
        accept=".mbox,.mbx,.eml,.zip,.pst,.ost,.olm,application/mbox,message/rfc822,application/zip,application/vnd.ms-outlook"
        data-testid="import-files"
        onchange={(e) => {
          takeFiles(e.currentTarget.files);
          // (choosing the same file again is a change too)
          e.currentTarget.value = '';
        }}
      />
      {#if files.length}
        <span data-testid="import-chosen">
          {files.length === 1 ? files[0].name : $t('backup.filesChosen', { count: files.length })}
        </span>
      {/if}
    </div>
    <p class="text-xs text-muted-foreground">{$t('backup.outlookNote')}</p>
    <label class="flex flex-col gap-1 text-sm">
      <span class="font-medium">{$t('backup.into')}</span>
      <select
        class="h-9 border border-border bg-background px-2"
        bind:value={importFolder}
        disabled={job !== null}
        data-testid="import-folder"
      >
        <option value="">{$t('backup.keepFolders')}</option>
        {#each folders as folder (folder)}
          <option value={folder}>{folder}</option>
        {/each}
      </select>
    </label>
    <Button onclick={runImport} disabled={job !== null || !files.length} data-testid="import-start">
      <Upload class="h-4 w-4" />
      {job === 'import' ? $t('backup.importing') : $t('backup.import')}
    </Button>
  </Card.Content>
</Card.Root>

{#if job || summary}
  <div class="space-y-2 border border-border p-3 text-sm" role="status" aria-live="polite">
    {#if job && progress}
      <div class="flex items-center justify-between gap-2">
        <span class="truncate" data-testid="transfer-progress">
          {progress.total
            ? $t('backup.progress', { done: progress.done, total: progress.total })
            : $t('backup.progressNoTotal', { done: progress.done })}
        </span>
        <Button variant="outline" size="sm" onclick={() => controller?.abort()}>
          {$t('common.cancel')}
        </Button>
      </div>
      <div
        class="h-1.5 w-full overflow-hidden bg-muted"
        role="progressbar"
        aria-valuemin="0"
        aria-valuemax="100"
        aria-valuenow={percent ?? undefined}
      >
        <div
          class={`h-full bg-primary transition-[width] ${percent === null ? 'w-1/3 animate-pulse' : ''}`}
          style:width={percent === null ? undefined : `${percent}%`}
        ></div>
      </div>
      {#if progress.waitingForNetwork}
        <p class="text-muted-foreground">{$t('backup.waiting')}</p>
      {/if}
    {:else if job}
      <span>{job === 'export' ? $t('backup.exporting') : $t('backup.importing')}</span>
    {/if}
    {#if summary}
      <p data-testid="transfer-summary">{summary}</p>
    {/if}
    {#if problems.length}
      <details>
        <summary class="cursor-pointer">
          {$t('backup.problems', { count: problems.length })}
        </summary>
        <ul class="mt-1 max-h-48 space-y-1 overflow-y-auto text-xs" data-testid="transfer-problems">
          {#each problems.slice(0, 200) as problem, i (i)}
            <li><span class="font-medium">{problem.source}</span>: {problem.reason}</li>
          {/each}
        </ul>
        <Button variant="outline" size="sm" class="mt-2" onclick={downloadReport}>
          {$t('backup.downloadReport')}
        </Button>
      </details>
    {/if}
  </div>
{/if}
