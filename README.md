# Email Sending

One outbound-email path for every Cinatra agent, no matter which mailbox actually sends the message. Agents call `sendEmailThroughSystem` with a plain message. The connector chooses a provider, applies a recipient override in development and delegates to the provider. Each successful send optionally writes a sent-email record for audit and reply-matching. An `email_send` MCP tool exposes the same path to agents that communicate over the model-context protocol. At activation, `register(ctx)` resolves the host email-routing capability, calls `configureEmailSystem(deps)`, and registers the `email_send` MCP tool. No email reaches a provider before that completes.

Install: this connector is a peer dependency resolved by the Cinatra host application and is not published to a public registry. Provider extensions such as Gmail or Resend depend only on `@cinatra-ai/sdk-extensions` for the shared contract types and register themselves through the `email-send` capability at boot; they never import this facade package directly.

## Works with

- Gmail
- Resend
- Additional email providers installed as extensions

## Capabilities

- With a person and `fromEmail`, use the acting person's connected account or a listed sending address. Prefer a personal mailbox over a sending service. A named connector must own the address
- Without a person or without `fromEmail`, use host routing by connector ID or sender identity, then the first registered provider
- Rewrite every recipient to a single override address in development so tests never reach real inboxes
- Persist a sent-email record after delivery for audit; failure is logged and never fails the send
- Find the reply to an email Cinatra has previously sent on a given thread
- Check who has answered with `email_replies_check`
- Expose an `email_send` MCP tool that resolves the trusted actor from the run context, not from tool input
- On an agent run, send each approved email as approved: the call names the item, and Cinatra fills the recipient, subject and body from the publish card, where each recipient record carries the `artifactId` of its email, and the sender from the card's `senderEmail` row
- For a person, refuse a named address if no provider qualifies or several tie for first place
- Without a person, `email_send` refuses a named address if the provider lacks custom From support
- Throw a descriptive error when no provider is registered or the system has not been configured
