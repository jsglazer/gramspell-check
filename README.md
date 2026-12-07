# Gramspell Check

[![GitHub release](https://img.shields.io/github/v/release/jsglazer/gramspell-check?logo=github)](https://github.com/jsglazer/gramspell-check/releases)
[![License](https://img.shields.io/badge/License-MIT-blue.svg)](https://github.com/jsglazer/gramspell-check/blob/main/LICENSE)
[![Made with Claude](https://img.shields.io/badge/Made_with-Claude-D97756?logo=anthropic)](https://claude.ai)
[![Gemini Flash Antigravity](https://img.shields.io/badge/Gemini%20Flash-Antigravity-4f86f7?logo=google-gemini&logoColor=white)](https://github.com/google-gemini)
[![CI](https://github.com/jsglazer/gramspell-check/actions/workflows/ci.yml/badge.svg)](https://github.com/jsglazer/gramspell-check/actions/workflows/ci.yml)
[![CodeQL](https://github.com/jsglazer/gramspell-check/actions/workflows/codeql.yml/badge.svg)](https://github.com/jsglazer/gramspell-check/actions/workflows/codeql.yml)
[![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/jsglazer/gramspell-check/badge)](https://securityscorecards.dev/viewer/?uri=github.com/jsglazer/gramspell-check)

An Obsidian plugin that checks a note for spelling, grammar and factual errors with Claude. Problems are marked in the note, the proposed fixes are listed with diffs in a right-sidebar pane, and the pane can also score the writing's flow, clarity and reasoning when you ask. Works on desktop and iOS.

## What it does

- Pick **Spelling**, **Grammar**, **Judgement calls**, **Facts** or **All** from the dropdown at the top of the pane, then press **Check**. The ribbon icon and the **Check note** command run the same choice. Each kind is its own request. Checking one kind again replaces only its own open cards; the others stay.
- **Spelling** errors get a light-yellow background in the note. Real-word mistakes (*their/there*, *affect/effect*, *form/from*) are caught as well as typos. Proper nouns, technical terms and words in your dictionary are left alone.
- **Grammar** errors get a red wavy underline. These are clear-cut errors: agreement across long phrases, pronoun case, verb forms, articles, doubled or missing words, apostrophes, who/whom, fewer/less, comma splices and fragments. Style preferences such as passive voice are not flagged.
- **Judgement calls** get a blue dotted underline. These are changes a careful editor would usually make but writers may differ on: ambiguous pronouns, dangling or misplaced modifiers, parallelism, tense consistency, that/which, optional commas and other punctuation. Their cards start unticked, so you choose the ones you want.
- **Facts** get a maroon underline. Claude verifies them with web search on reputable sources, skipping blocked sites, and each card links its source.
- **Forbidden words** get a purple dotted underline. You list the words or phrases in settings. For `word => replacement` entries the plugin finds every use itself and offers the replacement, keeping the capitalisation; `word =>` deletes the word. For a word listed on its own, Claude suggests a minimal rewording in context.
- It **only corrects**: it never adds content or rewrites for style, and each fix is the smallest change that makes the text correct.
- Each problem is a card with a **Fix** checkbox (pre-ticked, except for judgement calls), a red/green word diff, and an explanation. Click anywhere on a card to jump to its text in the note (both flash briefly). Hovering a card outlines its text in the note, and hovering a mark in the note highlights its card. Clicking a mark brings its card into view and flashes it.
- **Your own fix**: each card has a text box. Click into it to start from Claude's suggestion (all selected, so you can type over it or edit it), and the diff and the Fix checkbox follow what you type. **Use Claude's suggestion** switches back.
- **Apply selected** applies every ticked fix in one change, so a single undo reverts all of them. Fixes in the same sentence are narrowed to the words they change, so they don't collide.
- **Ignore** hides a fix and remembers it for that note. For spelling, **Add to dictionary** adds the word to your dictionary note.
- Cards are one list in **note order**, each tagged with its kind; a setting groups them by kind instead. The panel and the note **stay aligned**: scrolling the note brings the panel to the first issue at the top of the note, and scrolling the panel brings the note to the card at the top of the panel. The aligned card gets an accent border.
- Filter chips show or hide each kind of issue, both the cards and the marks in the note.
- **Scores** at the bottom of the pane rate the note's Flow, Clarity and Reasoning from 1 to 100, each with a one-line reason. Scoring never happens automatically: a check doesn't score the note. Press **Score** (labelled **Rescore** once the note has scores) to score it, before or after a check. Running a check keeps the last scores until you rescore. The arrow beside **Scores** collapses the section to one line (Flow · Clarity · Reasoning), and the choice is remembered. Virtual-outliner entry lines (`@ …`, `@@ …`, `@@p …`) and `@%` comment lines are left out of the scoring.
- **Stamp gramcheck** writes `gramcheck: YYYY-MM-DD HH:MM:SS` to the frontmatter, adding the field if it isn't there. By default the stamp is written automatically once every check that **All** runs has been done and nothing is left open.

These are never checked or changed: frontmatter, code, math, URLs, link and embed targets (link aliases are checked), HTML tags, footnote keys, tags, block ids, `%%` comments, `JE: ` lines, and anything below a `DO NOT EDIT` heading.

Long notes are split at headings and checked in parallel, and results appear as each part finishes. **Cancel** stops a check or scoring in progress and keeps the cards already found. A request that gets no answer within 10 minutes is given up.

## Network use and privacy

The plugin contacts only the Anthropic API (`api.anthropic.com`), with your own API key, and only when you run a check or press **Score** / **Rescore**. There is no telemetry.

- **Sent with a check**: the note's text, the English variant, your whole dictionary, the forbidden words that have no fixed replacement, and the fixes you have ignored in that note. Fact checks with web search leave out the dictionary and forbidden words.
- **Sent for scores**: the note's text, without virtual-outliner lines.
- **Never sent as note text**: frontmatter, `%%` comments, and anything below a `DO NOT EDIT` heading.
- **Sent, although never changed**: code, math, links, tags and `JE: ` lines, because Claude needs them to read the text around them.
- **Web search is on by default for fact checks.** Claude writes search queries based on your note, and Anthropic's search provider runs them. Turn off **Verify facts with web search** to stop this.
- **Cancel** stops waiting for an answer, but Obsidian can't recall a request that was already sent, so it may still be processed and billed.
- **Stored in `data.json`**: your settings and, for each note, the text of the fixes you ignored. These entries follow the note when it is renamed and are removed when it is deleted in Obsidian.

Claude's explanations are shown as plain text, so a web page can't use them to load remote images.

## Settings

- **Anthropic API key**: a secret in Obsidian's keychain. The default secret name (`anthropic-api-key`) is the one Note Check uses, so the two plugins share the key. Only the secret's name is saved in `data.json`.
- **Model**: Claude Sonnet 5.5 by default. Opus 5.5, Fable 5.1 or Haiku 5.5 can be selected.
- **Effort**: Medium by default.
- **Checks**: Spelling, Grammar, Judgement calls and Facts can each be switched off for **All**. Forbidden words are checked with spelling. The **Scores** switch only shows or hides the Scores section, since scoring runs only when you press Score / Rescore.
- **English variant**: US (default), UK, Canada or Australia.
- **Dictionary note**: default `gramspell-check/Dictionary.md`, one word per line.
- **Verify facts with web search** (on by default) and **Blocked sites** (default reddit.com, quora.com, pinterest.com, answers.com and fandom.com). With web search off, facts are checked from Claude's own knowledge.
- **Forbidden words**: one per line, as `word`, `word => replacement` or `word =>`. Lines starting with `#` are ignored.
- **Keep panel and note aligned** (on by default) and **Group cards by kind** (off by default).
- **Stamp automatically** (on by default).
- **Highlight colours** for spelling, grammar, judgement calls, facts and forbidden words.

## Development

```bash
npm install
npm test        # Vitest, headless core tests
npm run coverage
npm run lint
npm run build   # typecheck + esbuild → main.js
```

Pure logic lives in `src/core/` and imports nothing from `obsidian` or the Anthropic SDK. That covers protected regions, quote anchoring, narrowing fixes to their minimal change, edit planning, word diffs, chunking, response parsing, prompts, the dictionary, scores and the stamp format. `src/controller.ts` runs checks, scoring, cancelling and stamping, with Obsidian injected so it can be tested. All network calls go through Obsidian's `requestUrl`. The only use of Obsidian internals is `editor.cm`, in `src/cm-marks.ts`.

## License

MIT
