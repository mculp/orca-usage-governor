# Host Commit Pulse

Commit Pulse can publish a public view to a Cloudflare hub. The hub keeps the latest snapshot and commit details in SQLite and streams updates to the browser through a Vercel CDN route. If the publisher goes offline, the site stays browsable and the hub marks hosts offline after two minutes.

1. Create two distinct random secrets. In `deploy/cloudflare-hub`, set them with `wrangler secret put SWARM_PUBLISH_KEY` and `wrangler secret put SWARM_READ_KEY`, then deploy with `wrangler deploy`.
2. In Vercel, create a project using the Other framework preset. Set `SWARM_HUB_URL` to the Worker origin, without a trailing slash, and `SWARM_READ_KEY` to the hub's read secret for each environment you intend to deploy. For anonymous access, attach a production custom domain and check its Deployment Protection settings. Keep the publish secret on the hub and publisher. `vercel.json` forwards the public API paths to the hub and adds the read secret to those requests on the CDN, so the site has no Vercel Functions. Keep it that way: a function that relays the event stream is billed for memory for as long as any tab is open. [Vercel Deployment Protection](https://vercel.com/docs/deployment-protection)
3. Stage and deploy from the repository root. Add `--dry-run` to verify staging without contacting Vercel. For an authenticated deployment, use `--mode private` with Vercel Authentication set to All Deployments.

   ```sh
   node scripts/deploy-vercel-swarm.mjs --project YOUR_PROJECT --scope YOUR_SCOPE --mode public --prod
   ```

4. Add the remote publisher settings to the local governor config. Use exact project keys from the local feed snapshot and explicitly list each repository approved for publication. An empty list publishes zero projects and commits. Use `summarizer.mode: "codex"` when the local feed should generate Codex summaries before publishing them.

   ```json
   {
     "feed": {
       "remotePublish": {
         "enabled": true,
         "url": "https://hub.example.com",
         "key": "REPLACE_WITH_PUBLISH_SECRET",
         "publicProjects": ["github:example/public-repository"]
       },
       "summarizer": { "mode": "codex" }
     }
   }
   ```

5. Start the feed with `bin/orca-governor.mjs feed`. Keep that process running to publish updates. Opening the local feed still shows its full data.

`publicSafe` defaults to `true`. Set it to `false` only for a separate hub behind an authenticated private deployment. `publicHostLabels` can name the opaque `primary` and `paired` host IDs. `heartbeatIntervalMs` defaults to 30,000 ms and `minPushIntervalMs` defaults to 1,000 ms. The hosted Refresh button reads the latest persisted snapshot.

Public publishing requires an authenticated GitHub CLI and anonymous access to the GitHub repository API. The feed checks configured repositories at startup and every `visibilityCheckIntervalMs` (60,000 ms by default). It checks anonymously on initial confirmation, on recovery, and every `anonymousVerifyIntervalMs` (600,000 ms by default). If `verifyPublicVisibility` is disabled in public-safe mode, the hosted feed publishes only aggregate activity and sanitized host status. Ineligible repositories remain available on the local feed.
