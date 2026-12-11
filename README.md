<p align="center">
  <img src="./docs/media/readme-hero.png" width="800" alt="Marklet — Figma-style feedback on any web prototype" />
</p>

<p align="center">
  <a href="https://chromewebstore.google.com/detail/marklet-%E2%80%94-visual-comments/pkiegfieoakiggifpgoliodceglkmdel"><b>Add to Chrome</b></a> ·
  <a href="https://microsoftedge.microsoft.com/addons/detail/marklet-%E2%80%94-visual-comments/pbalkephghpppkgfamcamkflfmnmcghl"><b>Add to Edge</b></a> ·
  <a href="https://iamshawndeng.github.io/marklet/">Website</a> ·
  <a href="https://iamshawndeng.github.io/marklet/#film">Watch the film</a>
</p>

## How it works

**Getting feedback live?** Mark it on the spot. Pick any element and pin the note where it was said.

<img src="./docs/media/readme-1-comment.gif" width="480" alt="Pinning a comment on a button" />

**Got a design to review?** Mark it with your name. Sign in once and every comment carries your name and photo.

<img src="./docs/media/readme-2-name.gif" width="480" alt="Signing in so comments show your name" />

**Feedback rolling in?** Merge it in Marklet. Each reviewer clicks **Send** to copy a link. Open each link and click **Merge** to bring every comment onto one page.

<img src="./docs/media/readme-3-merge.gif" width="480" alt="Merging a teammate's comments" />

**Ready to iterate?** Hand it to AI from Marklet. **Export** one `.zip` brief with `brief.md`, DOM selectors and cropped snapshots for Copilot, Claude Code, Codex, Cursor or Antigravity.

<img src="./docs/media/readme-4-export.gif" width="480" alt="Exporting a brief to an AI coding agent" />

Works on real builds, private deploys, and prototypes, including local `file://` HTML.

## Private by design

- **Comments stay in your browser.** Everything is saved with `chrome.storage.local`. Marklet has no server.
- **Links carry the feedback.** **Send** compresses your text comments into the link's `#` fragment, which browsers never send to web servers.
- **Runs when you say so.** `activeTab` only, no `<all_urls>`, no background tab access. Nothing runs until you click **Start Review**.
- **Sign-in is optional.** Microsoft (`User.Read`) or Google (`openid profile email`) only fills in your name, email and photo. Skip it and Marklet makes no network requests.

Full details in [PRIVACY.md](./PRIVACY.md).

## Install

- **Google Chrome**: [Chrome Web Store](https://chromewebstore.google.com/detail/marklet-%E2%80%94-visual-comments/pkiegfieoakiggifpgoliodceglkmdel)
- **Microsoft Edge**: [Edge Add-ons](https://microsoftedge.microsoft.com/addons/detail/marklet-%E2%80%94-visual-comments/pbalkephghpppkgfamcamkflfmnmcghl)

## Permissions

Marklet asks your browser for only what it needs:

- **Active tab**: open Marklet on the tab you're on, only after you click it.
- **Scripting**: add the comment toolbar to that tab.
- **Storage**: keep your comments and profile in your browser.
- **Identity, plus Microsoft and Google sign-in sites**: optional sign-in for your name, email and photo.
- **All sites (optional, off by default)**: asked only if you turn on Embedded iframes, so you can comment inside embedded prototypes. Turn it off any time.

## License

© 2026 Shawn Deng. All rights reserved. You're welcome to install and use Marklet for free. Copying or reusing its code, name, logo, design or media needs written permission. See [LICENSE](./LICENSE).

## Feedback

Built by Shawn Deng ([@shawnzpdeng](https://x.com/shawnzpdeng)). Ideas or bugs? Open an [issue](https://github.com/iamshawndeng/marklet/issues) or say hi on X.
