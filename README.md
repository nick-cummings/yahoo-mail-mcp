# Yahoo Mail Assistant

A personal ChatGPT plugin for reviewing a Yahoo inbox and filing selected messages. The server reads message headers, groups senders, and moves up to 100 approved messages at a time to **Cleanup Review** or Yahoo’s **Spam** folder. A Yahoo app password and an eligible personal Vercel account are sufficient. There is no paid mailbox connector or AI API dependency.

## How it fits together

ChatGPT authenticates the owner of a private ChatGPT Site. The Site provides four mailbox tools and a connection-status tool. It signs requests to the relay with Ed25519. A Vercel Node.js function verifies the signature, destination and timestamp before connecting to Yahoo over IMAP/TLS. The private setup page checks your Yahoo login before saving it. The Site encrypts each account’s Yahoo credentials in its D1 database with AES-256-GCM. The database key and private signing key are separate Site secrets. After authenticating the caller, the Site passes the mailbox credential to the relay over TLS for that request. The repository contains the public verification key. Mail data is returned to the chat. The project stores no message bodies, subject lines, or mail-content logs.

The two deployments serve different purposes. ChatGPT Sites provides the private plugin and user authentication. Vercel provides the outbound TCP connection to Yahoo, which Sites does not support. Keep the Site’s audience set to **Only me**. The private Site audience controls who is authorized to use this single mailbox.

## Activate this installation

1. Open the [private mailbox setup page](https://yahoo-mail-cleanup-nick.foamyessay4.chatgpt.site/) and sign in with the same ChatGPT account you use for the plugin.
2. In [Yahoo Account Security](https://login.yahoo.com/account/security), choose **External connections → Create app password**. Enter that app password and your full Yahoo address on the private setup page and select **Verify and connect**. The page verifies the connection by opening the inbox read-only.
3. In ChatGPT, select **Yahoo Mail Assistant** and try “Show me five recent Yahoo inbox subjects.” The plugin’s first mailbox request includes the setup link if you have yet to connect. You can replace the credentials or disconnect on the same private page.

## Tools

| Tool | Result |
| --- | --- |
| `connection_status` | Your setup link, saved connection status and relay readiness. |
| `search_mail` | Sender address, display name, subject, received date and UID. Filters include sender, subject and received date. |
| `summarize_senders` | Sender counts and up to two example subjects from one page. Combine pages for a wider analysis. |
| `move_to_review` | Moves selected inbox UIDs into **Cleanup Review** and creates that folder on first use. |
| `move_to_spam` | Moves selected inbox UIDs into the folder Yahoo identifies as Junk. Yahoo sets that folder’s retention policy. |

Use the `nextBeforeUid` returned by a search or summary to page backward, including after a sparse empty page. Results cover messages Yahoo exposes over standard IMAP. Pass the original `uidValidity` and explicit UIDs from a search when filing mail. If Yahoo resets the mailbox, repeat the search. A move can report already absent or unconfirmed UIDs after concurrent changes or a dropped connection. Refresh before retrying. The tools work on headers, so ambiguous messages should be reviewed in Yahoo. Posting a request never sends an email or permanently erases a message.

## Maintain

Use Node 24. Run `npm ci`, `npm run check`, `npm test`, and `npm run build:site`. Tests use a simulated mailbox and exercise the signed request end to end. The API entry point for Vercel is `api/mcp.mjs`. Mail behavior is in `relay/src/mail.ts`; tool schemas are in `shared/tools.ts`. Merging to `main` redeploys the linked Vercel project. GitHub review is especially important for this repo because production code can access mail.

For changes to the Site UI, tool names or schemas, also publish a new version of the existing private ChatGPT Site from this project. In ChatGPT ask to update the **Yahoo Mail Assistant** Site from the current GitHub revision, run the Site build, and republish it privately. Sites refreshes the plugin tool declaration on publication.

## Hosting and credentials

The Site uses the D1 binding `DB`, an independent 32-byte base64 secret `MAILBOX_ENCRYPTION_KEY`, and the runtime settings `RELAY_SIGNING_KEY` (base64 PKCS#8 DER) and `RELAY_ORIGIN` (your production HTTPS Vercel origin). The original private signing key was generated for this installation. To fork or rotate it, generate a fresh Ed25519 key pair, replace the public SPKI PEM in `relay/src/site-key.ts`, store the private key only in your Site’s secret settings, and redeploy both sides. Each installation needs its own key pair. The original key is not needed for normal code updates. Disconnect on the private Site to erase the saved credential; revoking the app password in Yahoo Account Security also disables it at Yahoo. Replacing the encryption key requires reconnecting each mailbox unless the existing ciphertext is re-encrypted first.

The production relay is intentionally reachable over HTTPS and rejects unsigned calls. Use a Vercel production domain with public network reachability for the Site. Keep preview deployments on their default protection. Yahoo credentials are entered only on the private Site. Never put them in GitHub or a tool input. The authenticated MCP endpoint for ChatGPT is the Site’s `/mcp`, available via the Site-created plugin.

Personal hosting is subject to your ChatGPT and Vercel account limits. [Vercel Hobby](https://vercel.com/docs/plans/hobby) · [Yahoo IMAP settings](https://help.yahoo.com/kb/SLN4075.html).
