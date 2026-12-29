# SchoolsAI email API

Build the Dockerfile with services/email-marketing as context. Use a private PostgreSQL database via DATABASE_URL. Set PUBLIC_URL to the public HTTPS origin without trailing slash and UNSUB_SECRET to a stable random secret of at least 32 characters. Expose port 3000 via HTTPS. GET /health checks database connectivity. Schema initializes at startup.

Set SENDER_DOMAIN=news.schoolsai.work for Resend or bulletin.schoolsai.work for Brevo. Run node provision.js School school@news.schoolsai.work in a private terminal and store the returned key once. Only after confirming the sender and consent controls, set verified=true for that tenant UUID in tenants. Default limits are 50/day and 1000/month. Review logs for suspended tenants.

Use Authorization Bearer with the tenant key on /v1. POST /v1/contacts with {"email":"student@example.org"} only after opt-in. POST /v1/emails/send with {"to":"student@example.org","subject":"Hello","html":"Hi {{name}}","variables":{"name":"An"}}. Alternatively supply template_id instead of subject and html. A 202 indicates queue acceptance. Templates support escaped paths and one level of each. CRUD endpoints cover contacts, templates and campaigns. Launch via POST /v1/campaigns/:id/launch and read GET /v1/analytics.

Sending defaults off. Configure MAIL_PROVIDER=resend with RESEND_API_KEY and RESEND_WEBHOOK_SECRET for /hooks/resend, or brevo with BREVO_API_KEY and BREVO_WEBHOOK_TOKEN for /hooks/brevo (Bearer). Verify event delivery before enabling ENABLE_SEND=true. SES adapter requires AWS credentials, region and SES_CONFIGURATION_SET. SES feedback handling is incomplete. Do not switch providers with pending jobs or incompatible senders.

Run npm ci and npm test with PGDATABASE=mail_test and no DATABASE_URL on a disposable isolated PostgreSQL instance. Tests insert data and simulate delivery. No live email is sent.
