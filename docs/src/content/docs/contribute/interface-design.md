---
title: Interface design
description: The colors, type, spacing and icons Nod's interface uses, the rules that keep it simple, and how to check a UI change.
sidebar:
  order: 7
---

This page lists the design rules for Nod's web and desktop interface, and how to check a UI change before you open a pull request.

Nod follows the [n8n brand system](https://guidelines.n8n.design/): neutral gray surfaces, pink primary actions and clear text. Nod keeps its own symbol. It's a product mark, not a copy of the n8n logo.

## Keep it simple

Chat is the main work area. Tasks, schedules, apps, channels and the Vault support it. Keep navigation and results clear, and keep decoration out of active work.

| Do                                                      | Don't                                                   |
| ------------------------------------------------------- | ------------------------------------------------------- |
| Let the content speak for itself                        | Add eyebrow labels above titles                         |
| Use a title only when it adds something                 | Write titles that restate what the screen already shows |
| Keep text short, with little text per screen            | Explain a control that's already clear                  |
| Show a state with an icon or text, plus its color       | Let color alone carry a state or a safety decision      |
| Keep statuses, tabs and navigation items clear controls | Style controls as marketing capsules                    |

Use CSS classes for the web interface. Nod imports the Tailwind Preflight reset. The build does not generate utility classes. Keep the styles for each feature with its components.

Reusable pieces live in `src/web/ui`: buttons and fields, dialogs, tabs, tooltips, menus, pickers, selects, motion and icons. Feature pieces, such as the feedback dialog or a message card, live in `src/web/components`, and pages in `src/web/pages`. A file in `ui` may import only other `ui` files, `src/web/lib` and `src/shared`, and `pnpm lint` fails otherwise. Move a component into `ui` when it knows nothing about a feature and more than one feature uses it.

A component imports its own style sheet. The sheet then loads with the component, including a dialog you load on demand, and leaves the build when you delete the component. If a component uses classes from another component's sheet, import that sheet in it too.

Tests and the build's sign-in page load components in Node, which can't read a style sheet. `scripts/css-imports.mjs` makes each style sheet import an empty module there. Start any Node process that imports a web component with `--import ./scripts/css-imports.mjs`.

`src/web/main.tsx` is the one exception. It imports the foundation sheets the startup screen needs, including the shared `styles.css`, and their order decides which rule wins, so don't reorder that list.

The build can load a sheet in any order once several components import it. Put each rule in the sheet of the component whose class it styles, and don't let two sheets set the same property on the same element with selectors of equal weight. A rule that changes how a component looks inside another, like a message bubble around an action card, belongs in the outer component's sheet.

## Color

The palette lives in [`src/web/theme.css`](https://github.com/n8n-io/nod/blob/main/src/web/theme.css). Page styles use its variables. Don't add page-specific colors.

| Role                 | Variable                    | Light                    | Dark                  |
| -------------------- | --------------------------- | ------------------------ | --------------------- |
| Page                 | `--color-bg-page`           | #fdfdfd                  | `--black` (#191919)   |
| Sidebar              | `--color-bg-sidebar`        | `--gray-10` (#f8f8f8)    | #1f1f1f               |
| Cards, panels        | `--color-bg-raised`         | `--gray-0` (#fff)        | `--gray-90` (#242424) |
| Menus, dialogs       | `--color-bg-overlay`        | `--gray-0` (#fff)        | `--gray-85` (#353535) |
| Quiet fill           | `--color-bg-subtle`         | `--gray-15` (#f1f1f1)    | `--gray-90` (#242424) |
| Strong fill, inset   | `--color-bg-strong`         | `--gray-20` (#eaeaea)    | `--gray-85` (#353535) |
| Inverse fill         | `--color-bg-inverse`        | `--color-text`           | `--color-text`        |
| Main text            | `--color-text`              | `--black`                | `--white`             |
| Secondary text       | `--color-text-secondary`    | `--gray-80` (#464646)    | `--gray-30` (#d6d6d6) |
| Tertiary text        | `--color-text-tertiary`     | `--gray-70` (#676767)    | `--gray-40` (#bfbfbf) |
| Placeholder text     | `--color-text-placeholder`  | `--gray-60` (#868686)    | `--gray-50` (#a4a4a4) |
| Text on inverse fill | `--color-text-inverse`      | `--color-bg-page`        | `--color-bg-page`     |
| Border base          | `--color-base`              | `--black`                | `--white`             |
| Control outline      | `--color-border`            | 24% base                 | 24% base              |
| Divider, card edge   | `--color-border-secondary`  | 12% base                 | 12% base              |
| Quiet card edge      | `--color-border-tertiary`   | 8% base                  | 8% base               |
| Faintest line        | `--color-border-quaternary` | 6% base                  | 6% base               |
| Primary action       | `--primary`                 | `--brand-pink` (#ff91ac) | `--brand-pink`        |
| Text on primary      | `--primary-foreground`      | `--black`                | `--black`             |
| Selected surface     | `--accent-soft`             | `--pink-10` (#ffe8ec)    | `--pink-80` (#5a0026) |
| Link and focus       | `--link`, `--ring`          | `--pink-70` (#87003c)    | `--brand-pink`        |
| Sent message         | `--chat-sent`               | `--pink-20` (#ffd0d9)    | `--pink-80`           |
| Text on sent message | `--chat-sent-foreground`    | `--black`                | `--white`             |

Borders mix `--color-base` with transparency, so the same border reads correctly on the page, raised panels and dialogs. Pick a border by strength and don't write a gray step for a line.

In a bot's chat, `.app-shell` carries `data-tone` with its 3D avatar's color, and `src/web/tones.css` derives the accent, link, primary, sent-bubble, selection, focus and pink chart variables from it, while the page and background colors stay neutral. So a chat element follows the bot's color only if it uses these variables: never write `--brand-pink`, a `--pink-*` step or a pink hex in chat UI. Color text and icons with `--accent` or `--link`, not `--primary`, which is a fill and is too light for text in several avatar colors.

Use black text on brand pink. Brand pink text doesn't have enough contrast on a light surface, so light-theme links and keyboard focus use deep pink, `--pink-70`.

| Element                                         | Minimum contrast |
| ----------------------------------------------- | ---------------- |
| Body text                                       | 7:1              |
| Small text, placeholders, links and status text | 4.5:1            |
| Essential control boundaries and focus          | 3:1              |
| Dividers                                        | Can be softer    |

Success (`--success`), warning (`--warning`), error (`--error`) and information (`--info`) are product states, each with a `-soft` background. Always pair them with an icon or text.

Native charts use the [brand's pink and neutral palette](https://guidelines.n8n.design/colors) through `--chart-1` to `--chart-12`. Use `--chart-line-1` to `--chart-line-3` for lines and bar outlines so marks stay readable on light and dark surfaces. Keep category names, values and line styles available; color alone must not identify a series. Maps, diagrams and other native visuals use the same pink selection and neutral surface tokens as the rest of the interface. Reserve success, warning, error and information colors for actual states, not chart categories.

## Type

On macOS, the interface uses the system font, San Francisco. On other systems it uses Inter Variable, which Nod serves from `public/fonts`. Code uses SF Mono in Safari, Menlo in other macOS browsers and the desktop app, and Geist Mono everywhere else. Inter and Geist Mono use the SIL Open Font License. Use regular weight for body text and medium for headings. Use `--font-sans` and `--font-mono` from `src/web/base.css` instead of naming a font.

For web startup, Nod uses a small copy of Geist Mono from `src/web/fonts`. It contains basic Latin characters and common symbols. When a character needs the full font, Nod switches the entire family to that font. This keeps letter spacing consistent within a word. The desktop app uses the full font directly. Browsers download Inter only on systems that don't have the macOS system font.

Let the operating system control font smoothing in the desktop app, the setup window and document previews. Check text at the default zoom level.

| Use                         | Size                   | Line height            |
| --------------------------- | ---------------------- | ---------------------- |
| Page title                  | 32 px; 28 px on phones | 36 px; 32 px on phones |
| Sign-in story title         | 40 px                  | 42 px                  |
| Message and long text       | 16 px                  | 1.6                    |
| Control and supporting text | 14 px                  | At least 18 px         |
| Small graphic detail        | 10 px                  | At least 14 px         |

Turn on standard ligatures, balance short headings, and let paragraphs wrap naturally. Keep code, passwords, URLs and user content in their original case. Don't apply the brand's uppercase capsule style to technical data.

## Spacing and shape

| Rule           | Value                                                                                               |
| -------------- | --------------------------------------------------------------------------------------------------- |
| Layout spacing | 8 px steps; 4 px and 12 px for small controls and details                                           |
| Corners        | 8 px for controls, 12 px for content, 16 px for dialogs; fully round for dots, avatars and switches |
| Content width  | Pages up to 1184 px, chat up to 880 px                                                              |
| Phone inset    | 16 px                                                                                               |
| Depth          | Borders and space for lists; shadows for menus, dialogs and the composer                            |

Page padding changes with the available width. Pages share one title size, and actions align with the page heading.

Leave 8 px before a file preview that follows reply text or an action card in the same message.

## Icons and brand details

| Item               | Rule                                                                                                                                  |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------- |
| Icon set           | [n8n icons](https://n8n-icons.vercel.app/) from `src/web/ui/icons.tsx`; Lucide only where the set has no icon yet                     |
| Icon sizes         | The 12 px drawing at 14 px and below, the 16 px drawing up to 18 px, scaled to 28 px for sidebar navigation; page titles have no icon |
| Icon style         | Outline by default, Solid for the selected navigation item; neutral color, pink for selected navigation, state colors on status icons |
| Connected services | Logos keep their official colors                                                                                                      |
| Dot grid           | 24 px, only on the sign-in story and the empty conversation. Never in messages, tables, forms, app lists or Settings.                 |

Don't show a construction grid. Keep the existing reduced-motion behaviour. The brand guide doesn't define motion for product interfaces yet.

The sidebar is 96 px wide when collapsed and 224 px when expanded. Keep its 44 px Nod mark and navigation icons the same size and position through the width transition. Chat message actions and composer controls share 32 px targets and 4 px gaps.

The sidebar toggle sits at the middle of its divider. Its rounded panel outline has a wider sidebar pane when open and a narrow inset when closed. Keep a 44 × 44 px target around the 32 × 32 px circular face. Reveal it near the edge after 120 ms, wait 300 ms before hiding it, and keep it visible through the sidebar transition. Keyboard focus and touch keep it available; reduced motion removes the animation and delays.

## Tooltips and shortcuts

Use `Button`'s `title` and `shortcut` props for action hints. Wrap other controls in `Tooltip` to share the same surface, spacing, and keyboard hint style. Tooltips appear 500 ms after the pointer rests on a control and disappear as soon as it leaves, with no fade in either direction.

Set the `disabled` prop on `Tooltip` while its menu or panel is open. Check that the microphone hint stays clear of the actions on a small screen.

Show hints after 100 ms of pointer hover or immediately on keyboard focus. Only show shortcuts that work on the current platform. Keep essential instructions visible without hovering.

Use `isPrimaryModifier` for Command on macOS and Control on Windows and Linux. Generate hints with `shortcutLabel` and accept only the modifiers the action supports.

## Shared tabs and action menus

Use `Tabs` for switching between related panels. Apps and workbook sheets use pills; Settings and diagnostics use the underline variant. The component owns selection, focus and arrow-key navigation. Pages own the content and can refuse a tab change while an edit needs saving. Keep page-specific tab styles to layout and spacing.

Use `ActionMenu` for a button that opens a list of actions or choices. It shares menu spacing, selection, disabled states, keyboard navigation, dismissal and focus return. Menus that open from somewhere other than one button, such as the message, microphone and voice menus, build on `useActionMenu`, `ActionMenuPopup` and `ActionMenuItem` so they keep the same Tab, Escape and focus-return rules while adding their own context-click, recording, search and permission behavior.

Use `ToggleGroup` and `Toggle` from `ui.tsx` for a row of pressed buttons, such as view switches and filters. Tab lands on the pressed button and the arrow keys move along the row. Use a Base UI `RadioGroup` only when choosing an option doesn't send or move on right away, since its arrow keys pick as they move.

Short confirmations that leave on their own, such as a saved schedule or sent feedback, use a Base UI `Toast` manager, so they pause while hovered or focused and F6 reaches them. Notices that stay until the person acts, such as desktop updates, remain status panels.

Confirm a delete, disconnect, reset or discard with `AlertDialog` and `DialogContent` from `ui.tsx`. A click outside doesn't dismiss it, so the person answers with a button or Escape.

Use `Select` from `ui/select.tsx` for a short list where one option is picked, and place it in a `Field` so its label and hint reach the trigger. Keep searchable selection in `SearchPicker`. Form popovers, editor tools, emoji pickers and native system menus retain their own interaction rules.

<details>
<summary>Rules for each surface</summary>

| Surface                   | Rule                                                                                                               |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| Shell                     | Neutral sidebar, pink selection, quiet utility controls                                                            |
| Chat                      | Neutral received bubbles, pink sent bubbles, readable tables and files                                             |
| Composer                  | Clear boundary, visible focus, one primary send action                                                             |
| Scheduled work            | Shared title, row spacing and action height; each schedule contains its details and run history                    |
| Apps and channels         | Neutral cards, visible connection state, consistent controls                                                       |
| Vault                     | Clear selection, fields and error states; secure forms preserved; one summary line and the ways to add while empty |
| Usage                     | Standard setting rows and one split bar; activity in a subpage                                                     |
| Sign-in                   | Plain capability text, pink sign-in action, one inset story panel                                                  |
| Onboarding                | Clear connection steps, no decorative grid behind fields                                                           |
| Credentials and approvals | Clear action hierarchy; origin and expiry preserved                                                                |
| File previews             | One panel beside the chat; quiet header actions; local scrolling                                                   |
| Native desktop setup      | Same palette and type scale as the web app                                                                         |

</details>

## Check your change in the running app

The test suite doesn't cover how the interface looks. Run Nod with synthetic data and look at the change yourself.

```mermaid
flowchart TD
  change([Your UI change]):::accent --> data[Load synthetic data]
  data --> sizes[Light and dark,<br/>desktop and phone]
  sizes --> states[Menus, focus, errors,<br/>empty and full]
  states --> checks[Run the checks]
  checks --> report[Report UI and live<br/>checks separately]:::go
```

- Run `pnpm run check:ui` to verify that every component in `src/web` imports the CSS classes and `@keyframes` it uses along its lazy-load paths and has no conflicting selectors across independent stylesheets.
- Run `pnpm style-guide`, or open `/style-guide.html` while `pnpm dev` runs, to see the colour tokens and every shared component with its variants and its hover, focus, pressed and disabled states, in light and dark. The style guide lives in `src/web/style-guide` and uses made-up data. Add a component or variant there when you add one to `src/web/ui`. Production builds only include `index.html`, `chat.html` and `access.html`, so the style guide never ships.
- Check light and dark themes at desktop and phone sizes.
- Open menus and dialogs. Check selected tabs, keyboard focus, disabled controls, long text, tables and errors.
- Check empty and populated states.
- Check that you can scroll to the setup buttons in a short desktop window.
- Save a region and check that focus returns to the picker. Open the time zone list and press Tab. The list must close and focus must move to the next control. Check that the list includes UTC and the saved time zone.
- Use `trackResize` from `src/web/lib/track-resize.ts` for panel handles. Check the arrow keys and drag the handle. If the pointer loses capture, the panel must save the width only once.
- Confirm the fonts load, text contrast holds and the page doesn't scroll sideways.
- Run `pnpm run check`, `pnpm run test:integration` and `pnpm run build`. Add screenshots with synthetic data to your pull request.

## Related resources

- [Contribute to Nod](/contribute/)
- [Checks and tests](/contribute/checks-and-tests/)
- [Pull requests](/contribute/pull-requests/)
- [Write docs](/contribute/write-docs/)
