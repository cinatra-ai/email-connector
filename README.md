# Email Sending

One outbound-email path for every Cinatra agent, no matter which mailbox actually sends the message. Agents call `sendEmailThroughSystem` with a plain message object; the connector resolves the right provider for the sender via sender-identity lookup, else uses the provider assigned on the instance to the `email-send` capability, or the only one installed, applies a recipient override in development so no test run reaches a real address, and delegates to the provider. Each successful send optionally writes a sent-email record for audit and reply-matching. An `email_send` MCP tool exposes the same path to agents that communicate over the model-context protocol. At activation, `register(ctx)` resolves the host email-routing capability, calls `configureEmailSystem(deps)`, and registers the `email_send` MCP tool. No email reaches a provider before that completes.

Install: this connector is a peer dependency resolved by the Cinatra host application and is not published to a public registry. Provider extensions such as Gmail or Resend depend only on `@cinatra-ai/sdk-extensions` for the shared contract types and register themselves through the `email-send` capability at boot; they never import this facade package directly.

## Works with

- Gmail
- Resend
- Additional email providers installed as extensions

## Capabilities

- Send an email from a Cinatra agent through whichever provider is connected
- Match each send to the right mailbox for the sender using sender-identity, user, or org routing
- Resolve the right provider via explicit connector ID, sender-identity lookup, or the assigned or only installed provider
- Rewrite every recipient to a single override address in development so tests never reach real inboxes
- Persist a sent-email record after delivery for audit; failure is logged and never fails the send
- Find the reply to an email Cinatra has previously sent on a given thread
- Expose an `email_send` MCP tool that resolves the trusted actor from the run context, not from tool input
- On an agent run, send each approved email as approved: the call names the item, and Cinatra fills the recipient, subject and body from the publish card, where each recipient record carries the `artifactId` of its email, and the sender from the card's `senderEmail` row
- Send from a named sender address only when the acting person's mailbox can send from it; otherwise refuse and send nothing
- Throw a descriptive error when no provider is installed, when several are installed and none is assigned, or when the system has not been configured; nothing is sent then (the host must offer SDK ABI 2.6.0 for a call that names no connector and has no sender identity)
