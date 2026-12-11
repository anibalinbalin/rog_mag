"use client";

/*
 * Sheet with depth: a bottom sheet that rises while whatever sits under it
 * recedes. React and browser APIs only (no Silk).
 *
 * The travel is native scrolling. Each sheet is a full-screen scroller holding
 * an empty "travel" block one viewport tall, followed by the sheet itself; the
 * scroller snaps to the sheet. Opening scrolls down to the sheet, and swiping
 * or dragging it back to the top dismisses. Touch gets the platform's own
 * momentum and snapping for free.
 *
 * The parts and props mirror the Silk-based wrapper this replaces, so call
 * sites move over by swapping the import. Silk-only props (license,
 * forComponent, sheetRole, componentId, travelAnimation...) are accepted and
 * ignored.
 */

import {
  Children, cloneElement, createContext, isValidElement, useCallback, useContext, useEffect, useId,
  useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore,
  type ComponentPropsWithRef, type ReactElement, type ReactNode, type Ref, type RefObject,
} from "react";
import { createPortal } from "react-dom";
import "./SheetWithDepth.engine.css";
import "./SheetWithDepth.css";

/* ── small helpers ────────────────────────────────────────── */

/** Drops props this component accepts for compatibility but doesn't use. */
function omit<T extends object>(props: T, keys: readonly string[]) {
  const rest = { ...props } as Record<string, unknown>;
  for (const key of keys) delete rest[key];
  return rest as unknown as T;
}

const SILK_ONLY = [
  "componentId", "forComponent", "travelAnimation", "stackingAnimation", "themeColorDimming", "swipeable",
  "contentPlacement", "nativeEdgeSwipePrevention", "inertOutside", "onTravel", "onTravelStatusChange",
  "onTravelStart", "onTravelEnd", "action",
] as const;

function cx(...names: (string | undefined | false)[]) {
  return names.filter(Boolean).join(" ");
}

function setRef<T>(ref: Ref<T> | undefined, value: T | null) {
  if (typeof ref === "function") ref(value);
  else if (ref) (ref as RefObject<T | null>).current = value;
}

function useMergedRefs<T>(a: Ref<T> | undefined, b: Ref<T> | undefined) {
  return useCallback((value: T | null) => { setRef(a, value); setRef(b, value); }, [a, b]);
}

function reducedMotion() {
  return typeof matchMedia !== "undefined" && matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/** Renders its single child with the given props merged in (Radix-style asChild). */
function Slot({ children, ...props }: { children?: ReactNode } & Record<string, unknown>) {
  const child = Children.only(children);
  const ref = useMergedRefs(props.ref as Ref<unknown>, isValidElement(child) ? (child.props as { ref?: Ref<unknown> }).ref : undefined);
  if (!isValidElement(child)) return null;
  const own = (child as ReactElement<Record<string, unknown>>).props;
  const merged: Record<string, unknown> = { ...props, ...own };
  for (const key of Object.keys(props)) {
    const outer = props[key];
    const inner = own[key];
    if (/^on[A-Z]/.test(key) && typeof outer === "function" && typeof inner === "function") {
      merged[key] = (event: { defaultPrevented?: boolean }) => {
        (inner as (e: unknown) => void)(event);
        (outer as (e: unknown) => void)(event);
      };
    }
  }
  if (props.className || own.className) merged.className = cx(props.className as string, own.className as string);
  if (props.style || own.style) merged.style = { ...(props.style as object), ...(own.style as object) };
  merged.ref = ref;
  return cloneElement(child as ReactElement<Record<string, unknown>>, merged);
}

/* ── stack: who recedes under whom ────────────────────────── */

type Layer = { content: HTMLElement; view: HTMLElement };

class Stack {
  outlet: HTMLElement | null = null;
  layers: Layer[] = [];
  setOutlet(node: HTMLElement | null) {
    if (node) this.outlet = node;
    else if (this.outlet && !this.outlet.isConnected) this.outlet = null;
  }
  top() { return this.layers[this.layers.length - 1]; }
  push(layer: Layer) { this.layers.push(layer); }
  remove(layer: Layer) {
    const index = this.layers.indexOf(layer);
    if (index >= 0) this.layers.splice(index, 1);
  }
}

const globalStack = new Stack();
const StackContext = createContext<Stack>(globalStack);

type AsChild = { asChild?: boolean };

function StackRoot({ asChild, children, ...silkProps }:
  ComponentPropsWithRef<"div"> & AsChild & { componentId?: unknown }) {
  const props = omit(silkProps, SILK_ONLY);
  const [stack] = useState(() => new Stack());
  return <StackContext.Provider value={stack}>
    {asChild ? <Slot {...props}>{children}</Slot> : <div {...props}>{children}</div>}
  </StackContext.Provider>;
}

/** The page that recedes when the first sheet in its stack opens. */
function Outlet({ asChild, className, ref, children, ...silkProps }:
  ComponentPropsWithRef<"div"> & AsChild & { forComponent?: unknown; travelAnimation?: unknown; stackingAnimation?: unknown }) {
  const props = omit(silkProps, SILK_ONLY);
  const stack = useContext(StackContext);
  const register = useCallback((node: HTMLElement | null) => stack.setOutlet(node), [stack]);
  const shared = { ...props, className: cx("SheetWithDepth-outlet", className), ref: useMergedRefs(ref, register) };
  return asChild ? <Slot {...shared}>{children}</Slot> : <div {...shared}>{children}</div>;
}

/* ── one sheet ────────────────────────────────────────────── */

type SheetState = {
  open: boolean;
  /** Mounted but leaving: the exit animation is running. */
  exiting: boolean;
  setOpen: (open: boolean) => void;
  finishExit: () => void;
  titleId: string;
  descriptionId: string;
  hasTitle: boolean;
  hasDescription: boolean;
  setHasTitle: (value: boolean) => void;
  setHasDescription: (value: boolean) => void;
  registerView: () => () => void;
};

const SheetContext = createContext<SheetState | null>(null);

function useSheet(part: string) {
  const sheet = useContext(SheetContext);
  if (!sheet) throw new Error(`SheetWithDepth.${part} must be used inside SheetWithDepth.Root.`);
  return sheet;
}

type RootProps = {
  children?: ReactNode;
  presented?: boolean;
  defaultPresented?: boolean;
  onPresentedChange?: (presented: boolean) => void;
  /* Silk props, accepted for compatibility and ignored. */
  license?: string; forComponent?: unknown; sheetRole?: string; componentId?: unknown;
};

function Root({ children, presented, defaultPresented = false, onPresentedChange }: RootProps) {
  const [internal, setInternal] = useState(defaultPresented);
  const open = presented ?? internal;
  const [exiting, setExiting] = useState(false);
  const [previous, setPrevious] = useState(open);
  if (previous !== open) {
    setPrevious(open);
    setExiting(!open);
  }
  const [hasTitle, setHasTitle] = useState(false);
  const [hasDescription, setHasDescription] = useState(false);
  const viewMounted = useRef(false);
  const latest = useRef(onPresentedChange);
  useLayoutEffect(() => { latest.current = onPresentedChange; });
  const registerView = useCallback(() => {
    viewMounted.current = true;
    return () => { viewMounted.current = false; };
  }, []);

  const setOpen = useCallback((next: boolean) => {
    if (presented === undefined) setInternal(next);
    latest.current?.(next);
  }, [presented]);
  const finishExit = useCallback(() => setExiting(false), []);

  // Nothing on screen to animate out (the caller unmounted the Portal first).
  useEffect(() => {
    if (!exiting || viewMounted.current) return;
    const frame = requestAnimationFrame(() => setExiting(false));
    return () => cancelAnimationFrame(frame);
  }, [exiting]);

  const titleId = useId();
  const descriptionId = useId();
  const value = useMemo<SheetState>(() => ({
    open, exiting, setOpen, finishExit, titleId, descriptionId,
    hasTitle, hasDescription, setHasTitle, setHasDescription, registerView,
  }), [open, exiting, setOpen, finishExit, titleId, descriptionId, hasTitle, hasDescription, registerView]);
  return <SheetContext.Provider value={value}>{children}</SheetContext.Provider>;
}

function Trigger({ asChild, action = "present", onClick, children, ...props }:
  ComponentPropsWithRef<"button"> & AsChild & { action?: "present" | "dismiss" | "step" | object }) {
  const sheet = useSheet("Trigger");
  const dismiss = action === "dismiss";
  const shared = {
    ...props,
    "aria-haspopup": dismiss ? undefined : ("dialog" as const),
    "aria-expanded": dismiss ? undefined : sheet.open,
    onClick: (event: React.MouseEvent<HTMLButtonElement>) => {
      onClick?.(event);
      if (!event.defaultPrevented) sheet.setOpen(!dismiss);
    },
  };
  return asChild ? <Slot {...shared}>{children}</Slot> : <button type="button" {...shared}>{children}</button>;
}

const noSubscribe = () => () => {};

function Portal({ children, container }: { children?: ReactNode; container?: HTMLElement | null }) {
  const sheet = useSheet("Portal");
  const client = useSyncExternalStore(noSubscribe, () => true, () => false);
  if (!client || !(sheet.open || sheet.exiting)) return null;
  return createPortal(children, container ?? document.body);
}

type DismissOption = { dismiss?: boolean } | ((event: Event) => void);

function allowsDismiss(option: DismissOption | undefined, event: Event) {
  if (typeof option === "function") {
    option(event);
    return !event.defaultPrevented;
  }
  return option?.dismiss !== false;
}

type ViewOptions = {
  swipeDismissal: boolean;
  onClickOutside?: DismissOption;
  onEscapeKeyDown?: DismissOption;
  skipEnter: boolean;
  skipExit: boolean;
};

const ViewContext = createContext<ViewOptions | null>(null);

type ViewProps = ComponentPropsWithRef<"div"> & {
  /** false keeps the sheet up against swipes, drags and taps outside (e.g. while editing). */
  swipeDismissal?: boolean;
  onClickOutside?: DismissOption;
  onEscapeKeyDown?: DismissOption;
  enteringAnimationSettings?: { skip?: boolean } | string;
  exitingAnimationSettings?: { skip?: boolean } | string;
  /* Silk props, accepted and ignored. */
  contentPlacement?: string; nativeEdgeSwipePrevention?: boolean; inertOutside?: boolean;
  onTravel?: unknown; onTravelStatusChange?: unknown; onTravelStart?: unknown; onTravelEnd?: unknown;
};

function View({ className, ref, children, swipeDismissal = true, onClickOutside, onEscapeKeyDown,
  enteringAnimationSettings, exitingAnimationSettings,
  ...silkProps }: ViewProps) {
  const props = omit(silkProps, SILK_ONLY);
  const sheet = useSheet("View");
  const options: ViewOptions = {
    swipeDismissal, onClickOutside, onEscapeKeyDown,
    skipEnter: typeof enteringAnimationSettings === "object" && !!enteringAnimationSettings.skip,
    skipExit: typeof exitingAnimationSettings === "object" && !!exitingAnimationSettings.skip,
  };
  const { registerView } = sheet;
  useLayoutEffect(registerView, [registerView]);
  return <ViewContext.Provider value={options}>
    <div role="dialog" aria-modal="true"
      aria-labelledby={sheet.hasTitle ? sheet.titleId : undefined}
      aria-describedby={sheet.hasDescription ? sheet.descriptionId : undefined}
      {...props}
      ref={ref}
      className={cx("SheetWithDepth-view", className)}
      data-swipe-dismissal={swipeDismissal ? undefined : "false"}>
      {children}
    </div>
  </ViewContext.Provider>;
}

function Backdrop({ className, ...silkProps }:
  ComponentPropsWithRef<"div"> & { travelAnimation?: unknown; themeColorDimming?: unknown; swipeable?: unknown }) {
  const props = omit(silkProps, SILK_ONLY);
  return <div aria-hidden="true" {...props} className={cx("SheetWithDepth-backdrop", className)} />;
}

/** The View holding a scroller. Refs aren't attached yet when Content's layout effect runs. */
function viewOf(node: HTMLElement | null) {
  return node?.closest<HTMLElement>(".SheetWithDepth-view") ?? null;
}

const SCROLL_KEYS = new Set(["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "]);

const FOCUSABLE = 'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"]),[contenteditable="true"]';
const NO_DRAG = 'a,button,input,textarea,select,label,summary,[contenteditable="true"],[role="slider"],.SheetWithDepth-scroll,[data-sheet-no-drag]';

function scrollsY(node: HTMLElement) {
  const { overflowY } = getComputedStyle(node);
  return (overflowY === "auto" || overflowY === "scroll") && node.scrollHeight > node.clientHeight + 1;
}

/** Whether the pointer is over a region with its own scrolling (drag there selects text instead). */
function insideScrollable(target: EventTarget | null, scroller: HTMLElement) {
  for (let node = target as HTMLElement | null; node && node !== scroller; node = node.parentElement) {
    if (scrollsY(node)) return true;
  }
  return false;
}

/** The element a wheel or key scroll would move, if it isn't the sheet itself. */
function innerScroller(target: EventTarget | null, scroller: HTMLElement, down: boolean) {
  for (let node = target as HTMLElement | null; node && node !== scroller; node = node.parentElement) {
    if (scrollsY(node)) {
      const canMove = down ? node.scrollTop + node.clientHeight < node.scrollHeight - 1 : node.scrollTop > 0;
      if (canMove) return node;
    }
  }
  return null;
}

function Content({ className, ref, children, ...silkProps }:
  ComponentPropsWithRef<"div"> & { stackingAnimation?: unknown; travelAnimation?: unknown }) {
  const props = omit(silkProps, SILK_ONLY);
  const sheet = useSheet("Content");
  const options = useContext(ViewContext);
  if (!options) throw new Error("SheetWithDepth.Content must be used inside SheetWithDepth.View.");
  const stack = useContext(StackContext);
  const scroller = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const underlay = useRef<HTMLElement | null>(null);
  const travelled = useRef(false);
  const touching = useRef(false);
  const leaving = useRef(false);
  const drag = useRef<{ id: number; startY: number; offset: number; moved: boolean } | null>(null);
  const idle = useRef(0);
  const contentRef = useMergedRefs(ref, content);
  const live = useRef({ sheet, options });
  useLayoutEffect(() => { live.current = { sheet, options }; });

  const openOffset = () => {
    const node = scroller.current!;
    return Math.max(1, node.scrollHeight - node.clientHeight);
  };

  const paint = useCallback(() => {
    const node = scroller.current;
    if (!node || leaving.current) return;
    const progress = Math.min(1, Math.max(0, node.scrollTop / openOffset()));
    if (progress > 0.01) travelled.current = true;
    viewOf(scroller.current)?.style.setProperty("--travel", String(progress));
    underlay.current?.style.setProperty("--depth", String(progress));
  }, []);

  const scrollToOffset = (top: number, instant = false) => {
    scroller.current?.scrollTo({ top, behavior: instant || reducedMotion() ? "instant" : "smooth" });
  };

  /** Swiped or dragged all the way back down: the sheet is already off screen. */
  const settle = useCallback(() => {
    const node = scroller.current;
    const { sheet, options } = live.current;
    if (!node || leaving.current || drag.current || touching.current || !travelled.current) return;
    if (node.scrollTop > 1) return;
    if (!options.swipeDismissal) { scrollToOffset(openOffset()); return; }
    leaving.current = true;
    sheet.setOpen(false);
    // A controlled parent may refuse; bring the sheet back up if it does.
    requestAnimationFrame(() => {
      if (live.current.sheet.open && !live.current.sheet.exiting) {
        leaving.current = false;
        scrollToOffset(openOffset());
      }
    });
  }, []);

  // Open: join the stack, recede what's underneath, scroll up into view.
  useLayoutEffect(() => {
    const node = scroller.current!;
    const panel = content.current!;
    const view = viewOf(node)!;
    const under = stack.top()?.content ?? stack.outlet;
    const layer = { content: panel, view };
    const restoreFocus = document.activeElement as HTMLElement | null;
    stack.push(layer);
    underlay.current = under;
    if (under) {
      under.setAttribute("data-sheet-depth", "");
      // Recede about the top of the screen, wherever the page is scrolled to.
      const viewportTop = under === stack.outlet ? -under.getBoundingClientRect().top : 0;
      under.style.setProperty("--sheet-with-depth-origin-y", `${viewportTop}px`);
      under.removeAttribute("data-sheet-releasing");
    }
    const inertTarget = under === stack.outlet ? under : stack.layers[stack.layers.length - 2]?.view;
    inertTarget?.setAttribute("inert", "");
    travelled.current = false;
    leaving.current = false;
    paint();
    // Focus the scroll region if there is one, so scroll keys move the content.
    (panel.querySelector<HTMLElement>("[data-sheet-scroll]") ?? panel).focus({ preventScroll: true });
    const rise = () => {
      if (!leaving.current && node.scrollTop < openOffset() - 1) scrollToOffset(openOffset(), live.current.options.skipEnter);
    };
    const frame = requestAnimationFrame(rise);
    // A smooth scroll can be dropped when the tree re-renders mid-open; ask again.
    const retry = window.setTimeout(() => { if (!travelled.current) rise(); }, 450);

    const onScrollEnd = () => settle();
    const onWheel = (event: WheelEvent) => {
      if (event.ctrlKey || innerScroller(event.target, node, event.deltaY > 0)) return;
      event.preventDefault();
    };
    const onKey = (event: KeyboardEvent) => {
      const { sheet, options } = live.current;
      if (stack.top() !== layer || sheet.exiting) return;
      const target = event.target as Node;
      if (event.key === "Escape" && !event.defaultPrevented && (view.contains(target) || target === document.body)) {
        if (allowsDismiss(options.onEscapeKeyDown, event)) sheet.setOpen(false);
        return;
      }
      if (SCROLL_KEYS.has(event.key) && view.contains(target) && !event.defaultPrevented) {
        const el = target as HTMLElement;
        const typing = el.closest('input,textarea,select,[contenteditable="true"]');
        const activates = event.key === " " && el.closest("button,a,summary,[role=button]");
        const down = event.key === "ArrowDown" || event.key === "PageDown" || event.key === "End" || (event.key === " " && !event.shiftKey);
        // Keys that would reach the sheet's own scroller would drag it closed.
        if (!typing && !activates && !innerScroller(target, node, down)) event.preventDefault();
        return;
      }
      if (event.key === "Tab" && view.contains(target)) {
        const items = [...view.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(el => el.offsetParent !== null);
        if (!items.length) { event.preventDefault(); return; }
        // Wrap at either end, also when focus sits on a non-tabbable spot (the panel, a scroll region).
        const before = items.filter(el => el.compareDocumentPosition(target) & Node.DOCUMENT_POSITION_FOLLOWING);
        const after = items.filter(el => el !== target && !before.includes(el));
        if (event.shiftKey && !before.length) { event.preventDefault(); items[items.length - 1]!.focus(); }
        else if (!event.shiftKey && !after.length) { event.preventDefault(); items[0]!.focus(); }
      }
    };
    node.addEventListener("scrollend", onScrollEnd);
    node.addEventListener("wheel", onWheel, { passive: false });
    document.addEventListener("keydown", onKey);
    return () => {
      cancelAnimationFrame(frame);
      clearTimeout(retry);
      clearTimeout(idle.current);
      node.removeEventListener("scrollend", onScrollEnd);
      node.removeEventListener("wheel", onWheel);
      document.removeEventListener("keydown", onKey);
      stack.remove(layer);
      inertTarget?.removeAttribute("inert");
      if (under) {
        under.removeAttribute("data-sheet-depth");
        under.removeAttribute("data-sheet-releasing");
        under.style.removeProperty("--depth");
        under.style.removeProperty("--sheet-with-depth-origin-y");
      }
      if (restoreFocus?.isConnected) restoreFocus.focus({ preventScroll: true });
    };
  }, [stack, paint, settle]);

  const { exiting, finishExit } = sheet;
  // Close from a button, Escape or the parent: slide out from wherever it is.
  useLayoutEffect(() => {
    if (!exiting) return;
    const node = scroller.current!;
    leaving.current = true;
    if (node.scrollTop <= 1) { finishExit(); return; }
    const view = viewOf(node)!;
    view.dataset.exiting = "";
    const under = underlay.current;
    if (under) {
      under.setAttribute("data-sheet-releasing", "");
      under.style.setProperty("--depth", "0");
    }
    const skip = live.current.options.skipExit || reducedMotion();
    const exit = node.animate([{ translate: "0 0" }, { translate: "0 100dvh" }],
      { duration: skip ? 0 : 300, easing: "cubic-bezier(.4,0,.75,.4)", fill: "forwards" });
    let finished = false;
    exit.onfinish = () => { finished = true; finishExit(); };
    return () => {
      exit.onfinish = null;
      if (finished) return;
      // Presented again before the exit finished: put the sheet back.
      exit.cancel();
      delete view.dataset.exiting;
      under?.removeAttribute("data-sheet-releasing");
      leaving.current = false;
      scrollToOffset(openOffset());
    };
  }, [exiting, finishExit]);

  const swipe = options.swipeDismissal;
  return <div ref={scroller} className="SheetWithDepth-scroller"
    onScroll={() => {
      paint();
      clearTimeout(idle.current);
      // Safety net where scrollend doesn't fire.
      idle.current = window.setTimeout(settle, 160);
    }}
    onTouchStart={() => { touching.current = true; }}
    onTouchEnd={() => { touching.current = false; clearTimeout(idle.current); idle.current = window.setTimeout(settle, 160); }}
    onTouchCancel={() => { touching.current = false; }}
    onPointerDown={event => {
      if (!swipe || event.pointerType !== "mouse" || event.button !== 0 || (event.target as Element).closest(NO_DRAG) || insideScrollable(event.target, event.currentTarget)) return;
      drag.current = { id: event.pointerId, startY: event.clientY, offset: event.currentTarget.scrollTop, moved: false };
    }}
    onPointerMove={event => {
      const current = drag.current;
      if (!current || current.id !== event.pointerId) return;
      if (!current.moved && Math.abs(event.clientY - current.startY) < 5) return;
      if (!current.moved) {
        current.moved = true;
        event.currentTarget.setPointerCapture(event.pointerId);
        event.currentTarget.dataset.dragging = "";
      }
      event.currentTarget.scrollTop = current.offset + current.startY - event.clientY;
    }}
    onPointerUp={event => {
      const current = drag.current;
      if (!current) return;
      drag.current = null;
      delete event.currentTarget.dataset.dragging;
      if (!current.moved) return;
      const offset = event.currentTarget.scrollTop;
      const max = openOffset();
      if (offset <= 1) settle();
      else if (offset < max) scrollToOffset(offset < max * .78 ? 0 : max);
    }}
    onPointerCancel={event => { drag.current = null; delete event.currentTarget.dataset.dragging; }}>
    <div className="SheetWithDepth-travel" aria-hidden="true"
      onClick={event => {
        if (allowsDismiss(options.onClickOutside, event.nativeEvent)) sheet.setOpen(false);
      }} />
    <div {...props} ref={contentRef} tabIndex={-1} className={cx("SheetWithDepth-content", className)}>
      <div className="SheetWithDepth-innerContent">{children}</div>
    </div>
  </div>;
}

function Title({ asChild, children, ...props }: ComponentPropsWithRef<"h2"> & AsChild) {
  const sheet = useSheet("Title");
  const { setHasTitle } = sheet;
  useEffect(() => { setHasTitle(true); return () => setHasTitle(false); }, [setHasTitle]);
  const shared = { ...props, id: sheet.titleId };
  return asChild ? <Slot {...shared}>{children}</Slot> : <h2 {...shared}>{children}</h2>;
}

function Description({ asChild, children, ...props }: ComponentPropsWithRef<"p"> & AsChild) {
  const sheet = useSheet("Description");
  const { setHasDescription } = sheet;
  useEffect(() => { setHasDescription(true); return () => setHasDescription(false); }, [setHasDescription]);
  const shared = { ...props, id: sheet.descriptionId };
  return asChild ? <Slot {...shared}>{children}</Slot> : <p {...shared}>{children}</p>;
}

/** The grab bar. Decorative: dragging works anywhere outside interactive elements. */
function Handle({ className, ...silkProps }: ComponentPropsWithRef<"div"> & { action?: unknown }) {
  const props = omit(silkProps, SILK_ONLY);
  return <div aria-hidden="true" {...props} className={cx("SheetWithDepth-handle", className)} />;
}

/** A region that scrolls inside the sheet. Pulling down from its top moves the sheet. */
function Scroll({ className, ...props }: ComponentPropsWithRef<"div">) {
  return <div data-sheet-scroll="" tabIndex={-1} {...props} className={cx("SheetWithDepth-scroll", className)} />;
}

export const SheetWithDepthStack = { Root: StackRoot, Outlet };
export const SheetWithDepth = { Root, Trigger, Portal, View, Backdrop, Content, Handle, Outlet, Title, Description, Scroll };
