<script lang="ts">
  /**
   * The tour: one part of the screen at a time stays bright, with a card that
   * says what it is for. Nothing under it can be clicked, and the app's own
   * keys (E archives) are held back while it is open.
   */
  import { onDestroy, onMount, tick } from 'svelte';
  import type { Readable } from 'svelte/store';
  import { Button } from '$lib/components/ui/button';
  import { aiDock } from '../../stores/aiDock';
  import { t } from '../../utils/i18n';
  import { isTauri } from '../../utils/platform.js';
  import { isVaultLocked } from '../../utils/crypto-store.js';
  import { keyboardShortcuts } from '../../utils/keyboard-shortcuts';
  import { findTarget, placeCard, tourStops, type Box, type TourStop } from '../../utils/tour';

  interface Props {
    route: Readable<string>;
    navigate: (path: string) => void;
    onEnd: () => void;
    /** Leave the tour, turn the AI Assistant on and open its settings. */
    onTurnOnAi: () => void;
  }

  let { route, navigate, onEnd, onTurnOnAi }: Props = $props();

  const PHONE = '(max-width: 820px)';
  let stops = $state<TourStop[]>([]);
  let at = $state(0);
  let phone = $state(false);
  let spot = $state<Box | null>(null);
  let place = $state<{ left: number; top: number } | null>(null);
  let card = $state<HTMLElement | null>(null);
  let gone = false;
  const before = document.activeElement as HTMLElement | null;

  const stop = $derived(stops[at]);
  const { enabled: aiOn } = aiDock.state;

  // Browsers keep Ctrl+N for a new window, so there it is the other key.
  const composeKey = () => {
    const key = keyboardShortcuts.keyFor('new-message');
    return !isTauri && (!key || key === keyboardShortcuts.formatKeyCompact('ctrl+n'))
      ? 'Ctrl+M'
      : key;
  };

  const measure = () => {
    if (!stop || !card) return;
    const box = findTarget(stop)?.getBoundingClientRect();
    if (!box) {
      spot = null;
      place = null;
      return;
    }
    const left = Math.max(0, box.left - 4);
    const top = Math.max(0, box.top - 4);
    spot = {
      left,
      top,
      width: Math.min(window.innerWidth, box.right + 4) - left,
      height: Math.min(window.innerHeight, box.bottom + 4) - top,
    };
    place = phone
      ? null
      : placeCard(
          spot,
          { width: card.offsetWidth, height: card.offsetHeight },
          { width: window.innerWidth, height: window.innerHeight },
        );
  };

  const show = async (index: number) => {
    at = index;
    await tick();
    measure();
    card?.querySelector<HTMLElement>('[data-tour-next]')?.focus();
  };

  const next = () => (at + 1 < stops.length ? void show(at + 1) : onEnd());
  const back = () => at > 0 && void show(at - 1);

  const begin = async () => {
    if ($route !== 'mailbox') navigate('/mailbox');
    // The mailbox draws its list a moment after it opens.
    for (let tries = 0; tries < 30 && !gone; tries += 1) {
      await new Promise((done) => setTimeout(done, 100));
      phone = window.matchMedia(PHONE).matches;
      const found = tourStops(phone, (item) => findTarget(item) !== null);
      const listed = found.some((item) => ['act', 'open', 'openTouch'].includes(item.id));
      if (found.some((item) => !item.always) && (listed || tries >= 15)) {
        stops = found;
        await show(0);
        return;
      }
    }
    if (!gone) onEnd();
  };

  const onKeydown = (event: KeyboardEvent) => {
    // Under the lock screen the keys are for the PIN.
    if (!stops.length || isVaultLocked()) return;
    event.stopImmediatePropagation();
    if (event.key === 'Escape') {
      event.preventDefault();
      onEnd();
    } else if (event.key === 'ArrowRight') {
      next();
    } else if (event.key === 'ArrowLeft') {
      back();
    } else if (event.key === 'Tab' && card) {
      event.preventDefault();
      const buttons = [...card.querySelectorAll<HTMLElement>('button')];
      const now = buttons.indexOf(document.activeElement as HTMLElement);
      buttons[(now + (event.shiftKey ? -1 : 1) + buttons.length) % buttons.length]?.focus();
    }
  };

  // A phone turned, a window resized, or the list still filling in.
  let timer: ReturnType<typeof setInterval>;
  onMount(() => {
    window.addEventListener('keydown', onKeydown, true);
    window.addEventListener('resize', measure);
    timer = setInterval(measure, 500);
    void begin();
  });
  onDestroy(() => {
    gone = true;
    clearInterval(timer);
    window.removeEventListener('keydown', onKeydown, true);
    window.removeEventListener('resize', measure);
    before?.focus?.();
  });
</script>

{#if stop}
  <div class="fe-tour" class:fe-tour-dim={!spot} data-edge-swipe-block="true">
    {#if spot}
      <div
        class="fe-tour-spot"
        style:left="{spot.left}px"
        style:top="{spot.top}px"
        style:width="{spot.width}px"
        style:height="{spot.height}px"
      ></div>
    {/if}
    <div
      class="fe-tour-card"
      class:fe-tour-card-free={place !== null}
      style:left={place ? `${place.left}px` : undefined}
      style:top={place ? `${place.top}px` : undefined}
      role="dialog"
      aria-modal="true"
      aria-labelledby="tour-title"
      aria-describedby="tour-text"
      bind:this={card}
      data-testid="tour"
      data-stop={stop.id}
    >
      <p class="text-xs text-muted-foreground">
        {$t('firstRun.position', { n: at + 1, total: stops.length })}
      </p>
      <h2 class="mt-1 font-medium" id="tour-title">{$t(`firstRun.stops.${stop.id}.title`)}</h2>
      <p class="mt-1 text-sm text-muted-foreground" id="tour-text">
        {$t(`firstRun.stops.${stop.id}.text`, { key: composeKey() })}
      </p>
      <div class="mt-4 flex items-center justify-between gap-2">
        {#if at + 1 < stops.length}
          <Button variant="ghost" size="sm" onclick={onEnd} data-testid="tour-skip">
            {$t('firstRun.skip')}
          </Button>
        {:else if stop.id === 'ai' && !$aiOn}
          <Button variant="outline" size="sm" onclick={onTurnOnAi} data-testid="tour-turn-on-ai">
            {$t('firstRun.turnOn')}
          </Button>
        {:else}
          <span></span>
        {/if}
        <div class="flex gap-2">
          {#if at > 0}
            <Button variant="outline" size="sm" onclick={back}>{$t('common.back')}</Button>
          {/if}
          <Button size="sm" onclick={next} data-tour-next data-testid="tour-next">
            {at + 1 < stops.length ? $t('firstRun.next') : $t('firstRun.done')}
          </Button>
        </div>
      </div>
    </div>
  </div>
{/if}
