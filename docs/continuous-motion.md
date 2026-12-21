# Continuous motion in the GUI

Each renderer window shares one clock for repeating status indicators in
`src/gui/components/activity-motion.ts`. The budget is **30 updates per second
across the window**. One independent CSS loop can keep a 120 Hz display drawing
120 frames per second even when everything else updates at 30 Hz.

| Motion | Behavior | React ref |
| --- | --- | --- |
| Loading or refresh icon | One turn per second, 30 steps | `spinActivityIcon` |
| Activity text | Wait 600 ms, sweep for 1 s every 3 s | `sweepActivityLabel` |
| Indeterminate bar or skeleton | Same sweep as activity text | `sweepActivityBar` |
| Sidebar and title indicators | Ten glyphs per second, synchronized across rows | `ActivitySpinner` component |

Give a running tool one moving indicator. Keep the verb beside its spinner
still. A collapsed group shows activity in its summary. When expanded, leave
the summary still and let each running step show its own status.

Attach the ref while the operation is pending. Keep each frame local to the
indicator and prefer transforms over changing text or geometry. The clock skips
missed frames and sleeps until the next visible change. Offscreen elements,
hidden documents and reduced motion should generate no animation callbacks.
Preserve the accessible status and a readable still state. When hiding a pane,
remember that `visibility: hidden` alone can leave it intersecting the viewport.

Decorative effects settle after a finite pass. Direct manipulation, scrolling,
short transitions and live input such as microphone levels follow their own
input or browser timing.

## Checking the budget

Use a steady scene with a local fixture and a fixed viewport and display scale.
Measure waiting for a reply, running a tool, adding a second loading control,
then hiding all indicators. In a three-second Chromium trace, a continuously
rotating indicator should produce about 90 shared ticks, including when more
indicators appear. A lone waiting label should need only one second of motion.
Exclude unrelated updates such as elapsed seconds and blinking text carets.

For CPU comparisons, sample renderer and GPU process CPU time over equal
intervals outside tracing. Record the display refresh rate, device scale,
window size and processor. Extra indicators can add painting work even when
they share every tick. CPU time and frame counts alone cannot measure energy use.
