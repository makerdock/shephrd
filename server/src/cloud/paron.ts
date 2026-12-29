/**
 * Paron (`docs/paron.md`): the iPhone app's build command. On a Mac it drives that Mac's Xcode; anywhere else it compiles
 * in an Instabox box, on Linux. The server installs it when it starts (`setup/`: `Setup.ensure`, `installParon`).
 *
 * The box needs the `instabox` CLI signed in, as the Linux simulator's does (`cloud/linuxsim.ts`), so only a **local**
 * Worker's brief gets this footer; a Worker in a box keeps using NoMac.
 */

/** What a local Worker's brief says about building the iPhone app when its task is Apple work. It goes before `linuxSimFooter`. */
export const paronFooter = () =>
  [
    '',
    '',
    '---',
    'If this task builds the iPhone app (`mobile/`), build it with Paron, never with `xcodebuild` or NoMac directly. Read `docs/paron.md`.',
    '- First run `mobile/scripts/paron.sh check`: `PARON_OK` means go ahead; anything else says why it cannot be used here (then use NoMac, below, and say so in your report).',
    '- The rule is: call `mobile/scripts/paron.sh build` and nothing else (`--device`, `--release`, `--box` when needed). It prints the path of the built `Shephrd.app`, or the compile errors. Never run `instabox create`, `rm` or `snapshot` for it yourself.',
    '- It does not build the Mac app (`mac/`) and runs no tests: `swift build`, `swift test` and UI tests go to NoMac, below, or this machine if it is a Mac.',
    '- When you used the box, run `mobile/scripts/paron.sh down` as your last call.',
  ].join('\n');
