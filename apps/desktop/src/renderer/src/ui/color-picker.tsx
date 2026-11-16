import { Slider as SliderPrimitive } from "@base-ui/react/slider"
import * as React from "react"
import { PipetteIcon } from "lucide-react";

import { Button } from "@/ui/button"
import { Input } from "@/ui/input"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/ui/select"
import { cn } from "@/lib/utils"
import { hexToHsl, hexToHsv, hexToRgb, hsvToHex, normalizeHex, type Hsv } from "@/lib/color-convert"

/**
 * A color picker in parts, after the kibo-ui/shadcn ColorPicker: a
 * saturation and brightness field, a hue slider, an eyedropper and the color
 * as hex, RGB or HSL. Controlled by a `#rrggbb` value, with every move sent
 * to `onChange` and the end of a pick (a release, an arrow key, a sample, a
 * typed hex) to `onChangeEnd`. Opaque colors only. With `isAllowed`, picks
 * stay inside the allowed colors and the field shades the rest.
 */

export type ColorFormat = "hex" | "rgb" | "hsl"

export type ColorPickerLabels = {
  field: string
  hue: string
  eyedropper: string
  format: string
  hex: string
}

const DEFAULT_LABELS: ColorPickerLabels = {
  field: "Color",
  hue: "Hue",
  eyedropper: "Pick a color from the screen",
  format: "Color format",
  hex: "Hex color",
}

type ColorPickerContextValue = {
  hsv: Hsv
  hex: string
  format: ColorFormat
  labels: ColorPickerLabels
  isAllowed?: (hex: string) => boolean
  setFormat: (format: ColorFormat) => void
  /** Moves the color; `done` marks the end of a pick. */
  update: (hsv: Hsv, done: boolean) => void
  setHex: (hex: string, done: boolean) => void
}

const ColorPickerContext = React.createContext<ColorPickerContextValue | undefined>(undefined)

export function useColorPicker(): ColorPickerContextValue {
  const context = React.useContext(ColorPickerContext)
  if (!context) throw new Error("useColorPicker must be used within a ColorPicker")
  return context
}

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value))

/** A grey, white or black has no hue; keep the one already chosen. */
function withHue(next: Hsv, current: Hsv): Hsv {
  return next.s === 0 || next.v === 0 ? { ...next, h: current.h } : next
}

/**
 * The brightnesses (0–100) allowed at a hue and saturation, as one run that
 * reaches 0 or 100 — a mode's band of light or dark colors is one — or null
 * where none is.
 */
function allowedRun(isAllowed: (hex: string) => boolean, h: number, s: number): [number, number] | null {
  const ok = (v: number) => isAllowed(hsvToHex({ h, s, v }))
  const top = ok(100)
  const bottom = ok(0)
  if (top && bottom) return [0, 100]
  if (!top && !bottom) return null
  let lo = 0
  let hi = 100
  for (let step = 0; step < 16; step += 1) {
    const mid = (lo + hi) / 2
    if (ok(mid) === top) hi = mid
    else lo = mid
  }
  return top ? [hi, 100] : [0, lo]
}

/** The nearest allowed color: brightness first, then, where none fits, less saturation. */
function constrain(hsv: Hsv, isAllowed: ((hex: string) => boolean) | undefined): Hsv {
  if (!isAllowed) return hsv
  let { s } = hsv
  let run = allowedRun(isAllowed, hsv.h, s)
  if (!run) {
    let lo = 0
    let hi = s
    for (let step = 0; step < 16; step += 1) {
      const mid = (lo + hi) / 2
      if (allowedRun(isAllowed, hsv.h, mid)) lo = mid
      else hi = mid
    }
    s = lo
    run = allowedRun(isAllowed, hsv.h, s) ?? [hsv.v, hsv.v]
  }
  return { h: hsv.h, s, v: clamp(hsv.v, run[0], run[1]) }
}

export type ColorPickerProps = Omit<React.HTMLAttributes<HTMLDivElement>, "onChange" | "defaultValue"> & {
  /** The color in effect, as `#rrggbb`. */
  value: string
  onChange?: (hex: string) => void
  onChangeEnd?: (hex: string) => void
  labels?: Partial<ColorPickerLabels>
  /** The colors a pick may take; the field shades the rest. */
  isAllowed?: (hex: string) => boolean
}

export function ColorPicker({
  value,
  onChange,
  onChangeEnd,
  labels,
  isAllowed,
  className,
  ...props
}: ColorPickerProps) {
  const [hsv, setHsv] = React.useState(() => hexToHsv(value))
  const [format, setFormat] = React.useState<ColorFormat>("hex")
  const hsvRef = React.useRef(hsv)
  React.useLayoutEffect(() => {
    hsvRef.current = hsv
  })

  // An outside change (a preset, a reset) reaches the field; the parent
  // echoing a move back changes nothing, so a grey keeps its hue mid-drag.
  React.useEffect(() => {
    const incoming = normalizeHex(value)
    if (!incoming || incoming === hsvToHex(hsvRef.current)) return
    setHsv((current) => withHue(hexToHsv(incoming), current))
  }, [value])

  const update = React.useCallback((wanted: Hsv, done: boolean) => {
    const next = constrain(wanted, isAllowed)
    setHsv(next)
    const hex = hsvToHex(next)
    onChange?.(hex)
    if (done) onChangeEnd?.(hex)
  }, [isAllowed, onChange, onChangeEnd])

  const setHex = React.useCallback((hex: string, done: boolean) => {
    const normalized = normalizeHex(hex)
    if (normalized) update(withHue(hexToHsv(normalized), hsvRef.current), done)
  }, [update])

  const context = React.useMemo<ColorPickerContextValue>(() => ({
    hsv,
    hex: hsvToHex(hsv),
    format,
    labels: { ...DEFAULT_LABELS, ...labels },
    isAllowed,
    setFormat,
    update,
    setHex,
  }), [format, hsv, isAllowed, labels, setHex, update])

  return (
    <ColorPickerContext.Provider value={context}>
      <div className={cn("grid w-full gap-3", className)} {...props} />
    </ColorPickerContext.Provider>
  )
}

/** Field columns sampled for the shaded region. */
const SHADE_SAMPLES = Array.from({ length: 26 }, (_, index) => index * 4)

/**
 * The colors outside `isAllowed` at this hue, as one SVG path over the field
 * (saturation across, brightness up, both 0–100), and the edge of the rest.
 */
function shadedRegion(isAllowed: (hex: string) => boolean, h: number): { fill: string; edge: string } | null {
  const runs = SHADE_SAMPLES.map((s) => [s, allowedRun(isAllowed, h, s)] as const)
  const above = runs.map(([s, run]) => [s, 100 - (run ? run[1] : 0)] as const)
  const below = runs.map(([s, run]) => [s, 100 - (run ? run[0] : 100)] as const)
  const shadesAbove = above.some(([, y]) => y > 0)
  const shadesBelow = below.some(([, y]) => y < 100)
  if (!shadesAbove && !shadesBelow) return null
  const line = (points: ReadonlyArray<readonly [number, number]>) => points.map(([x, y]) => `L${x} ${Number(y.toFixed(2))}`).join(" ")
  // Both shapes run the same way round, so where they overlap (a column with
  // no allowed color) they add up rather than cancel into a hole.
  const fill = [
    shadesAbove && `M0 0 ${line(above)} L100 0 Z`,
    shadesBelow && `M0 100 L100 100 ${line([...below].reverse())} Z`,
  ].filter(Boolean).join(" ")
  const edge = [
    shadesAbove && `M${line(above).slice(1)}`,
    shadesBelow && `M${line(below).slice(1)}`,
  ].filter(Boolean).join(" ")
  return { fill, edge }
}

/**
 * Saturation across, brightness up: drag, or use the arrow keys (Shift for
 * bigger steps). A drag previews and saves on release. Colors a pick may not
 * take are shaded, and the marker stays out of them.
 */
export function ColorPickerSelection({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  const { hsv, hex, labels, isAllowed, update } = useColorPicker()
  const shaded = React.useMemo(() => (isAllowed ? shadedRegion(isAllowed, hsv.h) : null), [hsv.h, isAllowed])
  const pick = (event: React.PointerEvent<HTMLDivElement>, done: boolean) => {
    const rect = event.currentTarget.getBoundingClientRect()
    update({
      h: hsv.h,
      s: clamp((event.clientX - rect.left) / rect.width, 0, 1) * 100,
      v: (1 - clamp((event.clientY - rect.top) / rect.height, 0, 1)) * 100,
    }, done)
  }
  return (
    <div
      role="slider"
      tabIndex={0}
      aria-label={labels.field}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(hsv.s)}
      aria-valuetext={`Saturation ${Math.round(hsv.s)}%, brightness ${Math.round(hsv.v)}%`}
      className={cn(
        "relative h-32 w-full cursor-crosshair touch-none rounded-md shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--foreground)_8%,transparent)] outline-hidden focus-visible:ring-2 focus-visible:ring-ring",
        className,
      )}
      style={{ background: `linear-gradient(to top, #000, transparent), linear-gradient(to right, #fff, hsl(${hsv.h} 100% 50%))` }}
      onPointerDown={(event) => {
        event.preventDefault()
        event.currentTarget.focus()
        event.currentTarget.setPointerCapture(event.pointerId)
        pick(event, false)
      }}
      onPointerMove={(event) => {
        if (event.currentTarget.hasPointerCapture(event.pointerId)) pick(event, false)
      }}
      onPointerUp={(event) => {
        if (!event.currentTarget.hasPointerCapture(event.pointerId)) return
        event.currentTarget.releasePointerCapture(event.pointerId)
        pick(event, true)
      }}
      onKeyDown={(event) => {
        const step = event.shiftKey ? 10 : 1
        const move = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, step], ArrowDown: [0, -step] }[event.key]
        if (!move) return
        event.preventDefault()
        update({ h: hsv.h, s: clamp(hsv.s + move[0], 0, 100), v: clamp(hsv.v + move[1], 0, 100) }, true)
      }}
      {...props}
    >
      {shaded && (
        <svg
          aria-hidden
          viewBox="0 0 100 100"
          preserveAspectRatio="none"
          className="pointer-events-none absolute inset-0 size-full rounded-md"
          data-shaded-colors
        >
          <path d={shaded.fill} className="fill-[color-mix(in_srgb,var(--background)_72%,transparent)]" />
          <path d={shaded.edge} fill="none" vectorEffect="non-scaling-stroke" className="stroke-[color-mix(in_srgb,var(--foreground)_40%,transparent)]" strokeWidth={1} strokeDasharray="3 3" />
        </svg>
      )}
      <span
        aria-hidden
        className="pointer-events-none absolute size-4 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white shadow-[0_0_0_1px_rgb(0_0_0/0.45),0_1px_3px_rgb(0_0_0/0.4)]"
        style={{ left: `${hsv.s}%`, top: `${100 - hsv.v}%`, background: hex }}
      />
    </div>
  )
}

/** The hue, as a slider: drag or arrow keys; saved on release. */
export function ColorPickerHue({ className }: { className?: string }) {
  const { hsv, labels, update } = useColorPicker()
  return (
    <SliderPrimitive.Root
      value={Math.min(Math.round(hsv.h), 359)}
      min={0}
      max={359}
      step={1}
      thumbAlignment="edge-client-only"
      onValueChange={(h) => update({ ...hsv, h }, false)}
      onValueCommitted={(h) => update({ ...hsv, h }, true)}
      className={cn("w-full touch-none select-none", className)}
    >
      <SliderPrimitive.Control className="relative flex h-4 w-full items-center">
        <SliderPrimitive.Track className="relative h-3 w-full grow overflow-hidden rounded-full bg-[linear-gradient(90deg,#f00,#ff0,#0f0,#0ff,#00f,#f0f,#f00)] shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--foreground)_8%,transparent)]" />
        <SliderPrimitive.Thumb
          aria-label={labels.hue}
          className="block size-4 rounded-full border-2 border-white shadow-[0_0_0_1px_rgb(0_0_0/0.45),0_1px_3px_rgb(0_0_0/0.4)] has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring"
          style={{ background: `hsl(${hsv.h} 100% 50%)` }}
        />
      </SliderPrimitive.Control>
    </SliderPrimitive.Root>
  )
}

type EyeDropperConstructor = new () => { open: () => Promise<{ sRGBHex: string }> }

/** Samples a color from anywhere on screen, where the browser offers it (Chromium does). */
export function ColorPickerEyeDropper({ className, ...props }: React.ComponentProps<typeof Button>) {
  const { labels, setHex } = useColorPicker()
  const EyeDropper = (globalThis as { EyeDropper?: EyeDropperConstructor }).EyeDropper
  if (!EyeDropper) return null
  return (
    <Button
      type="button"
      variant="outline"
      size="icon-sm"
      aria-label={labels.eyedropper}
      title={labels.eyedropper}
      className={cn("shrink-0 text-muted-foreground", className)}
      onClick={async () => {
        try {
          const result = await new EyeDropper().open()
          setHex(result.sRGBHex, true)
        } catch {
          // Dismissed with Escape: nothing picked.
        }
      }}
      {...props}
    >
      <PipetteIcon aria-hidden className="size-4" />
    </Button>
  )
}

const FORMATS: readonly ColorFormat[] = ["hex", "rgb", "hsl"]

/** Which form the color reads in beside it. */
export function ColorPickerOutput({ className }: { className?: string }) {
  const { format, labels, setFormat } = useColorPicker()
  return (
    <Select value={format} onValueChange={(next) => setFormat(next as ColorFormat)}>
      <SelectTrigger aria-label={labels.format} className={cn("h-8 w-18 shrink-0 text-xs", className)}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {FORMATS.map((format) => (
          <SelectItem key={format} value={format} className="text-xs">
            {format.toUpperCase()}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}

/**
 * The color in the chosen form. Hex is edited: a full hex previews as it is
 * typed and is saved on Enter or blur. RGB and HSL are read out.
 */
export function ColorPickerFormat({ id, className }: { id?: string; className?: string }) {
  const { format, hex, labels, setHex } = useColorPicker()
  const [text, setText] = React.useState(hex.slice(1).toUpperCase())
  React.useEffect(() => setText(hex.slice(1).toUpperCase()), [hex])

  if (format === "hex") {
    const commit = () => {
      const next = normalizeHex(text) ?? hex
      setText(next.slice(1).toUpperCase())
      setHex(next, true)
    }
    return (
      <div className={cn("relative flex min-w-0 flex-1 items-center", className)}>
        <span aria-hidden className="pointer-events-none absolute left-2.5 font-mono text-xs text-muted-foreground">#</span>
        <Input
          id={id}
          value={text}
          aria-label={labels.hex}
          spellCheck={false}
          maxLength={7}
          onChange={(event) => {
            const raw = event.target.value.replace(/^#/, "")
            setText(raw)
            if (raw.length === 6 && normalizeHex(raw)) setHex(raw, false)
          }}
          onBlur={commit}
          onKeyDown={(event) => {
            if (event.key !== "Enter") return
            event.preventDefault()
            commit()
          }}
          className="h-8 pl-5 font-mono text-xs uppercase"
        />
      </div>
    )
  }

  const values = format === "rgb" ? hexToRgb(hex).map(String) : hexToHsl(hex).map((value, index) => (index === 0 ? String(value) : `${value}%`))
  const channels = format.toUpperCase()
  return (
    <div role="group" aria-label={channels} className={cn("flex min-w-0 flex-1 items-center -space-x-px", className)}>
      {values.map((value, index) => (
        <Input
          key={channels[index]}
          readOnly
          value={value}
          aria-label={channels[index]}
          className={cn(
            "h-8 min-w-0 px-1.5 text-center font-mono text-xs",
            index === 0 ? "rounded-r-none" : index === values.length - 1 ? "rounded-l-none" : "rounded-none",
          )}
        />
      ))}
    </div>
  )
}
