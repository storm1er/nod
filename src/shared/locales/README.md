# Nod interface languages

Every string the interface shows lives here. English (`en/`) is the source of
truth; other languages translate it. The app formats messages with
[ICU MessageFormat](https://unicode-org.github.io/icu/user-guide/formatting-and-messaging-intermediary/icu-message-format.html)
through [i18next](https://www.i18next.com/) and `i18next-icu`, so full
sentences — never fragments joined in code — carry named placeholders:

```json
{
  "usage": {
    "summary": "Your usage is {used} of {limit} in {month}.",
    "runsCount": "{count, plural, one {# run} other {# runs}}"
  }
}
```

- Keys are stable ids chosen by meaning, never the English text itself. Changing
  the English wording of a key keeps the key.
- Placeholders are named (`{model}`, `{month}`) and may move freely inside a
  translation. Every language must keep exactly the placeholders of English.
- Plurals use ICU `plural` with the categories that language has (English and
  French: `one`/`other`; Polish would add `few`/`many`).
- Rich text (links, emphasized words) uses numbered tags that the interface
  swaps for the real elements: `Read the <0>docs</0> for details.`
- `en` is the fallback when a translation is missing.

## Adding a language

1. Create `src/shared/locales/<code>/` (e.g. `src/shared/locales/nl/`) containing
   a JSON file for each file in `src/shared/locales/en/`, with the same keys.
   `fr/` shows a full translated example.
2. Register it with one import and one line each in
   `src/shared/locales/index.ts` (`languages` and `translations`) — name the
   language with its endonym (English, Français, Nederlands, עברית), and set
   `dir` to `rtl` for Arabic, Hebrew, Persian and Urdu.

Nothing else: the language picker, fallback, formatting locale and document
direction follow the registry. `pnpm test` fails on any missing key or any
mismatched placeholder, so start from `en/` and translate in place. The desktop
menus and notifications use the `desktop` namespace of the same folder.

## Translating

- Translate whole messages around their placeholders; never translate word for
  word or reorder fragments mechanically — the sentence belongs to the target
  language.
- Keep product and provider names unchanged (Nod, Discord, Slack, OpenAI…), and
  keep model identifiers (`{model}`, `{month}`…) exactly as they are.
- Accessibility labels, error messages and irreversible-action warnings matter
  as much as buttons: users need them to stay safe in their own language.
- Address the user the way software in your language does, consistently
  throughout.
