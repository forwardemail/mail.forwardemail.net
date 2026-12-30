<script lang="ts">
  import { Button } from '$lib/components/ui/button';
  import { Input } from '$lib/components/ui/input';
  import { Checkbox } from '$lib/components/ui/checkbox';
  import { Label } from '$lib/components/ui/label';
  import * as Alert from '$lib/components/ui/alert';
  import * as Card from '$lib/components/ui/card';
  import ChevronLeft from '@lucide/svelte/icons/chevron-left';
  import Play from '@lucide/svelte/icons/play';
  import QrCodeIcon from '@lucide/svelte/icons/qr-code';
  import ScanPairingCode from './components/ScanPairingCode.svelte';
  import { isTauri, isTauriMobile, isTauriDesktop } from '../utils/platform.js';
  import { shouldHidePurchaseLinks } from '../utils/store-policy.js';
  import {
    NotOnForwardEmailError,
    signInWithAliasPassword,
    signInWithImap,
    signInWithOAuth,
  } from '../utils/alias-sign-in';
  import {
    listOAuthProviders,
    mailOAuthProviders,
    OAUTH_SERVERS,
    type OAuthProvider,
  } from '../backends/oauth';
  import {
    opaqueFrameSupportConfirmed,
    probeOpaqueFrameSupport,
  } from '../utils/frame-isolation-probe';
  import { imapSignInErrorText } from '../backends/imap-errors';
  import { securityForPort, tidyServerInput } from '../backends/imap-account';
  import { mailText } from '../backends/mail-text';
  import { i18n, t } from '../utils/i18n';
  import LanguagePicker from './components/LanguagePicker.svelte';
  import {
    authFailureHint,
    helpLinkText,
    providerForAddress,
    providerForHost,
  } from '../backends/providers';
  import { onDestroy, tick, untrack } from 'svelte';
  import {
    APP_DOWNLOAD_URL,
    ENGINE_DOWNLOAD_URL,
    ENGINE_HELP_URL,
    mailEngineAvailable,
    mailEngineEnabled,
    mailEngineSetup,
    terminalEngine,
    type EngineSetup,
  } from '../backends/engine-bridge';
  import { finishAccountSetup } from '../backends/account-setup';
  import {
    findMailRoute,
    findMailSettings,
    suggestionSourceText,
    type MailRoute,
    type MailSuggestion,
  } from '../backends/autoconfig';
  import { Local, Accounts } from '../utils/storage';
  import { activateDemoMode, isDemoMode } from '../utils/demo-mode';
  import { DEMO_EMAIL, DEMO_ALIAS_AUTH } from '../utils/demo-data';

  // App Store and Google Play builds hide billing and sign-up links (store-policy.js).
  const hidePurchaseLinks = shouldHidePurchaseLinks();

  interface Props {
    onSuccess?: (path: string) => void;
  }

  let { onSuccess = () => {} }: Props = $props();

  // Setting up PGP by hand is the worst part of onboarding, and it bites before
  // there is any Settings page to visit, so pairing has to be reachable from
  // the sign-in screen, not only from inside a signed-in session.
  let pairingScannerOpen = $state(false);

  // Client-side login rate limiting to prevent brute-force
  let loginAttempts = 0;
  let loginLockoutUntil = 0;
  const MAX_LOGIN_ATTEMPTS = 5;
  const LOGIN_LOCKOUT_MS = 30_000; // 30 seconds

  // Check if we're in "add account" mode via URL parameter
  const getIsAddingAccount = () =>
    new URLSearchParams(window.location.search).get('add_account') === 'true';
  let isAddingAccount = $state(getIsAddingAccount());

  // Prefill email from ?email= param (even in add-account mode), otherwise from storage
  const getInitialEmail = () => {
    const params = new URLSearchParams(window.location.search);
    const emailParam = params.get('email');
    if (emailParam) return emailParam;
    if (getIsAddingAccount()) return '';
    return Local.get('email') || '';
  };
  let email = $state(getInitialEmail());
  let password = $state('');

  // Signing in to a custom IMAP server. Desktop only, and only where the
  // email frame is isolated from the app: the mail engine can open network
  // connections, so it is not offered where an email could reach it.
  let customServer = $state(false);
  let customServerAllowed = $state<boolean | null>(mailEngineAvailable() ? null : false);
  let imapHost = $state('');
  let imapPort = $state('993');
  let imapSecurity = $state<'tls' | 'starttls'>('tls');
  let imapUsername = $state('');
  // A certificate the user chose to trust after the engine refused it.
  let imapTrustedCert = $state('');
  // The refused certificate, shown with its fingerprint so the user can
  // compare it before trusting it.
  let certProblem = $state<{ fingerprint: string; message: string; host: string } | null>(null);
  let hostInput = $state<HTMLInputElement | null>(null);
  let passwordInput = $state<HTMLInputElement | null>(null);

  // Where the engine can tell where an address's mail is handled, sign-in has
  // two steps: the address, then the password. The route is decided from the
  // domain's mail exchanger before the password field shows, so the password
  // only ever goes to where it belongs: Forward Email's API for a Forward
  // Email domain, the custom server otherwise. Elsewhere (web, mobile, an
  // older desktop) the form is the one-step Forward Email sign-in.
  const twoStep = $derived(customServerAllowed === true);
  // Until the desktop check above finishes, the form does not know which of
  // the two it is. It shows the address alone and cannot be sent, so a
  // password typed early cannot go to Forward Email for an address that is
  // elsewhere. The check gives up after a few seconds.
  const checkingSignIn = $derived(customServerAllowed === null);
  const addressOnly = $derived.by(() => checkingSignIn || (twoStep && step === 'address'));
  let step = $state<'address' | 'password'>('address');
  let route = $state<MailRoute | null>(null);
  let routeBusy = $state(false);
  let emailInput = $state<HTMLInputElement | null>(null);

  // A provider known to refuse the normal password, from the address alone
  // or (a company address hosted there) from its mail server, for a word on
  // what it wants instead and a link to its page for that, under the
  // password field and after a refused sign-in (providers.ts).
  const provider = $derived(
    customServer ? (providerForAddress((email || '').trim()) ?? providerForHost(imapHost)) : null,
  );
  const providerHint = $derived(provider ? authFailureHint(provider) : '');

  // Sign-in through a provider's own page (Gmail, Microsoft 365). Offered
  // under the same rule as a custom server, and only for the providers this
  // build was given a client id for.
  let oauthProviders = $state<OAuthProvider[]>([]);
  let oauthWaiting = $state<OAuthProvider | null>(null);

  // Where the engine cannot be used nothing is offered and nothing is said
  // about it. The note about the operating system is for where it can.
  let engineEnabled = $state(false);

  // In a browser, other providers work through the Forward Email extension
  // and the app it gets its engine from. What is still missing, so the form
  // can say what to install (engine-bridge.ts). The apps need neither.
  // (ready until the first look says otherwise, so nothing flashes where
  // nothing is missing)
  let engineSetup = $state<EngineSetup>('ready');
  // An address at a provider known not to be Forward Email (Gmail, Outlook)
  // that was about to be sent to Forward Email's sign-in. It is not sent: the
  // password belongs to that provider, and the form says how to get there.
  let otherProvider = $state<string | null>(null);
  // (the note about it goes once the address is changed)
  let otherAddress = '';
  $effect(() => {
    if ((email || '').trim() !== otherAddress && untrack(() => otherProvider)) otherProvider = null;
  });
  let setupCard = $state<HTMLElement | null>(null);
  let setupChecking = $state(false);
  // (a browser that cannot have the extension, and a terminal client without
  // its engine, say so only once an address at another provider is entered)
  const setupShown = $derived(
    engineSetup !== 'ready' &&
      ((engineSetup !== 'unsupported' && engineSetup !== 'terminal') || Boolean(otherProvider)),
  );

  // The terminal client that came without its mail engine (an npm install)
  // downloads it here, checked as its updates are, and starts over with the
  // address kept.
  let engineInstalling = $state(false);
  let engineInstallError = $state('');
  const installTerminalEngine = async () => {
    const terminal = terminalEngine();
    if (!terminal || engineInstalling) return;
    engineInstalling = true;
    engineInstallError = '';
    try {
      await terminal.install();
      const url = new URL(window.location.href);
      const address = (email || '').trim();
      if (address) url.searchParams.set('email', address);
      window.location.assign(url.toString());
    } catch (error) {
      engineInstallError = String((error as Error)?.message || error);
    } finally {
      engineInstalling = false;
    }
  };

  const refreshEngineSetup = async () => {
    if (!isTauri) engineSetup = await mailEngineSetup();
  };
  refreshEngineSetup();

  // "Check again": a browser only tells a page about an extension when the
  // page loads, so the page is loaded again, with the address kept. With the
  // extension already here, the app is asked again first, to say what is
  // still wrong without a reload when something is.
  const checkSetupAgain = async () => {
    if (setupChecking) return;
    setupChecking = true;
    try {
      if (engineSetup !== 'extension' && engineSetup !== 'unsupported') {
        await refreshEngineSetup();
        if (engineSetup !== 'ready') return;
      }
      const url = new URL(window.location.href);
      const address = (email || '').trim();
      if (address) url.searchParams.set('email', address);
      window.location.assign(url.toString());
    } finally {
      setupChecking = false;
    }
  };

  if (mailEngineAvailable()) {
    mailEngineEnabled()
      .then(async (enabled) => {
        engineEnabled = enabled;
        if (!enabled) {
          customServerAllowed = false;
          return;
        }
        const supported = await probeOpaqueFrameSupport();
        customServerAllowed = supported;
        // A busy start can make the answer late. Take it when it comes, so
        // the form does not stay closed until the app is opened again.
        if (!supported) await opaqueFrameSupportConfirmed();
        customServerAllowed = true;
        // Mail signs in with a password wherever the provider allows one.
        oauthProviders = mailOAuthProviders(await listOAuthProviders());
      })
      .catch(() => {
        customServerAllowed = false;
      });
  }

  // A sign-in to another provider's server can wait a long time (a server
  // that does not answer, a browser tab left open). Cancel stops waiting, and
  // whatever answers afterwards is not saved.
  let signInAbort: AbortController | null = null;
  const cancelSignIn = () => {
    signInAbort?.abort();
    signInAbort = null;
    submitRequest = false;
    oauthWaiting = null;
  };
  const isCancelled = (error: unknown) => (error as Error)?.name === 'AbortError';

  const handleOAuth = async (provider: OAuthProvider) => {
    if (submitRequest || oauthWaiting) return;
    oauthWaiting = provider;
    submitError = '';
    submitErrorAdditional = '';
    const abort = new AbortController();
    signInAbort = abort;
    try {
      const address = await signInWithOAuth(provider, {
        staySignedIn: signMe,
        signal: abort.signal,
      });
      // The calendar and contacts asked for with the mail (Google's), in the
      // background, as after any other sign-in.
      void finishAccountSetup(address);
      onSuccess?.('/mailbox');
    } catch (error) {
      if (abort.signal.aborted || isCancelled(error)) return;
      submitError = imapSignInErrorText(error);
    } finally {
      if (signInAbort === abort) {
        signInAbort = null;
        oauthWaiting = null;
      }
    }
  };

  // Settings looked up for an address that is not on Forward Email, to fill
  // the server fields. Only what a published source gave is filled in; the
  // rest stays empty for the user. The form says beforehand that the lookup
  // tells Thunderbird's directory the domain.
  let lookupBusy = $state(false);
  let lookupNote = $state('');
  let lookupHint = $state('');
  let suggestion = $state<{ email: string; found: MailSuggestion } | null>(null);
  // The server fields, open for a custom server.
  let serverFields = $state(false);

  const lookedUpFor = (address: string) =>
    suggestion !== null && suggestion.email.toLowerCase() === address.toLowerCase();

  // The route and settings lookups can be stopped: Cancel, or Change to go
  // back to the address. Their progress shows only once they take more than
  // a moment, so an answer that comes at once (a known provider, or one kept
  // from a moment ago) does not flash a busy form.
  const SLOW_LOOKUP_MS = 300;
  let lookupAbort: AbortController | null = null;
  let lookupSlow = $state(false);
  let slowTimer: ReturnType<typeof setTimeout> | undefined;
  const stopLookup = () => {
    lookupAbort?.abort();
    lookupAbort = null;
    clearTimeout(slowTimer);
    lookupSlow = false;
  };
  const startLookup = () => {
    stopLookup();
    const abort = new AbortController();
    lookupAbort = abort;
    slowTimer = setTimeout(() => {
      if (lookupAbort === abort) lookupSlow = true;
    }, SLOW_LOOKUP_MS);
    return abort;
  };
  /** True for the lookup still running; it is then marked done. */
  const endLookup = (abort: AbortController) => {
    if (lookupAbort !== abort) return false;
    lookupAbort = null;
    clearTimeout(slowTimer);
    lookupSlow = false;
    return true;
  };
  onDestroy(stopLookup);

  /**
   * Look up the settings for an address and fill the form. Resolves with
   * true when there is an incoming server to sign in to.
   */
  const lookUp = async (address: string): Promise<boolean> => {
    const abort = startLookup();
    lookupBusy = true;
    lookupNote = '';
    lookupHint = '';
    suggestion = null;
    try {
      const found = await findMailSettings(address, { signal: abort.signal });
      if (!found?.imap) {
        lookupNote = i18n.t('login.errors.noSettings');
        return false;
      }
      imapHost = found.imap.host;
      imapPort = String(found.imap.port);
      imapSecurity = found.imap.security;
      // Published settings that pair a well-known port with the other
      // security are the provider's choice, and kept.
      securityChosen = (securityForPort(found.imap.port) ?? imapSecurity) !== imapSecurity;
      imapUsername =
        found.imap.username && found.imap.username.toLowerCase() !== address.toLowerCase()
          ? found.imap.username
          : '';
      suggestion = { email: address, found };
      lookupNote = suggestionSourceText(found, address);
      const known = providerForAddress(address);
      if (known?.password === 'bridge') lookupHint = authFailureHint(known);
      if (found.signInWith) {
        const label = OAUTH_SERVERS[found.signInWith].label;
        lookupHint = oauthProviders.includes(found.signInWith)
          ? i18n.t('ui.mail.login.oauthHint', { provider: label })
          : i18n.t('ui.mail.login.appPasswordHint', { provider: label });
      }
      return true;
    } catch (error) {
      // Cancelled: the fields stay empty for the user to fill in.
      if (abort.signal.aborted) return false;
      // The engine's own words: not a full address, or too many lookups.
      lookupNote = (error as Error)?.message || i18n.t('ui.mail.login.lookupFailed');
      return false;
    } finally {
      if (endLookup(abort)) lookupBusy = false;
    }
  };

  const resetServer = () => {
    imapHost = '';
    imapPort = '993';
    imapSecurity = 'tls';
    securityChosen = false;
    imapUsername = '';
    imapTrustedCert = '';
    serverFields = false;
    suggestion = null;
    lookupNote = '';
    lookupHint = '';
    certProblem = null;
  };

  /**
   * A custom server for this address: the server fields open, filled with
   * what the lookup found and empty where it found nothing. Focus goes to
   * the provider's own sign-in button where it has one, else to the first
   * thing left to fill in.
   */
  const chooseOther = async (address: string) => {
    customServer = true;
    serverFields = true;
    submitError = '';
    submitErrorAdditional = '';
    if (!lookedUpFor(address)) await lookUp(address);
    // Gone back to the address meanwhile.
    if (step !== 'password') return;
    await tick();
    const signInWith = suggestion?.found.signInWith;
    if (signInWith && oauthProviders.includes(signInWith)) {
      document.querySelector<HTMLButtonElement>(`[data-oauth="${signInWith}"]`)?.focus();
    } else if (!imapHost.trim()) {
      hostInput?.focus();
    } else {
      passwordInput?.focus();
    }
  };

  let routeUnknown = $state(false);
  /** After a lookup that found nothing out: the server fields, to fill in by hand. */
  const enterServerByHand = async () => {
    routeUnknown = false;
    route = 'other';
    step = 'password';
    await chooseOther((email || '').trim());
  };

  /** Step one: find where the address's mail is handled, then ask for the password. */
  const continueWithAddress = async () => {
    const address = (email || '').trim();
    if (!/^[^@\s]+@[^@\s]+$/.test(address)) {
      submitError = i18n.t('login.errors.enterFullAddress');
      return;
    }
    const abort = startLookup();
    routeBusy = true;
    routeUnknown = false;
    submitError = '';
    submitErrorAdditional = '';
    let found: MailRoute;
    try {
      found = await findMailRoute(address, { signal: abort.signal });
    } catch {
      // Too many lookups in a minute, or no answer: the user picks, as for
      // an address the lookup could not place.
      found = 'unknown';
    } finally {
      if (endLookup(abort)) routeBusy = false;
    }
    // Cancelled, or the address changed while it was looked up: the answer
    // is for another address, so it stays on this step.
    if (abort.signal.aborted || (email || '').trim() !== address) return;
    resetServer();
    // Where it is could not be found out, so no password is asked for: it
    // could only go to Forward Email on a guess. The address can be tried
    // again, or another provider's server entered by hand.
    if (found === 'unknown') {
      routeUnknown = true;
      submitError = i18n.t('ui.mail.login.routeUnknown');
      return;
    }
    route = found;
    step = 'password';
    if (found === 'other') {
      await chooseOther(address);
      return;
    }
    customServer = false;
    await tick();
    passwordInput?.focus();
  };

  /** Cancel while looking up: the address, or the server fields to fill in by hand. */
  const cancelLookup = async () => {
    const checkingRoute = routeBusy;
    stopLookup();
    routeBusy = false;
    lookupBusy = false;
    await tick();
    (checkingRoute ? emailInput : hostInput)?.focus();
  };

  /** Back to step one, to sign in with a different address. */
  const backToAddress = async (focus = true) => {
    stopLookup();
    routeBusy = false;
    lookupBusy = false;
    step = 'address';
    route = null;
    routeUnknown = false;
    customServer = false;
    password = '';
    submitError = '';
    submitErrorAdditional = '';
    resetServer();
    if (focus) {
      await tick();
      emailInput?.focus();
    }
  };

  const signInToCustomServer = async (address: string, signal: AbortSignal) => {
    // Enter pressed in a field submits before the field is left.
    tidyImapHost();
    followImapPort();
    if (!imapHost.trim()) {
      serverFields = true;
      submitError = i18n.t('login.errors.enterIncoming');
      return false;
    }
    await signInWithImap(
      address,
      {
        host: imapHost.trim(),
        port: Number(imapPort),
        security: imapSecurity,
        username: imapUsername.trim() || address,
        password,
        ...(imapTrustedCert ? { trustedCert: imapTrustedCert } : {}),
      },
      { staySignedIn: signMe, signal },
    );
    // The outgoing, calendar and contacts servers are found while the inbox
    // is already open; the card above the message list shows how it went.
    void finishAccountSetup(address, { suggestedSmtp: suggestedSmtpFor(address) });
    return true;
  };

  // The outgoing server that came with the settings in the form, as long as
  // the user has not pointed the form at a different address or server.
  const suggestedSmtpFor = (address: string) => {
    if (!suggestion?.found.smtp || !suggestion.found.imap) return undefined;
    if (suggestion.email.toLowerCase() !== address.toLowerCase()) return undefined;
    if (suggestion.found.imap.host !== imapHost.trim().toLowerCase()) return undefined;
    return suggestion.found.smtp;
  };

  /**
   * The user compared the fingerprint and trusts it: sign in again, with the
   * engine accepting that certificate (and only it) for this server.
   */
  const trustCertificate = async () => {
    if (!certProblem) return;
    imapTrustedCert = certProblem.fingerprint;
    await handleSubmit();
  };

  // A different server is a different certificate.
  $effect(() => {
    if (certProblem && imapHost.trim() !== certProblem.host) certProblem = null;
    if (imapTrustedCert && certProblem === null && !imapHost.trim()) imapTrustedCert = '';
  });

  // A server pasted with its port or as an address ("imap.example.com:993",
  // "imaps://imap.example.com") is put into the fields it belongs in.
  const tidyImapHost = () => {
    const typed = tidyServerInput(imapHost);
    if (typed.host === imapHost) return;
    imapHost = typed.host;
    if (typed.port) imapPort = String(typed.port);
    const security = typed.security || (typed.port ? securityForPort(typed.port) : null);
    if (security) {
      imapSecurity = security;
      securityChosen = false;
    }
  };

  // A well-known port goes with one kind of security, so choosing the port
  // chooses it too. Any other port leaves the choice alone, and so does a
  // port typed after the security was picked by hand: a server may use a
  // well-known port its own way (SSL/TLS on 143, say). Run when the port
  // field is left, not on each key: "1433" passes through "143" on the way.
  let securityChosen = false;
  const followImapPort = () => {
    if (securityChosen) return;
    const security = securityForPort(imapPort.trim());
    if (security) imapSecurity = security;
  };

  const setImapSecurity = (value: string) => {
    const next = value === 'starttls' ? 'starttls' : 'tls';
    // Follow the usual port for the choice unless the user typed their own.
    if (imapPort === '993' || imapPort === '143' || !imapPort) {
      imapPort = next === 'tls' ? '993' : '143';
    }
    imapSecurity = next;
    securityChosen = true;
  };

  // Guard to prevent multiple event listener attachments
  let loginEffectInitialized = false;
  // Clear email field when navigating to add_account or after sign out
  $effect(() => {
    if (loginEffectInitialized) return;
    loginEffectInitialized = true;

    const clearFields = () => {
      email = '';
      password = '';
    };
    const syncAddAccountState = () => {
      isAddingAccount = getIsAddingAccount();
    };
    const handleLoginClearFields = () => {
      void backToAddress(false);
      const params = new URLSearchParams(window.location.search);
      const emailParam = params.get('email');
      if (emailParam) {
        email = emailParam;
        password = '';
      } else {
        clearFields();
      }
      syncAddAccountState();
    };

    const handlePrefillEmail = (e: Event) => {
      void backToAddress(false);
      email = (e as CustomEvent).detail || '';
      syncAddAccountState();
    };

    // Listen for custom event from navigate function
    window.addEventListener('login-clear-fields', handleLoginClearFields);

    // Listen for prefill event from bootstrap (account switching flow)
    window.addEventListener('login-prefill-email', handlePrefillEmail);

    // Listen for popstate (back/forward navigation)
    const handlePopState = () => {
      // Only act when the user actually lands on the login page (pathname '/').
      // Without this guard, every hash-change popstate inside /mailbox would
      // trigger onSuccess and clobber the URL.
      if (window.location.pathname !== '/') return;

      // If user is authenticated and lands on login via back-navigation,
      // redirect them to the mailbox (defense-in-depth alongside main.ts guard)
      if (!getIsAddingAccount() && hasActiveSession()) {
        onSuccess?.('/mailbox');
        return;
      }

      if (getIsAddingAccount()) {
        const params = new URLSearchParams(window.location.search);
        const emailParam = params.get('email');
        if (!emailParam) {
          clearFields();
        }
      }
      syncAddAccountState();
    };
    window.addEventListener('popstate', handlePopState);

    // Check on mount in case we navigated here with add_account
    if (getIsAddingAccount()) {
      const params = new URLSearchParams(window.location.search);
      if (!params.get('email')) {
        clearFields();
      }
    }
    syncAddAccountState();

    return () => {
      loginEffectInitialized = false;
      window.removeEventListener('login-clear-fields', handleLoginClearFields);
      window.removeEventListener('login-prefill-email', handlePrefillEmail);
      window.removeEventListener('popstate', handlePopState);
    };
  });

  // Checked until someone unchecks it (kept as '0'): an account signed in
  // without it lives in this tab or window alone, and closing the browser or
  // the app asked for the password again the next time, which on one's own
  // computer or phone read as the app forgetting the account.
  let signMe = $state(Local.get('signMe') !== '0');
  let submitRequest = $state(false);
  let submitError = $state('');
  let submitErrorAdditional = $state('');
  let demoLoading = $state(false);

  const submitButtonText = $derived(
    addressOnly
      ? routeBusy && lookupSlow
        ? $t('login.checking')
        : $t('common.continue')
      : lookupBusy && lookupSlow
        ? $t('login.findingServer')
        : submitRequest
          ? $t('login.signingIn')
          : $t('login.signIn'),
  );

  // Check if user has at least one logged-in account with usable credentials.
  // Stale account entries (left over from a previous session whose credentials
  // were cleared) should not count — otherwise the "Try Demo" button is
  // blocked with a confusing "Please sign out" error even though the user
  // has no active session.
  const hasActiveSession = (): boolean => {
    const accounts = Accounts.getAll();
    if (!Array.isArray(accounts) || accounts.length === 0) return false;

    // At least one account must have usable credentials
    const hasCredentials = accounts.some(
      (a) => a.aliasAuth || a.apiKey || (a.kind === 'imap' && a.imap),
    );
    if (hasCredentials) return true;

    // Also check the shared credential keys (single-account legacy path)
    const aliasAuth = Local.get('alias_auth');
    const authToken = Local.get('authToken');
    return Boolean(aliasAuth || authToken);
  };

  const goToMailbox = () => {
    // Use the SPA callback (which navigates with replace) instead of a hard reload
    onSuccess?.('/mailbox');
  };

  /**
   * Activate demo mode — sets up fake credentials and navigates to mailbox.
   * No real API call is made; the demo interceptor in remote.js handles everything.
   */
  const handleTryDemo = () => {
    if (demoLoading || submitRequest) return;

    // Don't allow demo if user already has a real account logged in
    if (hasActiveSession() && !isDemoMode()) {
      submitError = i18n.t('login.errors.signOutFirst');
      return;
    }

    demoLoading = true;
    submitError = '';
    submitErrorAdditional = '';

    try {
      // Activate demo mode (sets sessionStorage flag)
      activateDemoMode();

      // Set up fake credentials so the app thinks we are logged in
      Accounts.init();
      Accounts.add(DEMO_EMAIL, { aliasAuth: DEMO_ALIAS_AUTH }, false); // session-only
      Accounts.setActive(DEMO_EMAIL);

      Local.set('email', DEMO_EMAIL);
      Local.set('alias_auth', DEMO_ALIAS_AUTH);
      Local.remove('api_token');

      // Clear form fields
      email = '';
      password = '';

      // Navigate to mailbox
      onSuccess?.('/mailbox');
    } catch (error) {
      submitError = i18n.t('login.errors.demoFailed');
      console.error('[demo] Failed to activate demo mode:', error);
    } finally {
      demoLoading = false;
    }
  };

  /**
   * The address is at another provider: its password is cleared and nothing
   * is sent. A browser says how to sign in to it here; where that cannot be
   * done, the form says so.
   */
  const refuseOther = async (label: string, address: string) => {
    password = '';
    submitError = '';
    submitErrorAdditional = '';
    if (engineSetup === 'ready') {
      submitError = i18n.t('login.errors.notOnForwardEmail', { provider: label });
      return;
    }
    otherProvider = label;
    otherAddress = address;
    await tick();
    setupCard?.scrollIntoView?.({ block: 'nearest' });
    setupCard?.focus?.();
  };

  const handleSubmit = async (event?: Event) => {
    event?.preventDefault?.();
    if (submitRequest || routeBusy || checkingSignIn) return;
    if (twoStep && step === 'address') {
      await continueWithAddress();
      return;
    }

    // Rate limiting check
    if (loginLockoutUntil > Date.now()) {
      const remaining = Math.ceil((loginLockoutUntil - Date.now()) / 1000);
      submitError = i18n.t('login.errors.tooManyAttempts', { seconds: remaining });
      return;
    }

    const trimmedEmail = (email || '').trim();

    // A password for another provider is never sent to Forward Email. An
    // address at a provider known by its domain is stopped here, without a
    // request; any other is checked by signInWithAliasPassword.
    otherProvider = null;
    if (!customServer) {
      const known = providerForAddress(trimmedEmail);
      if (known) {
        await refuseOther(known.label, trimmedEmail);
        return;
      }
    }

    if (!trimmedEmail || !password) {
      submitError = i18n.t('login.errors.enterBoth');
      return;
    }

    submitRequest = true;
    submitError = '';
    submitErrorAdditional = '';
    certProblem = null;
    const abort = new AbortController();
    signInAbort = abort;

    try {
      if (customServer) {
        if (!(await signInToCustomServer(trimmedEmail, abort.signal))) return;
      } else {
        await signInWithAliasPassword(trimmedEmail, password, { staySignedIn: signMe });
      }

      // Clear form fields after successful login
      email = '';
      password = '';

      onSuccess?.('/mailbox');
    } catch (error) {
      // Cancelled: the user moved on, and a later attempt may be running.
      if (abort.signal.aborted || isCancelled(error)) return;
      // Not a failed sign-in: nothing was sent.
      if (error instanceof NotOnForwardEmailError) {
        if (error.kind === 'other') await refuseOther(error.domain, trimmedEmail);
        else submitError = error.message;
        return;
      }
      loginAttempts++;
      if (loginAttempts >= MAX_LOGIN_ATTEMPTS) {
        loginLockoutUntil = Date.now() + LOGIN_LOCKOUT_MS;
        loginAttempts = 0;
        submitError = i18n.t('login.errors.tooManyFailed', {
          seconds: LOGIN_LOCKOUT_MS / 1000,
        });
      } else {
        if (customServer) {
          const kind = (error as { kind?: string })?.kind;
          submitError = imapSignInErrorText(error);
          if (kind === 'auth' && provider) submitError += ` ${providerHint}`;
          const fingerprint = (error as { fingerprint?: string })?.fingerprint;
          certProblem =
            kind === 'cert' && fingerprint
              ? { fingerprint, message: submitError, host: imapHost.trim() }
              : null;
          if (certProblem) submitError = '';
          // A wrong password is fixed in the password field. Anything else
          // (no answer, the wrong port) may be the settings, which open and
          // take focus. A certificate is answered in its own box.
          if (kind !== 'auth' && !certProblem) {
            await tick();
            hostInput?.focus();
          }
        } else if ((error as { status?: number })?.status === 408) {
          submitError = i18n.t('login.errors.timedOut');
        } else {
          submitError = (error as Error)?.message || i18n.t('login.errors.loginFailed');
        }
        if ((error as { description?: string })?.description) {
          submitErrorAdditional = (error as { description: string }).description;
        } else if (!customServer && setupShown) {
          submitErrorAdditional = i18n.t('login.errors.otherProviderHint');
        }
      }
    } finally {
      if (signInAbort === abort) {
        signInAbort = null;
        submitRequest = false;
      }
    }
  };
</script>

<div class="flex w-full flex-col items-center gap-3">
  <!-- Adding an account always has one to go back to, whether or not its
       credentials can be read from here (a custom server account keeps its
       password in the vault). -->
  {#if isAddingAccount || hasActiveSession()}
    <Card.Root class="w-[92%] max-w-[480px] py-0">
      <Card.Content class="flex items-center gap-2 p-3">
        <Button
          variant="ghost"
          size="icon"
          onclick={goToMailbox}
          aria-label={$t('login.backToMailbox')}
        >
          <ChevronLeft class="h-5 w-5" />
        </Button>
        <span class="text-sm font-semibold">
          {isAddingAccount ? $t('login.backToMailbox') : $t('login.returnToMailbox')}
        </span>
      </Card.Content>
    </Card.Root>
  {/if}

  <Card.Root class="w-[92%] max-w-[480px]">
    <Card.Header class="items-center text-center">
      <div class="flex justify-center mb-4" aria-hidden="true">
        <img src="/icons/favicon.svg" alt={$t('ui.mail.login.logoAlt')} class="h-20 w-20" />
      </div>
      <Card.Title class="text-3xl font-bold">
        {customServer ? $t('login.titleCustom') : 'Forward Email'}
      </Card.Title>
    </Card.Header>

    <Card.Content>
      {#if isTauriDesktop && engineEnabled && customServerAllowed === false}
        <p class="mb-4 text-center text-xs text-muted-foreground">
          {$t('login.needsNewerDesktop')}
        </p>
      {:else if isTauriMobile && engineEnabled && customServerAllowed === false}
        <p class="mb-4 text-center text-xs text-muted-foreground">
          {$t('login.needsNewerMobile')}
        </p>
      {/if}

      {#if setupShown}
        <div
          bind:this={setupCard}
          tabindex="-1"
          role={otherProvider ? 'alert' : undefined}
          class="mb-4 rounded-md border p-3 text-xs text-muted-foreground outline-none {otherProvider
            ? 'border-primary'
            : 'border-border'}"
          data-testid="mail-engine-missing"
          data-setup={engineSetup}
        >
          <p class="font-medium text-foreground">
            {#if otherProvider}
              {$t('login.setup.oneMoreStep', { provider: otherProvider })}
            {:else if engineSetup === 'extension'}
              {$t('login.setup.otherProviders')}
            {:else}
              {$t('login.setup.almostThere')}
            {/if}
          </p>
          {#if engineSetup === 'terminal'}
            <p class="mt-1">
              {$t('login.setup.nothingSent', { provider: otherProvider })}
              {$t('ui.termimap.engineNeeded')}
            </p>
            <div class="mt-3 flex flex-wrap items-center justify-center gap-2">
              <Button
                type="button"
                size="sm"
                disabled={engineInstalling}
                onclick={installTerminalEngine}
                data-testid="get-engine"
              >
                {engineInstalling ? $t('ui.termimap.gettingEngine') : $t('ui.termimap.getEngine')}
              </Button>
            </div>
            {#if engineInstallError}
              <p class="mt-2 text-destructive" role="alert" data-testid="get-engine-error">
                {engineInstallError}
              </p>
            {/if}
            <p class="mt-2 text-center">
              {$t('ui.termimap.orRun', { command: terminalEngine()?.installCommand })}
            </p>
          {:else if engineSetup === 'unsupported'}
            <p class="mt-1">
              {$t('login.setup.unsupported')}
            </p>
          {:else}
            <p class="mt-1">
              {#if otherProvider}
                {$t('login.setup.nothingSent', { provider: otherProvider })}
              {/if}
              {$t('login.setup.direct')}
            </p>
            <ol class="mt-2 list-decimal space-y-1 pl-5 text-left">
              <li data-done={engineSetup !== 'extension'}>
                {#if engineSetup === 'extension'}
                  {$t('login.setup.addExtension')}
                {:else}
                  {$t('login.setup.extensionInstalled')}
                {/if}
              </li>
              <li>
                {#if engineSetup === 'update'}
                  {$t('login.setup.updateApp')}
                {:else if engineSetup === 'error'}
                  {$t('login.setup.appError')}
                {:else}
                  {$t('login.setup.installApp')}
                {/if}
              </li>
              <li>{$t('login.setup.comeBack')}</li>
            </ol>
          {/if}
          <div
            class="mt-3 flex flex-wrap items-center justify-center gap-2"
            class:hidden={engineSetup === 'terminal'}
          >
            {#if engineSetup === 'extension'}
              <Button
                size="sm"
                href={ENGINE_DOWNLOAD_URL}
                target="_blank"
                rel="noopener noreferrer"
                data-testid="get-extension"
              >
                {$t('login.setup.getExtension')}
              </Button>
            {/if}
            <Button
              size="sm"
              variant={engineSetup === 'extension' ? 'outline' : 'default'}
              href={APP_DOWNLOAD_URL}
              target="_blank"
              rel="noopener noreferrer"
              data-testid="get-app"
            >
              {$t('login.setup.getApp')}
            </Button>
            {#if engineSetup !== 'unsupported'}
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={setupChecking}
                onclick={checkSetupAgain}
                data-testid="check-setup"
              >
                {$t('login.setup.checkAgain')}
              </Button>
            {/if}
          </div>
          {#if engineSetup !== 'unsupported' && engineSetup !== 'terminal'}
            <p class="mt-2 text-center">
              <a
                class="text-fg-link underline-offset-4 hover:underline"
                href={ENGINE_HELP_URL}
                target="_blank"
                rel="noopener noreferrer"
              >
                {$t('login.setup.instructions')}
              </a>
            </p>
          {/if}
        </div>
      {/if}

      {#if customServer && oauthProviders.length}
        <div class="mb-4 grid gap-2" data-testid="oauth-sign-in">
          {#each oauthProviders as oauth (oauth)}
            <Button
              type="button"
              variant="outline"
              class="w-full"
              data-oauth={oauth}
              disabled={submitRequest || oauthWaiting !== null}
              onclick={() => handleOAuth(oauth)}
            >
              {oauthWaiting === oauth
                ? $t('login.oauthWaiting')
                : $t('login.signInWith', { provider: OAUTH_SERVERS[oauth].label })}
            </Button>
          {/each}
          <p class="text-center text-xs text-muted-foreground">{$t('login.orPassword')}</p>
        </div>
      {/if}

      <form
        onsubmit={(e) => {
          e.preventDefault();
          handleSubmit(e);
        }}
        novalidate
        class="grid gap-4"
        data-sign-in={checkingSignIn ? 'checking' : twoStep ? 'two-step' : 'one-step'}
      >
        <div class="grid gap-2">
          <Label for="login-email" class="sr-only">{$t('login.email')}</Label>
          <div class="flex items-center gap-2">
            <Input
              id="login-email"
              type="email"
              placeholder="you@example.com"
              autocomplete="username"
              bind:value={email}
              bind:ref={emailInput}
              readonly={(twoStep && step === 'password') || routeBusy}
              required
            />
            {#if twoStep && step === 'password'}
              <Button
                type="button"
                variant="ghost"
                size="sm"
                data-testid="login-change-address"
                onclick={() => backToAddress()}
              >
                {$t('common.change')}
              </Button>
            {/if}
          </div>
        </div>

        {#if twoStep && step === 'address'}
          <div
            class="grid gap-1 text-xs leading-relaxed text-muted-foreground"
            data-testid="route-note"
          >
            <p>{$t('login.routeNote')}</p>
            <details>
              <summary class="cursor-pointer text-fg-link">{$t('login.whatIsSent')}</summary>
              <ul class="mt-2 grid list-disc gap-2 pl-4">
                <li>
                  {$t('login.sentRecords')}
                </li>
                <li>
                  {$t('login.sentSettings')}
                </li>
                <li>
                  {$t('login.sentDomain')}
                </li>
                <li>
                  {$t('login.sentDirectory')}
                </li>
              </ul>
            </details>
          </div>
        {/if}

        {#if !addressOnly}
          <div class="grid gap-2">
            <Label for="login-password" class="sr-only">{$t('login.password')}</Label>
            <Input
              id="login-password"
              type="password"
              placeholder={$t('login.password')}
              autocomplete="current-password"
              bind:value={password}
              bind:ref={passwordInput}
              aria-invalid={submitError ? 'true' : undefined}
              aria-describedby={submitError ? 'login-error' : undefined}
              required
            />
          </div>

          {#if customServer}
            <div aria-live="polite" class="grid gap-2">
              <p class="text-xs text-muted-foreground" data-testid="imap-lookup-note">
                {lookupBusy && lookupSlow ? $t('login.lookingUp') : lookupNote}
              </p>
              {#if lookupHint}
                <p class="text-xs text-foreground" data-testid="imap-lookup-hint">{lookupHint}</p>
              {/if}
              {#if provider}
                <!-- (what it wants is said once: not again under a hint from
                     the lookup, or under an error that ends with it) -->
                <p class="text-xs text-foreground" data-testid="provider-password-help">
                  {#if !lookupHint && !submitError.includes(providerHint)}{providerHint}{/if}
                  <a
                    class="text-fg-link underline underline-offset-4"
                    href={provider.help}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    {helpLinkText(provider)}
                  </a>
                </p>
              {/if}
            </div>
            {#if serverFields}
              <div class="grid gap-2" id="imap-settings" data-testid="imap-settings">
                <Label for="imap-host" class="text-xs text-muted-foreground">
                  {$t('login.imapServer')}
                </Label>
                <Input
                  id="imap-host"
                  type="text"
                  placeholder="imap.example.com"
                  autocomplete="off"
                  autocapitalize="off"
                  spellcheck={false}
                  bind:value={imapHost}
                  bind:ref={hostInput}
                  onblur={tidyImapHost}
                  required
                />
                <div class="grid grid-cols-2 gap-2">
                  <div class="grid gap-1">
                    <Label for="imap-security" class="text-xs text-muted-foreground">
                      {$t('login.security')}
                    </Label>
                    <select
                      id="imap-security"
                      class="h-9 border border-input bg-surface-sunken pl-3 text-sm shadow-xs outline-none transition-[color,box-shadow] focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50"
                      value={imapSecurity}
                      onchange={(e) =>
                        setImapSecurity((e.currentTarget as HTMLSelectElement).value)}
                    >
                      <option value="tls">SSL/TLS</option>
                      <option value="starttls">STARTTLS</option>
                    </select>
                  </div>
                  <div class="grid gap-1">
                    <Label for="imap-port" class="text-xs text-muted-foreground">
                      {$t('login.port')}
                    </Label>
                    <Input
                      id="imap-port"
                      type="text"
                      inputmode="numeric"
                      autocomplete="off"
                      bind:value={imapPort}
                      onchange={followImapPort}
                      required
                    />
                  </div>
                </div>
                <Label for="imap-username" class="text-xs text-muted-foreground">
                  {$t('login.username')}
                </Label>
                <Input
                  id="imap-username"
                  type="text"
                  placeholder={email || 'you@example.com'}
                  autocomplete="off"
                  autocapitalize="off"
                  spellcheck={false}
                  bind:value={imapUsername}
                />
              </div>
            {/if}
            {#if certProblem}
              <div
                role="alert"
                class="grid gap-2 rounded-md border border-state-caution/40 bg-state-caution/10 p-3 text-xs"
                data-testid="cert-problem"
              >
                <p class="font-medium text-foreground">{certProblem.message}</p>
                <p class="text-muted-foreground">
                  {$t('login.certAdvice', { host: certProblem.host })}
                </p>
                <code
                  class="break-all rounded bg-background p-2 font-mono"
                  data-testid="cert-fingerprint"
                >
                  SHA-256 {certProblem.fingerprint}
                </code>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={submitRequest}
                  onclick={trustCertificate}
                  data-testid="cert-trust"
                >
                  {$t('login.trustCert')}
                </Button>
              </div>
            {/if}
            <p class="text-center text-xs text-muted-foreground">
              {$t('login.afterSignIn')}
            </p>
          {:else}
            <p class="text-center text-xs text-muted-foreground">
              {$t('login.aliasHint')}
            </p>
            {#if twoStep && route === 'forwardemail'}
              <p class="text-center text-xs">
                <button
                  type="button"
                  class="text-fg-link underline-offset-4 hover:underline"
                  data-testid="use-other-server"
                  onclick={() => chooseOther((email || '').trim())}
                >
                  {$t('login.otherServer')}
                </button>
              </p>
            {/if}
          {/if}

          <div class="flex items-center gap-2">
            <Checkbox id="stay-signed" bind:checked={signMe} />
            <Label for="stay-signed" class="cursor-pointer text-sm">
              {$t('login.staySignedIn')}
            </Label>
          </div>
        {/if}

        <Button
          type="submit"
          class="w-full"
          disabled={submitRequest || routeBusy || lookupBusy || checkingSignIn}
        >
          {submitButtonText}
        </Button>
        {#if (submitRequest && customServer) || oauthWaiting}
          <Button
            type="button"
            variant="outline"
            class="w-full"
            data-testid="sign-in-cancel"
            onclick={cancelSignIn}
          >
            {$t('common.cancel')}
          </Button>
        {:else if lookupSlow}
          <Button
            type="button"
            variant="outline"
            class="w-full"
            data-testid="lookup-cancel"
            onclick={cancelLookup}
          >
            {$t('common.cancel')}
          </Button>
        {/if}

        {#if submitError}
          <Alert.Root variant="destructive" id="login-error">
            <Alert.Description>
              {submitError}
              {#if submitErrorAdditional}
                <p class="mt-1 text-xs opacity-80">{submitErrorAdditional}</p>
              {/if}
            </Alert.Description>
          </Alert.Root>
        {/if}
        {#if routeUnknown && twoStep && step === 'address'}
          <Button
            type="button"
            variant="outline"
            class="w-full"
            data-testid="custom-imap-toggle"
            onclick={enterServerByHand}
          >
            {$t('login.enterOther')}
          </Button>
        {/if}
      </form>

      <div class="relative my-4">
        <div class="absolute inset-0 flex items-center">
          <span class="w-full border-t"></span>
        </div>
        <div class="relative flex justify-center text-xs uppercase">
          <span class="bg-card px-2 text-muted-foreground">{$t('common.or')}</span>
        </div>
      </div>

      <Button
        variant="outline"
        class="w-full"
        disabled={demoLoading || submitRequest}
        onclick={handleTryDemo}
        data-testid="try-demo-btn"
      >
        <Play class="mr-2 h-4 w-4" />
        {demoLoading ? $t('login.loadingDemo') : $t('login.tryDemo')}
      </Button>
      <p class="mt-2 text-center text-xs text-muted-foreground">
        {$t('login.demoHint')}
      </p>

      {#if isTauriMobile}
        <Button
          variant="outline"
          class="mt-4 w-full"
          disabled={submitRequest}
          onclick={() => (pairingScannerOpen = true)}
          data-testid="scan-pairing-btn"
        >
          <QrCodeIcon class="mr-2 h-4 w-4" />
          {$t('login.scanCode')}
        </Button>
        <p class="mt-2 text-center text-xs text-muted-foreground">
          {$t('login.scanHint')}
        </p>
      {/if}
    </Card.Content>

    <!-- App Store and Google Play builds may not link to sign-up outside the store. -->
    {#if !hidePurchaseLinks && !customServer}
      <Card.Footer class="flex-col gap-1 text-center text-sm text-muted-foreground">
        <span>
          {$t('login.noAccount')}
          <a
            class="text-fg-link underline-offset-4 hover:underline"
            href="https://forwardemail.net"
            target="_blank"
            rel="noopener noreferrer"
          >
            {$t('login.signUp')}
          </a>
        </span>
      </Card.Footer>
    {/if}
  </Card.Root>

  <!-- The language can be chosen before signing in, on every platform. -->
  <LanguagePicker
    variant="select"
    testId="login-language"
    class="h-9 max-w-[92%] border border-input bg-background px-3 text-sm text-muted-foreground"
  />
</div>

{#if pairingScannerOpen}
  <ScanPairingCode
    onCancel={() => (pairingScannerOpen = false)}
    onDone={(result) => {
      pairingScannerOpen = false;
      // Nothing in the code could be added (every account was refused):
      // nobody is signed in, so stay here.
      if (!result.account && !hasActiveSession()) return;
      // Same completion as a normal sign-in, which never reloads the page.
      // The reload this used to do froze the app on iOS (tao stopped
      // processing input after a custom-scheme reload) and could race
      // WKWebView's lazy localStorage persistence, losing the just-written
      // credentials and landing back on this screen.
      onSuccess?.('/mailbox');
    }}
  />
{/if}
