<script lang="ts">
  import { titlebarOverlay } from '../utils/titlebar';
  import { onMount, onDestroy, tick, untrack } from 'svelte';
  import type { Unsubscriber } from 'svelte/store';
  import { downloadFile } from '../utils/download';
  import { pickFiles } from '../utils/file-picker';
  import { isTauriDesktop } from '../utils/platform.js';
  import { showNativeContactMenu } from '../utils/native-context-menu';
  import { adjacentContact, listArrowStep, opensContactMenu } from '../utils/contact-list-nav';
  import { contactsBackendFor, type ContactsBackend } from '../backends/contacts';
  import { isDemoBlockedError } from '../utils/demo-mode';
  import { Local } from '../utils/storage';
  import { isValidEmail } from '../utils/address';
  import { i18n, t } from '../utils/i18n';
  import { generateVCard, newVCardUid } from '../utils/vcard-generate';
  import { parseVCard, type ParsedVCard } from '../utils/vcard-parse';
  import {
    removeContactFromCache,
    upsertContactInCache,
    upsertMultipleContactsInCache,
  } from '../utils/contact-cache';
  import { currentAccount } from '../stores/mailboxActions';
  import { Button } from '$lib/components/ui/button';
  import { Input } from '$lib/components/ui/input';
  import { Textarea } from '$lib/components/ui/textarea';
  import { Label } from '$lib/components/ui/label';
  import { Separator } from '$lib/components/ui/separator';
  import * as Card from '$lib/components/ui/card';
  import * as Avatar from '$lib/components/ui/avatar';
  import * as Dialog from '$lib/components/ui/dialog';
  import * as DropdownMenu from '$lib/components/ui/dropdown-menu';
  import * as Alert from '$lib/components/ui/alert';
  import ChevronLeft from '@lucide/svelte/icons/chevron-left';
  import ChevronDown from '@lucide/svelte/icons/chevron-down';
  import ChevronRight from '@lucide/svelte/icons/chevron-right';
  import Upload from '@lucide/svelte/icons/upload';
  import Camera from '@lucide/svelte/icons/camera';
  import Plus from '@lucide/svelte/icons/plus';
  import MoreHorizontal from '@lucide/svelte/icons/more-horizontal';
  import Mail from '@lucide/svelte/icons/mail';
  import CalendarPlus from '@lucide/svelte/icons/calendar-plus';
  import Search from '@lucide/svelte/icons/search';
  import Download from '@lucide/svelte/icons/download';
  import Trash2 from '@lucide/svelte/icons/trash-2';
  import Info from '@lucide/svelte/icons/info';
  import User from '@lucide/svelte/icons/user';
  import AlertCircle from '@lucide/svelte/icons/alert-circle';

  // The terminal client draws no images, so a photo chosen there could not be
  // seen. Its avatar is not a photo picker: a click on the initials opened the
  // system file dialog with nothing on screen to say why.
  const isTerminalClient =
    (globalThis as { __FORWARDEMAIL_TERMINAL__?: boolean }).__FORWARDEMAIL_TERMINAL__ === true;

  let accountUnsub: Unsubscriber | null = null;

  interface ToastApi {
    show?: (message: string, type?: string) => void;
  }

  interface ContactsApi {
    open?: () => void;
    refresh?: () => void;
    reload?: () => void;
  }

  interface Contact {
    id: string | null;
    name: string;
    /** Primary address retained for existing one-address UI controls. */
    email: string;
    /** Every CardDAV EMAIL value, including secondary addresses. */
    emails: string[];
    phone: string;
    notes: string;
    company: string;
    jobTitle: string;
    timezone: string;
    website: string;
    birthday: string;
    photo: string;
    address: string;
    raw?: unknown;
    /** The vCard UID the server holds for the contact. */
    uid?: string;
    /** Original vCard content from the server — used for round-trip-safe saves. */
    _originalContent?: string;
    /** In an address book the server lets this account read but not change. */
    readOnly?: boolean;
  }

  interface Props {
    navigate?: (path: string) => void;
    toasts?: ToastApi | null;
    registerApi?: (api: ContactsApi) => void;
  }

  let { navigate = () => {}, toasts = null, registerApi = () => {} }: Props = $props();

  // Whole lists are replaced, never changed in place, so they are kept raw:
  // a deep proxy over thousands of contacts made every read slow.
  let contacts = $state.raw<Contact[]>([]);
  let filtered = $state.raw<Contact[]>([]);
  // The list draws only the rows around what is on screen, so an address
  // book of thousands opens and scrolls at once. Spacers hold the rest.
  const ROWS_AROUND = 60;
  let listTop = $state(0);
  let listHeight = $state(800);
  // A row's height as drawn (it follows the text size), for the spacers
  let rowHeight = $state(56);
  let selectedContact = $state<Contact | null>(null);
  let draft = $state<Contact | null>(null);

  const EDITABLE_FIELDS = [
    'name',
    'email',
    'phone',
    'notes',
    'company',
    'jobTitle',
    'timezone',
    'website',
    'birthday',
    'photo',
    'address',
  ] as const;

  // Detect if draft has unsaved changes compared to selectedContact
  const hasChanges = $derived.by(() => {
    if (!draft || !selectedContact) return false;
    return EDITABLE_FIELDS.some((field) => draft![field] !== selectedContact![field]);
  });
  let loading = $state(false);
  let error = $state('');
  let query = $state('');
  let modalVisible = $state(false);
  let modalMode = $state<'create' | 'edit'>('create');
  const emptyContact = (): Contact => ({
    id: null,
    name: '',
    email: '',
    emails: [],
    phone: '',
    notes: '',
    company: '',
    jobTitle: '',
    timezone: '',
    website: '',
    birthday: '',
    photo: '',
    address: '',
  });

  let modalContact = $state<Contact>(emptyContact());
  let modalSaving = $state(false);
  let modalError = $state('');
  let confirmVisible = $state(false);
  let confirmTarget = $state<Contact | null>(null);
  let optionalFieldsExpanded = $state(false);
  let importMenuOpen = $state(false);
  // Root-level (always-mounted) ref for the vCard file input. The input MUST
  // live outside the dropdown menu: bits-ui unmounts the menu item on click, so
  // an input nested inside it loses its onchange listener before the user
  // finishes picking a file — the import then silently no-ops on web.
  let vcardImportInput = $state<HTMLInputElement | undefined>(undefined);
  let lastAccount = Local.get('email') || '';
  let loadRequestId = 0;
  let accountSwitches = 0;
  const activeEmail = $derived($currentAccount || Local.get('email') || '');

  /**
   * Where this account's contacts are: the Forward Email API, or the account's
   * own CardDAV server (src/backends/contacts.ts). The Contacts tab is only
   * offered when there is one (capabilities.contacts).
   */
  const contactsBackend = (): ContactsBackend => {
    const backend = contactsBackendFor(activeEmail || Local.get('email') || '');
    if (!backend) throw new Error(i18n.t('ui.contacts.noContactsAccount'));
    return backend;
  };
  const totalContacts = $derived(contacts.length);
  const filteredContacts = $derived(filtered.length);
  const hasSearchQuery = $derived((query || '').trim().length > 0);
  const totalContactsLabel = $derived(
    totalContacts === 1
      ? $t('ui.contacts.oneContact')
      : $t('ui.contacts.manyContacts', { count: totalContacts }),
  );
  const visibleContactsLabel = $derived(
    hasSearchQuery
      ? totalContacts === 1
        ? $t('ui.contacts.showingOfOne', { shown: filteredContacts })
        : $t('ui.contacts.showingOfMany', { shown: filteredContacts, count: totalContacts })
      : totalContactsLabel,
  );
  // Below Tailwind's md, where the list and a contact take turns (the grid below).
  const ONE_PANE = '(max-width: 767px)';
  const isMobileViewport = () =>
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia(ONE_PANE).matches;

  const maxImageSize = 256;

  const readAsDataUrl = (file: File): Promise<string> =>
    new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as string);
      reader.onerror = () => reject(new Error(i18n.t('ui.contacts.readImageFailed')));
      reader.readAsDataURL(file);
    });

  const loadImage = (src: string): Promise<HTMLImageElement> =>
    new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error(i18n.t('ui.contacts.loadImageFailed')));
      img.src = src;
    });

  const cropToSquare = (img: HTMLImageElement): string => {
    const size = Math.min(img.width, img.height);
    const sx = Math.floor((img.width - size) / 2);
    const sy = Math.floor((img.height - size) / 2);
    const canvas = document.createElement('canvas');
    canvas.width = maxImageSize;
    canvas.height = maxImageSize;
    const ctx = canvas.getContext('2d');
    if (!ctx) return '';
    ctx.drawImage(img, sx, sy, size, size, 0, 0, maxImageSize, maxImageSize);
    return canvas.toDataURL('image/png', 0.9);
  };

  const handlePhotoSelect = async (eventOrFiles: Event | File[]) => {
    let file: File | undefined;
    let target: HTMLInputElement | null = null;
    if (Array.isArray(eventOrFiles)) {
      file = eventOrFiles[0];
    } else {
      target = eventOrFiles.target as HTMLInputElement;
      file = target?.files?.[0];
    }
    if (!file) return;

    if (!file.type.startsWith('image/')) {
      toasts?.show?.(i18n.t('ui.contacts.chooseImage'), 'error');
      if (target) target.value = '';
      return;
    }

    try {
      const dataUrl = await readAsDataUrl(file);
      const img = await loadImage(dataUrl);
      const cropped = cropToSquare(img);
      if (!cropped) {
        toasts?.show?.(i18n.t('ui.contacts.processImageFailed'), 'error');
      } else if (draft) {
        draft.photo = cropped;
      }
    } catch (err) {
      toasts?.show?.((err as Error)?.message || i18n.t('ui.contacts.uploadImageFailed'), 'error');
    } finally {
      if (target) target.value = '';
    }
  };

  const removePhoto = () => {
    if (draft) {
      draft.photo = '';
    }
  };

  const getInitials = (contact: Contact | null): string => {
    if (!contact) return '';
    const name = contact.name || '';
    const email = contact.email || '';

    if (name.trim()) {
      const parts = name.trim().split(/\s+/);
      if (parts.length >= 2) {
        return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
      }
      return name.substring(0, 2).toUpperCase();
    }

    if (email) {
      const localPart = email.split('@')[0];
      return localPart.substring(0, 2).toUpperCase();
    }

    return '??';
  };

  const hashCode = (str: string): number => {
    let hash = 0;
    for (let i = 0; i < str.length; i++) {
      const char = str.charCodeAt(i);
      hash = (hash << 5) - hash + char;
      hash = hash & hash;
    }
    return Math.abs(hash);
  };

  const getAvatarColor = (contact: Contact | null): string => {
    const colors = [
      /* Categorical identity colours for contact avatars. Deliberately not
       * design tokens: their job is to tell one contact from another at a
       * glance, the same role the --chart-* ramp plays, so mapping them onto
       * brand hues would defeat the purpose. */
      '#3b82f6',
      '#8b5cf6',
      '#ec4899',
      '#f59e0b',
      '#10b981',
      '#06b6d4',
      '#6366f1',
      '#84cc16',
      '#f97316',
      '#14b8a6',
      '#a855f7',
      '#eab308',
    ];
    const email = contact?.email || contact?.id || 'default';
    const hash = hashCode(email);
    return colors[hash % colors.length];
  };

  /**
   * Extract all distinct EMAIL values from an API response and its original
   * vCard. The structured API values are preferred, but the vCard fallback
   * keeps imported CardDAV contacts complete when an older response omitted
   * its extracted email index.
   */
  const getContactEmails = (contact: Record<string, unknown>, vcard: ParsedVCard): string[] => {
    const values: unknown[] = [
      ...(Array.isArray(contact.emails) ? contact.emails : []),
      ...(Array.isArray(contact.Emails) ? contact.Emails : []),
      contact.email,
      contact.Email,
      ...(vcard.emails || []),
    ];
    const seen = new Set<string>();
    const emails: string[] = [];
    for (const value of values) {
      const email = (
        typeof value === 'object' && value !== null ? (value as { value?: unknown }).value : value
      )
        ?.toString()
        .trim();
      const normalized = email?.toLowerCase();
      if (!email || !normalized || seen.has(normalized)) continue;
      seen.add(normalized);
      emails.push(email);
    }

    return emails;
  };
  const exportVCard = async (contact: Contact | null) => {
    if (!contact) return;
    // Use the original server content for export when available to preserve
    // all properties the UI doesn't edit (extra phones, addresses, labels, etc.).
    const vcardContent = contact._originalContent || generateVCard(contact);
    const filename = `${(contact.name || contact.email || 'contact').replace(/[^a-z0-9]/gi, '_')}.vcf`;
    const saved = await downloadFile(vcardContent, filename, 'text/vcard;charset=utf-8');
    if (saved) toasts?.show?.(i18n.t('ui.contacts.vcardExported'), 'success');
    else if (saved === false)
      toasts?.show?.(i18n.t('ui.messages.mailService.saveFailed', { filename }), 'error');
  };

  const importVCard = async (eventOrFiles: Event | File[]) => {
    let file: File | undefined;
    let target: HTMLInputElement | null = null;
    if (Array.isArray(eventOrFiles)) {
      file = eventOrFiles[0];
    } else {
      target = eventOrFiles.target as HTMLInputElement;
      file = target?.files?.[0];
    }
    if (!file) return;

    const maxSize = 25 * 1024 * 1024; // 25MB to support large backups
    if (file.size > maxSize) {
      toasts?.show?.(i18n.t('ui.contacts.fileTooLarge'), 'error');
      if (target) target.value = '';
      return;
    }

    try {
      // The whole file goes to the account the import was started in.
      const backend = contactsBackend();
      const startedAt = accountSwitches;
      const content = await file.text();
      const vcards = content.match(/BEGIN:VCARD[\s\S]*?END:VCARD/gi) || [];
      if (!vcards.length) {
        toasts?.show?.(i18n.t('ui.contacts.noContactsInFile'), 'error');
        return;
      }

      let imported = 0;
      let updated = 0;
      let skipped = 0;
      const total = vcards.length;
      const matched = new Set<Contact['id']>();

      // Show progress for large imports
      if (total > 5) {
        toasts?.show?.(i18n.t('ui.contacts.importing', { count: total }), 'info');
      }

      for (let i = 0; i < vcards.length; i++) {
        if (accountSwitches !== startedAt) {
          skipped += vcards.length - i;
          break;
        }
        const vcardContent = vcards[i];
        const vcardData = parseVCard(vcardContent);
        const email = vcardData.emails?.[0] || '';
        const name = vcardData.name || '';

        // Allow contacts with either email or name (not just email)
        if (!email && !name) {
          skipped++;
          continue;
        }

        try {
          // The same UID, or the same email and name: people can share an
          // address, and an update replaces the whole contact.
          const same = (a = '', b = '') => a.trim().toLowerCase() === b.trim().toLowerCase();
          const existing =
            contacts.find((c) => c.uid && c.uid === vcardData.uid) ||
            contacts.find(
              (c) =>
                !matched.has(c.id) &&
                same(c.email, email) &&
                (same(c.name, name) || (email && (!c.name || same(c.name, c.email)))),
            );
          const payload = { content: vcardContent };

          if (existing) {
            matched.add(existing.id);
            await backend.updateContact(existing.id || '', payload);
            updated++;
          } else {
            await backend.createContact(payload);
            imported++;
          }
        } catch {
          // Skip individual contact errors during bulk import
          skipped++;
        }

        // Show progress every 25 contacts for large imports
        if (total > 25 && (i + 1) % 25 === 0) {
          toasts?.show?.(
            i18n.t('ui.contacts.importProgress', { done: i + 1, count: total }),
            'info',
          );
        }
      }

      if (imported + updated > 0 && accountSwitches === startedAt) {
        // Reload contacts from API and update cache with the new data
        await load();
        // Surgically update cache with loaded contacts
        upsertMultipleContactsInCache(
          contacts.map((c) => ({
            id: c.id,
            emails: c.emails,
            name: c.name,
            avatar: c.photo || '',
            company: c.company || '',
          })),
        ).catch(() => {});
      }

      const parts: string[] = [];
      if (imported > 0) parts.push(i18n.t('ui.contacts.importedCount', { count: imported }));
      if (updated > 0) parts.push(i18n.t('ui.contacts.updatedCount', { count: updated }));
      if (skipped > 0) parts.push(i18n.t('ui.contacts.skippedCount', { count: skipped }));
      const msg =
        parts.length > 0
          ? i18n.t('ui.contacts.importSummary', { parts: parts.join(', ') })
          : i18n.t('ui.contacts.noneImported');
      toasts?.show?.(msg, imported + updated > 0 ? 'success' : 'info');
    } catch (err) {
      toasts?.show?.(
        i18n.t('ui.contacts.importFailed', {
          error: (err as Error)?.message || i18n.t('ui.contacts.unknownError'),
        }),
        'error',
      );
    } finally {
      if (target) target.value = '';
      importMenuOpen = false;
    }
  };

  const sortByName = (list: Contact[]) =>
    [...list].sort((a, b) => {
      const nameA = (a.name || a.email || '').toLowerCase();
      const nameB = (b.name || b.email || '').toLowerCase();
      return nameA.localeCompare(nameB);
    });

  // Sorted once per change to the contacts, not on every key typed in search
  let sortedFor: Contact[] | null = null;
  let sorted: Contact[] = [];
  const applyFilter = () => {
    const q = (query || '').toLowerCase();
    if (sortedFor !== contacts) {
      sorted = sortByName(contacts);
      sortedFor = contacts;
    }
    if (!q) {
      filtered = sorted;
      return;
    }
    filtered = sorted.filter(
      (c) =>
        (c.name && c.name.toLowerCase().includes(q)) ||
        c.emails.some((email) => email.toLowerCase().includes(q)) ||
        (c.company && c.company.toLowerCase().includes(q)) ||
        (c.phone && c.phone.toLowerCase().includes(q)) ||
        (c.address && c.address.toLowerCase().includes(q)),
    );
  };

  // The rows drawn: those on screen and some either side.
  const rowWindow = $derived.by(() => {
    const total = filtered.length;
    const start = Math.max(0, Math.floor(listTop / rowHeight) - ROWS_AROUND);
    const end = Math.min(total, Math.ceil((listTop + listHeight) / rowHeight) + ROWS_AROUND);
    return { start, end, rows: filtered.slice(start, end) };
  });
  // A row's height as drawn, read once rows are on screen (it is fractional
  // and follows the text size)
  const measureRow = () => {
    const row = contactListEl?.querySelector<HTMLElement>('[data-testid="contact-item"]');
    const height = row?.parentElement?.getBoundingClientRect().height || 0;
    if (height > 0 && Math.abs(height - rowHeight) > 0.1) rowHeight = height;
  };
  $effect(() => {
    if (rowWindow.rows.length) untrack(measureRow);
  });
  const onListScroll = () => {
    if (!contactListEl) return;
    listTop = contactListEl.scrollTop;
    listHeight = contactListEl.clientHeight || listHeight;
  };
  // Bring a contact's row on screen, drawing it first if it is not drawn
  const showContactRow = async (contact: Contact) => {
    if (!contactListEl) return null;
    const at = filtered.findIndex((c) => c.id === contact.id);
    if (at < 0) return null;
    const top = at * rowHeight;
    const { scrollTop, clientHeight } = contactListEl;
    if (top < scrollTop) contactListEl.scrollTop = top;
    else if (top + rowHeight > scrollTop + clientHeight)
      contactListEl.scrollTop = top + rowHeight - clientHeight;
    onListScroll();
    await tick();
    return contactListEl.querySelector<HTMLElement>(
      `[data-contact-id="${CSS.escape(String(contact.id))}"]`,
    );
  };

  const selectContact = (contact: Contact | null) => {
    selectedContact = contact;
    draft = contact ? { ...contact } : null;
    if (contact) {
      optionalFieldsExpanded = !!(
        contact.company ||
        contact.jobTitle ||
        contact.timezone ||
        contact.website ||
        contact.birthday ||
        contact.address
      );
    }
  };

  // Show a contact as just read from the server, keeping what was typed into
  // its form and not saved yet.
  const showLoadedContact = (contact: Contact) => {
    const edited = hasChanges && selectedContact?.id === contact.id;
    const unsaved: Partial<Contact> = {};
    for (const field of edited ? EDITABLE_FIELDS : []) {
      if (draft![field] !== selectedContact![field]) unsaved[field] = draft![field];
    }
    const expanded = edited && optionalFieldsExpanded;
    selectContact(contact);
    draft = { ...contact, ...unsaved };
    if (expanded) optionalFieldsExpanded = true;
  };

  const getContactHashTarget = () => {
    if (typeof window === 'undefined') return '';
    const match = (window.location.hash || '').match(/^#contact=([^&]+)/i);
    if (!match) return '';
    try {
      return decodeURIComponent(match[1]);
    } catch {
      return match[1];
    }
  };

  const applyContactHashSelection = (list: Contact[] = contacts) => {
    const targetId = getContactHashTarget();
    if (!targetId) return false;
    const match = (list || []).find((contact) => String(contact.id || '') === targetId) || null;
    if (!match) return false;
    showLoadedContact(match);
    // Used once: load() runs again on every change and would come back here.
    try {
      history.replaceState(
        history.state,
        '',
        `${window.location.pathname}${window.location.search}`,
      );
    } catch {
      // Best effort. The contact is selected either way.
    }
    return true;
  };

  const startNew = () => {
    modalMode = 'create';
    modalContact = emptyContact();
    modalError = '';
    modalSaving = false;
    modalVisible = true;
  };

  const cancelEditInline = () => {
    draft = selectedContact ? { ...selectedContact } : null;
  };

  const startMail = (contact: Contact | null) => {
    if (!contact?.email) return;
    navigate?.('/mailbox#compose=' + encodeURIComponent(contact.email));
  };

  const addEvent = (contact: Contact | null) => {
    navigate?.('/calendar#addevent=' + encodeURIComponent(contact?.email || ''));
  };

  const viewEmails = (contact: Contact | null) => {
    navigate?.('/mailbox#search=' + encodeURIComponent(contact?.email || ''));
  };

  const loadAllContacts = async (requestId: number) => {
    const isCurrent = () => requestId === loadRequestId;
    const list = await contactsBackend().listContacts({ isCurrent });
    return isCurrent() ? (list as Record<string, unknown>[] | null) : null;
  };

  const load = async () => {
    const requestId = ++loadRequestId;
    loading = true;
    error = '';
    try {
      const list = await loadAllContacts(requestId);
      if (!list || requestId !== loadRequestId) return;
      const mapped: Contact[] = list.map((c: Record<string, unknown>) => {
        const vcard = parseVCard(c.content as string);
        const emails = getContactEmails(c, vcard);
        return {
          id: (c.id || c.contact_id || c.uid || c.Id) as string,
          // The API's name is the card's text with its escapes still in it
          name: (vcard.name || c.full_name || c.name || c.FullName || '') as string,
          email: emails[0] || '',
          emails,
          phone:
            (c.phone_numbers as { value: string }[])?.[0]?.value ||
            (c.Phones as { value: string }[])?.[0]?.value ||
            (c.phones as { value: string }[])?.[0]?.value ||
            vcard.phones?.[0] ||
            '',
          notes: vcard.notes || '',
          company: vcard.company || '',
          jobTitle: vcard.jobTitle || '',
          timezone: vcard.timezone || '',
          website: vcard.website || '',
          birthday: vcard.birthday || '',
          photo: vcard.photo || '',
          address: vcard.address || '',
          raw: c,
          // The API gives an imported contact an id of its own as its uid
          uid: vcard.uid || (c.uid as string) || undefined,
          _originalContent: (c.content as string) || '',
          readOnly: c.read_only === true,
        };
      });
      contacts = mapped;
      applyFilter();

      if (applyContactHashSelection(mapped)) {
        return;
      }

      const previousSelectedId = selectedContact?.id || draft?.id || null;
      const nextSelectedContact = previousSelectedId
        ? mapped.find((contact) => contact.id === previousSelectedId) || null
        : null;

      if (isMobileViewport()) {
        if (selectedContact && !nextSelectedContact) {
          selectContact(null);
        }
      } else if (nextSelectedContact) {
        showLoadedContact(nextSelectedContact);
      } else if (mapped.length) {
        selectContact(mapped[0]);
      } else {
        selectContact(null);
      }
    } catch (err) {
      if (requestId !== loadRequestId) return;
      error = (err as Error)?.message || i18n.t('ui.contacts.loadFailed');
    } finally {
      if (requestId === loadRequestId) {
        loading = false;
      }
    }
  };

  const resetContactsState = () => {
    loadRequestId += 1;
    accountSwitches += 1;
    contacts = [];
    filtered = [];
    selectedContact = null;
    draft = null;
    loading = false;
    error = '';
    query = '';
    modalVisible = false;
    modalMode = 'create';
    modalContact = emptyContact();
    modalSaving = false;
    modalError = '';
    confirmVisible = false;
    confirmTarget = null;
    optionalFieldsExpanded = false;
    importMenuOpen = false;
  };

  // A contact needs a name or an address, and an address must be one. The
  // field's type="email" is not checked by the browser outside a <form>.
  const contactProblem = (name: string, email: string) => {
    if (!name && !email) return i18n.t('ui.contacts.nameOrEmailRequired');
    if (email && !isValidEmail(email)) return i18n.t('ui.contacts.invalidEmail', { email });
    return '';
  };

  const saveInline = async () => {
    if (!draft) return;
    const name = (draft.name || '').trim();
    const email = (draft.email || '').trim();
    error = contactProblem(name, email);
    if (error) {
      document.getElementById(email ? 'contact-email' : 'contact-name')?.focus();
      return;
    }
    loading = true;
    error = '';
    try {
      const contactData: Contact = {
        id: draft.id,
        name,
        email,
        emails: draft.emails,
        phone: draft.phone || '',
        notes: draft.notes || '',
        company: draft.company || '',
        jobTitle: draft.jobTitle || '',
        timezone: draft.timezone || '',
        website: draft.website || '',
        birthday: draft.birthday || '',
        photo: draft.photo || '',
        address: draft.address || '',
        // A new contact gets its UID here, so the card and the server agree.
        uid: draft.uid || (draft.id ? undefined : newVCardUid()),
        _originalContent: draft._originalContent,
      };
      const vCardContent = generateVCard(contactData);
      const payload = {
        full_name: name,
        // Regenerate this index from the round-trip-safe vCard so editing the
        // primary address cannot erase the contact's secondary CardDAV EMAILs.
        emails: parseVCard(vCardContent).emails.map((value) => ({ value })),
        phone_numbers: draft.phone ? [{ value: draft.phone }] : [],
        content: vCardContent,
      };
      if (draft.id) {
        const id = draft.id;
        const updated = (await contactsBackend().updateContact(id, payload)) as Record<
          string,
          unknown
        >;
        const vcardData = parseVCard(updated?.content as string);
        const emails = getContactEmails(updated, vcardData);
        contacts = contacts.map((c) =>
          c.id === id
            ? {
                ...c,
                name: (updated?.full_name as string) || name,
                email: emails[0] || email || '',
                emails,
                phone:
                  (updated?.phone_numbers as { value: string }[])?.[0]?.value ||
                  (updated?.phone as string) ||
                  draft!.phone ||
                  '',
                notes: vcardData.notes || draft!.notes || '',
                company: vcardData.company || draft!.company || '',
                jobTitle: vcardData.jobTitle || draft!.jobTitle || '',
                timezone: vcardData.timezone || draft!.timezone || '',
                website: vcardData.website || draft!.website || '',
                birthday: vcardData.birthday || draft!.birthday || '',
                photo: vcardData.photo || draft!.photo || '',
                address: vcardData.address || draft!.address || '',
                _originalContent: (updated?.content as string) || draft!._originalContent || '',
              }
            : c,
        );
        selectedContact = contacts.find((c) => c.id === id) || null;
        draft = selectedContact ? { ...selectedContact } : null;
        toasts?.show?.(i18n.t('ui.contacts.updated'), 'success');
      } else {
        const created = (await contactsBackend().createContact({
          ...payload,
          uid: contactData.uid,
        })) as Record<string, unknown>;
        const vcardData = parseVCard(created?.content as string);
        const emails = getContactEmails(created, vcardData);
        const mapped: Contact = {
          id: (created?.id || created?.contact_id || created?.uid || created?.Id) as string,
          name: (created?.full_name as string) || name,
          email: emails[0] || email,
          emails,
          phone:
            (created?.phone_numbers as { value: string }[])?.[0]?.value ||
            (created?.phone as string) ||
            draft.phone ||
            '',
          notes: vcardData.notes || draft.notes || '',
          company: vcardData.company || draft.company || '',
          jobTitle: vcardData.jobTitle || draft.jobTitle || '',
          timezone: vcardData.timezone || draft.timezone || '',
          website: vcardData.website || draft.website || '',
          birthday: vcardData.birthday || draft.birthday || '',
          photo: vcardData.photo || draft.photo || '',
          address: vcardData.address || draft.address || '',
          raw: created,
          uid: (created?.uid as string) || contactData.uid,
          _originalContent: (created?.content as string) || '',
        };
        contacts = [mapped, ...contacts];
        selectedContact = mapped;
        draft = { ...mapped };
        toasts?.show?.(i18n.t('ui.contacts.created'), 'success');
      }
      applyFilter();
      // Surgically update the specific contact in cache
      if (selectedContact) {
        upsertContactInCache({
          id: selectedContact.id,
          emails: selectedContact.emails,
          name: selectedContact.name,
          avatar: selectedContact.photo || '',
          company: selectedContact.company || '',
        }).catch(() => {});
      }
    } catch (err) {
      if (!isDemoBlockedError(err)) {
        error = (err as Error)?.message || i18n.t('ui.contacts.saveFailed');
      }
    } finally {
      loading = false;
    }
  };

  const saveModal = async () => {
    const name = (modalContact.name || '').trim();
    const email = (modalContact.email || '').trim();
    modalError = contactProblem(name, email);
    if (modalError) {
      document.getElementById(email ? 'modal-email' : 'modal-name')?.focus();
      return;
    }
    modalSaving = true;
    try {
      const contactData: Contact = {
        id: modalContact.id,
        name,
        email,
        emails: modalContact.emails,
        phone: modalContact.phone || '',
        notes: modalContact.notes || '',
        company: modalContact.company || '',
        jobTitle: modalContact.jobTitle || '',
        timezone: modalContact.timezone || '',
        website: modalContact.website || '',
        birthday: modalContact.birthday || '',
        photo: modalContact.photo || '',
        address: modalContact.address || '',
        // A new contact gets its UID here, so the card and the server agree.
        uid:
          modalContact.uid || (modalMode === 'edit' && modalContact.id ? undefined : newVCardUid()),
        _originalContent: modalContact._originalContent,
      };
      const vCardContent = generateVCard(contactData);
      const payload = {
        full_name: name,
        emails: parseVCard(vCardContent).emails.map((value) => ({ value })),
        phone_numbers: modalContact.phone ? [{ value: modalContact.phone }] : [],
        content: vCardContent,
      };
      if (modalMode === 'edit' && modalContact.id) {
        const id = modalContact.id;
        const updated = (await contactsBackend().updateContact(id, payload)) as Record<
          string,
          unknown
        >;
        const vcardData = parseVCard(updated?.content as string);
        const emails = getContactEmails(updated, vcardData);
        contacts = contacts.map((c) =>
          c.id === id
            ? {
                ...c,
                name: (updated?.full_name as string) || name,
                email: emails[0] || email || '',
                emails,
                phone:
                  (updated?.phone_numbers as { value: string }[])?.[0]?.value ||
                  (updated?.phone as string) ||
                  modalContact.phone ||
                  '',
                notes: vcardData.notes || modalContact.notes || '',
                company: vcardData.company || modalContact.company || '',
                jobTitle: vcardData.jobTitle || modalContact.jobTitle || '',
                timezone: vcardData.timezone || modalContact.timezone || '',
                website: vcardData.website || modalContact.website || '',
                birthday: vcardData.birthday || modalContact.birthday || '',
                photo: vcardData.photo || modalContact.photo || '',
                address: vcardData.address || modalContact.address || '',
                _originalContent:
                  (updated?.content as string) || modalContact._originalContent || '',
              }
            : c,
        );
        selectedContact = contacts.find((c) => c.id === id) || selectedContact;
        draft = selectedContact ? { ...selectedContact } : null;
        toasts?.show?.(i18n.t('ui.contacts.updated'), 'success');
      } else {
        const created = (await contactsBackend().createContact({
          ...payload,
          uid: contactData.uid,
        })) as Record<string, unknown>;
        const vcardData = parseVCard(created?.content as string);
        const emails = getContactEmails(created, vcardData);
        const mapped: Contact = {
          id: (created?.id || created?.contact_id || created?.uid || created?.Id) as string,
          name: (created?.full_name as string) || name,
          email: emails[0] || email,
          emails,
          phone:
            (created?.phone_numbers as { value: string }[])?.[0]?.value ||
            (created?.phone as string) ||
            modalContact.phone ||
            '',
          notes: vcardData.notes || modalContact.notes || '',
          company: vcardData.company || modalContact.company || '',
          jobTitle: vcardData.jobTitle || modalContact.jobTitle || '',
          timezone: vcardData.timezone || modalContact.timezone || '',
          website: vcardData.website || modalContact.website || '',
          birthday: vcardData.birthday || modalContact.birthday || '',
          photo: vcardData.photo || modalContact.photo || '',
          address: vcardData.address || modalContact.address || '',
          raw: created,
          uid: (created?.uid as string) || contactData.uid,
          _originalContent: (created?.content as string) || '',
        };
        contacts = [mapped, ...contacts];
        selectedContact = mapped;
        draft = { ...mapped };
        toasts?.show?.(i18n.t('ui.contacts.created'), 'success');
      }
      applyFilter();
      // Surgically update the specific contact in cache
      if (selectedContact) {
        upsertContactInCache({
          id: selectedContact.id,
          emails: selectedContact.emails,
          name: selectedContact.name,
          avatar: selectedContact.photo || '',
          company: selectedContact.company || '',
        }).catch(() => {});
      }
      modalVisible = false;
    } catch (err) {
      if (!isDemoBlockedError(err)) {
        modalError = (err as Error)?.message || i18n.t('ui.contacts.saveFailed');
      }
    } finally {
      modalSaving = false;
    }
  };

  const openDeleteConfirm = (contact: Contact | null) => {
    confirmTarget = contact;
    confirmVisible = true;
  };

  const cancelDelete = () => {
    confirmVisible = false;
    confirmTarget = null;
  };

  const deleteContact = async () => {
    if (!confirmTarget?.id) return;
    const targetId = confirmTarget.id;
    const target = confirmTarget;
    const removedIndex = contacts.findIndex((c) => c.id === targetId);
    const wasSelected = selectedContact?.id === target.id;
    const previousDraft = draft;

    // Remove locally and close the confirm right away. The server delete
    // runs below and restores the contact if it fails.
    contacts = contacts.filter((c) => c.id !== targetId);
    if (wasSelected) {
      selectedContact = null;
      draft = null;
    }
    applyFilter();
    // Surgically remove the deleted contact from cache
    removeContactFromCache(targetId).catch(() => {});
    toasts?.show?.(i18n.t('ui.contacts.deleted'), 'success');
    cancelDelete();

    try {
      await contactsBackend().deleteContact(targetId);
    } catch (err) {
      const httpStatus =
        (err as { status?: number })?.status || (err as { statusCode?: number })?.statusCode;
      // Already gone server side counts as a successful delete.
      if (httpStatus === 404) return;
      // Put the contact back where it was.
      const restored = [...contacts.filter((c) => c.id !== targetId)];
      restored.splice(Math.min(Math.max(removedIndex, 0), restored.length), 0, target);
      contacts = restored;
      if (wasSelected && !selectedContact) {
        selectedContact = target;
        draft = previousDraft;
      }
      applyFilter();
      upsertContactInCache({
        id: targetId,
        emails: target.emails,
        name: target.name,
        avatar: target.photo || '',
        company: target.company || '',
      }).catch(() => {});
      if (!isDemoBlockedError(err)) {
        error = (err as Error)?.message || i18n.t('ui.contacts.deleteFailed');
        toasts?.show?.(error, 'error');
      }
    }
  };

  onMount(() => {
    const mediaQuery = window.matchMedia ? window.matchMedia(ONE_PANE) : null;
    const handleHashChange = () => {
      applyContactHashSelection();
    };
    const handleViewportChange = (event: MediaQueryListEvent | MediaQueryList | null) => {
      const isMobile = event?.matches ?? isMobileViewport();
      if (isMobile && selectedContact) {
        selectContact(null);
      } else if (!isMobile && !selectedContact && contacts.length) {
        selectContact(contacts[0]);
      }
    };
    const handleContactsChanged = () => {
      if (lastAccount) {
        load();
      }
    };

    accountUnsub = currentAccount.subscribe((acct) => {
      if (acct !== lastAccount) {
        lastAccount = acct || '';
        resetContactsState();
        if (lastAccount) {
          load();
        }
      }
    });

    window.addEventListener('fe:contacts-changed', handleContactsChanged);
    window.addEventListener('fe:contact-changed', handleContactsChanged);
    window.addEventListener('hashchange', handleHashChange);

    load();
    handleViewportChange(mediaQuery);
    if (mediaQuery) {
      if (mediaQuery.addEventListener) {
        mediaQuery.addEventListener('change', handleViewportChange);
      }
    }
    registerApi?.({
      reload: load,
    });

    return () => {
      window.removeEventListener('fe:contacts-changed', handleContactsChanged);
      window.removeEventListener('fe:contact-changed', handleContactsChanged);
      window.removeEventListener('hashchange', handleHashChange);
      if (mediaQuery) {
        if (mediaQuery.removeEventListener) {
          mediaQuery.removeEventListener('change', handleViewportChange);
        }
      }
    };
  });

  // Right-click (or Command-click) on a contact in the list: the same actions
  // as the contact's "more" menu. A native menu on desktop, otherwise one
  // drawn here at the pointer.
  let contactMenu = $state<{ contact: Contact; x: number; y: number } | null>(null);
  let contactListEl = $state<HTMLUListElement | null>(null);

  const closeContactMenu = () => {
    contactMenu = null;
  };

  const runContactMenuAction = (action: (contact: Contact) => void) => {
    const contact = contactMenu?.contact;
    closeContactMenu();
    if (contact) action(contact);
  };

  const openContactMenu = async (event: MouseEvent, contact: Contact) => {
    event.preventDefault();
    // A long press on a phone also fires contextmenu; phones use the contact
    // page's own menu.
    if (isMobileViewport()) return;
    if (isTauriDesktop) {
      const hasEmail = Boolean(contact.email);
      const shown = await showNativeContactMenu({
        onEmail: hasEmail ? () => startMail(contact) : undefined,
        onViewEmails: hasEmail ? () => viewEmails(contact) : undefined,
        onAddEvent: () => addEvent(contact),
        onExport: () => exportVCard(contact),
        onDelete: () => openDeleteConfirm(contact),
      });
      if (shown) return;
    }
    const padding = 8;
    const menuW = 200;
    const menuH = 220;
    const vw = window.innerWidth || 0;
    const vh = window.innerHeight || 0;
    const x = event.clientX + menuW > vw ? Math.max(padding, event.clientX - menuW) : event.clientX;
    const y = event.clientY + menuH > vh ? Math.max(padding, event.clientY - menuH) : event.clientY;
    contactMenu = { contact, x, y };
  };

  const onContactClick = (event: MouseEvent, contact: Contact) => {
    if (opensContactMenu(event)) {
      void openContactMenu(event, contact);
      return;
    }
    selectContact(contact);
  };

  // Up and down move the selection through the list on screen, as in the
  // message list. Contacts stays mounted while other pages show, so this only
  // acts while the list is visible, and never while typing or in a dialog.
  const onWindowKeydown = (event: KeyboardEvent) => {
    if (contactMenu) {
      if (event.key === 'Escape') closeContactMenu();
      return;
    }
    const step = listArrowStep(event);
    if (!step || !contactListEl || !contactListEl.getClientRects().length) return;
    if (modalVisible || confirmVisible || isMobileViewport()) return;
    if (document.querySelector('[role="dialog"], [role="menu"]')) return;
    const next = adjacentContact(filtered, selectedContact?.id, step);
    event.preventDefault();
    if (!next || next.id === selectedContact?.id) return;
    selectContact(next);
    const hadFocus = contactListEl.contains(document.activeElement);
    void showContactRow(next).then((row) => {
      if (hadFocus) row?.focus();
    });
  };

  onDestroy(() => {
    accountUnsub?.();
  });
</script>

<svelte:window onkeydown={onWindowKeydown} />

<div class="flex flex-col h-full" style="min-height: 0; overflow: hidden;">
  <div
    class="flex h-14 items-center justify-between border-b border-border bg-background px-4 shrink-0"
    data-fe-page-header
    data-tauri-drag-region={$titlebarOverlay ? '' : undefined}
    style="padding-top: env(safe-area-inset-top, 0px); box-sizing: content-box;"
  >
    <div class="flex items-center gap-3">
      <Button
        variant="ghost"
        size="icon"
        onclick={() => navigate?.('/mailbox')}
        aria-label={$t('common.back')}
        data-fe-back
      >
        <ChevronLeft class="h-5 w-5" />
      </Button>
      <div class="flex flex-col">
        <h1 class="text-lg font-semibold" data-testid="contacts-header">{$t('nav.contacts')}</h1>
        <span class="text-xs text-muted-foreground">{activeEmail}</span>
        <span class="text-xs text-muted-foreground" data-testid="contacts-count">
          {totalContactsLabel}
        </span>
      </div>
    </div>
    <div class="flex items-center gap-2">
      <DropdownMenu.Root bind:open={importMenuOpen}>
        <DropdownMenu.Trigger>
          {#snippet child({ props })}
            <Button
              variant="ghost"
              size="icon"
              {...props}
              aria-label={$t('ui.contacts.importVcard')}
              data-tooltip={$t('ui.contacts.importVcard')}
              data-tooltip-position="bottom"
            >
              <Upload class="h-4 w-4" />
            </Button>
          {/snippet}
        </DropdownMenu.Trigger>
        <DropdownMenu.Content align="end">
          <DropdownMenu.Item
            class="cursor-pointer gap-2 px-2 py-1.5"
            onclick={async (e) => {
              e.preventDefault();
              if (isTauriDesktop) {
                const files = await pickFiles({ accept: '.vcf,text/vcard' }).catch((err) => {
                  // The native macOS picker can return nil (see file-picker.ts);
                  // surface a clean message instead of an unhandled rejection.
                  error = i18n.t('ui.contacts.filePickerFailed');
                  console.error('[contacts] vCard picker failed', err);
                  return null;
                });
                if (files) importVCard(files);
              } else {
                // Web: open the stable root-level input (see vcardImportInput).
                vcardImportInput?.click();
              }
            }}
          >
            <span>{$t('ui.contacts.importVcard')}</span>
          </DropdownMenu.Item>
        </DropdownMenu.Content>
      </DropdownMenu.Root>
      <!-- Stable, always-mounted vCard input. Lives OUTSIDE the dropdown so its
           onchange survives the menu closing; opened via vcardImportInput.click()
           on web, while desktop uses the native pickFiles() path above. -->
      <input
        bind:this={vcardImportInput}
        type="file"
        accept=".vcf,text/vcard"
        onchange={importVCard}
        class="hidden"
      />
      <Button onclick={startNew}>
        <Plus class="mr-2 h-4 w-4" />
        {$t('ui.contacts.newContactButton')}
      </Button>
    </div>
  </div>

  {#if error}
    <Alert.Root variant="destructive" class="mx-4 mt-4">
      <AlertCircle class="h-4 w-4" />
      <Alert.Description>{error}</Alert.Description>
    </Alert.Root>
  {/if}

  <div class="grid flex-1 min-h-0 grid-cols-1 grid-rows-1 md:grid-cols-[320px_1fr] overflow-hidden">
    <!-- One row the height of the page (grid-rows-1, above): with an auto row
         the list and the details grew to fit their content, so in the terminal
         client neither scrolled. The list also needs min-h-0 to shrink below
         its content, and relative so the avatars in it are clipped with it. -->
    <!-- Contact List -->
    <div
      class="flex flex-col min-h-0 border-r border-border {selectedContact
        ? 'hidden md:flex'
        : 'flex'}"
    >
      <div class="space-y-2 p-3">
        <div class="flex items-center justify-between gap-2 px-1">
          <span class="text-xs text-muted-foreground">{visibleContactsLabel}</span>
        </div>
        <div class="relative">
          <Search class="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            type="search"
            placeholder={$t('ui.contacts.searchPlaceholder')}
            bind:value={query}
            oninput={applyFilter}
            class="pl-9"
          />
        </div>
      </div>
      <ul
        bind:this={contactListEl}
        class="fe-mobile-page-scroll fe-above-footer relative flex-1 min-h-0 overflow-y-auto"
        data-testid="contact-list"
        data-loading={loading ? 'true' : 'false'}
        data-count={filtered.length}
        onscroll={onListScroll}
      >
        {#if loading}
          <li class="p-4 text-center text-sm text-muted-foreground">{$t('ui.contacts.loading')}</li>
        {:else if filtered.length === 0}
          <li class="p-4 text-center text-sm text-muted-foreground">
            {$t('ui.contacts.noneFound')}
          </li>
        {:else}
          {#if rowWindow.start > 0}
            <li aria-hidden="true" style="height: {rowWindow.start * rowHeight}px"></li>
          {/if}
          {#each rowWindow.rows as contact (contact.id)}
            <li>
              <button
                type="button"
                data-testid="contact-item"
                data-contact-id={contact.id}
                data-contact-name={contact.name || ''}
                data-contact-email={contact.emails.join(',') || contact.email || ''}
                class="flex w-full items-center gap-3 border-l-[3px] px-3 py-2.5 text-left hover:bg-accent/50 {selectedContact?.id ===
                contact.id
                  ? 'border-l-primary bg-primary/10'
                  : 'border-l-transparent'}"
                onclick={(event) => onContactClick(event, contact)}
                oncontextmenu={(event) => openContactMenu(event, contact)}
              >
                <Avatar.Root
                  class="h-8 w-8 shrink-0"
                  style="background-color: {getAvatarColor(contact)}"
                >
                  {#if contact.photo}
                    <Avatar.Image
                      src={contact.photo}
                      alt={contact.name || $t('ui.contacts.fallbackName')}
                    />
                  {/if}
                  <!-- Shown until a photo loads, and in its place when it cannot (a broken
                       photo, or the terminal client, which draws no images). -->
                  <Avatar.Fallback
                    class="text-white text-xs font-semibold"
                    style="background-color: {getAvatarColor(contact)}"
                  >
                    {getInitials(contact)}
                  </Avatar.Fallback>
                </Avatar.Root>
                <div class="min-w-0 flex-1">
                  <div class="truncate font-medium">
                    {contact.name || contact.email || $t('ui.contacts.fallbackName')}
                  </div>
                  {#if contact.emails.length || contact.phone || contact.company}
                    <div
                      class="truncate text-xs text-muted-foreground"
                      title={contact.emails.join(', ')}
                    >
                      {contact.emails.join(', ') || contact.phone || contact.company}
                    </div>
                  {/if}
                </div>
              </button>
            </li>
          {/each}
          {#if rowWindow.end < filtered.length}
            <li
              aria-hidden="true"
              data-testid="contact-list-rest"
              style="height: {(filtered.length - rowWindow.end) * rowHeight}px"
            ></li>
          {/if}
        {/if}
      </ul>
      {#if contactMenu}
        {@const menuContact = contactMenu.contact}
        <!-- Catches the click outside that closes the menu. -->
        <div
          class="fixed inset-0 z-[99]"
          onpointerdown={closeContactMenu}
          oncontextmenu={(event) => {
            event.preventDefault();
            closeContactMenu();
          }}
          role="presentation"
        ></div>
        <div
          class="fixed z-[100] min-w-[190px] border border-border bg-popover p-1 shadow-lg"
          style="top:{contactMenu.y}px; left:{contactMenu.x}px;"
          role="menu"
          tabindex="-1"
          data-testid="contact-context-menu"
        >
          <button
            type="button"
            role="menuitem"
            class="flex w-full items-center px-2 py-1.5 text-sm hover:bg-accent disabled:pointer-events-none disabled:opacity-50"
            disabled={!menuContact.email}
            onclick={() => runContactMenuAction(startMail)}
          >
            <Mail class="mr-2 h-4 w-4" />
            {$t('ui.contacts.menu.email')}
          </button>
          <button
            type="button"
            role="menuitem"
            class="flex w-full items-center px-2 py-1.5 text-sm hover:bg-accent"
            onclick={() => runContactMenuAction(addEvent)}
          >
            <CalendarPlus class="mr-2 h-4 w-4" />
            {$t('ui.contacts.menu.addEvent')}
          </button>
          <button
            type="button"
            role="menuitem"
            class="flex w-full items-center px-2 py-1.5 text-sm hover:bg-accent disabled:pointer-events-none disabled:opacity-50"
            disabled={!menuContact.email}
            onclick={() => runContactMenuAction(viewEmails)}
          >
            <Search class="mr-2 h-4 w-4" />
            {$t('ui.contacts.menu.viewEmails')}
          </button>
          <button
            type="button"
            role="menuitem"
            class="flex w-full items-center px-2 py-1.5 text-sm hover:bg-accent"
            onclick={() => runContactMenuAction(exportVCard)}
          >
            <Download class="mr-2 h-4 w-4" />
            {$t('ui.contacts.menu.exportVcard')}
          </button>
          <div class="my-1 h-px bg-border"></div>
          <button
            type="button"
            role="menuitem"
            class="flex w-full items-center px-2 py-1.5 text-sm text-destructive hover:bg-accent disabled:pointer-events-none disabled:opacity-50"
            disabled={menuContact.readOnly}
            onclick={() => runContactMenuAction(openDeleteConfirm)}
          >
            <Trash2 class="mr-2 h-4 w-4" />
            {$t('actions.delete')}
          </button>
        </div>
      {/if}
    </div>

    <!-- Contact Detail -->
    <div
      class="fe-mobile-page-scroll fe-above-footer overflow-y-auto min-h-0 p-4 md:p-6 {selectedContact
        ? 'block'
        : 'hidden md:block'}"
    >
      {#if selectedContact && draft}
        <div class="mx-auto max-w-2xl">
          <!-- Header with avatar and actions -->
          <div class="mb-6 flex items-center gap-4">
            <Button
              variant="ghost"
              size="icon"
              class="md:hidden"
              onclick={() => selectContact(null)}
              aria-label={$t('ui.contacts.backToContacts')}
            >
              <ChevronLeft class="h-5 w-5" />
            </Button>
            <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
            <label
              for={isTerminalClient ? undefined : 'contact-photo-upload'}
              class="group relative h-14 w-14 shrink-0 overflow-hidden rounded-full {isTerminalClient
                ? ''
                : 'cursor-pointer'}"
              style="background-color: {getAvatarColor(draft)}"
              onclick={async (e) => {
                if (!isTauriDesktop) return;
                e.preventDefault();
                const files = await pickFiles({ accept: 'image/*' }).catch((err) => {
                  error = i18n.t('ui.contacts.imagePickerFailed');
                  console.error('[contacts] photo picker failed', err);
                  return null;
                });
                if (files) handlePhotoSelect(files);
              }}
            >
              {#if draft.photo}
                <img
                  src={draft.photo}
                  alt={draft.name || $t('ui.contacts.fallbackName')}
                  class="h-full w-full object-cover"
                />
              {:else}
                <span
                  class="flex h-full w-full items-center justify-center text-xl font-bold text-white"
                >
                  {getInitials(draft)}
                </span>
              {/if}
              <span
                class="absolute inset-0 flex items-center justify-center bg-black/50 text-white opacity-0 transition-opacity group-hover:opacity-100"
              >
                <Camera class="h-6 w-6" />
              </span>
            </label>
            <div class="min-w-0 flex-1">
              <div class="text-lg font-semibold">
                {draft.name ||
                  selectedContact.name ||
                  selectedContact.email ||
                  $t('ui.contacts.fallbackName')}
              </div>
              {#if selectedContact.emails.length}
                <div class="text-sm text-muted-foreground" data-testid="contact-email-list">
                  {#each selectedContact.emails as contactEmail}
                    <div data-testid="contact-email">{contactEmail}</div>
                  {/each}
                </div>
              {/if}
            </div>

            <DropdownMenu.Root>
              <DropdownMenu.Trigger>
                {#snippet child({ props })}
                  <Button
                    variant="outline"
                    size="icon"
                    {...props}
                    aria-label={$t('ui.contacts.moreActions')}
                    data-tooltip={$t('ui.contacts.moreActions')}
                    data-tooltip-position="bottom"
                  >
                    <MoreHorizontal class="h-4 w-4" />
                  </Button>
                {/snippet}
              </DropdownMenu.Trigger>
              <DropdownMenu.Content align="end" class="w-48">
                <DropdownMenu.Item
                  onclick={() => startMail(selectedContact)}
                  disabled={!selectedContact?.email}
                >
                  <Mail class="mr-2 h-4 w-4" />
                  {$t('ui.contacts.menu.email')}
                </DropdownMenu.Item>
                <DropdownMenu.Item onclick={() => addEvent(selectedContact)}>
                  <CalendarPlus class="mr-2 h-4 w-4" />
                  {$t('ui.contacts.menu.addEvent')}
                </DropdownMenu.Item>
                <DropdownMenu.Item
                  onclick={() => viewEmails(selectedContact)}
                  disabled={!selectedContact?.email}
                >
                  <Search class="mr-2 h-4 w-4" />
                  {$t('ui.contacts.menu.viewEmails')}
                </DropdownMenu.Item>
                <DropdownMenu.Item onclick={() => exportVCard(selectedContact)}>
                  <Download class="mr-2 h-4 w-4" />
                  {$t('ui.contacts.menu.exportVcard')}
                </DropdownMenu.Item>
                <DropdownMenu.Separator />
                <DropdownMenu.Item
                  class="text-destructive"
                  disabled={selectedContact?.readOnly}
                  onclick={() => openDeleteConfirm(selectedContact)}
                >
                  <Trash2 class="mr-2 h-4 w-4" />
                  {$t('actions.delete')}
                </DropdownMenu.Item>
              </DropdownMenu.Content>
            </DropdownMenu.Root>
          </div>

          <!-- Contact Form -->
          <Card.Root>
            <Card.Content class="pt-6">
              {#if selectedContact?.readOnly}
                <p class="mb-4 text-sm text-muted-foreground" data-testid="contact-read-only">
                  {$t('ui.contacts.readOnly')}
                </p>
              {/if}
              <fieldset
                class="m-0 min-w-0 space-y-4 border-0 p-0"
                disabled={selectedContact?.readOnly}
              >
                <div class="space-y-2">
                  <Label for="contact-name">{$t('ui.contacts.fields.name')}</Label>
                  <Input id="contact-name" type="text" bind:value={draft.name} />
                </div>
                <div class="space-y-2">
                  <Label for="contact-email">{$t('ui.contacts.fields.email')}</Label>
                  <Input id="contact-email" type="email" bind:value={draft.email} />
                </div>
                <div class="space-y-2">
                  <Label for="contact-phone">{$t('ui.contacts.fields.phone')}</Label>
                  <Input id="contact-phone" type="tel" bind:value={draft.phone} />
                </div>
                <div class="space-y-2">
                  <Label for="contact-notes">{$t('ui.contacts.fields.notes')}</Label>
                  <Textarea id="contact-notes" rows={4} bind:value={draft.notes} />
                </div>

                {#if draft.photo}
                  <Button variant="ghost" size="sm" onclick={removePhoto}>
                    {$t('ui.contacts.removePhoto')}
                  </Button>
                {/if}

                <input
                  id="contact-photo-upload"
                  type="file"
                  accept="image/*"
                  onchange={handlePhotoSelect}
                  class="hidden"
                />

                <!-- Optional Fields -->
                <div class="border-t border-border pt-4">
                  <button
                    type="button"
                    class="flex items-center gap-2 text-sm font-medium text-muted-foreground hover:text-foreground"
                    onclick={() => (optionalFieldsExpanded = !optionalFieldsExpanded)}
                  >
                    {#if optionalFieldsExpanded}
                      <ChevronDown class="h-4 w-4" />
                    {:else}
                      <ChevronRight class="h-4 w-4" />
                    {/if}
                    <span>{$t('ui.contacts.additionalInfo')}</span>
                    {#if !optionalFieldsExpanded && (draft.company || draft.jobTitle || draft.timezone || draft.website || draft.birthday || draft.address)}
                      <span class="text-fg-link">*</span>
                    {/if}
                  </button>

                  {#if optionalFieldsExpanded}
                    <div class="mt-4 space-y-4">
                      <div class="space-y-2">
                        <Label for="contact-company">{$t('ui.contacts.fields.company')}</Label>
                        <Input id="contact-company" type="text" bind:value={draft.company} />
                      </div>
                      <div class="space-y-2">
                        <Label for="contact-job">{$t('ui.contacts.fields.jobTitle')}</Label>
                        <Input id="contact-job" type="text" bind:value={draft.jobTitle} />
                      </div>
                      <div class="space-y-2">
                        <Label for="contact-timezone">{$t('ui.contacts.fields.timezone')}</Label>
                        <Input
                          id="contact-timezone"
                          type="text"
                          placeholder={$t('ui.contacts.fields.timezonePlaceholder')}
                          bind:value={draft.timezone}
                        />
                      </div>
                      <div class="space-y-2">
                        <Label for="contact-website">{$t('ui.contacts.fields.website')}</Label>
                        <Input
                          id="contact-website"
                          type="url"
                          placeholder="https://"
                          bind:value={draft.website}
                        />
                      </div>
                      <div class="space-y-2">
                        <Label for="contact-birthday">{$t('ui.contacts.fields.birthday')}</Label>
                        <Input id="contact-birthday" type="date" bind:value={draft.birthday} />
                      </div>
                      <div class="space-y-2">
                        <Label for="contact-address">{$t('ui.contacts.fields.address')}</Label>
                        <Input
                          id="contact-address"
                          type="text"
                          placeholder={$t('ui.contacts.fields.addressPlaceholder')}
                          bind:value={draft.address}
                        />
                      </div>
                    </div>
                  {/if}
                </div>
              </fieldset>
            </Card.Content>
            {#if hasChanges && !selectedContact?.readOnly}
              <Card.Footer class="flex justify-end gap-2">
                <Button variant="ghost" onclick={cancelEditInline}>{$t('common.cancel')}</Button>
                <Button onclick={saveInline}>{$t('ui.contacts.save')}</Button>
              </Card.Footer>
            {/if}
          </Card.Root>
        </div>
      {:else}
        <div class="flex h-full items-center justify-center text-muted-foreground">
          <div class="text-center">
            <User class="mx-auto h-12 w-12 opacity-50" />
            <p class="mt-2">{$t('ui.contacts.selectPrompt')}</p>
          </div>
        </div>
      {/if}
    </div>
  </div>
  <!-- Privacy Message (always visible at bottom, matching Calendar page). The
       padding keeps it above the home indicator in the installed web app on
       iPhone and iPad; the native apps inset the web view, so it adds 0 there. -->
  <div
    class="flex items-center gap-2 border-t border-border bg-muted/50 px-4 py-2 text-xs text-muted-foreground shrink-0"
    style="padding-bottom: calc(0.5rem + var(--sai-bottom, env(safe-area-inset-bottom, 0px)))"
  >
    <Info class="h-3.5 w-3.5 shrink-0" />
    <span>{$t('ui.contacts.privacyNote')}</span>
  </div>
</div>

<!-- Create/Edit Contact Modal -->
<Dialog.Root bind:open={modalVisible}>
  <Dialog.Content class="sm:max-w-md">
    <Dialog.Header>
      <Dialog.Title>
        {modalMode === 'edit' ? $t('ui.contacts.editTitle') : $t('ui.contacts.newTitle')}
      </Dialog.Title>
    </Dialog.Header>
    <div class="space-y-4 py-4">
      <div class="space-y-2">
        <Label for="modal-name">{$t('ui.contacts.fields.name')}</Label>
        <Input id="modal-name" type="text" bind:value={modalContact.name} />
      </div>
      <div class="space-y-2">
        <Label for="modal-email">{$t('ui.contacts.fields.email')}</Label>
        <Input id="modal-email" type="email" bind:value={modalContact.email} />
      </div>
      <div class="space-y-2">
        <Label for="modal-phone">{$t('ui.contacts.fields.phone')}</Label>
        <Input id="modal-phone" type="tel" bind:value={modalContact.phone} />
      </div>
      <div class="space-y-2">
        <Label for="modal-address">{$t('ui.contacts.fields.address')}</Label>
        <Input
          id="modal-address"
          type="text"
          placeholder={$t('ui.contacts.fields.addressPlaceholder')}
          bind:value={modalContact.address}
        />
      </div>
      <div class="space-y-2">
        <Label for="modal-notes">{$t('ui.contacts.fields.notes')}</Label>
        <Textarea id="modal-notes" rows={4} bind:value={modalContact.notes} />
      </div>
      {#if modalError}
        <Alert.Root variant="destructive">
          <AlertCircle class="h-4 w-4" />
          <Alert.Description>{modalError}</Alert.Description>
        </Alert.Root>
      {/if}
    </div>
    <Dialog.Footer>
      <Button variant="ghost" onclick={() => (modalVisible = false)}>{$t('common.cancel')}</Button>
      <Button onclick={saveModal} disabled={modalSaving}>
        {modalSaving ? $t('ui.contacts.saving') : $t('ui.contacts.save')}
      </Button>
    </Dialog.Footer>
  </Dialog.Content>
</Dialog.Root>

<!-- Delete Confirmation Dialog -->
<Dialog.Root bind:open={confirmVisible}>
  <Dialog.Content class="sm:max-w-md">
    <Dialog.Header>
      <Dialog.Title>{$t('ui.contacts.deleteConfirm.title')}</Dialog.Title>
      <Dialog.Description>
        {$t('ui.contacts.deleteConfirm.before')}
        <strong>
          {confirmTarget?.name || confirmTarget?.email || $t('ui.contacts.deleteConfirm.fallback')}
        </strong>{$t('ui.contacts.deleteConfirm.after')}
      </Dialog.Description>
    </Dialog.Header>
    <Dialog.Footer>
      <Button variant="ghost" onclick={cancelDelete}>{$t('common.cancel')}</Button>
      <Button variant="destructive" onclick={deleteContact}>{$t('actions.delete')}</Button>
    </Dialog.Footer>
  </Dialog.Content>
</Dialog.Root>
