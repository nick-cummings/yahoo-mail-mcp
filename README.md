# Yahoo Mail Cleanup

A personal ChatGPT plugin for reviewing a Yahoo inbox and filing selected messages. The server reads message headers, groups senders, and moves up to 100 approved messages at a time to **Cleanup Review** or Yahoo’s **Spam** folder. A Yahoo app password and an eligible personal Vercel account are sufficient. There is no paid mailbox connector or AI API dependency.

## How it fits together

ChatGPT authenticates the owner of a private ChatGPT Site. The Site advertises four MCP tools and signs each tool call with Ed25519. A Vercel Node.js function verifies the signature, destination and timestamp before connecting to Yahoo over IMAP/TLS. Yahoo credentials are stored in the Vercel production environment. The Site holds the private signing key. The repository contains the public verification key. Mail data is returned to the chat. The application has no mailbox database or mail-content logging.

The two deployments serve different purposes. ChatGPT Sites provides the private plugin and user authentication. Vercel provides the outbound TCP connection to Yahoo, which Sites does not support. Keep the Site’s audience set to **Only me**. The private Site audience controls who is authorized to use this single mailbox.

## Activate this installation

1. Open [Yahoo Account Security](https://login.yahoo.com/account/security), choose **External connections → Create app password**, and generate one for this project.
2. In the [Vercel project’s environment variables](https://vercel.com/nick-cummings-projects-beae60b9/yahoo-mail-mcp/settings/environment-variables), set **Production** variables: `YAHOO_EMAIL` to the full Yahoo mailbox address and `YAHOO_APP_PASSWORD` to the generated password. Mark the password Sensitive. Enter credentials directly in Vercel.
3. Redeploy the current production version in Vercel so the function receives the new environment. In ChatGPT open Plugins → Personal → Created by you and install **Yahoo Mail Cleanup** if it is not already enabled.
4. Try “Show me five recent Yahoo inbox subjects.” For cleanup, try “Summarize the most frequent senders in my last 100 inbox messages. Show examples, preserve receipts and recruiting threads, and ask me which messages to move.”

## Tools

| Tool | Result |
| --- | --- |
| `search_mail` | Sender address, display name, subject, received date and UID. Filters include sender, subject and received date. |
| `summarize_senders` | Sender counts and up to two example subjects from one page. Combine pages for a wider analysis. |
| `move_to_review` | Moves selected inbox UIDs into **Cleanup Review** and creates that folder on first use. |
| `move_to_spam` | Moves selected inbox UIDs into the folder Yahoo identifies as Junk. Yahoo sets that folder’s retention policy. |

Use the `nextBeforeUid` returned by a search or summary to page backward, including after a sparse empty page. Results cover messages Yahoo exposes over standard IMAP. Pass the original `uidValidity` and explicit UIDs from a search when filing mail. If Yahoo resets the mailbox, repeat the search. A move can report already absent or unconfirmed UIDs after concurrent changes or a dropped connection. Refresh before retrying. The tools work on headers, so ambiguous messages should be reviewed in Yahoo. Posting a request never sends an email or permanently erases a message.

## Maintain

Use Node 24. Run `npm ci`, `npm run check`, `npm test`, and `npm run build:site`. Tests use a simulated mailbox and exercise the signed request end to end. The API entry point for Vercel is `api/mcp.ts`. Mail behavior is in `relay/src/mail.ts`; tool schemas are in `shared/tools.ts`. Merging to `main` redeploys the linked Vercel project. Vercel receives environment changes with the next deployment. GitHub review is especially important for this repo because production code can access mail.

For changes to the Site UI, tool names or schemas, also publish a new version of the existing private ChatGPT Site from this project. In ChatGPT ask to update the **Yahoo Mail Cleanup** Site from the current GitHub revision, run the Site build, and republish it privately. Sites refreshes the plugin tool declaration on publication.

## Hosting and credentials

The Site uses the runtime secrets `RELAY_SIGNING_KEY` (base64 PKCS#8 DER) and `RELAY_ORIGIN` (your production HTTPS Vercel origin). The original private signing key was generated for this installation. To fork or rotate it, generate a fresh Ed25519 key pair, replace the public SPKI PEM in `relay/src/site-key.ts`, store the private key only in your Site’s secret settings, and redeploy both sides. Each installation needs its own key pair. The original key is not needed for normal code updates. Revoke the Yahoo app password in Yahoo Account Security to disconnect the mailbox.

The production relay is intentionally reachable over HTTPS and rejects unsigned calls. Use a Vercel production domain with public network reachability for the Site. Keep preview deployments on their default protection and give Yahoo credentials only to production. The authenticated MCP endpoint for ChatGPT is the Site’s `/mcp`, available via the Site-created plugin.

Personal hosting is subject to your ChatGPT and Vercel account limits. [Vercel Hobby](https://vercel.com/docs/plans/hobby) · [Yahoo IMAP settings](https://help.yahoo.com/kb/SLN4075.html).
