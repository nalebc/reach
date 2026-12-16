# Reach interface guide

Someone opening a laptop from a phone should be able to see which computer
they are connected to and open its screen immediately. Someone who spends
the day in a shell should be able to pin Terminal and get there in one tap.

Before adding a control, name the task it makes easier. If an existing control
already does the job, improve its placement or label first. Keep the main
action close to the content it acts on.

## Where things belong

- **Home** keeps the laptop centered even when recent work appears. Tapping
  the preview opens Screen. Keep Pause and the mascot independently tappable.
  Show setup guidance when screen access is unavailable. Put requests
  that need an answer first. Keep shortcuts user-selected. Show sharing actions
  only to owners who can invite. Use a second column when space permits.
  Continue working shows one item per tool. Keep recent file paths in memory
  and look up the file again in its shared folder before opening it.
- **Chats** supports Recent, Projects and Working views. Open pending
  decisions from Needs you, with the count beside the label. Keep outcome
  creation and history in Workflows.
- **Screen** gives the remote picture as much room as possible. Make viewing
  and controlling distinct. Keep keyboard and pointer controls reachable from
  the session. Label clipboard actions with their direction when text crosses
  devices. Keep paste and execution separate. Resolve pinned actions from
  the current host’s shortcut catalog so the keys match its operating system.
- **Tools** lists available capabilities in plain language. Describe what a tool
  does in one line. Keep pinning separate from opening it.
- **Terminal and chat** can be dense. Use monospace for commands, paths,
  output and key combinations. Use the interface typeface for instructions,
  navigation and permission decisions. Keep special keys near the input.
  Pins come from explicit drafts. Never collect terminal keystrokes as
  history. Recall sends the Up key and leaves Enter to the user.
- **Sharing** distinguishes managing existing access from inviting someone.
  Show who gets access, to what, and for how long before confirmation.
- **Search Reach** opens from the magnifier or with Command-K or Ctrl-K outside
  editors and remote input. Filter by the active computer’s permissions.
  Opening Screen still leaves control to a separate explicit action.
- **Settings** groups computer access, security, appearance and controls.
  Put detailed maintenance actions under Advanced.

## Graphite

Graphite is the default appearance. Use charcoal for the canvas, slightly
lighter surfaces for groups and a further step up for controls. Keep blue
for actions, focus and selection. The remote screen, file previews and
terminal output bring their own colors.

Keep the courier’s pearl shell, warm eyes and blue jacket. Change the icon
in [the portrait source](../scripts/brand-mascot.mjs) and run
`node scripts/build-brand.mjs` to regenerate the web and phone assets.
Check the animated courier alongside the icon.

### Color and feedback

Use the shared properties in [tokens.css](../src/tokens.css) for both owner
and agent pages. Check hover, pressed, focus, disabled and reconnecting states.

| Purpose | CSS properties |
| --- | --- |
| Canvas, grouped content, elevated controls | `--bg`, `--panel`, `--raised` |
| Labels and supporting text | `--text`, `--muted` |
| Primary action and its label | `--action`, `--action-ink` |
| Press feedback and subtle selection | `--action-pressed`, `--accent-wash` |
| Connected, live or successful | `--success` |

Reserve a filled blue button for the main decision. Pair green with a label
such as “Connected”. Use amber for warnings and red for destructive actions or
errors. Always explain the consequence in words. Preserve the courier artwork,
app logos and terminal output colors.

## Before shipping a change

Try a narrow phone, a tablet and a desktop with a keyboard. Check that the
bottom bar clears the last action, keyboard focus stays visible, and a long
computer name leaves room for controls. Aim for 44 × 44 CSS pixels or larger
for frequently tapped actions. Check reduced motion. Use synthetic content
for design reviews. Run `npm run test:file -- test/home-layout-chrome.test.mjs`
with Chrome installed to check layout, neutral surfaces and text contrast.

## Further reading

- [GitHub Primer color roles](https://primer.style/product/getting-started/foundations/color-usage/) distinguish interaction from status.
- [VS Code status bar guidance](https://code.visualstudio.com/api/ux-guidelines/status-bar) covers hierarchy and restrained alerts.
- [Blink Shell Smart Keys](https://docs.blink.sh/) show how to expose terminal keys alongside mobile input.
- [Windows App input modes](https://learn.microsoft.com/en-us/windows-app/input-keyboard-mouse-touch-pen) describe touch and pointer interaction in remote sessions.
