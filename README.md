# Yahoo Mail Assistant

A personal ChatGPT plugin for searching and reading Yahoo Mail, organizing messages and folders, and saving drafts. Ask in plain language, for example, “Find unread invoices from Acme, read the latest three, and draft a reply to the newest one.” A Yahoo app password and an eligible personal Vercel account are sufficient. There is no paid mailbox connector or AI API dependency.

## How it fits together

ChatGPT authenticates the owner of a private ChatGPT Site. The Site provides seventeen mailbox tools and two Site tools for connection status and search resumption. It signs requests to the relay with Ed25519. A Vercel Node.js function verifies the signature, destination and timestamp before connecting to Yahoo over IMAP/TLS. The private setup page checks your Yahoo login before saving it. The Site encrypts each account’s Yahoo credentials in its D1 database with AES-256-GCM. The database key and private signing key are separate Site secrets. After authenticating the caller, the Site passes the mailbox credential to the relay over TLS for that request. The repository contains the public verification key. Mail data is returned to the chat. The project stores no message bodies, subject lines, or mail-content logs.

The two deployments serve different purposes. ChatGPT Sites provides the private plugin and user authentication. Vercel provides the outbound TCP connection to Yahoo, which Sites does not support. Keep the Site’s audience set to **Only me**. The private Site audience controls who is authorized to use this single mailbox.

## Activate this installation

1. Open the [private mailbox setup page](https://yahoo-mail-cleanup-nick.foamyessay4.chatgpt.site/) and sign in with the same ChatGPT account you use for the plugin.
2. In [Yahoo Account Security](https://login.yahoo.com/account/security), choose **External connections → Create app password**. Enter that app password and your full Yahoo address on the private setup page and select **Verify and connect**. The page verifies the connection by opening the inbox read-only.
3. In ChatGPT, select **Yahoo Mail Assistant** and try “Show me five recent Yahoo inbox subjects.” The plugin’s first mailbox request includes the setup link if you have yet to connect. You can replace the credentials or disconnect on the same private page.

## Tools

| Tool | What it does |
| --- | --- |
| `connection_status` | Report saved credentials, relay readiness, last Yahoo outcome, when to retry and the latest resumable search. Safe to check during a cooldown. |
| `resume_search` | Continue from a saved search checkpoint. Pass its `resumeId` or omit it for the latest checkpoint. |
| `list_folders` | List exact folder paths, special uses, available counts, unread counts, and UID validity values. |
| `search_mail` | Find messages by sender, recipient (any of To/Cc/Bcc or an individual field), subject, body, keyword, received-date range, read state, or star. Returns headers, flags, sizes, and UIDs. |
| `search_mail_folders` | Search several named folders or every selectable folder. Each match carries its source folder, UID validity, and UID. |
| `sort_mail` | Sort up to 1,000 matching messages by received date, sender address, subject, or size in either direction. |
| `summarize_senders` | Count senders and show up to two example subjects per sender in one page of matching results. |
| `read_mail` | Read a message’s headers and decoded inline text and list its attachments. Page through available text with `nextOffset`. |
| `bulk_read_mail` | Read previews of up to 10 selected UIDs from one folder in input order. Reports missing UIDs. |
| `read_pdf_attachment` | Read 1–5 pages of PDF text or render up to two pages from one attachment download. Extract embedded text or view the page image for scans and complex layouts. |
| `create_folder` | Create a custom folder. Use the server’s hierarchy delimiter for nested paths. |
| `move_mail` | Move selected messages from a source folder into an existing destination folder. |
| `move_to_review` | Move a selection into **Cleanup Review**, creating the folder on first use. |
| `move_to_trash` | File a selection in Yahoo’s designated Trash folder. |
| `move_to_spam` | File a selection in Yahoo’s designated Junk folder. |
| `set_mail_flags` | Mark selected messages read or unread, or star or unstar them. |
| `delete_mail` | Permanently delete selected UIDs with explicit confirmation. Requires UIDPLUS for targeted deletion. |
| `delete_folder` | Permanently remove a confirmed custom leaf folder. A folder observed to contain mail requires additional approval to remove its contents. |
| `draft_email` | Save an unsent plain-text draft in Yahoo Drafts with optional To, Cc, Bcc, and subject. Each successful call creates a draft. |

### Selecting and reading mail

Search starts in INBOX by default. Use the exact path from `list_folders` to work elsewhere. Filters combine with AND. A keyword searches headers and body. The recipient filter matches any stored To, Cc or Bcc header. Bcc availability depends on what the stored message contains.

Search and sender summary return `nextBeforeUid`. Follow it even after an empty page to traverse older Yahoo IMAP-visible messages. Search returns up to 100 headers per page. Sender counts cover up to 200 headers per page. Sort uses `nextCursor` with the same filters and order, and excludes arrivals after its first page. Narrow the search if it matches more than 1,000 messages.

A UID identifies a message inside one folder. For reading and changing messages, copy the source folder’s `uidValidity` and the message UIDs from a recent result. If Yahoo changes the validity, search again. Reading preserves the unread state. Both read tools accept `bodyFormat`. The default, `auto`, prefers plain text when a message offers both formats. Choose `html` to return the embedded HTML as readable text with separate table rows and cells. Choose `plain` to request just the plain-text version. Each result identifies the format read and lists `availableBodyFormats`. A complete plain-text version can be a link-only notice while the HTML contains the bill. If HTML is available, read it from offset 0. Continue a preview with the same format and `nextOffset`. For HTML, the relay checks received MIME bytes against the selected part’s advertised size. A short IMAP response can occur before the part ends. The reader attempts to recover missing bytes in the same read-only session. `htmlSourceParts` reports expected and received encoded bytes independently of the length of the rendered text.

A read has reached the end of the selected body when `sourceStatus` is `complete` and `nextOffset` is null. If Yahoo returns an incomplete part, follow `bodyReadHint` and retry that message from offset zero. The bulk HTML budget is 512 KiB per message, and a single read can process up to 4 MiB. Both limits apply before conversion to readable text. When a bulk preview reaches its source limit, restart that message with `read_mail` at offset zero. The plain-text budget remains 128 KiB. Message reads include the MIME part ID for each listed attachment.

For cross-folder searches, give `search_mail_folders` up to 50 exact paths in the order to visit, or omit `folders` to search every selectable folder, including Junk and Trash. The all-folders search visits INBOX first. Results are newest UID first within each folder. Follow `nextCursor` until `complete` is true, including after an empty page. Each call returns up to 100 headers and scans up to four UID windows. Use each match’s folder, UID validity and UID together when reading it.

To read a PDF, take its `part` from `read_mail` or `bulk_read_mail` and pass it with the same `folder`, `uidValidity` and `uid` to `read_pdf_attachment`. The reader starts on page 1. Set `pageLimit` to 1–5 for text, or 1–2 with `renderPage`. The relay downloads the PDF once and closes IMAP before extraction or rendering. The character budget is shared across the returned pages. For a continuation, supply the returned `nextPage` (or keep the current page when null) and `nextOffset` (or zero when null). Both null means the document is complete. The limits are 5 MiB decoded per document and 250 pages. A page without extractable text returns `no_text`. Pass `renderPage: true` to view an image-only page or inspect the original layout. ChatGPT receives a page image that it can read visually. Password-protected files need an unlocked copy.

### Connection limits and recovery

Call `connection_status` to check `credentialsSaved`, `relayReady`, and `yahoo.lastSuccessAt` independently. Status contacts the signed relay for its tool catalog without connecting to Yahoo. A previously saved login may have no recorded Yahoo outcome until its first call after the upgrade. The older `mailboxConnected` field remains an alias for saved credentials. During a failure, check `yahoo.lastFailure` for the safe provider signal, stage, and whether the operation started. All timestamps are UTC.

The Site allows one active request per mailbox across chats, with at least two seconds between login starts. Yahoo's explicit throttle and temporary service responses trigger a two-minute pause. Each unsuccessful cooldown probe that receives another such response doubles the pause, up to 30 minutes. The assistant chooses these intervals. At expiry, one read-only call such as `list_folders` or `resume_search` can test recovery. Status checks are passive. A connection with an unknown outcome keeps its reservation for up to 90 seconds from admission.

| What you see | What to do |
| --- | --- |
| Session in use or login paced | Let the current call finish, or use the reported retry time. Batch up to ten known messages from the same folder with `bulk_read_mail`. |
| Yahoo throttled or temporarily unavailable | Wait until the assistant’s cooldown ends, then try one read. A generic temporary response can have several causes. |
| Folder command limit or folder changed | Check the affected folder, refresh its UID validity, and narrow the command when appropriate. |
| Saved credentials rejected | Open private setup and verify your Yahoo address and app password. |
| A change was interrupted or only partly confirmed | Inspect the source, destination or Drafts and verify the affected UIDs. The assistant issues a change once per admitted invocation. |

Search, cross-folder search, sort, and sender summaries save their next cursor with the original filters. A blocked search can also save the requested starting point. Pass the returned `resumeId` to `resume_search` after the pause. Checkpoints last 24 hours, with up to eight retained per owner. Only the owner and currently connected mailbox can use them. Search arguments and cursors are encrypted, and search results are never stored. If a checkpoint is unavailable, the regular pagination fields still work.

### Changing mail

Message moves, permanent deletes, and flag changes take either one `uid` or a list of 1–100 distinct `uids` per call. A move or delete can report already-absent or unconfirmed items after concurrent changes or an interrupted connection. Check the affected folders before retrying. After an uncertain draft append, check Drafts for the returned Message-ID to avoid saving a duplicate.

Trash and Junk follow Yahoo’s retention policy. Permanent message deletion bypasses Trash and requires `confirmPermanent: true`. Folder deletion requires the exact path, current UID validity and `confirmDelete: true`. To delete a folder already containing messages, also pass `deleteContents: true`. IMAP deletes a folder by path, so new mail arriving between the count check and deletion is included. System folders, their descendants and folders with children are protected.

## Maintain

Use Node 24. Run `npm ci`, `npm run check`, `npm test`, `npm run build:site`, and `npm run build:relay`. Tests use simulated mailboxes, exercise signed requests between the Site and relay, and verify targeted deletion over a local IMAP connection. The API entry point for Vercel is `api/mcp.mjs`. Mail behavior lives in `relay/src/query.ts`, `messages.ts`, `pdf.ts`, and `organize.ts`. Their corresponding declarations in `shared/*-tools.ts` feed the shared catalog in `shared/tools.ts`. Merging to `main` redeploys the linked Vercel project. GitHub review is especially important for this repo because production code can access mail.

For changes to the Site UI, tool names or schemas, also publish a new version of the existing private ChatGPT Site from this project. In ChatGPT ask to update the **Yahoo Mail Assistant** Site from the current GitHub revision, run the Site build, and republish it privately. Sites refreshes the plugin tool declaration on publication.

## Hosting and credentials

The Site uses the D1 binding `DB`, an independent 32-byte base64 secret `MAILBOX_ENCRYPTION_KEY`, and the runtime settings `RELAY_SIGNING_KEY` (base64 PKCS#8 DER) and `RELAY_ORIGIN` (your production HTTPS Vercel origin). The original private signing key was generated for this installation. To fork or rotate it, generate a fresh Ed25519 key pair, replace the public SPKI PEM in `relay/src/site-key.ts`, store the private key only in your Site’s secret settings, and redeploy both sides. Each installation needs its own key pair. The original key is not needed for normal code updates. Disconnect on the private Site to erase the saved credential; revoking the app password in Yahoo Account Security also disables it at Yahoo. Replacing the encryption key requires reconnecting each mailbox unless the existing ciphertext is re-encrypted first.

The production relay is intentionally reachable over HTTPS and rejects unsigned calls. Use a Vercel production domain with public network reachability for the Site. Keep preview deployments on their default protection. Yahoo credentials are entered only on the private Site. Never put them in GitHub or a tool input. The authenticated MCP endpoint for ChatGPT is the Site’s `/mcp`, available via the Site-created plugin.

Personal hosting is subject to your ChatGPT and Vercel account limits. [Vercel Hobby](https://vercel.com/docs/plans/hobby) · [Yahoo IMAP settings](https://help.yahoo.com/kb/SLN4075.html).
