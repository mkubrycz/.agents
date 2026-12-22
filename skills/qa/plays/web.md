# Web apps

Use the browser tools available in the current session and follow their control instructions. Reuse an authorized session or start a disposable one. Record the URL, build as the product shows it, browser, viewport, account role, and fixture IDs. Confirm tenant and environment before a write. Authentication and tool availability are separate prerequisites.

## Select checks from the change

- Drive the intended journey using current page state and user-facing controls. Capture the relevant initial state, action, and resulting page or record. Verify navigation, refresh, and persisted results when the claim requires them.
- For forms, check one valid submission and the relevant invalid boundary. Distinguish a preview, saved draft, confirmed record, and downstream completion. Inspect state after a timed-out submission before retrying.
- For interactive changes, inspect keyboard access, focus, names, validation messages, and loading or empty states that affect the journey. Use representative narrow and wide viewports when layout changed.
- Check the product outcome as well as relevant console or network errors. A successful HTTP response does not prove the page displayed the right state. A screenshot does not prove the record persisted.

## Evidence and stopping

Capture screenshots or page snapshots with decisive state and record IDs. Retain traces, recordings, or downloaded files when the current tools support them and they help decide the claim. Do not require a work-machine browser helper or invent a recording capability. Inspect recordings for secrets and add assertions before treating generated steps as automation.

Protect real customer data. Prefer synthetic fixtures. Emails, payments, destructive actions, production writes, and new recipients must fit explicit scope. Close only sessions created for the run and preserve the user's existing tabs and login state. Mark checks BLOCKED when an authorized login or required browser capability is unavailable.
