# The join screen: letting the room in

Podium shows the room how to join your talk on the projector: a large QR code, a short code and link, and the links
you want people to leave with. You can use Podium's own join screen, design a join slide yourself in Slidev,
PowerPoint or PDF, or both.

## Showing it

| Where | How |
|---|---|
| The presenting window (the projector) | press <kbd>Q</kbd> (for QR); <kbd>Q</kbd> again or <kbd>Esc</kbd> closes it |
| The phone remote | the **Join** button, or <kbd>Q</kbd> on a keyboard |
| The Slidev presenter view | the **Join screen** button in Podium's bar |

`Q` is free in Firefox, Chrome and Edge, in Vimium and in Slidev's own shortcuts. It is ignored while you type in a
text field.

- **Before you go live** the screen already works, so you can rehearse with it. Its QR opens `/j`, the page where
  people type a code, and a *Not live yet* note reminds you that no code works yet. Going live puts the session's
  code and short link on it without a reload.
- **The countdown** no longer starts when you go live. It starts with the talk: your first step forward, leaving your
  join slide, closing the join screen, or **Start** on the phone remote or in the presenter view. Tick *Start the
  countdown now* when going live to start it at once.
- **The room's phones** keep their slides while the projector shows the join screen. While you are live they get your
  links in a **Links** button in their bar.

## Option 1: Podium's join screen

Nothing to design. It shows, from left to right: the QR, the code and link, an invitation line, then your name and
photo, your links and a second QR to the talk's public page.

| Part | Comes from | To switch it off |
|---|---|---|
| Heading | the talk's `title` in `abstract.md`, or the event's `title:` from today's submission file; the deck's title when the deck is not part of a talk | |
| Your name, tagline, photo | `speaker.md` at the repository root (`name`, `tagline`, `photo`) | `speaker: false` |
| Links (the first five on the projector, the first three with a QR of their own) | resources, below | `resources: false` |
| A second QR to the talk page, which keeps working after the session | a talk with `public: true` (not a draft) | `talkPage: false` |
| "Scan to follow along, react, ask questions and vote" | what the room may do: *Share → Audience* on the deck page, or `audience:` in `.podium.yml` | |

Switch parts on or off on the deck page (*Share* tab, **Join screen**) or in `.podium.yml` next to the deck:

```yaml
join:
  resources: true
  talkPage: true
  speaker: true
# join: false keeps the screen to the QR, the code and the link
```

### Links (resources)

Up to twelve http or https links, merged in this order; the first copy of a link wins.

1. A `## Resources` list in the talk's `abstract.md`:

   ```markdown
   ## Resources
   - [Demo repository](https://github.com/you/demo): everything from the live demos
   - Docs: https://example.com/docs
   - https://example.com/slides.pdf
   ```

   Each list item with a link becomes one entry: a markdown link with an optional note after it, `Title: URL`, or a
   bare URL (titled with its host and path). Text that is not a list item is ignored.

2. `resources:` in the deck's `.podium.yml`, for this deck only:

   ```yaml
   resources:
     - title: Workshop exercises
       url: https://example.com/exercises
       note: start here
     - "[Slides as PDF](https://example.com/talk.pdf)"
   ```

3. A `## Resources` list in the event's file under `submissions/` (a feedback form, say). It shows on the day:
   within a day of the event's date, when the event is accepted, submitted or delivered, and names this deck or no
   deck in particular.

The deck page (*Share → Join screen*) lists the links the screen will show, in order.

## Option 2: your own join slide

With a join slide, **Join** and <kbd>Q</kbd> jump to that slide and back to where you were, instead of raising
Podium's screen. Stepping onto it does not start the countdown; leaving it does.

### Slidev

Mark the slide with `podium: join` and put placeholders where you want them:

```markdown
---
podium: join
layout: center
---

# Follow along

<div class="flex items-center gap-12">
  <div data-podium="qr" class="w-64">Scan the code on the screen</div>
  <div>
    <div data-podium="code" class="text-6xl font-mono">at the talk</div>
    <div data-podium="url">slides.example.com/j</div>
  </div>
</div>

<div data-podium="resources"></div>
```

| `data-podium=` | Becomes, live |
|---|---|
| `qr` | the join QR, as wide as the element |
| `code` | the join code (`···-···` before you go live) |
| `url` | the short join link |
| `title` | the heading text Podium's screen would use |
| `resources` | all your links |
| `talk-qr` | a QR of the talk's public page (empty when the talk is not public) |
| `join` | the whole block (QR, code, link, invitation, up to four links and the talk-page QR) in your theme's fonts and colours |

- Without `podium: join`, the first slide that carries a `qr` or `join` placeholder is the join slide.
- Only your presenting windows fill the placeholders. The room's phones, `slidev dev` on your machine and PDF exports
  show what you wrote inside each element, so write something useful there.
- Size the QR through its element (`class="w-64"` or a `style`); the QR fills the element's width. Before you go live
  a small *not live yet* tag shows just below it.
- To restyle the `join` block, add one more class to your selector than Podium's stylesheet uses, because Podium's
  styles load after your deck's: `.my-join .podium-join .podium-jcode { color: var(--slidev-theme-primary) }`.
- Push; the build marks the slide, and the deck page (*Share → Join screen → Your own join slide*) says
  *In the served build: slide N*.

#### Use your “About me” slide as the reminder

Keep **one bio slide**, where you want to introduce yourself. Mark it `podium: join` and put the QR, code and URL
placeholders beside your bio. Podium uses that slide wherever it sits in the deck. It doesn't add a slide or skip
one in the PDF: a second copy at the end will also appear in the handout.

- **While people arrive:** press <kbd>Q</kbd> on the cover to show the bio and join details. Press it again to return.
- **During the talk:** advance into the bio as usual. The join details are already visible on the projector. Use
  **Next** to continue; <kbd>Q</kbd> here returns to the preceding slide. For a private cue, put a speaker note
  like “Introduce myself; pause for latecomers to scan” on the slide before the bio.
- **In the PDF and on audience phones:** keep the bio visible and hide just the live invitation. For example, wrap
  the placeholders and their label in a `bio-join` div and add this rule to your deck's `style.css`. It reserves
  the same space in both layouts:

  ```css
  .bio-join:not(:has([data-podium-filled])) { visibility: hidden; }
  ```

### PowerPoint or PDF

1. Download Podium's placeholder QR: the deck page, *Share → Join screen → Your own join slide → Placeholder QR
   (PNG)*, or `https://<your Podium>/j/placeholder.png`.
2. Insert it on the slide **as a picture**, anywhere, at the size you want the live QR, and at least a tenth of the
   slide's width. Keep it as downloaded: black on white with its white margin. Do not crop, recolour or invert it,
   and do not use an SVG version (it can turn into vector shapes in the PDF, and the build only looks at slides that
   show a square picture).
3. Push. When the build has found it, the deck page says *In the served build: slide N*.
4. While you present, the live QR covers the placeholder on your presenting window, with a *not live yet* tag before
   you go live. The room's phones and the downloadable PDF keep the placeholder; on its own it opens `/j`, where
   people type the code, so a handout still works.
5. PowerPoint decks: keep *Manage → PowerPoint viewer* on **PDF**, the default. With *PowerPoint Online* the deck is
   shown by Microsoft's viewer, where Podium cannot draw the live QR.

Several placeholders work too (each is covered); the first slide that has one is the join slide.

### presenterm

presenterm's HTML export draws pictures as text, so a designed join slide cannot survive it: presenterm decks use
Podium's join screen.

## When something does not show

| Symptom | Check |
|---|---|
| <kbd>Q</kbd> does nothing | The window must be a presenting window (you, signed in, or someone with *Present*), with the focus on the deck rather than a text field. |
| The deck page says *None in the served build* | Slidev: `podium: join` in the slide's own frontmatter, or a `qr`/`join` placeholder. PowerPoint/PDF: the PNG, inserted as a picture, at least a tenth of the slide wide, uncropped. Then push again. |
| The code shows `···-···` | You are not live yet. The QR still opens `/j`. |
| The room does not see the live QR on a designed slide | By design: only presenting windows (the projector) show it. Phones keep your slide and have the **Links** button. |
| No links on the screen | Resources are switched off (`join:`), or none of the three sources has an http(s) link in a list item. |
| No second QR | The talk is not `public: true`, is a draft, or `talkPage: false`. |
