# UI state rules

Every screen of every client (web, Deck, DCC panels) follows these rules. Check a change against this list before
calling it done; a self-review of UI code goes through it item by item.

The question behind every rule: what does the person see at each moment, and is it true?

## Waiting is not failure

1. **An error is shown only when it is confirmed.** "Offline", "Cannot reach the server", "Not found" appear only after
   a request actually failed or a stated time limit passed, never because something has not happened yet.
2. **Every wait has its own state.** Starting, loading, connecting, checking, saving: each has a visible, honest label
   ("Connecting…", "Loading…"), distinct from both success and failure.
3. **A lost connection reconnects quietly first.** Show "Reconnecting…" during a grace time; switch to an error only if
   it does not come back.

## Nothing happens out of sight

4. **A long operation stays visible to the end.** Update, install, upload, import, migration: the window does not
   close or go blank while it runs; it shows progress and what happens next ("opens again when done").
5. **No silent disappearance.** A window, dialog or row never vanishes without the person having asked for it or being
   told why.
6. **Background work that needs no attention stays in the background**, but its result (done or failed) is visible
   where the person will look.

## Every state is designed

7. For each view, list its states and check each one is drawn: first load, loading more, empty, partial (some data,
   some failed), offline with a saved copy, error with a way out (Retry, what to do), and success.
8. **An error says what to do.** A message names the cause in plain words and the next step, or that the app retries
   by itself.
9. **No flicker between states.** A state shorter than about 300 ms is not shown (a spinner that blinks is worse than
   none); a known answer stays visible while it is refreshed.

## Actions

10. **Every action answers at once**: pressed state, then progress, then result. A button that started work is
    disabled or shows the work, so it is not pressed twice.
11. **The person can tell success from nothing happening.** A save, launch or send ends with a visible result.

## Before finishing a UI change

- Walk the start of the app (cold start, slow server, no server, signed out) and the change's own flow, and write down
  what is on the screen at each step.
- Check the same on a phone-sized screen (AGENTS.md rule 8).
