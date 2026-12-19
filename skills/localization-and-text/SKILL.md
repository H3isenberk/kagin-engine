# Localization and text

- No visible text in code or scenes: keys only (`ui.trade.accept`). Keys describe the place, not
  the English words, so wording can change.
- Never build sentences from pieces. Word order differs. Use whole sentences with named
  placeholders: `{city} needs {amount} {good}`.
- Plurals through `tr_n()` with PO files. Two forms are not enough for many languages, and Turkish
  uses the singular after a number.
- Upper and lower case depend on the language: Turkish has dotted and dotless i. Do not call
  `to_upper()` on translated text; write headings as their own keys.
- Suffixes on names (Turkish, Finnish, Hungarian) cannot be glued on safely. Rephrase so the name
  stands alone: `Target: {city}`.
- Dates, numbers and units are formatted at display time, never stored as text.

## Layout

- Plan for 40% longer text; test with a pseudo language (`[!!! Ťřâďë ~~~ !!!]`).
- Use containers and wrapping. Avoid text in images.
- Fonts: set fallbacks for every script you ship, and check that the pixel font really has ğ, ş, ı.

## Checks to automate

Every key exists in every language; the same placeholders appear in each; no key is unused; no
string is longer than its field allows. Fail the build on the first two.

Story text belongs to its author: agents add keys and placeholders, people write the final lines.
