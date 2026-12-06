---
name: skill-submit
description: Check, pack and submit a skill to the Cairnly Marketplace. Explains what it will do and what a skill needs to be accepted, checks the skill folder against the Marketplace's rules, packs it into a zip, and submits it for review as the signed-in user (or opens the Submit page if it can't). Use when the user wants to submit, publish, share or upload a skill they made.
---

# Submit a skill to the Cairnly Marketplace

The skill folder is the one that holds its `SKILL.md` (for example
`.cairnly/skills/<name>` in the current project). Ask the user if it's unclear.

If the user gives loose files instead (a `SKILL.md` and scripts in different
places, or their contents pasted into the chat), build the folder first:
`~/Downloads/<name>/`, where `<name>` is the `name` in their `SKILL.md`, with
`SKILL.md` at its top, scripts in `scripts/`, and any other files where the
user says. Copy the files as they are; don't change their contents. Tell the
user the folder you made, then use it as the skill folder below.

`scripts/prepare_submission.py` takes these arguments: `skill-dir` (the
folder's absolute path), `link` (optional), `submit` (true to submit),
`note` (why the skill is needed) and `out-dir`.

## Steps

1. **Tell the user what will happen first**, before running anything, in
   these words (you may leave out lines that clearly don't apply):

   > **Submitting a skill to the Cairnly Marketplace.** Here's what I'll do:
   > 1. Check your skill folder against the Marketplace rules and pack it into a zip.
   > 2. Submit it for review as you (signed in to Cairnly). You'll get a link to follow it.
   > 3. It's security-scanned, then an admin approves or rejects it. Once approved, everyone can install it from the Store.
   >
   > **It's accepted only if:**
   > - `SKILL.md` is at the folder's top, with a `name` (lowercase letters, digits and hyphens) and a `description` of what it does and when to use it
   > - scripts live in `scripts/`
   > - there are no executables, archives, `.env` files or keys
   > - each file is at most 5 MB, and the whole skill at most 20 MB and 1000 files
   > - it isn't already in the Marketplace (admins update those from their source)
   >
   > **I'll need one or two sentences on why it's needed**; reviewers read them.

2. **Check and pack.** Run the script with `skill-dir`, and with `link` only
   if the skill is in a **public GitHub repository** or a GitLab project
   **visible to every signed-in user** (then the link is submitted
   instead of the zip).
   - `"ok": false` with `problems`: list them and help the user fix them
     (move scripts into `scripts/`, remove banned files, add the `SKILL.md`
     name and description). Run it again afterwards.
   - `"ok": true`: tell the user it passed and where the zip is
     (`zip_path`).
3. **Get the note.** If the user already said why the skill is needed, use
   their words exactly as written; don't reword, shorten or "improve" them.
   Otherwise ask for one or two sentences and use the answer as written.
4. **Confirm, then submit.** Unless the user already asked you to submit,
   show the skill's name and the note and ask "Submit it now?". Once they
   agree, run the script again with the same `skill-dir` (and `link`),
   `submit: true` and `note`. It submits as the signed-in user; nothing
   else needs to be clicked.
   - `"submitted": true`: tell the user it's waiting for review, give them
     `url` (their submission's page) and say an admin reviews it after a
     security scan.
   - `"ok": false` with an `error`: explain `error.message` in plain words.
     For a problem with the skill itself (for example `missing_description`,
     `invalid_skill_name`, `file_type_banned`, `already_submitted`) help fix
     it and try again. For `not_signed_in`, `unreachable` or anything else
     you can't fix, open `submit_url` with the `browser_open_tab` tool so the
     user can submit the zip there themselves, and stop.
5. Never submit a folder the user didn't ask to submit, never change the
   user's note, and never submit twice for one request.
