import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Item = { text?: string; enabled?: boolean; action?: () => void; separator?: boolean };

const built: { items: Item[]; popups: number } = { items: [], popups: 0 };
let failMenu = false;

vi.mock('@tauri-apps/api/menu', () => ({
  MenuItem: { new: async (opts: Item) => ({ enabled: true, ...opts }) },
  PredefinedMenuItem: { new: async () => ({ separator: true }) },
  Menu: {
    new: async ({ items }: { items: Item[] }) => {
      if (failMenu) throw new Error('menu unavailable');
      built.items = items;
      return {
        popup: async () => {
          built.popups += 1;
        },
      };
    },
  },
}));

const { showNativeContactMenu, showNativeContextMenu, showNativeFolderMenu } =
  await import('../../src/utils/native-context-menu');

const makeActions = () => ({
  onCreateSubfolder: vi.fn(),
  onRename: vi.fn(),
  onMarkAsRead: vi.fn(),
  onEmpty: vi.fn(),
  onDelete: vi.fn(),
});

const byText = (text: string) => built.items.find((item) => item.text === text);

describe('showNativeFolderMenu', () => {
  beforeEach(() => {
    built.items = [];
    built.popups = 0;
    failMenu = false;
  });

  it('pops up a menu whose items run the folder actions', async () => {
    const actions = makeActions();
    const shown = await showNativeFolderMenu({
      isSystemFolder: false,
      isPurgeable: false,
      actions,
    });

    expect(shown).toBe(true);
    expect(built.popups).toBe(1);
    expect(byText('Empty Folder…')).toBeUndefined();

    byText('Delete Folder…')?.action?.();
    byText('Rename…')?.action?.();
    expect(actions.onDelete).toHaveBeenCalledTimes(1);
    expect(actions.onRename).toHaveBeenCalledTimes(1);
    expect(actions.onEmpty).not.toHaveBeenCalled();
  });

  it('disables rename and delete for system folders but still offers Empty for Trash', async () => {
    await showNativeFolderMenu({ isSystemFolder: true, isPurgeable: true, actions: makeActions() });

    expect(byText('Rename…')?.enabled).toBe(false);
    expect(byText('Delete Folder…')?.enabled).toBe(false);
    expect(byText('Mark All as Read')?.enabled).toBe(true);
    expect(byText('Empty Folder…')?.enabled).toBe(true);
  });

  it('returns false so the caller can fall back to the HTML menu', async () => {
    failMenu = true;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const shown = await showNativeFolderMenu({
      isSystemFolder: false,
      isPurgeable: false,
      actions: makeActions(),
    });
    expect(shown).toBe(false);
    warn.mockRestore();
  });
});

describe('native menus in an E2E build', () => {
  beforeEach(() => {
    built.popups = 0;
    failMenu = false;
    vi.stubEnv('VITE_E2E', '1');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  // (WebDriver cannot see or click a native menu, so the WebView E2E suite,
  //  which builds the app as `pnpm build:e2e` does, gets the HTML menus)
  it('shows no native menu, so the caller shows the HTML one', async () => {
    const noop = () => {};
    expect(
      await showNativeFolderMenu({
        isSystemFolder: false,
        isPurgeable: true,
        actions: makeActions(),
      }),
    ).toBe(false);
    expect(
      await showNativeContextMenu({
        message: { is_unread: true },
        actions: {
          onToggleRead: noop,
          onReply: noop,
          onForward: noop,
          onArchive: noop,
          onDelete: noop,
          onMoveTo: noop,
        },
        folders: [],
      }),
    ).toBe(false);
    expect(await showNativeContactMenu({ onAddEvent: noop, onExport: noop, onDelete: noop })).toBe(
      false,
    );
    expect(built.popups).toBe(0);
  });
});
