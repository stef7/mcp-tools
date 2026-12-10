/**
 * CF_API_TOKEN is a Cloudflare API token with Account Analytics Read on the account whose AI
 * Gateway you want to see (for Watchdog, the "Personal" account). Nothing else: this worker only
 * reads the GraphQL Analytics API.
 *
 * CF_ACCOUNT_ID is that account's ID (Dashboard -> Account home -> the ID in the URL or the
 * right-hand panel). Not secret, but kept beside the token so one can't be set without the other.
 *
 * Set both in the dashboard under Settings -> Variables and Secrets.
 */
interface Env {
  CF_API_TOKEN?: string;
  CF_ACCOUNT_ID?: string;
}
