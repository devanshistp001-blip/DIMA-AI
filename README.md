# DIMA AI

## Run locally

1. Set `GEMINI_API_KEY` in your local `.env` file. Never commit that file.
2. Optionally set `GEMINI_MODEL`. The default is `gemini-3.5-flash-lite`, which was confirmed visible to the configured API key and returned a response in a minimal verification request. DIMA does not switch models automatically.
3. Run `npm start` and open <http://127.0.0.1:3000>.

`.env.example` shows the supported variable names; replace its placeholder key with your own key if using it as a template.

## Image search

Select **Image search** in the sidebar, then enter an image query such as “red panda” or “car.” DIMA searches Wikimedia Commons and displays one image with its file page, creator, and the reported license. Image-search mode remains active until you select another section; selecting **Chat** returns messages to Gemini. Requests to create or generate an image are not sent to image search; this project has no image-generation provider connected.

This uses Wikimedia Commons' public, read-only Action API. It needs no API key, account, new dependency, or paid service. Wikimedia documents no hard speed limit for read-only API calls, but asks clients to be considerate, send requests in series, identify themselves with a descriptive User-Agent, and back off if rate-limited. DIMA makes one bounded search request per image request; there is no guaranteed free-tier quota or uptime.

Commons content is generally reusable under each file's specific terms, not blanket permission. DIMA only displays a result when it has a usable HTTPS image URL, Commons file page, and license name/link; it shows the creator and license with the image. Check the file page for the complete license and other restrictions before reusing or redistributing an image. Commons does not warrant the copyright status or accuracy of file metadata.

Official references: [Action API etiquette](https://www.mediawiki.org/wiki/API:Etiquette), [Commons licensing](https://commons.wikimedia.org/wiki/Commons:Licensing), and [reusing Commons content](https://commons.wikimedia.org/wiki/Commons:Reusing_content_outside_Wikimedia).

## Gemini quota and errors

The Gemini API key's project must have access to the selected model and available quota. Check the project's current limits and usage in [Google AI Studio](https://aistudio.google.com/rate-limit) before changing billing or retrying quota errors. Limits can include requests per minute, input tokens per minute, requests per day, and spend-based limits; they vary by project and model.

DIMA makes one bounded SDK attempt per chat request to avoid hidden repeated generation calls. Transient rate limits, network failures, and provider outages can be retried manually; daily/exhausted quota, credential, permission, and model errors are not automatically retried. `gemini-2.5-flash-lite` returned a provider 404 stating it is no longer available to new users and recommending `gemini-3.5-flash-lite`; DIMA now defaults to that replacement. A provider quota rejection cannot be repaired locally; resolve the project, key, model access, or quota issue first.

## Local checks

- `npm test` runs the Node test suite without calling Gemini.
- Conversations are stored locally in `data/conversations.json` and are not synchronized to a cloud account.
- Before each write that replaces valid data containing conversations, DIMA saves a timestamped copy under `data/backups/` and keeps the ten newest copies. Valid empty stores are not backed up. Backups remain local and should be copied elsewhere if you need off-device protection.
- Missing conversation data is initialized as a new empty store. Existing empty, malformed, unsupported, or externally changed files cause a clear storage error and are not replaced. Preserve a damaged file and inspect a backup before attempting any manual recovery.
