Render backend (éles) – ForróRandi + SzerelmesSzívek + Aenix moderáció

Telepítés Renderen:
- Web Service: Node
- Build: npm install
- Start: npm start
- Environment kötelező:
  DATABASE_URL=...
  JWT_SECRET=...
  CORS_ORIGINS=https://forrorandi.hu,https://szerelmesszivek.hu (vagy netlify domainek)
  STRIPE_SECRET_KEY=sk_live_...
  STRIPE_WEBHOOK_SECRET=whsec_...
  STRIPE_SUCCESS_URL=https://dating-2-7jsh.onrender.com/stripe/success
  STRIPE_CANCEL_URL=https://dating-2-7jsh.onrender.com/stripe/cancel
  SITE_FORRORANDI_URL=https://forrorandi.hu/#credits
  SITE_SZERELMESSZIVEK_URL=https://szerelmesszivek.hu/#credits

Price ID-ket NEM kell megadni: a backend automatikusan létrehozza a csomagokat Stripe-ban
(100/200/400/600/1000/1500 kredit – HUF).

Stripe webhook endpoint:
  https://<RENDER_URL>/v1/stripe/webhook
Event: checkout.session.completed

Health:
  GET /health
