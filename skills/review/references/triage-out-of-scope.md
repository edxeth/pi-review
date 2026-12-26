# Out-of-scope records

The `.out-of-scope/` directory in a repository keeps the reasons for rejected enhancements. [Triage](triage.md) reads it to recognize a request that was already decided, and adds to it when the user rejects a new one.

If the project records these decisions somewhere else, use that place. Keep the format of existing records. If there is no such place, propose `.out-of-scope/` with the first rejection. If the user does not want a record, put the reason in the closing comment only.

## Check a new request

Read every record while you gather context. Match by concept, not by keyword: a request for a "night theme" matches `dark-mode.md`. Tell the user which record matches and why the request was rejected, then ask whether that still holds.

| Answer | Prepare |
| --- | --- |
| Yes, still rejected | Add the item to the record's prior requests, comment and close. |
| No, reconsider | Delete or update the record, then continue normal triage. Leave old items closed. |
| Related but different | Leave the record alone and continue normal triage. |

## Record a rejection

Write a record only when the user rejects an enhancement, whether it came as an issue or a PR. Do not record:

- bugs
- duplicates
- behavior that already exists, because a later search would read it as a rejection
- work that is only postponed, such as "we're too busy right now"

Use one file per concept, with a short name in kebab case such as `plugin-system.md`. If a record for the concept exists, add the item to its prior requests. Do not list an item twice.

Give a reason that will still make sense in a year: the project's purpose, a technical constraint or a deliberate choice between alternatives. Write it like a short design note. Add a code sample if it makes the constraint clearer.

```markdown
# Dark mode

This project does not support dark mode or user-defined themes.

## Why this is out of scope

The renderer reads one color palette from `ThemeConfig` at build time.
Themes would need runtime style resolution in every component and a place to
store each user's choice. The project focuses on writing content. Sites that
embed the output control its appearance.

## Prior requests

- #42: "Add dark mode support"
- #87: "Night theme for accessibility"
```

The record is a local file, so preview and confirm it with the tracker changes. A link to it does not work until the file is on the default branch. Until then, give its path in the closing comment and tell the user that it still has to be committed.
