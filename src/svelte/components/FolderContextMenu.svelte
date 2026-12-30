<script lang="ts">
  import { Separator } from '$lib/components/ui/separator';
  import ExternalLink from '@lucide/svelte/icons/external-link';
  import Plus from '@lucide/svelte/icons/plus';
  import Pencil from '@lucide/svelte/icons/pencil';
  import CheckCheck from '@lucide/svelte/icons/check-check';
  import Trash2 from '@lucide/svelte/icons/trash-2';
  import Eraser from '@lucide/svelte/icons/eraser';
  import type { Folder } from '../../types';
  import { t } from '../../utils/i18n';

  interface MenuState {
    x: number;
    y: number;
    folder: Folder;
  }

  interface Props {
    menu?: MenuState | null;
    /** Left out where there are no browser tabs (the desktop and phone apps). */
    onOpenInNewTab?: (folder: Folder) => void;
    onCreateSubfolder?: (folder: Folder) => void;
    onRename?: (folder: Folder) => void;
    onDelete?: (folder: Folder) => void;
    onMarkAsRead?: (folder: Folder) => void;
    onEmpty?: (folder: Folder) => void;
    onClose?: () => void;
    isSystemFolder?: (path: string) => boolean;
    /** True for Trash and Junk, the only folders that offer Empty. */
    isPurgeableFolder?: (folder: Folder) => boolean;
  }

  let {
    menu = null,
    onOpenInNewTab = undefined,
    onCreateSubfolder = () => {},
    onRename = () => {},
    onDelete = () => {},
    onMarkAsRead = () => {},
    onEmpty = () => {},
    onClose = () => {},
    isSystemFolder = () => false,
    isPurgeableFolder = () => false,
  }: Props = $props();

  let menuEl: HTMLDivElement | null = $state(null);
  let adjustedX = $state(0);
  let adjustedY = $state(0);

  // Position once per opening. Right-clicking another folder while the menu
  // is open hands in a new menu object, which must move the menu there.
  let positionedFor: MenuState | null = null;
  $effect(() => {
    if (menu && menuEl && positionedFor !== menu) {
      positionedFor = menu;
      adjustPosition();
    } else if (!menu) {
      positionedFor = null;
    }
  });

  const adjustPosition = () => {
    if (!menu || !menuEl) return;

    const rect = menuEl.getBoundingClientRect();
    const viewportWidth = window.innerWidth;
    const viewportHeight = window.innerHeight;

    let x = menu.x;
    let y = menu.y;

    if (x + rect.width > viewportWidth) {
      x = viewportWidth - rect.width - 10;
    }
    if (x < 10) {
      x = 10;
    }

    if (y + rect.height > viewportHeight) {
      y = viewportHeight - rect.height - 10;
    }
    if (y < 10) {
      y = 10;
    }

    adjustedX = x;
    adjustedY = y;
  };

  const handleOutsideClick = (event: MouseEvent) => {
    // macOS follows the contextmenu event of a Control-click with a click.
    // That click is what opened the menu, not a click away from it.
    if (event.type === 'click' && event.ctrlKey) return;
    if (menuEl && !menuEl.contains(event.target as Node)) {
      onClose();
    }
  };

  const handleKeydown = (event: KeyboardEvent) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      onClose();
    }
  };

  const handleAction = (action: (folder: Folder) => void) => {
    if (menu?.folder) {
      action(menu.folder);
    }
    onClose();
  };

  // Guard for event listeners
  let listenersAttached = false;
  $effect(() => {
    if (!listenersAttached) {
      listenersAttached = true;
      document.addEventListener('click', handleOutsideClick);
      document.addEventListener('contextmenu', handleOutsideClick as EventListener);
      window.addEventListener('keydown', handleKeydown);

      setTimeout(() => adjustPosition(), 0);
    }

    return () => {
      listenersAttached = false;
      document.removeEventListener('click', handleOutsideClick);
      document.removeEventListener('contextmenu', handleOutsideClick as EventListener);
      window.removeEventListener('keydown', handleKeydown);
    };
  });

  const systemFolder = $derived(menu?.folder ? isSystemFolder(menu.folder.path) : false);
  const purgeable = $derived(menu?.folder ? isPurgeableFolder(menu.folder) : false);
</script>

{#if menu}
  <div
    bind:this={menuEl}
    class="fixed z-50 min-w-[220px] animate-in fade-in-0 zoom-in-95 border bg-popover p-1.5 text-popover-foreground shadow-md"
    style="left: {adjustedX}px; top: {adjustedY}px;"
    role="menu"
    aria-label={$t('sidebar.folderActions')}
    data-testid="folder-context-menu"
  >
    {#if onOpenInNewTab}
      <button
        type="button"
        class="flex w-full items-center gap-2.5 px-3 py-2 text-sm outline-none transition-colors hover:bg-accent hover:text-accent-foreground focus:bg-accent focus:text-accent-foreground"
        onclick={() => handleAction(onOpenInNewTab)}
        role="menuitem"
        data-testid="folder-open-in-new-tab"
      >
        <ExternalLink class="h-4 w-4 text-muted-foreground" />
        <span>{$t('actions.openInNewTab')}</span>
      </button>
      <Separator class="my-1.5" />
    {/if}

    <button
      type="button"
      class="flex w-full items-center gap-2.5 px-3 py-2 text-sm outline-none transition-colors hover:bg-accent hover:text-accent-foreground focus:bg-accent focus:text-accent-foreground"
      onclick={() => handleAction(onCreateSubfolder)}
      role="menuitem"
    >
      <Plus class="h-4 w-4 text-muted-foreground" />
      <span>{$t('sidebar.createSubfolder')}</span>
    </button>

    <button
      type="button"
      class="flex w-full items-center gap-2.5 px-3 py-2 text-sm outline-none transition-colors hover:bg-accent hover:text-accent-foreground focus:bg-accent focus:text-accent-foreground disabled:pointer-events-none disabled:opacity-50"
      onclick={() => handleAction(onRename)}
      disabled={systemFolder}
      role="menuitem"
    >
      <Pencil class="h-4 w-4 text-muted-foreground" />
      <span>{$t('common.rename')}</span>
    </button>

    <button
      type="button"
      class="flex w-full items-center gap-2.5 px-3 py-2 text-sm outline-none transition-colors hover:bg-accent hover:text-accent-foreground focus:bg-accent focus:text-accent-foreground"
      onclick={() => handleAction(onMarkAsRead)}
      role="menuitem"
      data-testid="folder-mark-all-as-read"
    >
      <CheckCheck class="h-4 w-4 text-muted-foreground" />
      <span>{$t('sidebar.markAllRead')}</span>
    </button>

    <Separator class="my-1.5" />

    {#if purgeable}
      <button
        type="button"
        class="flex w-full items-center gap-2.5 px-3 py-2 text-sm text-destructive outline-none transition-colors hover:bg-destructive/10 focus:bg-destructive/10"
        onclick={() => handleAction(onEmpty)}
        role="menuitem"
        data-testid="folder-empty"
      >
        <Eraser class="h-4 w-4" />
        <span>{$t('sidebar.emptyFolder')}</span>
      </button>
    {/if}

    <button
      type="button"
      class="flex w-full items-center gap-2.5 px-3 py-2 text-sm text-destructive outline-none transition-colors hover:bg-destructive/10 focus:bg-destructive/10 disabled:pointer-events-none disabled:opacity-50"
      onclick={() => handleAction(onDelete)}
      disabled={systemFolder}
      role="menuitem"
    >
      <Trash2 class="h-4 w-4" />
      <span>{$t('actions.delete')}</span>
    </button>
  </div>
{/if}
