/**
 * The Linux iOS simulator (`docs/linuxsim.md`): an Instabox box, made from a prepared snapshot, that runs an already-built
 * iPhone simulator app (install, launch, tap, type, read the screen, screenshots). It is cheaper and quicker to reach than
 * a NoMac cloud Mac, so for that kind of work a brief names it first; it cannot compile Swift or run the Mac app, so
 * NoMac (`cloud/nomac.ts`) stays for those.
 *
 * It needs the `instabox` CLI signed in, which only the machine running this server has, so only a **local** Worker's
 * brief gets this footer; a Worker in a box has no Instabox sign-in and keeps using NoMac alone.
 */

/** What a local Worker's brief says about the Linux simulator when its task is Apple work. It goes before `nomacFooter`. */
export const linuxSimFooter = () =>
  [
    '',
    '',
    '---',
    'If this task runs the iPhone app (`mobile/`) to look at it or drive it (screenshots, taps, typing, reading the screen), use the Linux iOS simulator FIRST, before NoMac. Read `docs/linuxsim.md`.',
    '- First run `mobile/scripts/linuxsim.sh check`: `LINUXSIM_OK` means go ahead; anything else says why it cannot be used here (then use NoMac for this part too, and say so in your report).',
    '- The rule is: call `mobile/scripts/linuxsim.sh` and nothing else (`up`, `install <App.app>`, `x <command>`, `shot <name>`, `down`). Never run `instabox create`, `rm` or `snapshot` for it yourself.',
    '- It only RUNS a simulator build. It cannot compile Swift, run `swift test` / `xcodebuild`, or run the Mac app (`mac/`): those go to NoMac, below. Build the iPhone app once (NoMac, or this machine if it is a Mac), then do every look-and-drive step on the Linux simulator.',
    '- One phone, one Session at a time: `LINUXSIM_BUSY` (exit 75) means another Session holds it; wait and retry, do not make a second box. Run `mobile/scripts/linuxsim.sh down` as your last call.',
  ].join('\n');
