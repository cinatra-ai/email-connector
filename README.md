# Email Sending

One outbound-email path for every Cinatra agent. Agents call `sendEmailThroughSystem` with a plain message object. The connector selects a provider, applies a recipient override in development so no test run reaches a real address, and delegates to the provider. Each successful send optionally writes a sent-email record for audit and reply-matching. An `email_send` MCP tool exposes the same path to agents that communicate over the model-context protocol. At activation, `register(ctx)` resolves the host email-routing capability, calls `configureEmailSystem(deps)`, and registers the `email_send` MCP tool. No email reaches a provider before that completes.

Install: this connector is a peer dependency resolved by the Cinatra host application and is not published to a public registry. Provider extensions such as Gmail or Resend depend only on `@cinatra-ai/sdk-extensions` for the shared contract types and register themselves through the `email-send` capability at boot; they never import this facade package directly.

## Works with

- Gmail
- Resend
- Additional email providers installed as extensions

## Capabilities

- Send an email from a Cinatra agent through whichever provider is connected
- Match each send to the right mailbox for the sender using sender-identity, user, or org routing
- Unless a connector or sender identity is named, use the one connected mailbox offering the person's sender address. Otherwise use host routing, then the first registered provider
- Rewrite every recipient to a single override address in development so tests never reach real inboxes
- Once the provider accepts the email, return `sent: true` even if the receipt is missing or saving the record fails
- Find the reply to an email Cinatra has previously sent on a given thread
- Check who has answered with `email_replies_check`
- Answer in a conversation from a mailbox
- Keep on the sent-email record what an email was sent for, when the call names it
- Expose an `email_send` MCP tool that resolves the trusted actor from the run context, not from tool input
- On an agent run, send each approved email as approved: the call names the item, and Cinatra fills the recipient, subject and body from the publish card, where each recipient record carries the `artifactId` of its email, and the sender from the card's `senderEmail` row
- Send from a named sender address only when the acting person's mailbox can send from it; otherwise refuse and send nothing
- Answer `email_send` with a tool error only when it is certain that no email was sent
