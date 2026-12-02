<script lang="ts">
  /**
   * Layout preview: one control for moving between the app's sections.
   *
   * It sits at the foot of the mailbox sidebar and in the header of every
   * other page, so Calendar, Contacts and Settings are one click from each
   * other instead of a trip back through the mailbox. Profile is not a
   * section here: it is reached from the account menu, and its own page
   * shows the switcher with nothing selected. Renders nothing unless
   * the preview is on, so pages can include it unconditionally.
   */
  import BookUser from '@lucide/svelte/icons/book-user';
  import CalendarIcon from '@lucide/svelte/icons/calendar';
  import ListTodo from '@lucide/svelte/icons/list-todo';
  import MailIcon from '@lucide/svelte/icons/mail';
  import SettingsIcon from '@lucide/svelte/icons/settings';
  import { getEffectiveSettingValue, localSettingsVersion } from '../../stores/settingsStore';

  type Section = 'mail' | 'calendar' | 'tasks' | 'contacts' | 'settings' | 'profile';

  interface Props {
    current: Section;
    navigate?: (path: string) => void;
    /** Header placement: fixed-width buttons, hidden where the page is a phone layout. */
    inHeader?: boolean;
  }

  let { current, navigate = () => {}, inHeader = false }: Props = $props();

  const enabled = $derived.by(() => {
    void $localSettingsVersion;
    return Boolean(getEffectiveSettingValue('layout_preview'));
  });

  const sections: { id: Section; label: string; path: string; icon: typeof MailIcon }[] = [
    { id: 'mail', label: 'Mail', path: '/mailbox', icon: MailIcon },
    { id: 'calendar', label: 'Calendar', path: '/calendar', icon: CalendarIcon },
    { id: 'tasks', label: 'Tasks', path: '/calendar#tasks', icon: ListTodo },
    { id: 'contacts', label: 'Contacts', path: '/contacts', icon: BookUser },
    { id: 'settings', label: 'Settings', path: '/mailbox/settings', icon: SettingsIcon },
  ];
</script>

{#if enabled}
  <nav class="fe-app-switcher" class:fe-app-switcher-header={inHeader} aria-label="Sections">
    {#each sections as section (section.id)}
      {@const Icon = section.icon}
      <button
        type="button"
        aria-label={section.label}
        aria-current={section.id === current ? 'page' : undefined}
        data-tooltip={section.label}
        data-tooltip-position={inHeader ? 'bottom' : 'top'}
        onclick={() => {
          if (section.id !== current) navigate(section.path);
        }}
      >
        <Icon class="h-4 w-4" />
      </button>
    {/each}
  </nav>
{/if}
