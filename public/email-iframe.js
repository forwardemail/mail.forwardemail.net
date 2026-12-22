/**
 * Email iframe runtime.
 *
 * Loaded by the sandboxed srcdoc iframe that renders each email body. Served
 * from the parent origin so CSP can authorize it via `script-src 'self'` —
 * no inline-hash/nonce dance required (the hash-based approach raced against
 * Tauri's runtime nonce injection and broke link clicks in debug builds).
 *
 * Responsibilities:
 *   - Strip inline color/background styles that would collide with the app
 *     theme and hide text.
 *   - Scale desktop-width email layouts down to fit narrow viewports.
 *   - Report measured body height to the parent via postMessage.
 *   - Intercept link clicks and forward them to the parent (which opens via
 *     the system browser / compose window instead of navigating the iframe).
 *   - Block form submissions.
 *   - Forward horizontal swipe gestures so mobile users can swipe across the
 *     email body.
 *   - Relay key presses to the parent, so the app's keyboard shortcuts work
 *     while the email has the focus.
 *   - Report selected text, so the reader can offer "Add as task" beside it.
 *
 * Origin policy: parent always treats the sender as `*` for postMessage and
 * validates `event.source === iframeRef.contentWindow` on receive.
 */
(function () {
  'use strict';

  var TARGET_ORIGIN = '*';
  // Names this document (see buildIframeSrcdoc). Sent with every message so
  // the parent can drop ones from a document it has already replaced.
  var TOKEN = document.documentElement.getAttribute('data-fe-token') || '';

  // Measure first, then say ready: the parent reveals the frame on ready, and
  // a wide email should already be scaled and its height known by then.
  function postReady() {
    try {
      parent.postMessage({ type: 'ready', payload: { token: TOKEN } }, TARGET_ORIGIN);
    } catch {
      // Parent may not be accessible — continue; later messages will retry.
    }
  }

  var STYLE_PROPS_TO_STRIP = ['color', 'background-color', 'background'];
  // The later passes catch a document that measured before it had a layout
  // (it reports the 50px floor) and whose size never changed afterwards, so
  // nothing else would make it measure again.
  var HEIGHT_REPORT_DELAYS = [0, 50, 100, 200, 500, 1000, 2000, 4000];

  function stripElementStyles(el) {
    if (!el || !el.style) return;
    STYLE_PROPS_TO_STRIP.forEach(function (prop) {
      if (el.style.getPropertyValue(prop)) {
        el.style.removeProperty(prop);
      }
    });
  }

  function stripAllInlineStyles() {
    document.querySelectorAll('*').forEach(stripElementStyles);
  }

  function observeForNewContent() {
    if (typeof MutationObserver === 'undefined') return;
    var observer = new MutationObserver(function (mutations) {
      mutations.forEach(function (mutation) {
        mutation.addedNodes.forEach(function (node) {
          if (node.nodeType === 1) {
            stripElementStyles(node);
            if (node.querySelectorAll) {
              node.querySelectorAll('*').forEach(stripElementStyles);
            }
          }
        });
        if (mutation.type === 'attributes' && mutation.attributeName === 'style') {
          stripElementStyles(mutation.target);
        }
      });
    });
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['style'],
    });
  }

  function ensureStylesStripped() {
    stripAllInlineStyles();
    if (typeof requestAnimationFrame !== 'undefined') {
      requestAnimationFrame(function () {
        stripAllInlineStyles();
        requestAnimationFrame(stripAllInlineStyles);
      });
    }
    setTimeout(stripAllInlineStyles, 10);
  }

  ensureStylesStripped();

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () {
      ensureStylesStripped();
      observeForNewContent();
    });
  } else {
    setTimeout(function () {
      ensureStylesStripped();
      observeForNewContent();
    }, 0);
  }

  window.addEventListener('load', ensureStylesStripped);

  // Shrink-to-fit.
  //
  // Marketing email is authored at a fixed desktop width: 600-800px tables,
  // columns pinned with `min-width`, images sized to the template. None of
  // that reflows, so on a phone the body lays out at its authored width and
  // overflows sideways, and the height we measure belongs to that wide
  // layout. The reader then scrolls through a very tall email of which only
  // the left slice is visible. Scaling the whole body down to the viewport
  // width is what native mail clients do and it leaves the design intact.
  //
  // A transform does not affect layout, so the scaled content keeps its
  // unscaled height in the flow. .fe-email-viewport gets an explicit height
  // so the document, and the height we report, match what is painted.

  // Below this, text would be too small to read; let the email scroll
  // sideways instead of shrinking it into illegibility.
  var FIT_MIN_SCALE = 0.35;
  // Sub-pixel rounding should not trigger a scale.
  var FIT_SLACK_PX = 2;

  function fitToViewport() {
    var viewport = document.querySelector('.fe-email-viewport');
    var content = document.querySelector('.fe-email-content');
    if (!viewport || !content) return;

    // Measure the natural layout, free of any scale applied on a prior pass.
    content.style.transform = '';
    content.style.width = '';
    content.style.maxWidth = '';
    viewport.style.height = '';

    var available = document.documentElement.clientWidth || viewport.clientWidth || 0;
    var natural = Math.max(content.scrollWidth, content.offsetWidth);
    if (available <= 0 || natural <= 0) return;
    if (natural <= available + FIT_SLACK_PX) return;

    var scale = Math.max(available / natural, FIT_MIN_SCALE);

    // Pin the width so the scale is measured against a stable layout rather
    // than against .fe-email-content's own max-width clamp.
    content.style.width = natural + 'px';
    content.style.maxWidth = 'none';
    content.style.transformOrigin = '0 0';
    content.style.transform = 'scale(' + scale + ')';
    viewport.style.height = Math.ceil(content.offsetHeight * scale) + 'px';
  }

  function reportHeight() {
    fitToViewport();
    var box =
      document.querySelector('.fe-email-viewport') || document.querySelector('.fe-email-content');
    var boxHeight = box ? box.getBoundingClientRect().height : 0;
    // Not the root element's scrollHeight: inside an iframe that is at least
    // the frame's own height, so the reported height could grow but never
    // shrink (a short email kept a tall frame, a collapsed quote kept its
    // space).
    var height = Math.max(boxHeight, document.body.scrollHeight, document.body.offsetHeight);
    height = Math.max(Math.ceil(height), 50);
    parent.postMessage(
      { type: 'height', payload: { height: height, token: TOKEN } },
      TARGET_ORIGIN,
    );
  }

  // The script sits at the end of the body, so the content is parsed: fit and
  // measure now, before the first paint, then keep re-measuring as images and
  // fonts land.
  reportHeight();
  postReady();
  HEIGHT_REPORT_DELAYS.forEach(function (delay) {
    setTimeout(reportHeight, delay);
  });

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', reportHeight);
  }
  window.addEventListener('load', reportHeight);

  if (typeof ResizeObserver !== 'undefined') {
    var ro = new ResizeObserver(function () {
      clearTimeout(ro._timeout);
      ro._timeout = setTimeout(reportHeight, 16);
    });
    ro.observe(document.body);
    var content = document.querySelector('.fe-email-content');
    if (content) ro.observe(content);
    var viewport = document.querySelector('.fe-email-viewport');
    if (viewport) ro.observe(viewport);
  } else {
    setInterval(reportHeight, 500);
  }

  // Rotation and reader-pane resizes change the width we fit against. Each
  // pass forces a reflow, so coalesce the burst a drag or a rotation emits.
  var resizeTimeout = null;
  function reportHeightSoon(delay) {
    clearTimeout(resizeTimeout);
    resizeTimeout = setTimeout(reportHeight, delay);
  }

  window.addEventListener('resize', function () {
    reportHeightSoon(100);
  });
  window.addEventListener('orientationchange', function () {
    // The viewport reports its new width a frame or two after the event.
    reportHeightSoon(250);
  });

  document.querySelectorAll('img').forEach(function (img) {
    if (!img.complete) {
      img.addEventListener('load', reportHeight);
      img.addEventListener('error', reportHeight);
    }
  });

  // Quote toggle — registered before the link handler so a click on the
  // toggle always resolves to a toggle, even when the email HTML wraps the
  // quote section in an anchor.
  document.addEventListener(
    'click',
    function (e) {
      var toggle = e.target.closest ? e.target.closest('.fe-quote-toggle') : null;
      if (!toggle) return;

      e.preventDefault();
      e.stopPropagation();
      if (typeof e.stopImmediatePropagation === 'function') {
        e.stopImmediatePropagation();
      }

      var wrapper = toggle.closest('.fe-quote-wrapper');
      if (!wrapper) return;

      var isCollapsed = wrapper.classList.contains('fe-quote-collapsed');
      wrapper.classList.toggle('fe-quote-collapsed');

      var label = toggle.querySelector('.fe-quote-label');
      if (label) {
        label.textContent = isCollapsed
          ? toggle.getAttribute('data-hide') || 'Hide quoted text'
          : toggle.getAttribute('data-show') || 'Show quoted text';
      }

      setTimeout(reportHeight, 50);
      setTimeout(reportHeight, 350);
    },
    true,
  );

  // A link's visible text, shortened: the parent compares it with where the
  // link really goes.
  function linkText(link) {
    return (link.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 200);
  }

  // Link click interception. Forwarded to parent for external open / compose.
  document.addEventListener(
    'click',
    function (e) {
      if (e.target.closest && e.target.closest('.fe-quote-toggle')) return;
      var link = e.target.closest('a, area');
      if (link && link.href) {
        e.preventDefault();
        e.stopPropagation();
        var url = link.href;
        var isMailto = url.toLowerCase().startsWith('mailto:');
        parent.postMessage(
          {
            type: 'link',
            payload: { url: url, isMailto: isMailto, text: linkText(link) },
          },
          TARGET_ORIGIN,
        );
      }
    },
    true,
  );

  // Link hover and keyboard focus: tell the parent which link is under the
  // pointer so it can show the full destination in its status bar. The
  // desktop app has no browser status bar and the email cannot draw outside
  // its sandbox, so this relay is the only way the user sees a target before
  // clicking. One message per anchor; leaving posts a single end message.
  (function () {
    var hovered = null;

    function describe(link) {
      return {
        url: link.href,
        text: linkText(link),
      };
    }

    function begin(link) {
      if (link === hovered) return;
      hovered = link;
      parent.postMessage({ type: 'link-hover', payload: describe(link) }, TARGET_ORIGIN);
    }

    function end(link) {
      if (link && link !== hovered) return;
      if (!hovered) return;
      hovered = null;
      parent.postMessage({ type: 'link-hover-end', payload: {} }, TARGET_ORIGIN);
    }

    function anchorFrom(target) {
      return target && target.closest ? target.closest('a[href], area[href]') : null;
    }

    document.addEventListener(
      'mouseover',
      function (e) {
        var link = anchorFrom(e.target);
        if (link) begin(link);
        else end(null);
      },
      true,
    );

    document.addEventListener(
      'mouseout',
      function (e) {
        var link = anchorFrom(e.target);
        if (!link) return;
        // Moving between descendants of the same anchor is not a leave.
        var next = anchorFrom(e.relatedTarget);
        if (next === link) return;
        end(link);
      },
      true,
    );

    document.addEventListener(
      'focusin',
      function (e) {
        var link = anchorFrom(e.target);
        if (link) begin(link);
      },
      true,
    );

    document.addEventListener(
      'focusout',
      function (e) {
        var link = anchorFrom(e.target);
        if (link) end(link);
      },
      true,
    );

    // Leaving the document (the pointer crossed out of the iframe) ends the
    // preview even when no mouseout reached an anchor.
    document.addEventListener(
      'mouseleave',
      function () {
        end(null);
      },
      true,
    );
    window.addEventListener('blur', function () {
      end(null);
    });
  })();

  // Keyboard relay. A click in the email gives this document the focus, and
  // key presses then never reach the app's document, where its shortcuts
  // listen: r, a, f, ? and the rest did nothing until something in the app
  // was focused again. Each press and release is posted to the parent, which
  // dispatches it as its own.
  //
  // Not relayed: plain typing in a field of the email, text an input method
  // is still composing, and the keys that read the email itself (Tab, Enter,
  // Space, the arrows and the paging keys), which scroll, move between its
  // links and follow them.
  //
  // The parent says which key presses it handles; for those the browser's own
  // action is prevented here (Ctrl+P, Ctrl+F, F5), as it is when the press
  // lands in the app's document. Some of them are the field's own in a field
  // (Ctrl+Z undoes typing there), and those are left to the field.
  (function () {
    var handled = [];
    var notInFields = [];
    var READING_KEYS = [
      'Tab',
      'Enter',
      ' ',
      'ArrowUp',
      'ArrowDown',
      'ArrowLeft',
      'ArrowRight',
      'PageUp',
      'PageDown',
      'Home',
      'End',
    ];

    window.addEventListener('message', function (e) {
      if (e.source !== parent) return;
      var data = e.data;
      if (!data || data.type !== 'shortcuts' || !Array.isArray(data.keys)) return;
      var strings = function (list) {
        return (Array.isArray(list) ? list : [])
          .filter(function (key) {
            return typeof key === 'string';
          })
          .slice(0, 500);
      };
      handled = strings(data.keys);
      notInFields = strings(data.notInFields);
    });

    function isField(target) {
      if (!target || !target.tagName) return false;
      var tag = target.tagName.toLowerCase();
      return tag === 'input' || tag === 'textarea' || tag === 'select' || target.isContentEditable;
    }

    // A key press as the parent lists the ones it handles: "ctrl+p",
    // "shift+?", "f5" (Command counts as Ctrl).
    function comboOf(e) {
      return (
        (e.ctrlKey || e.metaKey ? 'ctrl+' : '') +
        (e.altKey ? 'alt+' : '') +
        (e.shiftKey ? 'shift+' : '') +
        String(e.key || '').toLowerCase()
      );
    }

    function relay(e) {
      if (e.isComposing || e.keyCode === 229) return;
      var modified = e.ctrlKey || e.metaKey || e.altKey;
      if (!modified && (isField(e.target) || READING_KEYS.indexOf(e.key) !== -1)) return;
      if (isField(e.target) && notInFields.indexOf(comboOf(e)) !== -1) return;
      if (e.type === 'keydown' && handled.indexOf(comboOf(e)) !== -1) e.preventDefault();
      parent.postMessage(
        {
          type: 'key',
          payload: {
            token: TOKEN,
            type: e.type,
            key: e.key,
            code: e.code,
            keyCode: e.keyCode,
            ctrlKey: e.ctrlKey,
            metaKey: e.metaKey,
            altKey: e.altKey,
            shiftKey: e.shiftKey,
            repeat: e.repeat,
          },
        },
        TARGET_ORIGIN,
      );
    }

    document.addEventListener('keydown', relay);
    document.addEventListener('keyup', relay);
  })();

  // Block form submissions — forward to parent for logging.
  document.addEventListener(
    'submit',
    function (e) {
      e.preventDefault();
      e.stopPropagation();
      var form = e.target;
      var formData = {};
      try {
        new FormData(form).forEach(function (value, key) {
          formData[key] = value;
        });
      } catch {
        // Ignore FormData errors
      }
      parent.postMessage(
        {
          type: 'form',
          payload: {
            action: form.action || '',
            method: form.method || 'get',
            data: formData,
          },
        },
        TARGET_ORIGIN,
      );
    },
    true,
  );

  // Horizontal swipe forwarding for mobile navigation.
  (function () {
    var swipeStartX = 0;
    var swipeStartY = 0;
    var swipeActive = false;
    var swipeDirection = null;

    document.addEventListener(
      'touchstart',
      function (e) {
        if (!e.touches || e.touches.length !== 1) return;
        swipeStartX = e.touches[0].clientX;
        swipeStartY = e.touches[0].clientY;
        swipeActive = false;
        swipeDirection = null;
        parent.postMessage(
          { type: 'swipe', payload: { phase: 'start', x: swipeStartX, y: swipeStartY } },
          TARGET_ORIGIN,
        );
      },
      { passive: true },
    );

    document.addEventListener(
      'touchmove',
      function (e) {
        if (!e.touches || e.touches.length !== 1 || !swipeStartX) return;
        var dx = e.touches[0].clientX - swipeStartX;
        var dy = e.touches[0].clientY - swipeStartY;
        if (!swipeActive && Math.abs(dx) > 15 && Math.abs(dx) > Math.abs(dy) * 2) {
          swipeActive = true;
          swipeDirection = dx > 0 ? 'right' : 'left';
        }
        if (swipeActive) {
          parent.postMessage(
            { type: 'swipe', payload: { phase: 'move', dx: dx, dy: dy } },
            TARGET_ORIGIN,
          );
        }
      },
      { passive: true },
    );

    document.addEventListener(
      'touchend',
      function () {
        parent.postMessage(
          {
            type: 'swipe',
            payload: { phase: 'end', active: swipeActive, direction: swipeDirection },
          },
          TARGET_ORIGIN,
        );
        swipeStartX = 0;
        swipeStartY = 0;
        swipeActive = false;
        swipeDirection = null;
      },
      { passive: true },
    );
  })();

  // Find in message. The parent sends the text to look for and which match
  // is the current one; every match is wrapped in a <mark> and the answer
  // says how many there are and where the current one sits, so the parent
  // can scroll to it (the frame is as tall as the email and never scrolls
  // by itself). An empty query takes the marks out again.
  (function () {
    var MAX_MATCHES = 2000;
    var SKIPPED = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, TEMPLATE: 1 };
    var query = '';
    var marks = [];
    var styled = false;

    // A rule, not inline styles: the runtime strips inline colours.
    function addStyle() {
      if (styled) return;
      styled = true;
      var style = document.createElement('style');
      style.textContent =
        'mark[data-fe-find]{background:#ffe066 !important;color:#111 !important;padding:0 !important;}' +
        'mark[data-fe-find="current"]{background:#ff9632 !important;}';
      (document.head || document.documentElement).appendChild(style);
    }

    function shown(el) {
      for (var node = el; node && node.nodeType === 1; node = node.parentNode) {
        if (node.hidden || getComputedStyle(node).display === 'none') return false;
      }
      return true;
    }

    function clear() {
      var parents = [];
      marks.forEach(function (mark) {
        var parentNode = mark.parentNode;
        if (!parentNode) return;
        parentNode.replaceChild(document.createTextNode(mark.textContent || ''), mark);
        if (parents.indexOf(parentNode) === -1) parents.push(parentNode);
      });
      parents.forEach(function (parentNode) {
        parentNode.normalize();
      });
      marks = [];
    }

    function build(text) {
      clear();
      query = text;
      if (!text || !document.body) return;
      var needle = text.toLowerCase();
      var walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, null);
      var found = [];
      var node;
      while ((node = walker.nextNode())) {
        var holder = node.parentNode;
        if (!holder || SKIPPED[holder.nodeName]) continue;
        var value = node.nodeValue || '';
        var lower = value.toLowerCase();
        // A few letters change length when lowered, and the positions would
        // then point at the wrong text.
        if (lower.length !== value.length || lower.indexOf(needle) === -1) continue;
        if (!shown(holder)) continue;
        found.push(node);
      }
      addStyle();
      for (var i = 0; i < found.length && marks.length < MAX_MATCHES; i++) {
        var rest = found[i];
        for (;;) {
          var at = (rest.nodeValue || '').toLowerCase().indexOf(needle);
          if (at === -1 || marks.length >= MAX_MATCHES) break;
          var hit = rest.splitText(at);
          rest = hit.splitText(needle.length);
          var mark = document.createElement('mark');
          mark.setAttribute('data-fe-find', '');
          hit.parentNode.replaceChild(mark, hit);
          mark.appendChild(hit);
          marks.push(mark);
        }
      }
    }

    window.addEventListener('message', function (e) {
      if (e.source !== parent) return;
      var data = e.data;
      if (!data || data.type !== 'find') return;
      var text = typeof data.query === 'string' ? data.query.slice(0, 200) : '';
      if (text !== query) build(text);
      var current = typeof data.current === 'number' ? data.current : -1;
      var top = null;
      marks.forEach(function (mark, index) {
        mark.setAttribute('data-fe-find', index === current ? 'current' : '');
        if (index === current) {
          var box = mark.getBoundingClientRect();
          top = box.top + box.height / 2;
        }
      });
      parent.postMessage(
        {
          type: 'find-result',
          payload: { token: TOKEN, query: text, count: marks.length, current: current, top: top },
        },
        TARGET_ORIGIN,
      );
    });
  })();

  // Text selected in the email: its words and where they are, so the reader
  // can offer "Add as task" beside them. The parent cannot read a selection
  // inside this sandbox. Sent when a selection ends (mouse up, or a key that
  // extends it), and once more when it is cleared.
  (function () {
    var last = '';

    function report() {
      var text = '';
      var rect = null;
      try {
        var selection = window.getSelection();
        if (selection && !selection.isCollapsed && selection.rangeCount) {
          text = String(selection.toString() || '')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 500);
          var box = selection.getRangeAt(0).getBoundingClientRect();
          rect = { top: box.top, left: box.left, width: box.width, height: box.height };
        }
      } catch {
        text = '';
      }
      if (text.length < 3) text = '';
      if (!text && !last) return;
      last = text;
      parent.postMessage(
        { type: 'selection', payload: { token: TOKEN, text: text, rect: text ? rect : null } },
        TARGET_ORIGIN,
      );
    }

    document.addEventListener('mouseup', function () {
      setTimeout(report, 0);
    });
    document.addEventListener('keyup', function (e) {
      if (e.shiftKey || e.key === 'Shift') report();
    });
    document.addEventListener('selectionchange', function () {
      // Only a cleared selection: a growing one is reported when it ends.
      var selection = window.getSelection();
      if (last && (!selection || selection.isCollapsed)) report();
    });
  })();
})();
