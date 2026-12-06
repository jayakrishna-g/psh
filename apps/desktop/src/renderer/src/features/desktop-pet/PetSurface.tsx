import {
  memo,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import {
  Ellipsis,
  EyeOff,
  RotateCcw,
  ScanLine,
} from "lucide-react";
import { Button } from "@/ui/button";
import { Badge } from "@/ui/badge";
import { PetControls } from './PetControls';
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuItem,
  DropdownMenuSeparator,
} from "@/ui/dropdown-menu";
import { PetArt } from "./PetArt";
import { usePetEnvironment } from "./use-pet-environment";
import { usePetTypingGaze } from "./use-pet-typing-gaze";
import {
  DEFAULT_DESKTOP_PET,
  PET_SIZE,
  PetController,
  type DesktopPetPreference,
  type PetMotion,
  type MotionContext,
} from "./pet-model";
import "./desktop-pet.css";
import type { PetDragPhase, PetMenuAction, PetMenuRequest, PetPanel, PetNotifications, PetNotification } from '@shared/desktop-pet-types';

const ignoreNotification = async () => false;
const PetConversation = memo(function PetConversation({ active, render }: {
  active: boolean; render: (active: boolean) => ReactNode;
}) {
  return <div className="cairnling-conversation" hidden={!active}>{render(active)}</div>;
});

export type FloatingPetWindow = {
  /** The window follows the OS cursor in main; page coordinates only detect the drag. */
  drag: (phase: PetDragPhase) => void;
  moveBy: (step: { x: number; y: number }) => void;
  resetPosition: () => void;
  showMenu: (request: PetMenuRequest) => Promise<PetMenuAction | null>;
  setPanel: (panel: PetPanel) => Promise<boolean>;
  onPanel?: (callback: (panel: PetPanel) => void) => () => void;
  getPanel?: () => Promise<PetPanel>;
};

export type PetSurfaceProps = {
  preference: DesktopPetPreference;
  onChange: (patch: Partial<DesktopPetPreference>) => void;
  onOpenGhost: () => void;
  mascotVisible?: boolean;
  renderConversation?: (active: boolean) => ReactNode;
  working?: boolean;
  workingTaskCount?: number;
  activityKnown?: boolean;
  waitingForInput?: boolean;
  completedTurn?: number;
  floatingWindow?: FloatingPetWindow;
  unreadCount?: number;
  onSubmitPrompt?: (text: string, files: readonly File[]) => Promise<boolean>;
  notifications?: PetNotifications;
  onOpenNotification?: (row: PetNotification) => Promise<boolean>;
};
type Gesture = {
  id: number;
  x: number;
  y: number;
  originX: number;
  originY: number;
  moved: boolean;
  target: HTMLDivElement;
};

export default function PetSurface({
  preference,
  onChange,
  onOpenGhost,
  mascotVisible = true,
  renderConversation,
  working = false,
  workingTaskCount = 0,
  activityKnown = true,
  waitingForInput: localWaitingForInput = false,
  completedTurn = 0,
  floatingWindow,
  unreadCount = 0,
  onSubmitPrompt,
  notifications,
  onOpenNotification = ignoreNotification,
}: PetSurfaceProps) {
  const { t } = useTranslation("settings");
  const instructionId = useId();
  const stage = useRef<HTMLDivElement>(null);
  const actor = useRef<HTMLDivElement>(null);
  const controller = useRef<PetController | null>(null);
  if (!controller.current)
    controller.current = new PetController(
      preference.position,
      performance.now(),
    );
  const model = controller.current;
  const { reducedMotion: systemReducedMotion, paused } = usePetEnvironment(!floatingWindow);
  const reducedMotion = systemReducedMotion || !preference.animations;
  // This is the same approval/input/plan projection used by the bell and
  // sidebar. Do not derive a second, potentially conflicting task status.
  const waitingForInput = localWaitingForInput || Boolean(notifications?.waiting.length);
  const [visual, setVisual] = useState<{
    motion: PetMotion;
    direction: 1 | -1;
  }>({ motion: "idle", direction: 1 });
  const visualRef = useRef(visual);
  const [menuOpen, setMenuOpen] = useState(false);
  const [panel, setPanel] = useState<PetPanel>(null);
  const [conversationOpened, setConversationOpened] = useState(false);
  const [panelError, setPanelError] = useState(false);
  const sendingRef = useRef(false);
  const panelRequest = useRef(0);
  useEffect(() => {
    let current = true;
    let receivedEvent = false;
    const dispose = floatingWindow?.onPanel?.((next) => { receivedEvent = true; setPanel(next); });
    void floatingWindow?.getPanel?.().then((initial) => {
      if (current && !receivedEvent) setPanel(initial);
    });
    return () => { current = false; dispose?.(); };
  }, [floatingWindow]);
  useEffect(() => { if (panel === 'conversation') setConversationOpened(true); }, [panel]);
  const changePanel = useCallback(async (next: PetPanel) => {
    if (sendingRef.current) return;
    setPanelError(false);
    const request = ++panelRequest.current;
    try {
      if (await floatingWindow?.setPanel(next) && request === panelRequest.current) {
        setPanel(next);
        if (!next) actor.current?.querySelector<HTMLDivElement>('.cairnling-pet')?.focus();
      }
    } catch { setPanelError(true); }
  }, [floatingWindow]);
  const onPromptResult = useCallback((accepted: boolean) => {
    setPanelError(false);
    if (!floatingWindow?.onPanel) setPanel(accepted ? 'conversation' : 'chat');
  }, [floatingWindow]);
  const nativeMenuPending = useRef(false);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [fits, setFits] = useState(true);
  usePetTypingGaze(stage, preference.petKey === 'cairnling' && mascotVisible && fits && !paused && !reducedMotion
    && (panel === 'chat' || panel === 'conversation')
    && visual.motion !== 'held' && visual.motion !== 'sleep' && visual.motion !== 'celebrate');
  const lastCompletion = useRef(completedTurn);
  const gesture = useRef<Gesture | null>(null);
  const context = useRef<MotionContext>({
    roaming: false,
    working: false,
    waitingForInput: false,
    reducedMotion,
    paused,
    engaged: false,
  });
  context.current = {
    roaming: preference.roaming,
    working,
    waitingForInput,
    reducedMotion,
    paused: paused || !fits || !mascotVisible,
    engaged: hovered || focused || menuOpen || panel !== null,
  };
  const scheduled = useRef<{
    frame?: number;
    timer?: ReturnType<typeof setTimeout>;
  }>({});
  const alive = useRef(true);
  const clearScheduled = useCallback(() => {
    if (scheduled.current.frame !== undefined)
      cancelAnimationFrame(scheduled.current.frame);
    if (scheduled.current.timer !== undefined)
      clearTimeout(scheduled.current.timer);
    scheduled.current = {};
  }, []);

  const greet = () => {
    if (context.current.working || context.current.waitingForInput || context.current.paused || context.current.reducedMotion || model.dragging) return;
    model.react('curious', performance.now());
    paint();
  };

  const paint = useCallback(
    function paint() {
      clearScheduled();
      if (!alive.current) return;
      const now = performance.now();
      const motion = model.tick(now, context.current);
      const direction = motion === "walk" ? model.direction : 1;
      const transform = `translate3d(${model.position.x}px, ${model.position.y}px, 0)`;
      if (actor.current && actor.current.style.transform !== transform)
        actor.current.style.transform = transform;
      if (
        visualRef.current.motion !== motion ||
        visualRef.current.direction !== direction
      ) {
        visualRef.current = { motion, direction };
        setVisual(visualRef.current);
      }
      const delay = model.nextUpdateDelay(now, context.current);
      if (delay === 0) scheduled.current.frame = requestAnimationFrame(paint);
      else if (Number.isFinite(delay))
        scheduled.current.timer = setTimeout(paint, delay);
    },
    [clearScheduled, model],
  );

  const cancelGesture = useCallback(() => {
    const current = gesture.current;
    if (!current) return;
    gesture.current = null;
    model.dragging = false;
    if (floatingWindow) floatingWindow.drag('cancel');
    else model.moveTo({ x: current.originX, y: current.originY }, performance.now());
    if (current.target.hasPointerCapture(current.id))
      current.target.releasePointerCapture(current.id);
    paint();
  }, [model, paint, floatingWindow]);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      clearScheduled();
    };
  }, [clearScheduled]);
  useEffect(() => {
    const element = stage.current;
    if (!element) return;
    const resize = () => {
      // A floating Pet's window is sized for it, and on a scaled Windows
      // display its size changes by a pixel as it moves; that must not drop
      // the drag. In the app, a resize does invalidate the drag.
      if (!floatingWindow) cancelGesture();
      model.resize(floatingWindow ? PET_SIZE : element.clientWidth, floatingWindow ? PET_SIZE : element.clientHeight);
      setFits(
        element.clientWidth >= PET_SIZE && element.clientHeight >= PET_SIZE,
      );
      paint();
    };
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(element);
    return () => observer.disconnect();
  }, [model, paint, cancelGesture, floatingWindow]);
  useEffect(() => {
    model.restore(preference.position, performance.now());
    paint();
  }, [preference.position, model, paint]);
  useEffect(() => {
    if (paused || !fits || !mascotVisible) {
      cancelGesture();
      setMenuOpen(false);
      setHovered(false);
    }
    model.interact(performance.now());
    paint();
  }, [
    paused,
    reducedMotion,
    working,
    waitingForInput,
    preference.roaming,
    menuOpen,
    hovered,
    focused,
    fits,
    mascotVisible,
    model,
    paint,
    cancelGesture,
  ]);
  useEffect(() => {
    const interact = (event: Event) => {
      if (event.target instanceof Node && stage.current?.contains(event.target))
        return;
      model.interact(performance.now());
      paint();
    };
    window.addEventListener("keydown", interact, true);
    window.addEventListener("pointerdown", interact, true);
    window.addEventListener("wheel", interact, { passive: true });
    return () => {
      window.removeEventListener("keydown", interact, true);
      window.removeEventListener("pointerdown", interact, true);
      window.removeEventListener("wheel", interact);
    };
  }, [model, paint]);
  useEffect(() => {
    if (lastCompletion.current === completedTurn) return;
    lastCompletion.current = completedTurn;
    if (
      completedTurn > 0 &&
      !context.current.waitingForInput &&
      !context.current.paused &&
      !context.current.reducedMotion
    ) {
      model.react("celebrate", performance.now());
      paint();
    }
  }, [completedTurn, model, paint]);

  const resetPosition = () => {
    cancelGesture();
    model.restore(DEFAULT_DESKTOP_PET.position, performance.now());
    onChange({ position: model.savedPosition });
    floatingWindow?.resetPosition();
    paint();
  };
  const openMenu = async () => {
    if (!floatingWindow) { setMenuOpen(true); return; }
    if (nativeMenuPending.current) return;
    nativeMenuPending.current = true;
    setMenuOpen(true);
    try {
      const action = await floatingWindow.showMenu({
        labels: {
          unread: t('pet_unread_tasks'),
          running: t('pet_running_agents'), waiting: t('pet_waiting_agents'), empty: t('pet_no_agents'),
          unavailable: t('pet_activity_unavailable'), untitled: t('pet_untitled_chat'),
          openGhost: t('pet_open_ghost'), reset: t('pet_reset'), hide: t('pet_hide'),
        },
      });
      if (!alive.current) return;
      switch (action) {
        case 'openGhost': onOpenGhost(); break;
        case 'reset': resetPosition(); break;
        case 'hide': onChange({ enabled: false }); break;
      }
      paint();
    } catch (error) {
      console.warn('[desktop-pet] Unable to open controls', error);
    } finally {
      nativeMenuPending.current = false;
      if (alive.current) setMenuOpen(false);
    }
  };
  const finishDrag = (event: PointerEvent<HTMLDivElement>) => {
    const current = gesture.current;
    if (!current || current.id !== event.pointerId) return;
    gesture.current = null;
    model.dragging = false;
    if (event.currentTarget.hasPointerCapture(event.pointerId))
      event.currentTarget.releasePointerCapture(event.pointerId);
    if (floatingWindow) floatingWindow.drag('end');
    else if (current.moved) onChange({ position: model.savedPosition });
    model.interact(performance.now());
    paint();
  };
  const handleKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape" && gesture.current) {
      event.preventDefault();
      event.stopPropagation();
      cancelGesture();
      return;
    }
    if (
      event.key === "ContextMenu" ||
      (event.shiftKey && event.key === "F10")
    ) {
      event.preventDefault();
      event.stopPropagation();
      void openMenu();
      return;
    }
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.key === " " || event.key === "Enter") {
      event.preventDefault();
      return;
    }
    const offsets: Record<string, [number, number]> = {
      ArrowLeft: [-1, 0],
      ArrowRight: [1, 0],
      ArrowUp: [0, -1],
      ArrowDown: [0, 1],
    };
    if (event.key === "Home") {
      event.preventDefault();
      event.stopPropagation();
      resetPosition();
      return;
    }
    const offset = offsets[event.key];
    if (!offset) return;
    event.preventDefault();
    event.stopPropagation();
    const step = event.shiftKey ? 48 : 16;
    if (floatingWindow) {
      floatingWindow.moveBy({ x: offset[0] * step, y: offset[1] * step });
      return;
    }
    model.moveTo(
      {
        x: model.position.x + offset[0] * step,
        y: model.position.y + offset[1] * step,
      },
      performance.now(),
    );
    onChange({ position: model.savedPosition });
    paint();
  };

  return (
    <div ref={stage} className="cairnling-stage" data-floating={Boolean(floatingWindow)} data-mascot-visible={mascotVisible} data-panel={panel} data-testid="cairnling-stage">
      <div
        ref={actor}
        className="cairnling-actor"
        hidden={!fits || !mascotVisible}
        data-motion={visual.motion}
        data-reduced-motion={reducedMotion}
        data-paused={paused}
        style={{ width: PET_SIZE, height: PET_SIZE }}
        onPointerEnter={() => { setHovered(true); greet(); }}
        onPointerLeave={() => setHovered(false)}
        onFocusCapture={() => setFocused(true)}
        onBlurCapture={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null))
            setFocused(false);
        }}
      >
        <div
          className="cairnling-pet"
          role="group"
          tabIndex={0}
          aria-label={t("pet_title")}
          aria-describedby={instructionId}
          title={t("pet_hint")}
          onKeyDown={handleKey}
          onFocus={(event) => { if (event.currentTarget.matches(':focus-visible')) greet(); }}
          onContextMenu={(event) => {
            event.preventDefault();
            void openMenu();
          }}
          onPointerDown={(event) => {
            if (event.button !== 0 || !event.isPrimary) return;
            const origin = model.position;
            gesture.current = {
              id: event.pointerId,
              x: floatingWindow ? event.screenX : event.clientX,
              y: floatingWindow ? event.screenY : event.clientY,
              originX: origin.x,
              originY: origin.y,
              moved: false,
              target: event.currentTarget,
            };
            floatingWindow?.drag('start');
            event.currentTarget.setPointerCapture(event.pointerId);
            model.interact(performance.now());
            paint();
          }}
          onPointerMove={(event) => {
            const current = gesture.current;
            if (!current || current.id !== event.pointerId) return;
            // Client coordinates shift with the OS window during a native drag.
            const dx = (floatingWindow ? event.screenX : event.clientX) - current.x,
              dy = (floatingWindow ? event.screenY : event.clientY) - current.y;
            if (Math.hypot(dx, dy) > 4) current.moved = true;
            if (!current.moved) return;
            model.dragging = true;
            if (floatingWindow) floatingWindow.drag('move');
            else model.moveTo({ x: current.originX + dx, y: current.originY + dy }, performance.now());
            paint();
          }}
          onPointerUp={finishDrag}
          onPointerCancel={(event) => {
            if (gesture.current?.id === event.pointerId) cancelGesture();
          }}
          onLostPointerCapture={(event) => {
            if (gesture.current?.id === event.pointerId) cancelGesture();
          }}
        >
          <span
            className="cairnling-facing"
            style={preference.petKey === 'cairnling' ? { transform: `scaleX(${visual.direction})` } : undefined}
          >
            <PetArt
              motion={visual.motion}
              direction={visual.direction}
              petKey={preference.petKey}
              paused={paused || !fits || !mascotVisible}
              reducedMotion={reducedMotion}
            />
          </span>
        </div>
        {activityKnown && working && Number.isSafeInteger(workingTaskCount) && workingTaskCount > 0 && (
          <Badge
            role="status"
            aria-live="polite"
            aria-atomic="true"
            aria-label={t("pet_active_tasks", { count: workingTaskCount })}
            title={t("pet_active_tasks", { count: workingTaskCount })}
            className="pointer-events-none absolute bottom-0 left-0 h-5 min-w-5 justify-center rounded-full px-1.5 py-0 tabular-nums"
          >
            <span aria-hidden="true">{workingTaskCount > 99 ? "99+" : workingTaskCount}</span>
            <span className="sr-only">{t("pet_active_tasks", { count: workingTaskCount })}</span>
          </Badge>
        )}
        <span id={instructionId} className="sr-only">
          {!activityKnown ? `${t("pet_activity_unavailable")} ` : ""}
          {waitingForInput ? t("pet_waiting_agents") : working ? t("pet_working_status") : ""}{" "}
          {t("pet_keyboard_hint")}
        </span>
        {floatingWindow ? <PetControls panel={panel} menuOpen={menuOpen} notificationCount={unreadCount} changePanel={changePanel}
            onPromptResult={onPromptResult} sendingRef={sendingRef} panelError={panelError}
            notifications={notifications} activityKnown={activityKnown} onOpenNotification={onOpenNotification}
            onSubmitPrompt={onSubmitPrompt} />
        : <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen} modal={false}>
          <DropdownMenuTrigger
            render={
              <Button
                type="button"
                variant="outline"
                size="icon-sm"
                className="cairnling-menu-trigger"
                aria-label={t("pet_menu")}
                title={t("pet_menu")}
              />
            }
          >
            <Ellipsis aria-hidden="true" />
          </DropdownMenuTrigger>
          <DropdownMenuContent
            className="w-60 max-w-[calc(100vw-24px)] [&_[role^=menuitem]:focus]:text-foreground"
            side="top"
            align="end"
            sideOffset={6}
            collisionPadding={12}
          >
            <DropdownMenuGroup>
              <DropdownMenuLabel>Cairnling</DropdownMenuLabel>
              <DropdownMenuItem onSelect={onOpenGhost}>
                <ScanLine aria-hidden="true" />
                {t("pet_open_ghost")}
              </DropdownMenuItem>
            </DropdownMenuGroup>
            <DropdownMenuSeparator />
            <DropdownMenuGroup>
              <DropdownMenuItem onSelect={resetPosition}>
                <RotateCcw aria-hidden="true" />
                {t("pet_reset")}
              </DropdownMenuItem>
            </DropdownMenuGroup>
            <DropdownMenuSeparator />
            <DropdownMenuGroup>
              <DropdownMenuItem onSelect={() => onChange({ enabled: false })}>
                <EyeOff aria-hidden="true" />
                {t("pet_hide")}
              </DropdownMenuItem>
            </DropdownMenuGroup>
            <p className="px-2 py-1.5 text-xs text-muted-foreground">
              {t(
                systemReducedMotion ? "pet_system_reduced" : "pet_restore_hint",
              )}
            </p>
          </DropdownMenuContent>
        </DropdownMenu>}
      </div>
      {conversationOpened && renderConversation && (
        <PetConversation active={panel === 'conversation'} render={renderConversation} />
      )}
    </div>
  );
}
