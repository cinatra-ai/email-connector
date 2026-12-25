# Email Sending

One outbound-email path for every Cinatra agent, no matter which mailbox actually sends the message. Agents call `sendEmailThroughSystem` with a plain message object; the connector finds the one provider that owns the sender address, applies a recipient override in development so no test run reaches a real address, and delegates to the provider. Each successful send optionally writes a sent-email record for audit and reply-matching. An `email_send` MCP tool exposes the same path to agents that communicate over the model-context protocol. At activation, `register(ctx)` resolves the host email-routing capability, calls `configureEmailSystem(deps)`, and registers the `email_send` MCP tool. No email reaches a provider before that completes.

Install: this connector is a peer dependency resolved by the Cinatra host application and is not published to a public registry. Provider extensions such as Gmail or Resend depend only on `@cinatra-ai/sdk-extensions` for the shared contract types and register themselves through the `email-send` capability at boot; they never import this facade package directly.

## Works with

- Gmail
- Resend
- Additional email providers installed as extensions

## Capabilities

- Send an email from a Cinatra agent through whichever provider is connected
- Send from the provider that owns the sender address: a personal mailbox before a sending service; with no owner nothing is sent and the message names the address
- Without a sender address, send only when the person has exactly one provider to use, or from the account address of the provider the call names
- Ask the host, for the acting person, which providers may be used
- Rewrite every recipient to a single override address in development so tests never reach real inboxes
- Persist a sent-email record after delivery for audit; failure is logged and never fails the send, and neither does a receipt without a message id, which leaves no record
- Check who has answered with `email_replies_check`
- Expose an `email_send` MCP tool that resolves the trusted actor from the run context, not from tool input
- On an agent run, send each approved email as approved: the call names the item, and Cinatra fills the recipient, subject and body from the publish card, where each recipient record carries the `artifactId` of its email, and the sender from the card's `senderEmail` row
- Accept a named provider only when it owns the sender address
- Throw a descriptive error when no provider is registered or the system has not been configured
