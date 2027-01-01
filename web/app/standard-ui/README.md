# Standard UI 1.0.0

This folder is a copy of https://github.com/nareshagarwalTech/standard-ui. Do not edit it here:
change the design there, then run `node scripts/sync.mjs <this folder>` from that repository.

| File | What it is |
|---|---|
| `tokens.css` | Every colour, shadow, radius and size as a CSS variable, light and dark |
| `theme.css` | The Tailwind CSS 4 theme built on those variables |
| `components.css` | The `sui-` component classes (buttons, fields, cards, menus, navigation, motion) |
| `standard-ui.css` | Tokens and components in one file, for a page without Tailwind |
| `check.mjs` | `node check.mjs <source folder>` lists colours that are not tokens |

Rules for building screens with it are in the `standard-ui` skill.
