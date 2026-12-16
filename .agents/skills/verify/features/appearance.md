# Appearance

Web and connected desktop share Settings → Appearance (`/settings/appearance`). Theme and palette
follow the account. Mobile Settings is available even when unpaired. The TUI follows the terminal
and VS Code follows the editor.

## Sub-features

- `theme-web` picks System, Light or Dark and a color palette on the web.
- `theme-desktop` makes the same choices in the connected Electron app.
- `theme-mobile` picks the mode and palette on the phone.
- `text-size-mobile` picks the phone's text scale, S, M, L or XL.
- `theme-system` follows changes to the operating system's color scheme live.
- `theme-persist` shares colors on the account and keeps sizes and terminal fonts local.

## Driving it with verify

Use a fresh browser context, the desktop driver with its isolated profile, or the Expo web app at
390×844. For web and desktop sign in as the stack's first account. For mobile open Settings. Capture
each choice in light and dark with its ARIA snapshot.

1. Emulate light with `page.emulateMedia({ colorScheme: "light" })`. System and Default should be
   selected. The web and desktop controls are buttons with `aria-pressed` in the groups Theme, Color
   palette and Text size. Mobile uses named radio groups with a checked option.
2. Choose Dune. The warm paper background and the check in Dune's preview appear together. Change
   the emulated scheme to dark without reloading. The background turns dark brown, the previews
   change to their dark versions and Dune stays selected.
3. Pin Light while the OS is dark. Pick Tide and see a cool light background. Pin Dark, then emulate
   light. The background stays navy. Choose Large on web or desktop, XL on mobile.
4. Reload. Tide, Dark and the larger size stay selected. On web and desktop check that the first
   paint has `html.dark[data-palette="tide"]`, that `mend-theme` in local storage is `dark` and that
   the account menu agrees. An unpaired phone keeps all three choices in `mend-display`.
5. Choose T3. The sidebar is black, the sheet nearly black and the text neutral white. Check all
   twelve previews in both modes at 390px.
6. Sign into a fresh browser and pair a phone to the same account. Both start on T3 and Dark, with
   their own text sizes. Choose Light and Pine on the phone. Check that the open browser changes
   without reloading and that refreshing still opens Pine. A different account stays unchanged.
7. Restore Default in Color palette. Check the original dark colors, then choose System and see the
   original light colors. Restore Default in Text size (M on mobile). A fresh browser context still
   opens with System and the default palette.
