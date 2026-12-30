/**
 * Native Context Menu for Tauri Desktop
 *
 * Builds and shows a native OS context menu for message actions.
 * Falls back gracefully — if anything fails, returns false so the
 * caller can show the HTML context menu instead.
 */

import { i18n } from './i18n';

// Labels only these menus have (ui.utils.nativeContextMenu).
const menuText = (key: string) => i18n.t(`ui.utils.nativeContextMenu.${key}`);

/**
 * Whether only the HTML menus are shown: in an E2E build (`pnpm build:e2e`,
 * as the WebView E2E suite builds the app), since WebDriver cannot see or
 * click a native menu, and on Linux its popup holds the WebView until it
 * closes. Gated on the build flag, so a shipped build always uses native menus.
 */
function htmlMenusOnly(): boolean {
  return Boolean(import.meta.env?.VITE_E2E);
}

interface ContextMenuActions {
  /** Left out for a draft, which opens in the composer. */
  onOpenInNewTab?: () => void;
  onToggleRead: () => void;
  onReply: () => void;
  onForward: () => void;
  /** Left out where the AI assistant does not draft replies. */
  onDraftForReview?: () => void;
  onArchive: () => void;
  onDelete: () => void;
  onReportSpam?: () => void;
  onMoveTo: (path: string) => void;
  onToggleStar?: () => void;
  onToggleLabel?: (id: string) => void;
  onNewLabel?: () => void;
}

interface ContextMenuLabel {
  id?: string;
  keyword?: string;
  value?: string;
  name?: string;
  label?: string;
}

interface ContextMenuOptions {
  message: {
    is_unread?: boolean;
    is_starred?: boolean;
    flags?: string[];
    labels?: (string | { id?: string })[];
    label_ids?: (string | { id?: string })[];
    labelIds?: (string | { id?: string })[];
  };
  actions: ContextMenuActions;
  folders: { path: string; name?: string }[];
  labels?: ContextMenuLabel[];
  isArchiveFolder?: boolean;
  isDraftFolder?: boolean;
  isTrashFolder?: boolean;
  isSpamFolder?: boolean;
}

export async function showNativeContextMenu(options: ContextMenuOptions): Promise<boolean> {
  if (htmlMenusOnly()) return false;
  try {
    const { Menu, MenuItem, CheckMenuItem, Submenu, PredefinedMenuItem } =
      await import('@tauri-apps/api/menu');
    const { message, actions, folders, labels = [] } = options;

    const isUnread = Boolean(message.is_unread);
    const isStarred =
      Boolean(message.is_starred) ||
      (Array.isArray(message.flags) && message.flags.includes('\\Flagged'));

    const items = [];

    if (actions.onOpenInNewTab) {
      items.push(
        await MenuItem.new({
          text: i18n.t('actions.openInNewTab'),
          action: actions.onOpenInNewTab,
        }),
      );
      items.push(await PredefinedMenuItem.new({ item: 'Separator' }));
    }

    // Reply / Forward
    items.push(await MenuItem.new({ text: i18n.t('actions.reply'), action: actions.onReply }));
    items.push(await MenuItem.new({ text: i18n.t('actions.forward'), action: actions.onForward }));
    if (actions.onDraftForReview) {
      items.push(
        await MenuItem.new({
          text: i18n.t('ui.mail.mailbox.ai.review.action'),
          action: actions.onDraftForReview,
        }),
      );
    }
    items.push(await PredefinedMenuItem.new({ item: 'Separator' }));

    // Read / Unread
    items.push(
      await MenuItem.new({
        text: isUnread ? menuText('markAsRead') : menuText('markAsUnread'),
        action: actions.onToggleRead,
      }),
    );

    // Star / Unstar
    if (actions.onToggleStar) {
      items.push(
        await MenuItem.new({
          text: isStarred ? i18n.t('reader.unstar') : i18n.t('reader.star'),
          action: actions.onToggleStar,
        }),
      );
    }

    items.push(await PredefinedMenuItem.new({ item: 'Separator' }));

    // Archive (not in archive/spam/drafts/trash)
    if (
      !options.isArchiveFolder &&
      !options.isSpamFolder &&
      !options.isDraftFolder &&
      !options.isTrashFolder
    ) {
      items.push(
        await MenuItem.new({ text: i18n.t('actions.archive'), action: actions.onArchive }),
      );
    }

    // Delete
    items.push(
      await MenuItem.new({
        text: i18n.t(options.isTrashFolder ? 'contextMenu.permanentDelete' : 'actions.delete'),
        action: actions.onDelete,
      }),
    );

    // Report spam (not in spam/drafts)
    if (actions.onReportSpam && !options.isSpamFolder && !options.isDraftFolder) {
      items.push(
        await MenuItem.new({ text: i18n.t('list.reportSpam'), action: actions.onReportSpam }),
      );
    }

    // Move to folder submenu
    if (folders.length > 0) {
      items.push(await PredefinedMenuItem.new({ item: 'Separator' }));
      const moveItems = await Promise.all(
        folders.slice(0, 20).map((f) =>
          MenuItem.new({
            text: f.path || f.name || menuText('unknownFolder'),
            action: () => actions.onMoveTo(f.path),
          }),
        ),
      );
      const moveSubmenu = await Submenu.new({ text: i18n.t('reader.moveTo'), items: moveItems });
      items.push(moveSubmenu);
    }

    // Label submenu
    if (actions.onToggleLabel) {
      const appliedIds = new Set<string>();
      const collectIds = (list: unknown) => {
        if (!Array.isArray(list)) return;
        for (const entry of list) {
          if (!entry) continue;
          if (typeof entry === 'string') appliedIds.add(entry);
          else if (typeof entry === 'object' && (entry as { id?: string }).id) {
            appliedIds.add(String((entry as { id?: string }).id));
          }
        }
      };
      collectIds(message.labels);
      collectIds(message.label_ids);
      collectIds(message.labelIds);

      const labelIdOf = (l: ContextMenuLabel) =>
        String(l.id || l.keyword || l.value || l.name || '');

      const labelItems = await Promise.all(
        labels
          .filter((l) => labelIdOf(l))
          .slice(0, 50)
          .map((l) => {
            const id = labelIdOf(l);
            const text = l.name || l.label || l.value || id;
            return CheckMenuItem.new({
              text,
              checked: appliedIds.has(id),
              action: () => actions.onToggleLabel?.(id),
            });
          }),
      );

      const labelSubItems: unknown[] = [...labelItems];
      if (actions.onNewLabel) {
        if (labelItems.length > 0) {
          labelSubItems.push(await PredefinedMenuItem.new({ item: 'Separator' }));
        }
        labelSubItems.push(
          await MenuItem.new({ text: menuText('newLabel'), action: actions.onNewLabel }),
        );
      }

      if (labelSubItems.length > 0) {
        items.push(await PredefinedMenuItem.new({ item: 'Separator' }));
        const labelSubmenu = await Submenu.new({
          text: i18n.t('actions.labelAs'),
          items: labelSubItems as Parameters<typeof Submenu.new>[0]['items'],
        });
        items.push(labelSubmenu);
      }
    }

    const menu = await Menu.new({ items });
    await menu.popup();
    return true;
  } catch (err) {
    console.warn('[native-context-menu] Failed, falling back to HTML menu:', err);
    return false;
  }
}

interface ContactMenuActions {
  // Left out when the contact has no email address; the item shows disabled.
  onEmail?: () => void;
  onViewEmails?: () => void;
  onAddEvent: () => void;
  onExport: () => void;
  onDelete: () => void;
}

/**
 * Native menu for a contact in the contact list, with the same actions as the
 * contact's "more" menu. Returns false when it could not be shown, so the
 * caller can show the HTML menu instead.
 */
export async function showNativeContactMenu(actions: ContactMenuActions): Promise<boolean> {
  if (htmlMenusOnly()) return false;
  try {
    const { Menu, MenuItem, PredefinedMenuItem } = await import('@tauri-apps/api/menu');
    const items = [
      await MenuItem.new({
        text: i18n.t('ui.contacts.menu.email'),
        enabled: Boolean(actions.onEmail),
        action: () => actions.onEmail?.(),
      }),
      await MenuItem.new({ text: menuText('addEvent'), action: actions.onAddEvent }),
      await MenuItem.new({
        text: menuText('viewEmails'),
        enabled: Boolean(actions.onViewEmails),
        action: () => actions.onViewEmails?.(),
      }),
      await MenuItem.new({
        text: i18n.t('ui.contacts.menu.exportVcard'),
        action: actions.onExport,
      }),
      await PredefinedMenuItem.new({ item: 'Separator' }),
      await MenuItem.new({ text: i18n.t('actions.delete'), action: actions.onDelete }),
    ];
    const menu = await Menu.new({ items });
    await menu.popup();
    return true;
  } catch (err) {
    console.warn('[native-context-menu] Contact menu failed, falling back to HTML menu:', err);
    return false;
  }
}

interface FolderMenuOptions {
  // System folders (Inbox, Sent, Trash...) cannot be renamed or deleted; those
  // items show disabled.
  isSystemFolder: boolean;
  // Only Trash and Junk offer Empty.
  isPurgeable: boolean;
  actions: {
    onCreateSubfolder: () => void;
    onRename: () => void;
    onMarkAsRead: () => void;
    onEmpty: () => void;
    onDelete: () => void;
  };
}

/**
 * Native menu for a folder in the sidebar, with the same actions as the HTML
 * folder menu. Returns false when it could not be shown, so the caller can
 * show the HTML menu instead.
 */
export async function showNativeFolderMenu(options: FolderMenuOptions): Promise<boolean> {
  if (htmlMenusOnly()) return false;
  try {
    const { Menu, MenuItem, PredefinedMenuItem } = await import('@tauri-apps/api/menu');
    const { actions, isSystemFolder, isPurgeable } = options;
    const items = [
      await MenuItem.new({ text: menuText('createSubfolder'), action: actions.onCreateSubfolder }),
      await MenuItem.new({
        text: menuText('rename'),
        enabled: !isSystemFolder,
        action: actions.onRename,
      }),
      await MenuItem.new({ text: menuText('markAllAsRead'), action: actions.onMarkAsRead }),
      await PredefinedMenuItem.new({ item: 'Separator' }),
    ];
    if (isPurgeable) {
      items.push(await MenuItem.new({ text: menuText('emptyFolder'), action: actions.onEmpty }));
    }
    items.push(
      await MenuItem.new({
        text: menuText('deleteFolder'),
        enabled: !isSystemFolder,
        action: actions.onDelete,
      }),
    );
    const menu = await Menu.new({ items });
    await menu.popup();
    return true;
  } catch (err) {
    console.warn('[native-context-menu] Folder menu failed, falling back to HTML menu:', err);
    return false;
  }
}
