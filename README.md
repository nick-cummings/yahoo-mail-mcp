# Yahoo Mail Assistant

A personal ChatGPT plugin for searching and reading Yahoo Mail, organizing messages and folders, and saving drafts. Ask in plain language, for example, “Find unread invoices from Acme, read the latest three, and draft a reply to the newest one.” A Yahoo app password and an eligible personal Vercel account are sufficient. There is no paid mailbox connector or AI API dependency.

## How it fits together

ChatGPT authenticates the owner of a private ChatGPT Site. The Site provides seventeen mailbox tools and a connection-status tool. It signs requests to the relay with Ed25519. A Vercel Node.js function verifies the signature, destination and timestamp before connecting to Yahoo over IMAP/TLS. The private setup page checks your Yahoo login before saving it. The Site encrypts each account’s Yahoo credentials in its D1 database with AES-256-GCM. The database key and private signing key are separate Site secrets. After authenticating the caller, the Site passes the mailbox credential to the relay over TLS for that request. The repository contains the public verification key. Mail data is returned to the chat. The project stores no message bodies, subject lines, or mail-content logs.

The two deployments serve different purposes. ChatGPT Sites provides the private plugin and user authentication. Vercel provides the outbound TCP connection to Yahoo, which Sites does not support. Keep the Site’s audience set to **Only me**. The private Site audience controls who is authorized to use this single mailbox.

## Activate this installation

1. Open the [private mailbox setup page](https://yahoo-mail-cleanup-nick.foamyessay4.chatgpt.site/) and sign in with the same ChatGPT account you use for the plugin.
2. In [Yahoo Account Security](https://login.yahoo.com/account/security), choose **External connections → Create app password**. Enter that app password and your full Yahoo address on the private setup page and select **Verify and connect**. The page verifies the connection by opening the inbox read-only.
3. In ChatGPT, select **Yahoo Mail Assistant** and try “Show me five recent Yahoo inbox subjects.” The plugin’s first mailbox request includes the setup link if you have yet to connect. You can replace the credentials or disconnect on the same private page.

## Tools

| Tool | What it does |
| --- | --- |
| `connection_status` | Check whether this account has a saved mailbox connection and whether both deployments have the same set of tools. |
| `list_folders` | List exact folder paths, special uses, available counts, unread counts, and UID validity values. |
| `search_mail` | Find messages by sender, recipient (any of To/Cc/Bcc or an individual field), subject, body, keyword, received-date range, read state, or star. Returns headers, flags, sizes, and UIDs. |
| `search_mail_folders` | Search several named folders or every selectable folder. Each match carries its source folder, UID validity, and UID. |
| `sort_mail` | Sort up to 1,000 matching messages by received date, sender address, subject, or size in either direction. |
| `summarize_senders` | Count senders and show up to two example subjects per sender in one page of matching results. |
| `read_mail` | Read a message’s headers and decoded inline text and list its attachments. Page through available text with `nextOffset`. |
| `bulk_read_mail` | Read previews of up to 10 selected UIDs from one folder in input order. Reports missing UIDs. |
| `read_pdf_attachment` | Read a selected PDF attachment one page at a time. Extract embedded text or view the page image for scans and complex layouts. |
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

A UID identifies a message inside one folder. For reading and changing messages, copy the source folder’s `uidValidity` and the message UIDs from a recent result. If Yahoo changes the validity, search again. Reading preserves the unread state. Both read tools accept `bodyFormat`. The default, `auto`, prefers plain text when a message offers both formats. Choose `html` to return the embedded HTML as readable text with separate table rows and cells. Choose `plain` to request just the plain-text version. Each result identifies the format read and lists `availableBodyFormats`. A complete plain-text version can be a link-only notice while the HTML contains the bill. If HTML is available, read it from offset 0. Continue a preview with the same format and `nextOffset`. The pagination and `sourceTruncated` fields describe the selected version. Message reads include the MIME part ID for each listed attachment.

For cross-folder searches, give `search_mail_folders` up to 50 exact paths in the order to visit, or omit `folders` to search every selectable folder, including Junk and Trash. The all-folders search visits INBOX first. Results are newest UID first within each folder. Follow `nextCursor` until `complete` is true, including after an empty page. Each call returns up to 100 headers and scans up to four UID windows. Use each match’s folder, UID validity and UID together when reading it.

To read a PDF, take its `part` from `read_mail` or `bulk_read_mail` and pass it with the same `folder`, `uidValidity` and `uid` to `read_pdf_attachment`. The reader starts on page 1. Use `nextOffset` to finish the current page, then `nextPage` to advance. The limits are 5 MiB decoded per document and 250 pages. A page without extractable text returns `no_text`. Pass `renderPage: true` to view an image-only page or inspect the original layout. ChatGPT receives a page image that it can read visually. Password-protected files need an unlocked copy.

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
