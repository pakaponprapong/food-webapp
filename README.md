# Food Web App

## Local setup

1. Install dependencies with `npm ci`.
2. Configure and start a reachable MySQL server.
3. Run `npm start`.

## Vercel setup

Set these environment variables in Vercel:

- `DB_HOST`
- `DB_USER`
- `DB_PASSWORD`
- `DB_NAME`
- `DB_PORT`
- `DB_SSL=true` for managed MySQL connections that require TLS

The database host must be reachable from Vercel serverless functions. MySQL must allow the Vercel deployment to connect, and the database user needs access to create and modify tables.
