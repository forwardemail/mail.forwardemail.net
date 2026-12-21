import { writable } from 'svelte/store';
import type { Writable } from 'svelte/store';
import type { Folder, FolderContextMenuState } from '../types';

export const folders: Writable<Folder[]> = writable([]);
export const selectedFolder: Writable<string> = writable('');
export const expandedFolders: Writable<Set<string>> = writable(new Set());
export const folderContextMenu: Writable<FolderContextMenuState | null> = writable(null);
export const folderOperationInProgress: Writable<boolean> = writable(false);
/**
 * The folders of the accounts that are not on screen, by lowercased address,
 * while All inboxes shows them: its sidebar lists them, and a message of
 * theirs is archived, deleted or moved to the folder its own account has.
 */
export const otherAccountFolders: Writable<Record<string, Folder[]>> = writable({});
