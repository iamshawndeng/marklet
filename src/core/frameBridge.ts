/**
 * Marklet core · Cross-origin iframe bridge (pure postMessage, zero chrome.* APIs)
 *
 * Enables element picking, anchor resolution, live pin tracking, scroll-to-focus,
 * and click-outside/keyboard forwarding across cross-origin <iframe> boundaries.
 * Same-origin / srcdoc iframes are handled directly by anchor.ts; this bridge
 * activates only for cross-origin subframes where `window.top.document` is inaccessible.
 */
import type { ElementAnchor } from '../adapters/types';
import {
  buildFrameSelector,
  describeElement,
  detectOverlayContext,
  findViewTrigger,
  firstVisibleChild,
  generateAnchor,
  getTestId,
  isStableId,
  resolveAnchor,
} from './anchor';

const MARKLET_FRAME_MAGIC = '__markletFrameV1';
const SUBFRAME_CURSOR_ID = 'marklet-subframe-cursor';
const BLOCKED_EVENTS = ['mousedown', 'mouseup', 'pointerdown', 'pointerup', 'dblclick', 'contextmenu', 'auxclick'] as const;

export interface RectLike {
  left: number;
  top: number;
  width: number;
  height: number;
}

export type RemoteHiddenReason = 'scrolled' | 'occluded' | 'hidden-overlay' | 'hidden';

export interface RemoteAnchorState {
  id: string;
  found: boolean;
  rect?: RectLike;
  hiddenReason?: RemoteHiddenReason;
}

export interface RemoteHoverPayload {
  rect: RectLike;
  label: string;
  hint: string;
  iframe: HTMLIFrameElement;
  frameSelector: string;
}

export interface RemotePickPayload {
  anchor: ElementAnchor;
  rect: DOMRect;
  iframe: HTMLIFrameElement;
  frameSelector: string;
}

export interface RemoteResolvedPin {
  id: string;
  found: boolean;
  rect: DOMRect | null;
  hiddenReason?: RemoteHiddenReason;
  iframe: HTMLIFrameElement;
  frameSelector: string;
}

type ToSubframeMsg =
  | { [MARKLET_FRAME_MAGIC]: true; type: 'PING' }
  | { [MARKLET_FRAME_MAGIC]: true; type: 'START_PICK' }
  | { [MARKLET_FRAME_MAGIC]: true; type: 'STOP_PICK' }
  | { [MARKLET_FRAME_MAGIC]: true; type: 'PICK_KEY'; key: 'ArrowUp' | 'ArrowDown' | 'Enter' }
  | { [MARKLET_FRAME_MAGIC]: true; type: 'SYNC_ANCHORS'; items: Array<{ id: string; anchor: ElementAnchor }> }
  | { [MARKLET_FRAME_MAGIC]: true; type: 'FOCUS_ANCHOR'; id: string }
  | { [MARKLET_FRAME_MAGIC]: true; type: 'SWITCH_VIEW_AND_FOCUS'; id: string; anchor: ElementAnchor };

type ToTopMsg =
  | { [MARKLET_FRAME_MAGIC]: true; type: 'HELLO' }
  | { [MARKLET_FRAME_MAGIC]: true; type: 'HOVER'; rect: RectLike | null; label?: string; hint?: string }
  | { [MARKLET_FRAME_MAGIC]: true; type: 'PICK'; anchor: ElementAnchor; rect: RectLike }
  | { [MARKLET_FRAME_MAGIC]: true; type: 'CANCEL_PICK' }
  | { [MARKLET_FRAME_MAGIC]: true; type: 'ANCHOR_RECTS'; states: RemoteAnchorState[] }
  | { [MARKLET_FRAME_MAGIC]: true; type: 'SUBFRAME_MOUSEDOWN' }
  | {
      [MARKLET_FRAME_MAGIC]: true;
      type: 'SUBFRAME_KEY';
      key: string;
      code: string;
      altKey: boolean;
      shiftKey: boolean;
      ctrlKey: boolean;
      metaKey: boolean;
    };

function isBridgeMsg(data: unknown): data is ToTopMsg | ToSubframeMsg {
  return Boolean(data && typeof data === 'object' && (data as Record<string, unknown>)[MARKLET_FRAME_MAGIC] === true);
}

/** Map a subframe-viewport rect into top-viewport coordinates using its host <iframe>. */
export function mapRectFromFrame(rect: RectLike, iframe: HTMLIFrameElement): DOMRect {
  const fr = iframe.getBoundingClientRect();
  const cs = window.getComputedStyle(iframe);
  const borderL = parseFloat(cs.borderLeftWidth) || 0;
  const borderT = parseFloat(cs.borderTopWidth) || 0;
  const padL = parseFloat(cs.paddingLeft) || 0;
  const padT = parseFloat(cs.paddingTop) || 0;
  const ow = iframe.offsetWidth;
  const oh = iframe.offsetHeight;
  const scaleX = ow > 0 ? fr.width / ow : 1;
  const scaleY = oh > 0 ? fr.height / oh : 1;

  return new DOMRect(
    fr.left + (borderL + padL + rect.left) * scaleX,
    fr.top + (borderT + padT + rect.top) * scaleY,
    rect.width * scaleX,
    rect.height * scaleY,
  );
}

/* ================================================================== */
/* Top-frame coordinator                                              */
/* ================================================================== */

interface FrameEntry {
  win: Window;
  iframe: HTMLIFrameElement;
  frameSelector: string;
}

export interface TopFrameBridgeCallbacks {
  onHover?: (payload: RemoteHoverPayload | null) => void;
  onPick?: (payload: RemotePickPayload) => void;
  onCancelPick?: () => void;
  onRemotePinsUpdate?: () => void;
  onSubframeMouseDown?: () => void;
  onSubframeKey?: (e: {
    key: string;
    code: string;
    altKey: boolean;
    shiftKey: boolean;
    ctrlKey: boolean;
    metaKey: boolean;
  }) => void;
}

export class TopFrameBridge {
  private frames = new Map<Window, FrameEntry>();
  private rawStates = new Map<Window, RemoteAnchorState[]>();
  private callbacks: TopFrameBridgeCallbacks = {};
  private picking = false;
  private activeHoverWin: Window | null = null;
  private syncedItems: Array<{ id: string; anchor: ElementAnchor }> = [];
  private started = false;

  setCallbacks(cb: TopFrameBridgeCallbacks): void {
    this.callbacks = cb;
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    window.addEventListener('message', this.onMessage);
    this.pingAllFrames();
  }

  stop(): void {
    if (!this.started) return;
    this.started = false;
    window.removeEventListener('message', this.onMessage);
    this.frames.clear();
    this.rawStates.clear();
  }

  pingAllFrames(): void {
    for (const iframe of Array.from(document.querySelectorAll('iframe'))) {
      try {
        iframe.contentWindow?.postMessage({ [MARKLET_FRAME_MAGIC]: true, type: 'PING' } satisfies ToSubframeMsg, '*');
      } catch {
        /* ignore */
      }
    }
  }

  setPicking(active: boolean): void {
    this.picking = active;
    if (!active) this.activeHoverWin = null;
    if (active) this.pingAllFrames();
    const msg: ToSubframeMsg = active
      ? { [MARKLET_FRAME_MAGIC]: true, type: 'START_PICK' }
      : { [MARKLET_FRAME_MAGIC]: true, type: 'STOP_PICK' };
    this.broadcast(msg);
  }

  /** Forward ↑ / ↓ / Enter from the top window to whichever cross-origin iframe is currently hovered. */
  sendPickKey(key: 'ArrowUp' | 'ArrowDown' | 'Enter'): boolean {
    if (!this.picking || !this.activeHoverWin) return false;
    const entry = this.frames.get(this.activeHoverWin);
    if (!entry || !entry.iframe.isConnected) {
      this.activeHoverWin = null;
      return false;
    }
    this.post(entry.win, { [MARKLET_FRAME_MAGIC]: true, type: 'PICK_KEY', key });
    return true;
  }

  syncAnchors(items: Array<{ id: string; anchor: ElementAnchor }>): void {
    this.syncedItems = items;
    for (const entry of this.frames.values()) {
      this.sendAnchorsToFrame(entry);
    }
  }

  focusAnchor(id: string): boolean {
    for (const [win, states] of this.rawStates.entries()) {
      const hit = states.find((s) => s.id === id && s.found);
      if (hit) {
        const entry = this.frames.get(win);
        if (entry?.iframe.isConnected) {
          const fr = entry.iframe.getBoundingClientRect();
          if (fr.bottom <= 0 || fr.top >= window.innerHeight) {
            entry.iframe.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
          }
        }
        this.post(win, { [MARKLET_FRAME_MAGIC]: true, type: 'FOCUS_ANCHOR', id });
        return true;
      }
    }
    return false;
  }

  /** Ask the containing cross-origin iframe to click the recorded SPA tab trigger and scroll to `id`. */
  switchViewAndFocus(id: string, anchor: ElementAnchor): boolean {
    if (!anchor.viewContext) return false;
    let sent = false;
    for (const entry of this.frames.values()) {
      if (!entry.iframe.isConnected) continue;
      if (anchor.framePath?.length && anchor.framePath[0] !== entry.frameSelector && this.frames.size > 1) {
        continue;
      }
      const fr = entry.iframe.getBoundingClientRect();
      if (fr.bottom <= 0 || fr.top >= window.innerHeight) {
        entry.iframe.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }
      this.post(entry.win, { [MARKLET_FRAME_MAGIC]: true, type: 'SWITCH_VIEW_AND_FOCUS', id, anchor });
      sent = true;
    }
    return sent;
  }

  /** Return all currently resolved cross-origin pins mapped to top-viewport coordinates. */
  getResolvedPins(): Map<string, RemoteResolvedPin> {
    const out = new Map<string, RemoteResolvedPin>();
    for (const [win, states] of this.rawStates.entries()) {
      const entry = this.frames.get(win);
      if (!entry || !entry.iframe.isConnected) continue;
      const fr = entry.iframe.getBoundingClientRect();
      for (const s of states) {
        let rect: DOMRect | null = null;
        let hiddenReason = s.hiddenReason;
        if (s.found && s.rect) {
          rect = mapRectFromFrame(s.rect, entry.iframe);
          // Clip check against the containing iframe bounds
          if (
            !hiddenReason &&
            (fr.width === 0 ||
              fr.height === 0 ||
              rect.bottom <= fr.top ||
              rect.top >= fr.bottom ||
              rect.right <= fr.left ||
              rect.left >= fr.right)
          ) {
            hiddenReason = 'scrolled';
          }
        }
        out.set(s.id, {
          id: s.id,
          found: s.found,
          rect,
          hiddenReason,
          iframe: entry.iframe,
          frameSelector: entry.frameSelector,
        });
      }
    }
    return out;
  }

  hasRegisteredFrame(iframe: HTMLIFrameElement): boolean {
    for (const entry of this.frames.values()) {
      if (entry.iframe === iframe) return true;
    }
    return false;
  }

  /* ---------------- internals ---------------- */

  private post(win: Window, msg: ToSubframeMsg): void {
    try {
      win.postMessage(msg, '*');
    } catch {
      /* ignore */
    }
  }

  private broadcast(msg: ToSubframeMsg): void {
    for (const entry of this.frames.values()) {
      if (!entry.iframe.isConnected) continue;
      this.post(entry.win, msg);
    }
  }

  private resolveEntry(source: MessageEventSource | null): FrameEntry | null {
    if (!source || source === window) return null;
    const win = source as Window;
    const existing = this.frames.get(win);
    if (existing && existing.iframe.isConnected) {
      existing.frameSelector = buildFrameSelector(existing.iframe);
      return existing;
    }
    for (const iframe of Array.from(document.querySelectorAll('iframe'))) {
      if (iframe.contentWindow === win) {
        const entry: FrameEntry = {
          win,
          iframe,
          frameSelector: buildFrameSelector(iframe),
        };
        this.frames.set(win, entry);
        return entry;
      }
    }
    return null;
  }

  private sendAnchorsToFrame(entry: FrameEntry): void {
    if (!entry.iframe.isConnected) return;
    const matching = this.syncedItems.filter((item) => {
      if (item.anchor.framePath && item.anchor.framePath.length > 0) {
        return item.anchor.framePath[0] === entry.frameSelector || this.frames.size === 1;
      }
      // Fallback for legacy share links missing framePath: try resolving in cross-origin iframes
      return true;
    });
    this.post(entry.win, {
      [MARKLET_FRAME_MAGIC]: true,
      type: 'SYNC_ANCHORS',
      items: matching,
    });
  }

  private onMessage = (e: MessageEvent) => {
    if (!isBridgeMsg(e.data)) return;
    const msg = e.data as ToTopMsg;
    const entry = this.resolveEntry(e.source);
    if (!entry) return;

    if (msg.type === 'HELLO') {
      if (this.picking) {
        this.post(entry.win, { [MARKLET_FRAME_MAGIC]: true, type: 'START_PICK' });
      }
      if (this.syncedItems.length > 0) {
        this.sendAnchorsToFrame(entry);
      }
      return;
    }

    if (msg.type === 'HOVER') {
      if (!this.picking) return;
      if (!msg.rect) {
        if (this.activeHoverWin === entry.win) this.activeHoverWin = null;
        this.callbacks.onHover?.(null);
        return;
      }
      this.activeHoverWin = entry.win;
      this.callbacks.onHover?.({
        rect: msg.rect,
        label: msg.label ?? 'element',
        hint: msg.hint ?? 'selector',
        iframe: entry.iframe,
        frameSelector: entry.frameSelector,
      });
      return;
    }

    if (msg.type === 'PICK') {
      if (!this.picking) return;
      const topRect = mapRectFromFrame(msg.rect, entry.iframe);
      const de = document.documentElement;
      const body = document.body;
      const docWidth = Math.max(de.scrollWidth, body?.scrollWidth ?? 0, de.clientWidth, 1);
      const docHeight = Math.max(de.scrollHeight, body?.scrollHeight ?? 0, de.clientHeight, 1);
      const pageX = topRect.left + window.scrollX;
      const pageY = topRect.top + window.scrollY;
      const round = (n: number) => Math.round(n * 10000) / 10000;

      const anchor: ElementAnchor = {
        ...msg.anchor,
        framePath: [entry.frameSelector, ...(msg.anchor.framePath ?? [])],
        boundingBox: {
          pageX: Math.round(pageX),
          pageY: Math.round(pageY),
          width: Math.round(topRect.width),
          height: Math.round(topRect.height),
          xRatio: round(pageX / docWidth),
          yRatio: round(pageY / docHeight),
          widthRatio: round(topRect.width / docWidth),
          heightRatio: round(topRect.height / docHeight),
          docWidth,
          docHeight,
          viewportWidth: window.innerWidth,
          viewportHeight: window.innerHeight,
        },
      };
      this.callbacks.onPick?.({
        anchor,
        rect: topRect,
        iframe: entry.iframe,
        frameSelector: entry.frameSelector,
      });
      return;
    }

    if (msg.type === 'CANCEL_PICK') {
      if (this.picking) this.callbacks.onCancelPick?.();
      return;
    }

    if (msg.type === 'ANCHOR_RECTS') {
      this.rawStates.set(entry.win, msg.states);
      this.callbacks.onRemotePinsUpdate?.();
      return;
    }

    if (msg.type === 'SUBFRAME_MOUSEDOWN') {
      this.callbacks.onSubframeMouseDown?.();
      return;
    }

    if (msg.type === 'SUBFRAME_KEY') {
      this.callbacks.onSubframeKey?.({
        key: msg.key,
        code: msg.code,
        altKey: msg.altKey,
        shiftKey: msg.shiftKey,
        ctrlKey: msg.ctrlKey,
        metaKey: msg.metaKey,
      });
    }
  };
}

/** Singleton top-frame bridge shared by ElementPicker and OverlayApp. */
export const topFrameBridge = new TopFrameBridge();

/* ================================================================== */
/* Subframe agent (runs ONLY inside cross-origin <iframe>s)           */
/* ================================================================== */

function toRectLike(r: DOMRect): RectLike {
  return { left: r.left, top: r.top, width: r.width, height: r.height };
}

function isEditableTarget(target: EventTarget | undefined): boolean {
  const el = target as HTMLElement | undefined;
  if (!el || el.nodeType !== 1) return false;
  return /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) || el.isContentEditable;
}

function isSubframeElementClipped(el: Element, rect: DOMRect): boolean {
  let parent = el.parentElement;
  while (parent && parent !== document.body && parent !== document.documentElement) {
    const style = window.getComputedStyle(parent);
    const ox = style.overflowX;
    const oy = style.overflowY;
    if (
      ox === 'hidden' || ox === 'scroll' || ox === 'auto' || ox === 'clip' ||
      oy === 'hidden' || oy === 'scroll' || oy === 'auto' || oy === 'clip'
    ) {
      const pr = parent.getBoundingClientRect();
      if (rect.bottom <= pr.top || rect.top >= pr.bottom || rect.right <= pr.left || rect.left >= pr.right) {
        return true;
      }
    }
    parent = parent.parentElement;
  }
  return false;
}

function isSubframeElementVisible(el: Element, rect: DOMRect): RemoteHiddenReason | undefined {
  if (rect.width === 0 && rect.height === 0) {
    return detectOverlayContext(el) ? 'hidden-overlay' : 'hidden';
  }
  if (rect.bottom <= 0 || rect.top >= window.innerHeight || rect.right <= 0 || rect.left >= window.innerWidth) {
    return 'scrolled';
  }
  if (isSubframeElementClipped(el, rect)) {
    return 'scrolled';
  }
  if (typeof document.elementsFromPoint === 'function') {
    const cx = Math.max(0, Math.min(window.innerWidth - 1, (rect.left + rect.right) / 2));
    const cy = Math.max(0, Math.min(window.innerHeight - 1, (rect.top + rect.bottom) / 2));
    const top = document.elementsFromPoint(cx, cy)[0];
    if (top && top !== el && !el.contains(top)) {
      const overlay = top.closest('dialog[open], [role="dialog"], [aria-modal="true"], .modal-backdrop, .drawer-backdrop, .modal, .drawer');
      if (overlay && !overlay.contains(el)) return 'occluded';
    }
  }
  return undefined;
}

export function startSubframeAgent(): void {
  if (window.top === window) return;
  const g = window as unknown as { __markletSubframeAgentStarted?: boolean };
  if (g.__markletSubframeAgentStarted) {
    // Re-announce to top frame on re-injection
    try {
      window.top?.postMessage({ [MARKLET_FRAME_MAGIC]: true, type: 'HELLO' } satisfies ToTopMsg, '*');
    } catch {
      /* ignore */
    }
    return;
  }
  g.__markletSubframeAgentStarted = true;

  let picking = false;
  let current: Element | null = null;
  let childStack: Element[] = [];
  let trackedItems: Array<{ id: string; anchor: ElementAnchor }> = [];
  let resolvedEls = new Map<string, Element | null>();
  let emitRaf = 0;
  let resolveTimer: number | undefined;
  let mo: MutationObserver | null = null;

  const postToTop = (msg: ToTopMsg) => {
    try {
      window.top?.postMessage(msg, '*');
    } catch {
      /* ignore */
    }
  };

  const setCursor = (on: boolean) => {
    const existing = document.getElementById(SUBFRAME_CURSOR_ID);
    if (!on) {
      existing?.remove();
      return;
    }
    if (existing) return;
    const style = document.createElement('style');
    style.id = SUBFRAME_CURSOR_ID;
    style.textContent = '*{cursor:crosshair !important}';
    (document.head ?? document.documentElement).appendChild(style);
  };

  const emitHover = (el: Element | null) => {
    current = el;
    if (!el || !el.isConnected) {
      postToTop({ [MARKLET_FRAME_MAGIC]: true, type: 'HOVER', rect: null });
      return;
    }
    const tid = getTestId(el);
    const hint = tid ? 'testid' : el.id && isStableId(el.id) ? 'id' : 'selector';
    postToTop({
      [MARKLET_FRAME_MAGIC]: true,
      type: 'HOVER',
      rect: toRectLike(el.getBoundingClientRect()),
      label: describeElement(el),
      hint,
    });
  };

  const targetOf = (e: Event): Element | null => {
    const t = e.composedPath()[0];
    if (!t || (t as Node).nodeType !== 1) return null;
    const el = t as Element;
    if (el.tagName === 'HTML' || el.tagName === 'BODY') return null;
    return el;
  };

  const onMove = (e: MouseEvent) => {
    const t = targetOf(e);
    if (t !== current) {
      childStack = [];
      emitHover(t);
    }
  };

  const onMouseLeave = () => {
    if (picking) emitHover(null);
  };

  const block = (e: Event) => {
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
  };

  const pickElement = (el: Element) => {
    const anchor = generateAnchor(el, document);
    const rect = toRectLike(el.getBoundingClientRect());
    stopPick();
    postToTop({ [MARKLET_FRAME_MAGIC]: true, type: 'PICK', anchor, rect });
  };

  const onClick = (e: MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
    const el = current ?? targetOf(e);
    if (!el) return;
    pickElement(el);
  };

  const applyPickKey = (key: 'ArrowUp' | 'ArrowDown' | 'Enter') => {
    if (!current || !current.isConnected) return;
    if (key === 'ArrowUp') {
      const parent = current.parentElement;
      if (parent && parent.tagName !== 'BODY' && parent.tagName !== 'HTML') {
        childStack.push(current);
        emitHover(parent);
      }
    } else if (key === 'ArrowDown') {
      const child = childStack.pop() ?? firstVisibleChild(current);
      if (child) {
        emitHover(child);
      }
    } else if (key === 'Enter') {
      pickElement(current);
    }
  };

  const onPickKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      stopPick();
      postToTop({ [MARKLET_FRAME_MAGIC]: true, type: 'CANCEL_PICK' });
      return;
    }
    if (!current) return;
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown' || e.key === 'Enter') {
      e.preventDefault();
      e.stopPropagation();
      applyPickKey(e.key);
    }
  };

  const onPickScroll = () => {
    if (picking && current) emitHover(current);
  };

  const startPick = () => {
    if (picking) return;
    picking = true;
    window.addEventListener('mousemove', onMove, true);
    document.addEventListener('mouseleave', onMouseLeave);
    window.addEventListener('click', onClick, true);
    window.addEventListener('keydown', onPickKey, true);
    window.addEventListener('scroll', onPickScroll, true);
    window.addEventListener('resize', onPickScroll);
    BLOCKED_EVENTS.forEach((t) => window.addEventListener(t, block, true));
    setCursor(true);
  };

  const stopPick = () => {
    if (!picking) return;
    picking = false;
    window.removeEventListener('mousemove', onMove, true);
    document.removeEventListener('mouseleave', onMouseLeave);
    window.removeEventListener('click', onClick, true);
    window.removeEventListener('keydown', onPickKey, true);
    window.removeEventListener('scroll', onPickScroll, true);
    window.removeEventListener('resize', onPickScroll);
    BLOCKED_EVENTS.forEach((t) => window.removeEventListener(t, block, true));
    setCursor(false);
    current = null;
    childStack = [];
  };

  const resolveAllTracked = () => {
    resolvedEls = new Map();
    for (const item of trackedItems) {
      const localAnchor: ElementAnchor = {
        ...item.anchor,
        framePath: item.anchor.framePath && item.anchor.framePath.length > 1 ? item.anchor.framePath.slice(1) : undefined,
      };
      const res = resolveAnchor(localAnchor, document);
      resolvedEls.set(item.id, res.element);
    }
  };

  const emitAnchorRects = () => {
    if (trackedItems.length === 0) return;
    const states: RemoteAnchorState[] = [];
    for (const item of trackedItems) {
      const el = resolvedEls.get(item.id);
      if (!el || !el.isConnected) {
        states.push({ id: item.id, found: false });
        continue;
      }
      const r = el.getBoundingClientRect();
      const hiddenReason = isSubframeElementVisible(el, r);
      states.push({
        id: item.id,
        found: true,
        rect: toRectLike(r),
        hiddenReason,
      });
    }
    postToTop({ [MARKLET_FRAME_MAGIC]: true, type: 'ANCHOR_RECTS', states });
  };

  const scheduleEmit = () => {
    cancelAnimationFrame(emitRaf);
    emitRaf = requestAnimationFrame(emitAnchorRects);
  };

  const scheduleResolve = () => {
    if (resolveTimer !== undefined) return;
    resolveTimer = window.setTimeout(() => {
      resolveTimer = undefined;
      resolveAllTracked();
      emitAnchorRects();
    }, 350);
  };

  const ensureTracking = () => {
    if (mo || !document.documentElement) return;
    mo = new MutationObserver(() => {
      scheduleEmit();
      scheduleResolve();
    });
    mo.observe(document.documentElement, { childList: true, subtree: true, attributes: true, characterData: true });
    window.addEventListener('scroll', scheduleEmit, true);
    window.addEventListener('scrollend', scheduleEmit, true);
    window.addEventListener('resize', scheduleEmit);
    document.addEventListener('transitionend', scheduleEmit, true);
    document.addEventListener('animationend', scheduleEmit, true);
  };

  // Forward passive mousedown & shortcuts to top frame when not picking
  window.addEventListener(
    'mousedown',
    () => {
      if (!picking) postToTop({ [MARKLET_FRAME_MAGIC]: true, type: 'SUBFRAME_MOUSEDOWN' });
    },
    true,
  );
  window.addEventListener('keydown', (e) => {
    if (picking || e.defaultPrevented || isEditableTarget(e.composedPath()[0])) return;
    if (e.key === 'Escape' || e.code === 'KeyC' || e.code === 'KeyS') {
      postToTop({
        [MARKLET_FRAME_MAGIC]: true,
        type: 'SUBFRAME_KEY',
        key: e.key,
        code: e.code,
        altKey: e.altKey,
        shiftKey: e.shiftKey,
        ctrlKey: e.ctrlKey,
        metaKey: e.metaKey,
      });
    }
  });

  window.addEventListener('message', (e) => {
    if (!isBridgeMsg(e.data)) return;
    const msg = e.data as ToSubframeMsg;
    if (msg.type === 'PING') {
      postToTop({ [MARKLET_FRAME_MAGIC]: true, type: 'HELLO' });
      return;
    }
    if (msg.type === 'START_PICK') {
      startPick();
      return;
    }
    if (msg.type === 'STOP_PICK') {
      stopPick();
      return;
    }
    if (msg.type === 'PICK_KEY') {
      if (picking) applyPickKey(msg.key);
      return;
    }
    if (msg.type === 'SYNC_ANCHORS') {
      trackedItems = msg.items;
      ensureTracking();
      resolveAllTracked();
      emitAnchorRects();
      return;
    }
    if (msg.type === 'FOCUS_ANCHOR') {
      let el = resolvedEls.get(msg.id);
      if (!el || !el.isConnected) {
        resolveAllTracked();
        el = resolvedEls.get(msg.id);
      }
      if (el && el.isConnected) {
        el.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'nearest' });
        window.setTimeout(emitAnchorRects, 300);
        window.setTimeout(emitAnchorRects, 650);
      }
      return;
    }
    if (msg.type === 'SWITCH_VIEW_AND_FOCUS') {
      const view = msg.anchor.viewContext;
      if (view) {
        const trigger = findViewTrigger(view, document);
        if (trigger) trigger.click();
      }
      let scrolled = false;
      const attempt = () => {
        resolveAllTracked();
        emitAnchorRects();
        if (!scrolled) {
          const el = resolvedEls.get(msg.id);
          if (el && el.isConnected) {
            scrolled = true;
            el.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'nearest' });
            window.setTimeout(emitAnchorRects, 320);
            window.setTimeout(emitAnchorRects, 680);
          }
        }
      };
      window.setTimeout(attempt, 120);
      window.setTimeout(attempt, 350);
      window.setTimeout(attempt, 700);
    }
  });

  postToTop({ [MARKLET_FRAME_MAGIC]: true, type: 'HELLO' });
}
