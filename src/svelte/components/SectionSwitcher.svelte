<script lang="ts">
  /**
   * Layout preview: one control for moving between the app's sections.
   *
   * It stands in the app rail at the right of every page (AppRail), so
   * Calendar, Contacts and Settings are one click from each other instead of
   * a trip back through the mailbox. Profile is not a section here: it is
   * reached from the account menu, and on its page nothing is selected.
   * Renders nothing unless the preview is on.
   */
  import BookUser from '@lucide/svelte/icons/book-user';
  import CalendarIcon from '@lucide/svelte/icons/calendar';
  import ListTodo from '@lucide/svelte/icons/list-todo';
  import MailIcon from '@lucide/svelte/icons/mail';
  import SettingsIcon from '@lucide/svelte/icons/settings';
  import { layoutPreviewEnabled } from '../../stores/layoutPreview';
  import { currentAccount } from '../../stores/mailboxActions';
  import { capabilitiesFor, capabilitiesVersion } from '../../backends/capabilities';
  import { imapSettingsFor } from '../../backends/imap-account';
  import { providerForHost } from '../../backends/providers';
  import { t } from '../../utils/i18n';

  type Section = 'mail' | 'calendar' | 'tasks' | 'contacts' | 'settings' | 'profile';

  interface Props {
    current: Section;
    navigate?: (path: string) => void;
  }

  let { current, navigate = () => {} }: Props = $props();

  // `label` is the key of the section's name in the locale files.
  const sections: { id: Section; label: string; path: string; icon: typeof MailIcon }[] = [
    { id: 'mail', label: 'nav.mail', path: '/mailbox', icon: MailIcon },
    { id: 'calendar', label: 'nav.calendar', path: '/calendar', icon: CalendarIcon },
    // The Tasks page on a wide screen; main.ts sends a narrow one to the
    // tasks tab in Calendar.
    { id: 'tasks', label: 'nav.tasks', path: '/tasks', icon: ListTodo },
    { id: 'contacts', label: 'nav.contacts', path: '/contacts', icon: BookUser },
    { id: 'settings', label: 'actions.settings', path: '/mailbox/settings', icon: SettingsIcon },
  ];

  // What an account's provider does not offer mail apps (Outlook and Proton
  // offer neither, Gmail no calendar) is no use as a section, unless a server
  // for it was set up by hand in Settings.
  const hidden = $derived.by(() => {
    void $capabilitiesVersion;
    const out = new Set<Section>();
    const imap = imapSettingsFor($currentAccount);
    const dav = imap ? providerForHost(imap.host)?.dav : undefined;
    if (dav === undefined) return out;
    const has = capabilitiesFor($currentAccount);
    if (!dav?.calendar && !has.calendar) out.add('calendar').add('tasks');
    if (!dav?.contacts && !has.contacts) out.add('contacts');
    return out;
  });
</script>

{#if $layoutPreviewEnabled}
  <nav class="fe-app-switcher fe-app-switcher-vertical" aria-label={$t('nav.sections')}>
    {#each sections.filter((s) => !hidden.has(s.id)) as section (section.id)}
      {@const Icon = section.icon}
      <button
        type="button"
        aria-label={$t(section.label)}
        aria-current={section.id === current ? 'page' : undefined}
        data-tooltip={$t(section.label)}
        data-tooltip-position="left"
        onclick={() => {
          if (section.id !== current) navigate(section.path);
        }}
      >
        <Icon class="h-4 w-4" />
      </button>
    {/each}
  </nav>
{/if}
