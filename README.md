# MDB — Markdown Browser

A small, dark Markdown viewer for your GitHub repos. Built for iPad and iPhone, and installable on the home screen as an app.

- **File tree sidebar**: collapsible folders, a filter box, and a `.md only` toggle that switches to showing every file
- **Preview / Raw toggle**: the raw view highlights Markdown, and fenced code in it is highlighted in its own language
- **Code-first rendering**: syntax highlighting for about 45 languages, line numbers, language labels and copy buttons
- GitHub-flavoured Markdown: tables, task lists, `> [!NOTE]`-style alerts, front matter (shown as a table, handy for `SKILL.md`), Mermaid diagrams, relative images and links (including from private repos)
- **Branch picker**, so you can read work in progress on any branch
- **Auto-refresh**: when you come back to the app it picks up new commits; the ↻ button does it on demand
- Opens files you've read before when you're offline

No build step. It's a static site: `index.html`, `app.js`, `styles.css` and the libraries in `vendor/` (marked, DOMPurify, highlight.js). Mermaid is loaded from jsDelivr the first time a diagram appears, then cached.

## Put it on your iPad / iPhone

1. **Host it** on any static host over HTTPS:
   - **GitHub Pages**: Settings → Pages → Source: *GitHub Actions*. The workflow in `.github/workflows/pages.yml` deploys every push to `main`. (Pages on a *private* repo needs a paid GitHub plan; otherwise make the repo public, since it holds no secrets, or use the option below.)
   - **Cloudflare Pages / Netlify / Vercel**: connect the repo with no build command and `/` as the output directory.
2. Open the URL in **Safari** on each device → Share → **Add to Home Screen**. It then opens full screen like a native app. Each device needs its own token (step 3).
3. Tap ⚙︎ and paste a GitHub **fine-grained personal access token**:
   - <https://github.com/settings/personal-access-tokens/new>
   - Repository access: the repos you want to read (or *All repositories*)
   - Permissions: **Contents → Read-only** (Metadata read-only is added automatically)

   The token stays in the app's local storage on that device and is only sent to `api.github.com`. Public repos work without a token.

## Using it

| Action | How |
|---|---|
| Open a repo | Tap the repo button, then pick from recent or your repos, or paste `owner/repo` or any GitHub URL (including `/blob/...` links) |
| Switch branch | Branch menu in the top bar |
| Preview ↔ Raw | Segmented control, or `r` |
| Toggle sidebar | ▯ button, or `b`. On iPhone you can also swipe in from the left edge and swipe left to close |
| Switch branch / reload on iPhone | At the top of the file drawer |
| Filter files | `/` |
| Reload | ↻, or `Shift+R` |

Every view has its own URL (`#repo=owner/name&ref=branch&path=docs/x.md`), so you can bookmark a file.

## Run locally

```bash
python3 -m http.server 8000
# open http://localhost:8000
```
